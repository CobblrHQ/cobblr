// What a person made on this device and could not send yet, kept for them and
// for no one else (#4115).
//
// A shared phone changes hands by signing out and in. Every keeper (a failed
// scan shot, a record's photo, a write made offline, a half-typed create) keys
// what it keeps by the person and the workspace, so the next person is never
// offered it and never sends it under their own name, while the person who
// made it gets it back when they sign in again. Signing out hides it; it never
// deletes it, because a person who signs out while offline would lose their
// own unsent work.
//
// The one door to IndexedDB (capability device:kept-for-its-person): put, all
// and forget each take the owner, so a keeper cannot be written without one.
// A localStorage keeper names its key with keeperKey.

import { writerOf } from "./waiting-writes";

/** Whose a kept thing is: the signed-in person, in one workspace. */
export interface KeeperOwner {
  readonly person: string;
  readonly workspace: string;
}

/** The workspace of what a person keeps that belongs to no workspace (their
 *  own account: a write to /me), so it still has an owner (#9845). */
export const OWN_ACCOUNT = "me";

/** The owner for this token and workspace, or null when nobody is signed in
 *  (then nothing is kept on the device). An omitted workspace is the person's
 *  own account (OWN_ACCOUNT); an empty one, no workspace open yet, keeps
 *  nothing, as before. */
export function keeperOwner(token: string | null | undefined, workspace?: string): KeeperOwner | null {
  const person = writerOf(token ? `Bearer ${token}` : "");
  if (!person || workspace === "") return null;
  return { person, workspace: workspace ?? OWN_ACCOUNT };
}

/** A storage key that always begins with its owner. */
export function keeperKey(owner: KeeperOwner, ...parts: string[]): string {
  return [`${owner.person}@${owner.workspace}`, ...parts].join(":");
}

const tagOf = (owner: KeeperOwner) => keeperKey(owner);

/** One IndexedDB store of kept things, each row stamped with its owner. A row
 *  with no owner (kept before #4115's rule) is offered to no one. */
export function deviceKeeper<T extends { id: string }>(db: string, store: string, opts: { keyPath?: string } = {}) {
  // A store made before the keeper keeps its own key path (kept photos: "key"),
  // so its rows stay findable; a new store uses "id" (#9823).
  const keyPath = opts.keyPath ?? "id";
  function open(): Promise<IDBDatabase | null> {
    return new Promise((resolve) => {
      try {
        const idb = (globalThis as { indexedDB?: IDBFactory }).indexedDB;
        if (!idb) return resolve(null);
        const req = idb.open(db, 1);
        req.onupgradeneeded = () => req.result.createObjectStore(store, { keyPath });
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
        req.onblocked = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }

  async function run<R>(mode: IDBTransactionMode, work: (s: IDBObjectStore) => IDBRequest<R>): Promise<R | null> {
    const handle = await open();
    if (!handle) return null;
    try {
      return await new Promise<R | null>((resolve) => {
        const tx = handle.transaction(store, mode);
        const req = work(tx.objectStore(store));
        tx.oncomplete = () => resolve(req.result ?? null);
        tx.onerror = () => resolve(null);
        tx.onabort = () => resolve(null);
      });
    } catch {
      return null;
    } finally {
      handle.close();
    }
  }

  return {
    /** Keeps `item` for its owner. False when this device would not keep it. */
    async put(owner: KeeperOwner, item: T): Promise<boolean> {
      return (await run("readwrite", (s) => s.put({ ...item, owner: tagOf(owner) }))) !== null;
    },
    /** Everything kept for this owner, and nothing of anyone else's. */
    async all(owner: KeeperOwner): Promise<T[]> {
      const rows = ((await run("readonly", (s) => s.getAll())) ?? []) as (T & { owner?: string })[];
      const tag = tagOf(owner);
      return rows.filter((r) => r.owner === tag).map(({ owner: _owner, ...r }) => r as unknown as T);
    },
    /** Stamps rows kept before the owner rule with their owner, when the caller
     *  can prove whose they are (a kept photo names its person in its door):
     *  without it they would be offered to no one, and that person's unsent
     *  work lost (#9823). A row that already has an owner is never touched. */
    async adopt(owner: KeeperOwner, isTheirs: (row: Record<string, unknown>) => boolean): Promise<number> {
      const rows = ((await run("readonly", (s) => s.getAll())) ?? []) as Record<string, unknown>[];
      const theirs = rows.filter((r) => r.owner === undefined && isTheirs(r));
      for (const r of theirs) await run("readwrite", (s) => s.put({ ...r, owner: tagOf(owner) }));
      return theirs.length;
    },
    /** It landed, or its person let it go. Another person's row is left alone. */
    async forget(owner: KeeperOwner, id: string): Promise<void> {
      const row = (await run("readonly", (s) => s.get(id))) as { owner?: string } | null;
      if (row && row.owner === tagOf(owner)) await run("readwrite", (s) => s.delete(id));
    },
  };
}
