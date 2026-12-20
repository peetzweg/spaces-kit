import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { LocalSpace, RejectedOp, SpaceStorage, StoredOp } from "./client/store.js";
import type { MemberAuth } from "./protocol.js";

/** A VAPID key pair for push notifications, from a script or `node -e` (`spaces-kit/server` needs the Workers runtime). */
export { generateVapidKeys } from "./server/webpush.js";

interface SpaceFile {
  space: LocalSpace;
  ops: Record<string, StoredOp>;
  rejected: Record<string, RejectedOp>;
}

interface DeviceFile {
  /** The write counter behind `StoredOp.n`. */
  n: number;
  lastName: string;
  spaces: string[];
  joinOffers: Record<string, MemberAuth>;
}

/**
 * Storage for Node: a directory with `device.json` and one `<spaceId>.json` per space, for a CLI or a
 * bot. The files hold this device's member keys, so they're created readable by the user only.
 *
 * Each change rewrites that space's file (to a temp file, then renamed over it): fine for the size of
 * log a person works with, not for a server with thousands of ops a minute. One process at a time:
 * nothing locks the directory.
 */
export function fileStorage(dir: string): SpaceStorage {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = (name: string) => join(dir, `${name}.json`);
  const read = <T>(name: string): T | undefined => {
    try {
      return JSON.parse(readFileSync(path(name), "utf8")) as T;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw e;
    }
  };
  const write = (name: string, data: unknown) => {
    writeFileSync(path(name) + ".tmp", JSON.stringify(data), { mode: 0o600 });
    renameSync(path(name) + ".tmp", path(name));
  };

  const device = read<DeviceFile>("device") ?? { n: 0, lastName: "", spaces: [], joinOffers: {} };
  const saveDevice = () => write("device", device);
  // Read once, then kept in memory: this process is the only writer.
  const files = new Map<string, SpaceFile | undefined>();
  const file = (id: string) => {
    if (!files.has(id)) files.set(id, device.spaces.includes(id) ? read<SpaceFile>(id) : undefined);
    return files.get(id);
  };
  /** Change a space's file, if the space exists, and save it. */
  const change = (id: string, fn: (f: SpaceFile) => void) => {
    const f = file(id);
    if (!f) return;
    fn(f);
    write(id, f);
  };

  return {
    spaces: async () => device.spaces.flatMap((id) => file(id)?.space ?? []),
    space: async (id) => file(id)?.space,
    async putSpace(space) {
      const f = file(space.id) ?? { space, ops: {}, rejected: {} };
      f.space = space;
      files.set(space.id, f);
      write(space.id, f);
      if (!device.spaces.includes(space.id)) {
        device.spaces.push(space.id);
        saveDevice();
      }
    },
    async patchSpace(id, patch) {
      change(id, (f) => (f.space = { ...f.space, ...patch }));
      return file(id)?.space;
    },
    async deleteSpace(id) {
      files.delete(id);
      device.spaces = device.spaces.filter((s) => s !== id);
      delete device.joinOffers[id];
      saveDevice();
      rmSync(path(id), { force: true });
    },
    ops: async (spaceId) => Object.values(file(spaceId)?.ops ?? {}),
    async addPending(op) {
      const numbered = { ...op, n: ++device.n };
      saveDevice();
      change(op.spaceId, (f) => (f.ops[op.id] = numbered));
      return numbered;
    },
    async putOps(ops) {
      for (const spaceId of new Set(ops.map((op) => op.spaceId)))
        change(spaceId, (f) => {
          for (const op of ops) if (op.spaceId === spaceId) f.ops[op.id] = op;
        });
    },
    rejected: async (spaceId) => Object.values(file(spaceId)?.rejected ?? {}),
    async reject(rejected) {
      change(rejected.spaceId, (f) => {
        delete f.ops[rejected.id];
        f.rejected[rejected.id] = rejected;
      });
    },
    async dismissRejected(spaceId, id) {
      change(spaceId, (f) => delete f.rejected[id]);
    },
    async joinOffer(spaceId, make) {
      const offer = (device.joinOffers[spaceId] ??= make());
      saveDevice();
      return offer;
    },
    async clearJoinOffer(spaceId) {
      delete device.joinOffers[spaceId];
      saveDevice();
    },
    lastName: () => device.lastName,
    setLastName(name) {
      device.lastName = name;
      saveDevice();
    },
  };
}
