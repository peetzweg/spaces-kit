// The unused rule is the app's to change: what counts as use, how long, or not at all.
import assert from "node:assert/strict";
import { test } from "node:test";
import { SPACE_DEFAULTS, SpaceDO, type SpaceConfig } from "../src/server/index.ts";
import { serve } from "../src/testing/harness.ts";
import type { Op } from "../src/protocol.ts";
import { Sock, key, newAuth, newId, req } from "../src/testing/wire.ts";

const DAY = 24 * 60 * 60 * 1000;

/** The next space made is set up with this (read when its object is made), and in all of them a `note.draft` is setup while renaming the space counts as use. */
let nextTtl: number | false = SPACE_DEFAULTS.deleteUnusedAfterMs;

class Rules extends SpaceDO {
  protected override readonly config: SpaceConfig = { ...SPACE_DEFAULTS, deleteUnusedAfterMs: nextTtl };
  protected canApply(op: Op) {
    return op.kind.startsWith("note.");
  }
  protected override countsAsUse(op: Op) {
    return op.kind === "space.title" || (op.kind.startsWith("note.") && op.kind !== "note.draft");
  }
}

const ns = serve(Rules);

async function make(title: string, ttl: number | false = SPACE_DEFAULTS.deleteUnusedAfterMs) {
  nextTtl = ttl;
  const id = newId();
  const owner = newAuth();
  const r = await req("PUT", `/api/spaces/${id}`, { title, name: "Olivia", ...owner });
  assert.equal(r.status, 200);
  return { id, owner, expiresAt: r.data.expiresAt as number | undefined };
}

test("an app sets how long, or turns the rule off", async () => {
  const week = await make("Week away", 7 * DAY);
  assert.ok(week.expiresAt! - Date.now() <= 7 * DAY && week.expiresAt! - Date.now() > 6.9 * DAY);
  const forever = await make("Forever list", false);
  assert.equal(forever.expiresAt, undefined);
  assert.equal(ns.alarmAt(forever.id), null);
});

test("an app decides which ops count as use", async () => {
  const { id, owner } = await make("Trip");
  const o = (await Sock.open(id, key(owner)))!;
  assert.ok((await o.push("note.draft", { text: "maybe" })).ok);
  assert.ok(ns.alarmAt(id), "a draft is setup here");
  assert.ok((await o.push("space.title", { title: "Lisbon" })).ok);
  assert.ok(await o.wait((m) => m.t === "expiry" && m.expiresAt === null), "renaming counts here");
  assert.equal(ns.alarmAt(id), null);
  o.close();
});
