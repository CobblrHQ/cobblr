import { useEffect, useId, useRef, type ReactNode } from "react";
import { anothersKey, anothersKeySentence, type KeyedProvider, type KeyOwner } from "@cobblr/platform-contract/ai-keys";
import { serverAddressToSave } from "@cobblr/platform-contract/typed-link";
import { CredentialInput } from "./CredentialInput";
import { useHosted } from "../lib/useHosted";
import { isOwnAddress, ownAddressSentence } from "@cobblr/platform-contract/address-reach";
import { useCredentialCheck, type CredentialScope } from "./useCredentialCheck";
import { groupModels, displayModel } from "../lib/modelGroups";

export interface CredentialFieldDef {
  label: string;
  secret?: boolean;
  /** How this provider's own keys start (platform-contract ai-keys). */
  starts_with?: string[];
  format?: "uri";
  choices?: { value: string; label: string }[];
}

/** Every credential field for one provider, checked as you type.
 *
 *  WHY ONE COMPONENT: there are three of these forms (add a workspace provider, replace
 *  a workspace provider's credentials, add a personal connection). Each capability that
 *  shipped as a copy-paste — the paste recovery, the visible-while-typing key — landed
 *  on some of them and was missed on the rest, every time, and /me/connections is the
 *  one that got missed. One implementation is the only version of that fix that holds. */
/** The credentials a form sends: each address field read as a server address
 *  (#9792), so "localhost:11434" typed on a phone saves as http://localhost:11434;
 *  a refused one throws its sentence for the save to show. */
export function credentialsToSave(fields: Record<string, CredentialFieldDef>, creds: Record<string, string>): Record<string, string> {
  const out = { ...creds };
  for (const [key, d] of Object.entries(fields)) if (d.format === "uri" && out[key]?.trim()) out[key] = serverAddressToSave(out[key]);
  return out;
}

/** localhost typed for a local AI. On a self-hosted box it is the app's own
 *  container (#10076); on the hosted app it says nothing the check does not. */
function OwnAddressNote({ address }: { address: string }) {
  if (useHosted()) return null;
  return <p data-testid="own-address-hint" className="mt-1 text-xs text-amber-700 dark:text-amber-400">{ownAddressSentence(address)}</p>;
}

export function CredentialFields({
  fields,
  creds,
  onChange,
  scope,
  providerId,
  providers,
  onUseFor,
  selectClassName = "w-full px-2 py-1.5 text-sm rounded border dark:border-slate-700 bg-surface dark:bg-slate-900",
  hintFor,
  noteFor,
  placeholderFor,
}: {
  fields: Record<string, CredentialFieldDef>;
  creds: Record<string, string>;
  onChange: (key: string, value: string) => void;
  scope: CredentialScope;
  providerId: string;
  /** Every provider the form could be for: what recognises a key that belongs
   *  to another one, which is then never sent to this one (#10071). */
  providers: readonly KeyedProvider[];
  /** Turn the form into the key's own provider, keeping the key. Absent where
   *  the provider is settled (an existing connection's edit). */
  onUseFor?: (owner: KeyOwner, key: string) => void;
  selectClassName?: string;
  /** e.g. the bridge-transit hint, which differs between workspace and personal. */
  hintFor?: (key: string, value: string) => ReactNode;
  noteFor?: (key: string, def: CredentialFieldDef) => string | undefined;
  placeholderFor?: (key: string, def: CredentialFieldDef) => string | undefined;
}) {
  const { check, run, reset } = useCredentialCheck(scope, providerId);
  // A bare <label> next to a <select> is not attached to it: clicking it focuses
  // nothing and a screen reader announces an unlabelled control.
  const uid = useId();
  const owner = anothersKey(providers, providerId, creds);
  const here = providers.find((p) => p.id === providerId)?.label ?? "this provider";
  // A key carried over to its own provider is checked there at once. After
  // useCredentialCheck's own effect, which clears the old provider's verdict.
  const carried = useRef<Record<string, string> | null>(null);
  useEffect(() => {
    if (!carried.current) return;
    run(carried.current, { delayMs: 0 });
    carried.current = null;
  }, [providerId, run]);

  return (
    <>
      {Object.entries(fields).map(([key, d]) => (
        <div key={key}>
          {d.choices ? (
            <>
              <label htmlFor={`${uid}-${key}`} className="block text-sm font-medium mb-1">
                {d.label}
              </label>
              <select
                id={`${uid}-${key}`}
                value={creds[key] ?? ""}
                onChange={(e) => onChange(key, e.target.value)}
                className={selectClassName}
              >
                {d.choices.map((c) => (
                  <option key={c.value} value={c.value}>
                    {c.label}
                  </option>
                ))}
              </select>
              {hintFor?.(key, creds[key] ?? "")}
            </>
          ) : key === "model" && check.models.length > 0 ? (
            // Typing an exact model id is a thing nobody can do from memory, and the
            // check already fetched the list. Blank stays available because the
            // preset's default is the right answer for most people.
            <>
              <label htmlFor={`${uid}-${key}`} className="block text-sm font-medium mb-1">
                {d.label}
              </label>
              <select
                id={`${uid}-${key}`}
                value={creds[key] ?? ""}
                onChange={(e) => onChange(key, e.target.value)}
                className={selectClassName}
              >
                <option value="">Use the default</option>
                {(() => {
                  const { suggested, others } = groupModels(check.models);
                  const opts = (ids: string[]) =>
                    ids.map((m) => (
                      <option key={m} value={m}>
                        {displayModel(m)}
                      </option>
                    ));
                  // Both groups render. `others` means "we could not tell what this
                  // is", never "not for you" - see modelGroups.
                  return others.length === 0 ? (
                    opts(suggested)
                  ) : (
                    <>
                      <optgroup label="Chat models">{opts(suggested)}</optgroup>
                      <optgroup label="Everything else this key can reach">{opts(others)}</optgroup>
                    </>
                  );
                })()}
              </select>
            </>
          ) : (
            <CredentialInput
              fieldKey={key}
              label={d.label}
              secret={!!d.secret}
              format={d.format}
              value={creds[key] ?? ""}
              note={noteFor?.(key, d)}
              placeholder={placeholderFor?.(key, d)}
              onChange={(v) => {
                onChange(key, v);
                // The model is not a credential: changing it cannot change whether the
                // key works, so re-testing on it would just be noise.
                if (key === "model") return;
                const next = { ...creds, [key]: v };
                // A blank secret is not a wrong secret. "Replace credentials" lets you
                // leave the key blank to keep the stored one, so editing the base URL
                // there leaves the form holding no key: testing it would report a
                // confident failure about a connection that works fine.
                const haveEverySecret = Object.entries(fields)
                  .filter(([, def]) => def.secret)
                  .every(([k]) => (next[k] ?? "").trim() !== "");
                // Clear, not just skip: a verdict and a model list from the key you
                // just deleted are about a key that is no longer in the form.
                if (!haveEverySecret) {
                  reset();
                  return;
                }
                const { model: _m, ...secrets } = next;
                if (anothersKey(providers, providerId, next)) {
                  reset();
                  return;
                }
                run(secrets);
              }}
            />
          )}
          {/* Through a bridge, localhost is the bridge's own machine and is right. */}
          {key === "base_url" && isOwnAddress(creds[key] ?? "") && !(creds.transit ?? "").startsWith("bridge") && <OwnAddressNote address={creds[key]!} />}
        </div>
      ))}
      {/* One verdict for the whole form: the check covers every credential together,
          so printing it under each field would repeat the same sentence. */}
      {owner && (
        <div role="alert" className="rounded border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-950/30 px-3 py-2 space-y-2 text-sm text-content dark:text-mortar-100">
          <p>
            {anothersKeySentence(owner, here)}
            {!onUseFor && ` This connection is for ${here}: add ${owner.label} as a new one.`}
          </p>
          {onUseFor && (
            <button
              type="button"
              className="min-h-11 sm:min-h-0 px-3 py-1.5 text-sm rounded bg-cobble-600 hover:bg-cobble-700 text-white"
              onClick={() => {
                const field = Object.entries(fields).find(([, d]) => d.starts_with?.length)?.[0];
                const key = (field ? creds[field] : "")?.trim() ?? "";
                carried.current = { [owner.field]: key };
                onUseFor(owner, key);
              }}
            >
              Use it for {owner.label}
            </button>
          )}
        </div>
      )}
      {!owner && check.state !== "idle" && (
        <p
          className={
            "text-xs " +
            (check.state === "ok"
              ? "text-moss-600 dark:text-moss-400"
              : check.state === "warning"
                ? "text-amber-700 dark:text-amber-400"
              : check.state === "bad"
                ? "text-ember-600 dark:text-ember-400"
                : "text-muted")
          }
        >
          {check.state === "ok" ? "✓ " : check.state === "warning" ? "⚠ " : check.state === "bad" ? "✗ " : ""}
          {check.message}
        </p>
      )}
    </>
  );
}
