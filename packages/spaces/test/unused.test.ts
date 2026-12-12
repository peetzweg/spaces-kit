// A space nobody uses deletes itself after 30 days; one that somebody put something in never does.
// Each kind of op is tried for whether it counts as use, and a space from before the rule gets its 30
// days from the first time it wakes after the deploy, not from when it was created.
import assert from "node:assert/strict";
import { test } from "node:test";
import { serve } from "../src/testing/harness.ts";
import { UNUSED_AFTER_MS } from "../src/protocol.ts";
import { EqualsSpace } from "./spaces.ts";
import { Sock, join, key, newAuth, newId, req, space } from "../src/testing/wire.ts";

const DAY = 24 * 60 * 60 * 1000;

const ns = serve(EqualsSpace);

// The clock, moved forward by the tests: the kit reads Date.now for every date it keeps.
const realNow = Date.now;
let shift = 0;
Date.now = () => realNow() + shift;
const later = (ms: number) => void (shift += ms);

const probe = (id: string, auth: { memberId: string; key: string }) => req("GET", `/api/spaces/${id}/ws`, undefined, auth);
const isGone = async (id: string, auth: { memberId: string; key: string }) => {
  const r = await probe(id, auth);
  return r.status === 404 && r.data.code === "deleted" && r.data.why === "unused";
};
/** Thirty days on, and the alarm goes off. */
async function monthLater(id: string) {
  later(UNUSED_AFTER_MS + 1000);
  return ns.fireAlarm(id);
}

test("a new space says when it will be deleted if nobody uses it, and sets its alarm for then", async () => {
  const id = newId();
  const owner = newAuth();
  const before = Date.now();
  const created = await req("PUT", `/api/spaces/${id}`, { title: "Trip", name: "Olivia", ...owner });
  assert.equal(created.status, 200);
  const expiresAt = created.data.expiresAt as number;
  assert.ok(expiresAt >= before + UNUSED_AFTER_MS && expiresAt <= Date.now() + UNUSED_AFTER_MS, "30 days from now");
  assert.equal(ns.alarmAt(id), expiresAt);
  // The repeat of a create (an answer that got lost) says the same.
  assert.equal((await req("PUT", `/api/spaces/${id}`, { title: "Trip", name: "Olivia", ...owner })).data.expiresAt, expiresAt);
  const o = (await Sock.open(id, key(owner)))!;
  assert.equal(o.msgs.find((m) => m.t === "welcome").expiresAt, expiresAt, "the welcome says it too");
  o.close();
});

test("setting a space up doesn't count as use: it's deleted after 30 days, storage and all", async () => {
  const { id, owner } = await space();
  const o = (await Sock.open(id, key(owner)))!;
  // Everything the creator can do on their own without adding anything: the kit's ops…
  assert.ok((await o.push("space.title", { title: "Lisbon" })).ok);
  assert.ok((await o.push("space.info", { info: { currency: "EUR" } })).ok);
  const ann = await o.push("member.add", { name: "Ann" });
  assert.ok(ann.ok);
  assert.ok((await o.push("member.name", { memberId: ann.id, name: "Anna" })).ok);
  assert.ok((await o.push("member.add", { name: "Ben" })).ok);
  assert.ok((await o.push("member.remove", { memberId: (await o.push("member.add", { name: "Cy" })).id })).ok);
  // …links of every kind, made and revoked…
  for (const kind of ["personal", "group", "view"]) assert.equal((await req("POST", `/api/spaces/${id}/invites`, { kind, role: kind === "view" ? "viewer" : "editor" }, owner)).status, 200);
  const claim = await req("POST", `/api/spaces/${id}/invites`, { kind: "personal", memberId: ann.id }, owner);
  assert.equal((await req("DELETE", `/api/spaces/${id}/invites/${claim.data.invite.id}`, undefined, owner)).status, 200);
  // …the owner's own second device, someone watching through a view link, and an op the app refuses.
  const device = await req("POST", `/api/spaces/${id}/invites`, { kind: "device" }, owner);
  const laptop = newAuth();
  assert.equal((await req("POST", `/api/spaces/${id}/join`, { token: device.data.token, ...laptop })).status, 200);
  const view = await req("POST", `/api/spaces/${id}/invites`, { kind: "view", role: "viewer" }, owner);
  const watcher = (await Sock.open(id, `view.${view.data.token}`))!;
  assert.equal((await o.push("wrong.kind", {})).ok, false);
  assert.equal(o.msgs.some((m) => m.t === "expiry"), false, "nothing said it's kept");

  // Early, the alarm only sets itself again.
  later(UNUSED_AFTER_MS / 2);
  assert.equal(await ns.fireAlarm(id), true);
  assert.equal((await probe(id, owner)).status, 426, "still there half way");
  assert.ok(ns.alarmAt(id)! > Date.now(), "and its alarm is set again");

  assert.equal(await monthLater(id), true);
  assert.ok(await isGone(id, owner), "deleted, and the space says why");
  assert.ok(await isGone(id, { memberId: owner.memberId, key: laptop.key }), "to the other device too");
  assert.equal(await o.wait(() => o.closed !== undefined).then(() => o.closed), 4004, "the open socket is told");
  assert.equal(await watcher.wait(() => watcher.closed !== undefined).then(() => watcher.closed), 4004);
  const tables = ns.db(id).prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[];
  assert.deepEqual(tables.map((t) => t.name), ["kit_deleted", "kit_deleted_keys"], "only the tombstone is left");
  assert.equal(ns.alarmAt(id), null);
  // Nobody can join it, preview a link of it or make a space under its id.
  assert.equal((await req("POST", `/api/spaces/${id}/preview`, { token: view.data.token })).status, 404);
  assert.equal((await req("PUT", `/api/spaces/${id}`, { title: "Mine now", name: "M", ...newAuth() })).status, 409);
});

for (const [what, use] of [
  ["an op of the app's own (an entry)", async (id: string, owner: { memberId: string; key: string }, o: Sock) => assert.ok((await o.push("note.add", { text: "milk" })).ok)],
  ["someone joining with a personal invite", async (id: string, owner: { memberId: string; key: string }) => void (await join(id, owner, "Eve"))],
  [
    "someone joining with a group link",
    async (id: string, owner: { memberId: string; key: string }) => {
      const link = await req("POST", `/api/spaces/${id}/invites`, { kind: "group", role: "editor" }, owner);
      assert.equal((await req("POST", `/api/spaces/${id}/join`, { token: link.data.token, name: "Gus", ...newAuth() })).status, 200);
    },
  ],
  [
    "someone joining as the name they were added under",
    async (id: string, owner: { memberId: string; key: string }, o: Sock) => {
      const ann = await o.push("member.add", { name: "Ann" });
      const link = await req("POST", `/api/spaces/${id}/invites`, { kind: "personal", role: "editor" }, owner);
      assert.equal((await req("POST", `/api/spaces/${id}/join`, { token: link.data.token, as: ann.id, ...newAuth() })).status, 200);
    },
  ],
  [
    "someone who joined and left again",
    async (id: string, owner: { memberId: string; key: string }) => {
      const eve = await join(id, owner, "Eve");
      assert.equal((await req("POST", `/api/spaces/${id}/leave`, undefined, eve)).status, 200);
    },
  ],
] as const) {
  test(`${what} counts as use: the space is kept, and everyone is told`, async () => {
    const { id, owner } = await space();
    const o = (await Sock.open(id, key(owner)))!;
    await use(id, owner, o);
    assert.ok(await o.wait((m) => m.t === "expiry" && m.expiresAt === null), "the expiry message says it's kept");
    assert.equal(ns.alarmAt(id), null, "the alarm is gone");
    assert.equal((await req("PUT", `/api/spaces/${id}`, { title: "Trip", name: "Olivia", ...owner })).data.expiresAt, undefined);
    const again = (await Sock.open(id, key(owner)))!;
    assert.equal(again.msgs.find((m) => m.t === "welcome").expiresAt, undefined, "and a new welcome has no date");
    // An alarm that was already on its way finds it used, and leaves it be.
    later(UNUSED_AFTER_MS + DAY);
    await ns.get(id).alarm();
    assert.equal((await probe(id, owner)).status, 426);
    o.close();
    again.close();
  });
}

test("a space from before the rule gets its 30 days from the first time it wakes after the deploy", async () => {
  // Made 90 days ago, never used, and stored the way a space was before 2026-12-01: no date, no alarm.
  const { id, owner } = await space();
  const db = ns.db(id);
  db.prepare("UPDATE kit_meta SET value = ? WHERE key = 'createdAt'").run(String(Date.now() - 90 * DAY));
  db.prepare("DELETE FROM kit_meta WHERE key IN ('expiresAt', 'used')").run();
  ns.clearAlarm(id);
  ns.restart(id);

  later(3 * DAY);
  const woke = Date.now();
  const o = (await Sock.open(id, key(owner)))!;
  const expiresAt = o.msgs.find((m) => m.t === "welcome").expiresAt as number;
  assert.ok(expiresAt >= woke + UNUSED_AFTER_MS, "a full 30 days from now, not from when it was made");
  assert.equal(ns.alarmAt(id), expiresAt);
  later(UNUSED_AFTER_MS - DAY);
  await ns.get(id).alarm();
  assert.equal((await probe(id, owner)).status, 426, "a day before, it's still there");
  later(2 * DAY);
  await ns.fireAlarm(id);
  assert.ok(await isGone(id, owner));
  o.close();
});

test("a space from before the rule that was used is kept, without an alarm", async () => {
  for (const use of ["joined", "entry"] as const) {
    const { id, owner } = await space();
    if (use === "joined") await join(id, owner, "Eve");
    else {
      const o = (await Sock.open(id, key(owner)))!;
      assert.ok((await o.push("note.add", { text: "milk" })).ok);
      o.close();
    }
    const db = ns.db(id);
    db.prepare("DELETE FROM kit_meta WHERE key IN ('expiresAt', 'used')").run();
    ns.clearAlarm(id);
    ns.restart(id);
    assert.equal((await probe(id, owner)).status, 426);
    assert.equal(ns.alarmAt(id), null, use);
    assert.ok((db.prepare("SELECT value FROM kit_meta WHERE key = 'used'").get() as { value: string } | undefined)?.value, use);
  }
});

test("its owner, and only its owner, can put a space deleted as unused back (a device with entries it couldn't send)", async () => {
  const { id, owner } = await space();
  const o = (await Sock.open(id, key(owner)))!;
  await o.push("member.add", { name: "Ann" });
  await monthLater(id);
  assert.ok(await isGone(id, owner));
  assert.equal((await req("PUT", `/api/spaces/${id}`, { title: "x", name: "M", ...newAuth() })).status, 409, "a stranger can't");
  assert.equal((await req("PUT", `/api/spaces/${id}`, { title: "x", name: "M", memberId: owner.memberId, key: newAuth().key })).status, 409, "nor the owner's id with another key");
  const back = await req("PUT", `/api/spaces/${id}`, { title: "Trip", name: "Olivia", ...owner });
  assert.equal(back.status, 200);
  assert.equal(back.data.created, true);
  assert.ok(back.data.expiresAt > Date.now(), "with 30 days of its own");
  const again = (await Sock.open(id, key(owner)))!;
  assert.equal(again.msgs.find((m) => m.t === "welcome").seq, 0, "an empty log: the device sends what it has");
  assert.ok((await again.push("note.add", { text: "the entry that was waiting" })).ok);
  again.close();

  // A space its owner deleted stays deleted, for its owner too.
  const other = await space();
  assert.equal((await req("DELETE", `/api/spaces/${other.id}`, undefined, other.owner)).status, 200);
  const probeDeleted = await probe(other.id, other.owner);
  assert.equal(probeDeleted.data.code, "deleted");
  assert.equal(probeDeleted.data.why, undefined, "deleted by its owner says no why");
  assert.equal((await req("PUT", `/api/spaces/${other.id}`, { title: "x", name: "O", ...other.owner })).status, 409);
});

test("the owner deleting an unused space takes its alarm with it", async () => {
  const { id, owner } = await space();
  assert.ok(ns.alarmAt(id));
  assert.equal((await req("DELETE", `/api/spaces/${id}`, undefined, owner)).status, 200);
  assert.equal(ns.alarmAt(id), null);
});
