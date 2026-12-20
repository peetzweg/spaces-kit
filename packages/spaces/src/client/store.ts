import { openDB, type DBSchema, type IDBPDatabase } from "idb";
import type { Member, MemberAuth, Op, Role, SpaceInfo } from "../protocol.js";

/**
 * A space as this device knows it. Local-only until `shared` is set. The list of these is the list of
 * "my spaces": the server keeps none.
 */
export interface LocalSpace {
  id: string;
  title: string;
  /** App-defined, see `SpaceInfo`. */
  info?: SpaceInfo;
  /** Exists on the server; sync it. */
  shared: boolean;
  role?: Role;
  /** This device's member id in the space. Made on the device, so it's known before sharing. */
  me?: string;
  /** The secret that proves it. Never leaves the device except to the space itself. */
  key?: string;
  /** The display name chosen for this space, before the server has a member list to look it up in. */
  name?: string;
  /** The server's member list, tombstones and placeholders included. */
  members?: Member[];
  /** Watching through a view link: read-only, not a member. */
  viewToken?: string;
  /**
   * The space let this device go: `removed` (left, removed, or the view link stopped working),
   * `replaced` (signed out: someone opened a link for this member on another device), `deleted` (by its
   * owner), or `unused` (it deleted itself: nobody joined or added anything in its first 30 days).
   */
  denied?: "removed" | "replaced" | "deleted" | "unused";
  /**
   * While the space is on the server and nobody has used it yet: when the server will delete it for
   * that (ms). Gone once it's used. Never set for a space that lives only on this device.
   */
  expiresAt?: number;
  /**
   * The person wants push notifications from this space on this device (`enablePush`). Kept when the
   * browser's permission is revoked, so granting it again brings them back.
   */
  push?: boolean;
  /**
   * Which subscription this device last told the space about (a hash of the endpoint and the push key),
   * so `syncPush` puts it only to spaces that don't have it yet.
   */
  pushSent?: string;
  createdAt: number;
}

export interface StoredOp extends Op {
  spaceId: string;
  /** 1 while it still has to reach the server. */
  pending: 0 | 1;
  /** Order of writing on this device: a counter, not the clock, which can step backwards. */
  n?: number;
}

/** An op the server refused, kept so the app can say so after a reload (and offer to redo it). */
export interface RejectedOp {
  spaceId: string;
  id: string;
  kind: string;
  v?: number;
  body: unknown;
  reason: string;
  /** When the op was made. */
  at: number;
}

interface KitDB extends DBSchema {
  spaces: { key: string; value: LocalSpace };
  ops: { key: [string, string]; value: StoredOp; indexes: { bySpace: string } };
  rejected: { key: [string, string]; value: RejectedOp; indexes: { bySpace: string } };
  /** `n`: the write counter. `join:<spaceId>`: the id and key offered in a join that hasn't been answered yet. */
  meta: { key: string; value: unknown };
}

let opened: Promise<IDBPDatabase<KitDB>> | undefined;

/**
 * Opened on first use, so importing this file where there's no IndexedDB (a build, a test) is harmless.
 * The connection is let go whenever it can't be trusted, and opened again on the next call: when a
 * newer version of the app wants to upgrade the database (an old tab would otherwise block it for
 * good), when the browser drops it (iOS does, to a page in the background), and when opening failed.
 */
const db = () =>
  (opened ??= openDB<KitDB>("spaces-kit", 2, {
    upgrade(d, oldVersion) {
      // Version 1 was the pre-1.0 spike (cookie sessions, no member keys): nothing in it still works.
      if (oldVersion === 1) for (const name of [...d.objectStoreNames]) d.deleteObjectStore(name);
      d.createObjectStore("spaces", { keyPath: "id" });
      d.createObjectStore("ops", { keyPath: ["spaceId", "id"] }).createIndex("bySpace", "spaceId");
      d.createObjectStore("rejected", { keyPath: ["spaceId", "id"] }).createIndex("bySpace", "spaceId");
      d.createObjectStore("meta");
    },
    blocking(_current, _next, event) {
      (event.target as IDBDatabase).close();
      opened = undefined;
    },
    terminated() {
      opened = undefined;
    },
  }).catch((e: unknown) => {
    opened = undefined;
    throw e;
  }));

/**
 * Where a device keeps its spaces, ops and keys. IndexedDB in a browser (`indexedDbStorage`, the
 * default); a directory of files in Node (`fileStorage` from `spaces-kit/node`); or your own.
 * Pass it to `configure({ storage })` before anything else is called.
 */
export interface SpaceStorage {
  spaces(): Promise<LocalSpace[]>;
  space(id: string): Promise<LocalSpace | undefined>;
  putSpace(space: LocalSpace): Promise<void>;
  /** Merge `patch` into the stored space and return the result; undefined if there's no such space. */
  patchSpace(id: string, patch: Partial<LocalSpace>): Promise<LocalSpace | undefined>;
  /** The space and everything this device holds for it. */
  deleteSpace(id: string): Promise<void>;
  /** Every op of a space, confirmed and pending, in any order. */
  ops(spaceId: string): Promise<StoredOp[]>;
  /** Store a new local op with `n` set: a number higher than that of any op written here before. */
  addPending(op: StoredOp): Promise<StoredOp>;
  /** Insert or replace by `(spaceId, id)`. */
  putOps(ops: StoredOp[]): Promise<void>;
  rejected(spaceId: string): Promise<RejectedOp[]>;
  /** The server refused this op: it leaves the ops and is remembered with the reason. */
  reject(rejected: RejectedOp): Promise<void>;
  dismissRejected(spaceId: string, id: string): Promise<void>;
  /**
   * The id and key this device offers when joining `spaceId`: the stored one, or else `make()`, stored.
   * Kept until the join is answered: asking again with the same ones is how a lost answer is recovered
   * without using the invite twice.
   */
  joinOffer(spaceId: string, make: () => MemberAuth): Promise<MemberAuth>;
  clearJoinOffer(spaceId: string): Promise<void>;
  /** The display name used last on this device, "" if none. Synchronous: it prefills a form. */
  lastName(): string;
  setLastName(name: string): void;
}

export const indexedDbStorage: SpaceStorage = {
  async spaces() {
    return (await db()).getAll("spaces");
  },
  async space(id: string) {
    return (await db()).get("spaces", id);
  },
  async putSpace(space: LocalSpace) {
    await (await db()).put("spaces", space);
  },
  async patchSpace(id: string, patch: Partial<LocalSpace>) {
    const tx = (await db()).transaction("spaces", "readwrite");
    const cur = await tx.store.get(id);
    const next = cur && { ...cur, ...patch };
    if (next) await tx.store.put(next);
    await tx.done;
    return next;
  },
  async deleteSpace(id: string) {
    const tx = (await db()).transaction(["spaces", "ops", "rejected", "meta"], "readwrite");
    await tx.objectStore("spaces").delete(id);
    await tx.objectStore("meta").delete(`join:${id}`);
    for (const name of ["ops", "rejected"] as const)
      for (const key of await tx.objectStore(name).index("bySpace").getAllKeys(id)) await tx.objectStore(name).delete(key);
    await tx.done;
  },
  async ops(spaceId: string) {
    return (await db()).getAllFromIndex("ops", "bySpace", spaceId);
  },
  /** Numbered inside the transaction, so two tabs can't hand out the same number. */
  async addPending(op: StoredOp): Promise<StoredOp> {
    const tx = (await db()).transaction(["ops", "meta"], "readwrite");
    const n = (((await tx.objectStore("meta").get("n")) as number | undefined) ?? 0) + 1;
    const numbered = { ...op, n };
    await tx.objectStore("meta").put(n, "n");
    await tx.objectStore("ops").put(numbered);
    await tx.done;
    return numbered;
  },
  async putOps(ops: StoredOp[]) {
    if (!ops.length) return;
    const tx = (await db()).transaction("ops", "readwrite");
    await Promise.all(ops.map((op) => tx.store.put(op)));
    await tx.done;
  },
  async rejected(spaceId: string) {
    return (await db()).getAllFromIndex("rejected", "bySpace", spaceId);
  },
  async reject(rejected: RejectedOp) {
    const tx = (await db()).transaction(["ops", "rejected"], "readwrite");
    await tx.objectStore("ops").delete([rejected.spaceId, rejected.id]);
    await tx.objectStore("rejected").put(rejected);
    await tx.done;
  },
  async dismissRejected(spaceId: string, id: string) {
    await (await db()).delete("rejected", [spaceId, id]);
  },
  async joinOffer(spaceId: string, make: () => MemberAuth): Promise<MemberAuth> {
    const tx = (await db()).transaction("meta", "readwrite");
    const offer = ((await tx.store.get(`join:${spaceId}`)) as MemberAuth | undefined) ?? make();
    await tx.store.put(offer, `join:${spaceId}`);
    await tx.done;
    return offer;
  },
  async clearJoinOffer(spaceId: string) {
    await (await db()).delete("meta", `join:${spaceId}`);
  },
  // Where the browser blocks site data even reaching for localStorage throws: then there's no last name.
  lastName: () => {
    try {
      return globalThis.localStorage?.getItem("spaces.name") ?? "";
    } catch {
      return "";
    }
  },
  setLastName: (name) => {
    try {
      globalThis.localStorage?.setItem("spaces.name", name);
    } catch {
      // Remembered nowhere: the next form starts empty.
    }
  },
};
