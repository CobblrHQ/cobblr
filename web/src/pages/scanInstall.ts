// Installing the bundle a scan destination needs, and answering the one
// question that follows: which instance to file into.
//
// It is one function because getting it wrong looks like success. Installing a
// bundle reports the target it actually created, and for a bundle that SKINS a
// module's default table (Groceries) that target has no instance at all - while
// the candidate still carries the synthetic token the routing menu needed in
// order to name the bundle. Confirm the candidate verbatim and you ask for an
// instance the install just declined to create.
//
// Three call sites had made that mistake independently (the session header's
// File all, the card's Install & add pill, and the form's Confirm), so a whole
// receipt of groceries failed on every line against a bundle that had installed
// perfectly (2026-08-22). lint:capabilities keeps ScanPage from growing a
// fourth: only this file may reach for materializeQuickstart.

import { api, type BundleInstallSummary } from "../lib/api";

/** Install `bundleId` if there is one, and return the instance to file into.
 *
 *  `candidateInstance` is the list being filed into: with no bundle it is the
 *  answer, and with one it says WHICH of the bundle's lists, since an app that
 *  makes nine used to answer with its first (#10073).
 *
 *  An install that fails THROWS, in words for the person. Going on with the
 *  candidate's instance asked for a list that had just not been made, and the
 *  card then blamed "No instance 'component-packages'" for it. */
export async function resolveInstanceForFiling(
  slug: string,
  bundleId: string | null | undefined,
  candidateInstance: string | null | undefined,
  /** Told what the install changed, when it changed anything. A bundle that
   *  skins a module makes nothing appear on screen, so this is the only thing
   *  that answers "did that work?" without going hunting. */
  onInstalled?: (summary: BundleInstallSummary) => void,
): Promise<string | undefined> {
  if (!bundleId) return candidateInstance ?? undefined;
  const res = await api.materializeQuickstart(slug, bundleId, { item_ids: [], ...(candidateInstance ? { instance: candidateInstance } : {}) });
  if (res.installed) onInstalled?.(res.installed);
  return res.instance ?? undefined;
}

/** The same for a batch: each list's install runs once, and one that fails is
 *  that list's rows' reason, never the end of the batch. */
export function installsForBatch(slug: string, onInstalled?: (summary: BundleInstallSummary) => void) {
  const done = new Map<string, Promise<string | undefined>>();
  return (bundleId: string, candidateInstance: string | null | undefined): Promise<string | undefined> => {
    const key = `${bundleId}::${candidateInstance ?? ""}`;
    let p = done.get(key);
    if (!p) {
      p = resolveInstanceForFiling(slug, bundleId, candidateInstance, onInstalled);
      p.catch(() => undefined);
      done.set(key, p);
    }
    return p;
  };
}
