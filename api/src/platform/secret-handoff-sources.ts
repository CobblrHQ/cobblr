// Where a secret that can be handed over lives (#10043): a record's secret
// field, a connection's secret field, a machine connection's stored
// credential. Each is named by a short reference an assistant can say without
// ever having seen the value:
//   record:<kind>:<record id>:<field>
//   connection:<connection id>:<field>
//   machine:<connection id>:<field>

import { platform } from "@cobblr/platform-contract";
import { meta } from "../db/meta.js";
import { decryptCreds } from "../db/crypto.js";
import { providerFor } from "./connections.js";
import { openSecretField } from "./secret-fields.js";

export interface OpenedSecret {
  /** The record, connection or machine it belongs to, by name. */
  thing: string;
  /** The field, in the words the screen uses. */
  label: string;
  value: string;
}

export interface SecretName {
  ref: string;
  thing: string;
  label: string;
}

export interface HandoffSources {
  /** The secret as `ownerId` (a workspace owner) may read it, or null when the
   *  reference names nothing that owner may hand over. */
  open(orgId: string, ref: string, ownerId: string): Promise<OpenedSecret | null>;
  /** What can be asked for, by name. Records are named from their own page. */
  list(orgId: string): Promise<SecretName[]>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function ownersOf(orgId: string): Promise<Set<string>> {
  const rows = await meta.selectFrom("org_memberships").select("user_id").where("org_id", "=", orgId).where("role", "=", "owner").execute();
  return new Set(rows.map((r) => r.user_id));
}

/** Only a connection this workspace is served by AND an owner of it holds: a
 *  member's own key lent to the workspace is theirs, not the owner's to give. */
async function workspaceConnections(orgId: string) {
  const owners = await ownersOf(orgId);
  const rows = await meta
    .selectFrom("user_credential_orgs as r")
    .innerJoin("user_credentials as c", "c.id", "r.credential_id")
    .select(["c.id", "c.user_id", "c.label", "c.provider_id", "c.kind", "c.credentials_encrypted"])
    .where("r.org_id", "=", orgId)
    .execute();
  return [...new Map(rows.filter((r) => owners.has(r.user_id)).map((r) => [r.id, r])).values()];
}

function connectionFields(row: { provider_id: string; kind: string; credentials_encrypted: string }): Array<{ field: string; label: string; value: string }> {
  const declared = providerFor(row.provider_id, row.kind)?.credentials ?? {};
  const stored = JSON.parse(decryptCreds(row.credentials_encrypted)) as Record<string, unknown>;
  return Object.entries(declared).flatMap(([field, def]) => {
    const value = stored[field];
    return def.secret && typeof value === "string" && value ? [{ field, label: def.label, value }] : [];
  });
}

/** What the account calls the device with this id, from the list of devices kept beside the credentials. */
function deviceName(creds: Record<string, unknown>, id: string): string | null {
  for (const list of Object.values(creds)) {
    if (!Array.isArray(list)) continue;
    const d = list.find((x): x is Record<string, unknown> => !!x && typeof x === "object" && [x.serial, x.id, x.dev_id].includes(id));
    if (typeof d?.name === "string" && d.name && d.name !== id) return d.name;
  }
  return null;
}

/** A stored map of one entry per device ({"<serial>": {…}}) is offered per
 *  device, so handing one machine's code never hands over its neighbours'. The
 *  owner is shown the device's name when the account knows it: nobody can tell
 *  from a serial number which machine they are approving. */
export function machineFields(creds: Record<string, unknown>): Array<{ field: string; label: string; value: string }> {
  return Object.entries(creds).flatMap(([key, value]) => {
    if (typeof value !== "string" || !value) return [];
    let parsed: unknown = null;
    try {
      parsed = value.startsWith("{") ? JSON.parse(value) : null;
    } catch {
      parsed = null;
    }
    const entries = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? Object.entries(parsed) : [];
    if (entries.length && entries.every(([, v]) => v && typeof v === "object")) {
      return entries.map(([sub, v]) => {
        const name = deviceName(creds, sub);
        return { field: `${key}.${sub}`, label: name ? `${key} for ${name} (${sub})` : `${key}.${sub}`, value: JSON.stringify(v) };
      });
    }
    return [{ field: key, label: key, value }];
  });
}

async function machineCredentials(orgId: string, id: string): Promise<{ label: string; fields: ReturnType<typeof machineFields> } | null> {
  const store = platform().devices.connections();
  // `getInternal` also answers to a label; a hand-off names the id only.
  const conn = await store.getInternal(orgId, id);
  if (!conn || conn.id !== id || !conn.credentials_enc) return null;
  const label = (await store.get(orgId, id))?.label ?? conn.type;
  return { label, fields: machineFields(await platform().integrations.decryptCredentials(orgId, conn.credentials_enc)) };
}

export function parseRef(ref: string): { source: "record" | "connection" | "machine"; kind: string; id: string; field: string } | null {
  const parts = ref.split(":");
  const source = parts[0];
  if (source === "record") {
    if (parts.length < 4) return null;
    const field = parts.at(-1)!;
    const id = parts.at(-2)!;
    const kind = parts.slice(1, -2).join(":");
    return UUID.test(id) && field && kind ? { source, kind, id, field } : null;
  }
  if (source !== "connection" && source !== "machine") return null;
  const [, id, ...rest] = parts;
  const field = rest.join(":");
  return id && UUID.test(id) && field ? { source, kind: "", id, field } : null;
}

export const realSources: HandoffSources = {
  async open(orgId, ref, ownerId) {
    const at = parseRef(ref);
    if (!at) return null;
    if (at.source === "record") {
      const got = await openSecretField(orgId, at.kind, at.id, at.field, { userId: ownerId, role: "owner" });
      const named = [got.row.name, got.row.title, (got.row.fields as Record<string, unknown> | undefined)?.name].find((v): v is string => typeof v === "string" && !!v);
      return { thing: named ?? at.kind, label: got.label, value: got.value };
    }
    if (at.source === "connection") {
      const row = (await workspaceConnections(orgId)).find((r) => r.id === at.id);
      // The value is the holder's: only the owner who holds it hands it over.
      if (!row || row.user_id !== ownerId) return null;
      const f = connectionFields(row).find((x) => x.field === at.field);
      return f ? { thing: row.label, label: f.label, value: f.value } : null;
    }
    const got = await machineCredentials(orgId, at.id);
    const f = got?.fields.find((x) => x.field === at.field);
    return got && f ? { thing: got.label, label: f.label, value: f.value } : null;
  },
  async list(orgId) {
    const out: SecretName[] = [];
    for (const row of await workspaceConnections(orgId)) {
      try {
        for (const f of connectionFields(row)) out.push({ ref: `connection:${row.id}:${f.field}`, thing: row.label, label: f.label });
      } catch {
        /* a connection that cannot be read offers nothing */
      }
    }
    try {
      for (const conn of await platform().devices.connections().list(orgId)) {
        const got = await machineCredentials(orgId, conn.id).catch(() => null);
        for (const f of got?.fields ?? []) out.push({ ref: `machine:${conn.id}:${f.field}`, thing: conn.label, label: f.label });
      }
    } catch {
      /* no machine connections here */
    }
    return out;
  },
};
