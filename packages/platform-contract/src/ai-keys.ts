// Whose key is this? A key pasted into another provider's form is recognised
// by how it starts, and never sent to that provider (#10071).
//
// The add form opens on one provider, and somebody holding a Claude key pasted
// it there: the key went to the wrong company, which answered "not valid", and
// a good key was made to look broken. Each provider says how its own keys
// start (AiCredentialField.starts_with); the longest start that matches names
// the owner, so "sk-ant-..." is Anthropic's though "sk-..." is OpenAI's.
//
// A field that says nothing (a server of one's own, a gateway) takes any key:
// what is typed there goes to an address the person chose. A key nobody
// recognises is never refused either, because a provider changes how its keys
// look without telling us.
//
// Buildless subpath: types only from the index.
import type { AiCredentialField, AiProviderDef } from "./index.js";
import { providerError } from "@cobblr/platform-contract/provider-reason";

/** What this needs to know of a provider: the catalogue row and the
 *  definition both have it. */
export interface KeyedProvider {
  id: string;
  label: string;
  credentials: Record<string, Pick<AiCredentialField, "starts_with">>;
}

export interface KeyOwner {
  provider_id: string;
  label: string;
  /** The owner's own field for it, so a form can move the key across. */
  field: string;
}

/** The provider this key is made by, or null when nothing recognises it. */
export function keyOwner(providers: readonly KeyedProvider[], key: string): KeyOwner | null {
  const typed = key.trim();
  let best: (KeyOwner & { length: number }) | null = null;
  for (const p of providers) {
    for (const [field, def] of Object.entries(p.credentials)) {
      for (const start of def.starts_with ?? []) {
        if (typed.startsWith(start) && start.length > (best?.length ?? 0)) best = { provider_id: p.id, label: p.label, field, length: start.length };
      }
    }
  }
  return best ? { provider_id: best.provider_id, label: best.label, field: best.field } : null;
}

/** The other provider a typed credential belongs to, when it is one: null for
 *  this provider's own key, an unrecognised one, or a field that takes any. */
export function anothersKey(providers: readonly KeyedProvider[], providerId: string, credentials: Record<string, unknown>): KeyOwner | null {
  const mine = providers.find((p) => p.id === providerId);
  if (!mine) return null;
  for (const [field, def] of Object.entries(mine.credentials)) {
    const value = credentials[field];
    if (!def.starts_with?.length || typeof value !== "string" || !value.trim()) continue;
    const owner = keyOwner(providers, value);
    if (owner && owner.provider_id !== providerId) return owner;
  }
  return null;
}

/** What a person reads: whose key it looks like, and that it went nowhere. */
export function anothersKeySentence(owner: Pick<KeyOwner, "label">, here: string): string {
  return `This looks like a key for ${owner.label}, not ${here}, so it was not sent anywhere.`;
}

/** The refusal of a save that carries another provider's key. There is no
 *  "save anyway": saved here, every call would send it to the wrong company. */
export function anothersKeyRefusal(owner: KeyOwner, here: string): { error: { code: "key_for_another_provider"; message: string; details: { belongs_to: KeyOwner } } } {
  return { error: { code: "key_for_another_provider", message: `${anothersKeySentence(owner, here)} Add it as a connection to ${owner.label}.`, details: { belongs_to: owner } } };
}

/** A provider that never sends a key that is recognisably another's, whoever
 *  calls it: a test, a models listing, or a call on a connection saved before
 *  this was refused. The registry wraps every provider in it. */
export function withOwnKeysOnly(def: AiProviderDef, everyone: () => readonly KeyedProvider[]): AiProviderDef {
  const refuse = (credentials: Record<string, unknown>): void => {
    const owner = anothersKey(everyone(), def.id, credentials);
    if (owner) throw providerError(def.id, "invalid_key", anothersKeySentence(owner, def.label));
  };
  const { testConnection, listModels, modelCatalog } = def;
  return {
    ...def,
    invoke: async (ctx) => {
      refuse(ctx.credentials);
      return def.invoke(ctx);
    },
    ...(testConnection
      ? {
          testConnection: async (credentials) => {
            const owner = anothersKey(everyone(), def.id, credentials);
            if (owner) return { ok: false, reason: "invalid_key", error: anothersKeySentence(owner, def.label), belongs_to: owner, provider: def.label };
            return testConnection(credentials);
          },
        }
      : {}),
    ...(listModels
      ? {
          listModels: async (credentials) => {
            refuse(credentials);
            return listModels(credentials);
          },
        }
      : {}),
    ...(modelCatalog
      ? {
          modelCatalog: {
            ...modelCatalog,
            list: async (credentials) => {
              refuse(credentials);
              return modelCatalog.list(credentials);
            },
          },
        }
      : {}),
  };
}
