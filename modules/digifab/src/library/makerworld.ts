// What a Bambu cloud print already says about the MakerWorld model it came
// from, read from the task Cobblr stored raw (digifab_bambu_tasks): the model
// number, its title and cover, and the signed links to its 3MF. Pure; the one
// outbound read (the 3MF itself) is keep-model.ts.

export interface MakerWorldRef {
  design_id: string;
  url: string;
  title: string | null;
  cover: string | null;
}

/** The MakerWorld model a task printed, or null when it was not one (a file sent from a slicer has no design). */
export function makerworldOf(raw: Record<string, unknown>): MakerWorldRef | null {
  const id = raw.designId;
  const design_id = typeof id === "number" && Number.isFinite(id) && id > 0 ? String(id) : typeof id === "string" && /^\d+$/.test(id) && Number(id) > 0 ? id : "";
  if (!design_id) return null;
  const title = [raw.designTitleTranslated, raw.designTitle].find((t): t is string => typeof t === "string" && !!t.trim()) ?? null;
  return { design_id, url: `https://makerworld.com/models/${design_id}`, title: title?.trim() ?? null, cover: typeof raw.cover === "string" && raw.cover ? raw.cover : null };
}

/** The signed links to the print's 3MF, wherever the task keeps them (`extention.modelInfo.configs`: strings, or objects naming a url). */
export function modelFileUrls(raw: Record<string, unknown>): string[] {
  const info = ((raw.extention as Record<string, unknown> | undefined)?.modelInfo ?? {}) as Record<string, unknown>;
  const out: string[] = [];
  const take = (v: unknown): void => {
    if (typeof v === "string" && /^https:\/\//i.test(v)) out.push(v);
    else if (Array.isArray(v)) v.forEach(take);
    else if (v && typeof v === "object") Object.values(v as Record<string, unknown>).forEach(take);
  };
  take(info.configs);
  return [...new Set(out)];
}

/** The maker's own storage and CDN hosts a signed link may name. Anything else in a stored task is not fetched. */
const HOSTS = [/(^|\.)bblmw\.com$/i, /(^|\.)bambulab\.(com|cn)$/i, /(^|\.)makerworld\.com$/i, /(^|\.)makerworld\.cn$/i, /(^|\.)amazonaws\.com(\.cn)?$/i, /(^|\.)aliyuncs\.com$/i];

export function signedLinkAllowed(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && !u.username && !u.password && HOSTS.some((h) => h.test(u.hostname));
  } catch {
    return false;
  }
}
