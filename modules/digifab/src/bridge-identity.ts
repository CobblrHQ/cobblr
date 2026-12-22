import {createHash} from "node:crypto";
import {bridgeDiscoveryIdentity} from "@cobblr/platform-contract/bridge-discovery";
import { platform } from "@cobblr/platform-contract";
import { holdsSecret } from "./farm-connect.js";
export function publicBridgeConfig(value: Record<string, unknown>) {
  return { driver: typeof value.driver === "string" ? value.driver : null, bridge: typeof value.bridge === "string" ? value.bridge : null };
}
export async function readBridgeConfig(orgId: string, connectionId: string) {
  const row = await platform().devices.connections().getInternal(orgId, connectionId);
  const credentials = row?.credentials_enc ? await platform().integrations.decryptCredentials(orgId, row.credentials_enc) : {};
  const config=(credentials.edge || {}) as Record<string,unknown>;
  const identity=bridgeDiscoveryIdentity(config);
  // The address is not a secret (the farm shows it beside the machine); whether a secret is stored is told, never the secret.
  const host = typeof config.host === "string" ? config.host : null;
  const port = config.port == null || config.port === "" ? null : String(config.port);
  return {...publicBridgeConfig(config),host,port,holds_secret:holdsSecret(config),...(identity?{discovery_key:createHash("sha256").update(identity).digest("hex")}: {})};
}

/** What the connection store keeps of one bridge connection's edge config, decrypted. For the code that changes it; never sent to a client whole. */
export async function readEdgeConfig(orgId: string, connectionId: string): Promise<Record<string, unknown>> {
  const row = await platform().devices.connections().getInternal(orgId, connectionId);
  const credentials = row?.credentials_enc ? await platform().integrations.decryptCredentials(orgId, row.credentials_enc) : {};
  return (credentials.edge || {}) as Record<string, unknown>;
}

/** Whether a connection is only a bridge machine's address: nothing stored on it
 *  but the driver, bridge, host, port and profile. What digifab:add-connection
 *  makes, and the only kind its Undo removes. */
export async function isPlainBridgeConnection(orgId: string, row: { type: string; credentials_enc?: string | null }): Promise<boolean> {
  if (row.type !== "edge_adapter") return false;
  const credentials = row.credentials_enc ? await platform().integrations.decryptCredentials(orgId, row.credentials_enc) : {};
  const edge = (credentials.edge ?? {}) as Record<string, unknown>;
  return Object.keys(credentials).every((k) => k === "edge") && Object.keys(edge).every((k) => ["driver", "bridge", "host", "port", "profile"].includes(k));
}
