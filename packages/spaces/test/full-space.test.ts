// What a space may store is its caps, for every kind of op and for people coming in (re-check of the
// security review, 2026-12-11). Until then the kit's own ops (a rename, the title, the info) skipped the
// log and size caps while counting toward them: a viewer filled the log with renames of themselves, 600
// in a burst and again after every hibernation, and then nobody could add an entry; an owner pushed
// settings past both caps; and joining and leaving in a loop wrote members and log lines without end.
import assert from "node:assert/strict";
import { test } from "node:test";
import { device, serve } from "../src/testing/harness.ts";
import { Sock, join, key, newAuth, req, space } from "../src/testing/wire.ts";
import { RANK, type Op } from "../src/protocol.ts";
import { FULL_RESERVE_BYTES, FULL_RESERVE_OPS, SELF_RENAMES_PER_DAY, SPACE_DEFAULTS, SpaceDO, type ApplyContext, type SpaceConfig } from "../src/server/index.ts";

/** The kit's defaults, except what a test sets for a while. */
const caps: Partial<SpaceConfig> = {};
class Space extends SpaceDO {
  protected override readonly config: SpaceConfig = new Proxy({ ...SPACE_DEFAULTS }, { get: (base, k) => (caps as Record<string | symbol, unknown>)[k] ?? (base as Record<string | symbol, unknown>)[k] }) as SpaceConfig;
  protected canApply(op: Op, ctx: ApplyContext) {
    return RANK[ctx.author.role] >= RANK.editor && op.kind.startsWith("note.");
  }
}
const ns = serve(Space);

type Auth = { memberId: string; key: string };
const withCaps = async <T>(c: Partial<SpaceConfig>, fn: () => Promise<T>) => {
  Object.assign(caps, c);
  try {
    return await fn();
  } finally {
    for (const k of Object.keys(c)) delete (caps as Record<string, unknown>)[k];
  }
};
const DAY = 24 * 60 * 60 * 1000;
const later = async <T>(ms: number, fn: () => Promise<T>) => {
  const now = Date.now;
  Date.now = () => now() + ms;
  try {
    return await fn();
  } finally {
    Date.now = now;
  }
};
const size = (id: string) => {
  const db = ns.db(id);
  return (db.prepare("PRAGMA page_count").get() as { page_count: number }).page_count * (db.prepare("PRAGMA page_size").get() as { page_size: number }).page_size;
};
const count = (id: string, table: string, where = "1") => (ns.db(id).prepare(`SELECT count(*) AS n FROM ${table} WHERE ${where}`).get() as { n: number }).n;
const invite = (id: string, by: Auth, body: Record<string, unknown> = {}) => req("POST", `/api/spaces/${id}/invites`, { kind: "personal", role: "editor", ...body }, by);
const status = async (id: string, token: string) => (await req("POST", `/api/spaces/${id}/preview`, { token })).data.preview?.status;
const opId = () => crypto.randomUUID();
type Pushed = { id: string; kind: string; body: unknown; at: number };
const ops = (n: number, kind: string, body: (i: number) => unknown): Pushed[] => Array.from({ length: n }, (_, i) => ({ id: opId(), kind, body: body(i), at: Date.now() }));

/** Push many ops on one socket, 100 a message, and wait until every one is answered. Returns how many were stored, and why the others weren't. */
async function pushAll(s: Sock, list: Pushed[]) {
  const ids = new Set(list.map((o) => o.id));
  for (let i = 0; i < list.length; i += 100) s.send({ t: "push", ops: list.slice(i, i + 100) });
  const answers = () => s.msgs.flatMap((m) => (m.t === "ack" || m.t === "busy" ? m.ids.map((id: string) => ({ id, t: m.t })) : m.t === "reject" ? [{ id: m.id, t: m.t, reason: m.reason as string }] : [])).filter((a) => ids.has(a.id));
  for (let waited = 0; answers().length < list.length && waited < 20000; waited += 20) await new Promise((r) => setTimeout(r, 20));
  const all = answers();
  return { stored: all.filter((a) => a.t === "ack").length, busy: all.filter((a) => a.t === "busy").length, reasons: [...new Set(all.flatMap((a) => (a.t === "reject" ? [a.reason] : [])))] };
}

/** An editor fills the log to its cap with entries of the app's. */
async function fill(id: string, editor: Sock) {
  const room = (caps.maxOps ?? SPACE_DEFAULTS.maxOps) - count(id, "kit_ops");
  assert.equal((await pushAll(editor, ops(room, "note.add", (i) => ({ text: `n${i}` })))).stored, room);
  assert.equal((await editor.push("note.add", { text: "one too many" })).reason, "this space is full");
}

test("what the reserve and the rename allowance are", () => {
  assert.deepEqual([FULL_RESERVE_OPS, FULL_RESERVE_BYTES, SELF_RENAMES_PER_DAY], [1000, 1024 * 1024, 20]);
});

test("a member renames themselves 20 times a day, and hibernating doesn't start the count over", async () => {
  const { id, owner } = await space();
  const viewer = await join(id, owner, "Mallory", "viewer");
  const eve = await join(id, owner, "Eve");
  const v = (await Sock.open(id, key(viewer)))!;
  const before = count(id, "kit_ops");
  const first = await pushAll(v, ops(25, "member.name", (i) => ({ name: `Mallory ${i}` })));
  assert.deepEqual(first, { stored: 20, busy: 0, reasons: ["you can change your name 20 times a day; try again tomorrow"] });
  assert.equal(count(id, "kit_ops") - before, 20, "a refused rename isn't in the log");
  assert.equal((ns.db(id).prepare("SELECT name FROM kit_members WHERE id = ?").get(viewer.memberId) as { name: string }).name, "Mallory 19");

  // The op rate lives in memory and starts fresh after an eviction. This count doesn't.
  ns.restart(id);
  const v2 = (await Sock.open(id, key(viewer)))!;
  assert.equal((await v2.push("member.name", { name: "once more" })).reason, "you can change your name 20 times a day; try again tomorrow");
  // Per member: someone else's is their own. And an admin naming someone they added isn't counted at all.
  const e = (await Sock.open(id, key(eve)))!;
  assert.ok((await e.push("member.name", { name: "Eve B" })).ok);
  const o = (await Sock.open(id, key(owner)))!;
  const anna = await o.push("member.add", { name: "Anna" });
  assert.equal((await pushAll(o, ops(30, "member.name", (i) => ({ memberId: anna.id, name: `Anna ${i}` })))).stored, 30);
  assert.equal((await pushAll(o, ops(21, "member.name", (i) => ({ name: `Olivia ${i}` })))).stored, 20, "the owner's own name is held like anyone's");

  // The next day (UTC) it works again, and yesterday's counts are gone.
  await later(DAY, async () => {
    const v3 = (await Sock.open(id, key(viewer)))!;
    assert.ok((await v3.push("member.name", { name: "Mallory tomorrow" })).ok);
    assert.equal(count(id, "kit_renames"), 1);
  });
});

test("a viewer can't fill the log everyone shares with renames: 600 pushed at a cap of 300, 20 stored, and the editor's entry still goes in", async () => {
  await withCaps({ maxOps: 300, maxBytes: 400_000 }, async () => {
    const { id, owner } = await space();
    const editor = await join(id, owner, "Eve");
    const viewer = await join(id, owner, "Mallory", "viewer");
    const e = (await Sock.open(id, key(editor)))!;
    const name = (i: number) => "\u{1F6B2}".repeat(39) + (i % 2);
    for (let round = 0; round < 3; round++) {
      ns.restart(id); // each round after an eviction: a fresh burst of the op rate
      const v = (await Sock.open(id, key(viewer)))!;
      const took = await pushAll(v, ops(600, "member.name", (i) => ({ name: name(i) })));
      assert.equal(took.stored, round ? 0 : 20);
      assert.equal(took.busy, 0, "answered for good, not asked to send them again");
      v.close();
    }
    assert.ok(count(id, "kit_ops") < 30);
    assert.ok(size(id) < 400_000);
    const e2 = (await Sock.open(id, key(editor)))!;
    assert.ok((await e2.push("note.add", { text: "after" })).ok);
    e.close();
  });
});

test("the kit's own ops are held to the log cap: in a full space only what looks after it goes through, and that on a reserve", async () => {
  await withCaps({ maxOps: 40, inviteRole: "editor" }, async () => {
    const { id, owner } = await space();
    const eve = await join(id, owner, "Eve");
    const viewer = await join(id, owner, "Mallory", "viewer");
    const o = (await Sock.open(id, key(owner)))!;
    const e = (await Sock.open(id, key(eve)))!;
    const v = (await Sock.open(id, key(viewer)))!;
    const anna = await o.push("member.add", { name: "Anna" });
    await fill(id, e);
    const full = count(id, "kit_ops");
    assert.equal(full, 40);

    // Not on the reserve: a new name on the list, anyone's own name, and anything from below admin.
    const reason = async (s: Sock, kind: string, body: unknown) => (await s.push(kind, body)).reason;
    assert.equal(await reason(o, "member.add", { name: "Ben" }), "this space is full");
    assert.equal(await reason(v, "member.name", { name: "Mallory again" }), "this space is full");
    assert.equal(await reason(o, "member.name", { name: "Olivia again" }), "this space is full");
    assert.equal(await reason(e, "member.name", { memberId: anna.id, name: "Anna by Eve" }), "this space is full", "an editor who may invite names a placeholder, but not on the reserve");
    assert.equal(count(id, "kit_ops"), full, "none of them is in the log");
    assert.equal(count(id, "kit_renames"), 0, "and a rename refused for room isn't taken off the day's allowance");
    // Who may not do it at all is told that, full or not.
    assert.equal(await reason(v, "space.title", { title: "Mine" }), "only admins can rename");

    // On the reserve: an admin's settings, roles, and the name of someone they added.
    assert.ok((await o.push("space.title", { title: "Trip (full)" })).ok);
    assert.ok((await o.push("space.info", { info: { closed: true } })).ok);
    assert.ok((await o.push("member.role", { memberId: eve.memberId, role: "admin" })).ok);
    assert.ok((await o.push("member.name", { memberId: anna.id, name: "Anna B" })).ok);
    assert.equal(count(id, "kit_ops"), full + 4);
    // The app's entries stay refused: the reserve isn't theirs.
    assert.equal(await reason(e, "note.add", { text: "no" }), "this space is full");
  });
});

test("the reserve is 1000 ops; past it settings are refused too, but removing someone, leaving and handing over never are", async () => {
  await withCaps({ maxOps: 30, opsBurst: 5000 }, async () => {
    const { id, owner } = await space();
    const eve = await join(id, owner, "Eve");
    const dan = await join(id, owner, "Dan");
    const ada = await join(id, owner, "Ada", "admin");
    const o = (await Sock.open(id, key(owner)))!;
    await fill(id, (await Sock.open(id, key(eve)))!);
    const took = await pushAll(o, ops(FULL_RESERVE_OPS + 200, "space.title", (i) => ({ title: `Trip ${i}` })));
    assert.deepEqual(took, { stored: FULL_RESERVE_OPS, busy: 0, reasons: ["this space is full"] });
    assert.equal(count(id, "kit_ops"), 30 + FULL_RESERVE_OPS);
    assert.equal((await o.push("space.info", { info: { a: 1 } })).reason, "this space is full");
    assert.equal((await o.push("member.role", { memberId: eve.memberId, role: "viewer" })).reason, "this space is full");

    assert.ok((await o.push("member.remove", { memberId: eve.memberId })).ok, "removing someone");
    assert.equal((await req("POST", `/api/spaces/${id}/leave`, undefined, dan)).status, 200, "leaving");
    assert.ok((await o.push("space.owner", { memberId: ada.memberId })).ok, "handing over");
    const a = (await Sock.open(id, key(ada)))!;
    assert.equal(a.msgs.find((m) => m.t === "welcome").role, "owner");
    assert.ok((await a.push("member.remove", { memberId: owner.memberId })).ok, "and the new owner removing the old one");
  });
});

test("the kit's own ops are held to the size cap: settings past it stop at the reserve (was: 600 of 4 KB each past a cap of 300 KB)", async () => {
  await withCaps({ maxOps: 100_000, maxBytes: 300_000 }, async () => {
    const { id, owner } = await space();
    const bob = await join(id, owner, "Bob");
    const o = (await Sock.open(id, key(owner)))!;
    const info = (i: number) => ({ pad: "x".repeat(2000), i });
    let stored = 0;
    for (let round = 0; round < 4; round++) {
      ns.restart(id); // a fresh burst each round
      const s = (await Sock.open(id, key(owner)))!;
      const took = await pushAll(s, ops(600, "space.info", (i) => ({ info: info(i) })));
      stored += took.stored;
      s.close();
    }
    // Under the cap they're ops like any other; from the cap on, the reserve; then nothing.
    assert.ok(stored < 600, `stored ${stored}`);
    assert.ok(size(id) >= 300_000 + FULL_RESERVE_BYTES, `the reserve was there to use: ${size(id)}`);
    assert.ok(size(id) < 300_000 + FULL_RESERVE_BYTES + 16_384, `and no more than the reserve: ${size(id)}`);
    ns.restart(id);
    const again = (await Sock.open(id, key(owner)))!;
    assert.equal((await again.push("space.info", { info: info(0) })).reason, "this space is full");
    assert.equal((await again.push("space.title", { title: "x" })).reason, "this space is full");
    assert.ok((await again.push("member.remove", { memberId: bob.memberId })).ok);
    o.close();
  });
});

test("a full space takes no new member; another device, a claim and a name that was added before still come in", async () => {
  await withCaps({ maxOps: 30 }, async () => {
    const { id, owner } = await space();
    const eve = await join(id, owner, "Eve");
    const o = (await Sock.open(id, key(owner)))!;
    const anna = await o.push("member.add", { name: "Anna" });
    const personal = await invite(id, owner);
    const group = await invite(id, owner, { kind: "group" });
    await fill(id, (await Sock.open(id, key(eve)))!);
    const before = { members: count(id, "kit_members"), ops: count(id, "kit_ops"), keys: count(id, "kit_keys") };

    for (const made of [personal, group]) {
      const j = await req("POST", `/api/spaces/${id}/join`, { token: made.data.token, name: "Nora", ...newAuth() });
      assert.deepEqual([j.status, j.data.error, j.data.code], [403, "this space is full", undefined]);
      assert.equal(await status(id, made.data.token), "ok", "the link isn't used up");
    }
    assert.deepEqual({ members: count(id, "kit_members"), ops: count(id, "kit_ops"), keys: count(id, "kit_keys") }, before, "a refused join stores nothing");

    // Another device of someone who's in.
    const pass = await req("POST", `/api/spaces/${id}/invites`, { kind: "device" }, eve);
    assert.equal((await req("POST", `/api/spaces/${id}/join`, { token: pass.data.token, ...newAuth() })).status, 200);
    // A lost phone: a claim link for someone who had joined.
    const claim = await invite(id, owner, { memberId: eve.memberId });
    assert.equal(claim.status, 200);
    assert.equal((await req("POST", `/api/spaces/${id}/join`, { token: claim.data.token, ...newAuth() })).data.memberId, eve.memberId);
    // Someone who was on the list by name: through the ordinary invite made before, as that name.
    const asAnna = await req("POST", `/api/spaces/${id}/join`, { token: group.data.token, as: anna.id, ...newAuth() });
    assert.deepEqual([asAnna.status, asAnna.data.memberId], [200, anna.id]);
    assert.equal(count(id, "kit_members"), before.members, "nobody new on the list");
  });
});

test("joining and leaving in a loop stops at the log cap (was: 832 log lines past a cap of 50, and 416 past members sent in every welcome)", async () => {
  await withCaps({ maxOps: 50, maxBytes: 420_000 }, async () => {
    const { id, owner } = await space();
    const group = await invite(id, owner, { kind: "group" });
    let cycles = 0;
    let stopped: { status: number; data: { error?: string } } | undefined;
    for (let i = 0; i < 200 && !stopped; i++) {
      const made = await invite(id, owner);
      assert.equal(made.status, 200, JSON.stringify(made.data));
      const who = newAuth();
      const j = await req("POST", `/api/spaces/${id}/join`, { token: made.data.token, name: "\u{1F6B2}".repeat(40), ...who });
      if (j.status !== 200) stopped = j;
      else {
        assert.equal((await req("POST", `/api/spaces/${id}/leave`, undefined, who)).status, 200);
        cycles++;
      }
    }
    assert.deepEqual([stopped?.status, stopped?.data.error], [403, "this space is full"]);
    assert.equal(cycles, 25, "two log lines a cycle, up to the cap");
    assert.equal(count(id, "kit_ops"), 50);
    // The link made before lets nobody new in either.
    assert.equal((await req("POST", `/api/spaces/${id}/join`, { token: group.data.token, name: "late", ...newAuth() })).status, 403);
    assert.equal(count(id, "kit_members"), 26);
  });
});

test("at the size cap too: an invite made before lets nobody new in", async () => {
  const { id, owner } = await space();
  const made = await invite(id, owner);
  await withCaps({ maxBytes: 1 }, async () => {
    const j = await req("POST", `/api/spaces/${id}/join`, { token: made.data.token, name: "Nora", ...newAuth() });
    assert.deepEqual([j.status, j.data.error], [403, "this space is full"]);
  });
  assert.equal((await req("POST", `/api/spaces/${id}/join`, { token: made.data.token, name: "Nora", ...newAuth() })).status, 200);
});

test("a full space on the kit's client: a transfer link is still made, an invite is refused in the server's words", async () => {
  const owner = await device();
  const local = await owner.createLocalSpace("Trip");
  await owner.publishSpace(local.id, "Olivia");
  await withCaps({ maxBytes: 1 }, async () => {
    const transfer = await owner.createTransferLink({ spaceId: local.id });
    assert.equal(transfer.count, 1);
    const second = await device();
    assert.deepEqual(await second.acceptTransfer(transfer.url), { spaces: [local.id], added: 1, failed: 0, otherMember: [] });
    // What the starter's "Make invite link" and the todo app's share call: it rejects, with a sentence to show.
    for (const make of [() => owner.createInvite(local.id), () => owner.shareSpace(local.id, { name: "Olivia", role: "editor", kind: "personal" })]) {
      const e = await make().then(
        () => undefined,
        (e: unknown) => e as { status?: number; message: string },
      );
      assert.deepEqual([e?.status, e?.message], [403, "this space is full"]);
    }
  });
});

test("createTransferLink says what the server said when it refused, and 'couldn't reach' only when it didn't answer", async () => {
  const owner = await device();
  const local = await owner.createLocalSpace("Trip");
  await owner.publishSpace(local.id, "Olivia");
  await withCaps({ opsBurst: 1 }, async () => {
    ns.restart(local.id);
    assert.equal((await owner.createTransferLink({ spaceId: local.id })).count, 1);
    const e = await owner.createTransferLink({ spaceId: local.id }).then(
      () => undefined,
      (e: unknown) => e as { status?: number; message: string; retryAfter?: number },
    );
    assert.deepEqual([e?.status, e?.message, e?.retryAfter], [429, "too many requests; try again shortly", 1]);
    // The handoff for the installed app is made of the same link, and says the same.
    await assert.rejects(owner.postHandoff(owner.newHandoffSecret()), (e: { status?: number }) => e.status === 429);
  });
  const { setOffline } = await import("../src/testing/harness.ts");
  setOffline(true);
  try {
    await assert.rejects(owner.createTransferLink({ spaceId: local.id }), /couldn't reach the server/);
  } finally {
    setOffline(false);
  }
});
