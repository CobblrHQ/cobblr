// Where the folder backup destination writes, and whether that folder outlives
// an update. Pure helpers (no db, no env module) so they test without a boot.
import { readFileSync } from "node:fs";
import { copyFile, mkdir, readdir, rm } from "node:fs/promises";
import { join, resolve, sep } from "node:path";

/** Filesystems whose contents go with the container (or the next reboot). */
const NOT_KEPT = new Set(["overlay", "overlayfs", "fuse.overlayfs", "aufs", "tmpfs", "ramfs"]);

/** The folder backups go to: BACKUP_FS_ROOT, else a folder inside the files
 *  volume (every shipped stack mounts that one), else the old /files/backups. */
export function backupFolderRoot(e: { BACKUP_FS_ROOT?: string; COBBLR_FILES_ROOT?: string } = process.env): string {
  if (e.BACKUP_FS_ROOT) return resolve(e.BACKUP_FS_ROOT);
  if (e.COBBLR_FILES_ROOT) return join(resolve(e.COBBLR_FILES_ROOT), "backups");
  return "/files/backups";
}

/** The old default, kept so zips written there can be moved on boot. */
export const LEGACY_BACKUP_ROOT = "/files/backups";

/** True when `path` sits on storage that survives replacing the container.
 *  Reads the mount table: the longest mount point holding the path decides, and
 *  an overlay / tmpfs one (the container's own layer) does not keep it.
 *  Unreadable table = no evidence either way = true. */
export function pathSurvivesUpdate(path: string, mountinfo: string | null): boolean {
  if (mountinfo === null) return true;
  const target = resolve(path);
  let best: { point: string; fstype: string } | null = null;
  for (const line of mountinfo.split("\n")) {
    const [left, right] = line.split(" - ");
    if (!left || !right) continue;
    const point = (left.split(" ")[4] ?? "").replace(/\\040/g, " ");
    const fstype = right.split(" ")[0] ?? "";
    if (!point) continue;
    const holds = point === "/" || target === point || target.startsWith(point + sep);
    if (holds && (!best || point.length >= best.point.length)) best = { point, fstype };
  }
  if (!best) return true;
  return !NOT_KEPT.has(best.fstype);
}

export function readMountinfo(): string | null {
  try {
    return readFileSync("/proc/self/mountinfo", "utf8");
  } catch {
    return null;
  }
}

/** Plain words for why the folder destination cannot be used, or null. */
export function folderDestinationProblem(root: string, mountinfo: string | null = readMountinfo()): string | null {
  if (pathSurvivesUpdate(root, mountinfo)) return null;
  return `The backup folder (${root}) is inside the app's container, so every update would erase the backups in it. Mount a folder from the host there, or set BACKUP_FS_ROOT to a folder that is mounted, then restart.`;
}

/** Zips the old default wrote inside the container, moved into the new folder
 *  so they are kept from now on. Cheap when there is nothing there. */
export async function moveLegacyBackups(root: string): Promise<number> {
  if (resolve(root) === LEGACY_BACKUP_ROOT) return 0;
  let orgs: string[];
  try {
    orgs = await readdir(LEGACY_BACKUP_ROOT);
  } catch {
    return 0;
  }
  let moved = 0;
  for (const org of orgs) {
    const from = join(LEGACY_BACKUP_ROOT, org);
    const names = await readdir(from).catch(() => [] as string[]);
    if (names.length === 0) continue;
    await mkdir(join(root, org), { recursive: true });
    for (const n of names.filter((x) => x.endsWith(".zip"))) {
      await copyFile(join(from, n), join(root, org, n));
      await rm(join(from, n));
      moved++;
    }
  }
  return moved;
}
