// The space's rules, over plain HTTP and sockets, in a space configured for an app of equals.
// Each block started as a reproduction from the review of 2026-11-27.
import assert from "node:assert/strict";
import { test } from "node:test";
import { serve, sleep } from "../src/testing/harness.ts";
import { EqualsSpace } from "./spaces.ts";
import { Sock, join, key, newAuth, req, space } from "../src/testing/wire.ts";

const ns = serve(EqualsSpace);

test("a claim link made by an editor stops working once its member is promoted beyond them", async () => {
  const { id, owner } = await space();
  const eve = await join(id, owner, "Eve");
  const bob = await join(id, owner, "Bob");
  const claim = await req("POST", `/api/spaces/${id}/invites`, { kind: "personal", memberId: bob.memberId }, eve);
  assert.equal(claim.status, 200);
  const o = (await Sock.open(id, key(owner)))!;
  assert.ok((await o.push("space.owner", { memberId: bob.memberId })).ok);

  const preview = await req("POST", `/api/spaces/${id}/preview`, { token: claim.data.token });
  assert.notEqual(preview.data.preview?.status, "ok", "the preview doesn't offer it any more");
  const j = await req("POST", `/api/spaces/${id}/join`, { token: claim.data.token, ...newAuth() });
  assert.equal(j.status, 410, JSON.stringify(j));
  assert.equal((await req("GET", `/api/spaces/${id}/ws`, undefined, bob)).status, 426, "the real Bob is still in");
});

test("a claim link carries the member's role at the time it's used, not when it was made", async () => {
  const { id, owner } = await space();
  const eve = await join(id, owner, "Eve");
  const bob = await join(id, owner, "Bob");
  // The owner makes a link for Bob (an editor), then makes him an admin: the owner may give that.
  const claim = await req("POST", `/api/spaces/${id}/invites`, { kind: "personal", memberId: bob.memberId }, owner);
  const o = (await Sock.open(id, key(owner)))!;
  assert.ok((await o.push("member.role", { memberId: bob.memberId, role: "admin" })).ok);
  const j = await req("POST", `/api/spaces/${id}/join`, { token: claim.data.token, ...newAuth() });
  assert.equal(j.status, 200);
  assert.equal(j.data.role, "admin");
  // Eve's link for Bob, made while he was an editor, now asks for more than she may hand out.
  assert.ok((await o.push("member.role", { memberId: bob.memberId, role: "editor" })).ok);
  const byEve = await req("POST", `/api/spaces/${id}/invites`, { kind: "personal", memberId: bob.memberId }, eve);
  assert.ok((await o.push("member.role", { memberId: bob.memberId, role: "admin" })).ok);
  assert.equal((await req("POST", `/api/spaces/${id}/join`, { token: byEve.data.token, ...newAuth() })).status, 410);
});

test("an old owner can't take the space back with a link made before handing it over", async () => {
  const { id, owner } = await space();
  const bob = await join(id, owner, "Bob");
  const claim = await req("POST", `/api/spaces/${id}/invites`, { kind: "personal", memberId: bob.memberId }, owner);
  const o = (await Sock.open(id, key(owner)))!;
  assert.ok((await o.push("space.owner", { memberId: bob.memberId })).ok);
  const j = await req("POST", `/api/spaces/${id}/join`, { token: claim.data.token, ...newAuth() });
  assert.equal(j.status, 410);
  assert.equal((await req("DELETE", `/api/spaces/${id}`, undefined, bob)).status, 200, "Bob is still the owner");
});

test("links made by someone who's removed stop working, and their watchers are cut off", async () => {
  const { id, owner } = await space();
  const eve = await join(id, owner, "Eve");
  const view = await req("POST", `/api/spaces/${id}/invites`, { kind: "view", role: "viewer" }, eve);
  const personal = await req("POST", `/api/spaces/${id}/invites`, { kind: "personal", role: "editor" }, eve);
  const group = await req("POST", `/api/spaces/${id}/invites`, { kind: "group", role: "editor" }, eve);
  const watching = (await Sock.open(id, `view.${view.data.token}`))!;
  const o = (await Sock.open(id, key(owner)))!;
  assert.ok((await o.push("member.remove", { memberId: eve.memberId })).ok);

  assert.equal(await watching.wait(() => watching.closed !== undefined, 1000).then(() => watching.closed), 4003, "the open view socket is closed");
  assert.equal(await Sock.open(id, `view.${view.data.token}`), undefined, "and can't be opened again");
  for (const link of [personal, group]) {
    assert.equal((await req("POST", `/api/spaces/${id}/join`, { token: link.data.token, name: "Totally New", ...newAuth() })).status, 410);
    assert.equal((await req("POST", `/api/spaces/${id}/preview`, { token: link.data.token })).data.preview.status, "revoked");
  }
  const listed = await req("GET", `/api/spaces/${id}/invites`, undefined, owner);
  assert.deepEqual(listed.data.invites, []);
});

test("someone who leaves takes their links with them", async () => {
  const { id, owner } = await space();
  const eve = await join(id, owner, "Eve");
  const group = await req("POST", `/api/spaces/${id}/invites`, { kind: "group", role: "editor" }, eve);
  assert.equal((await req("POST", `/api/spaces/${id}/leave`, undefined, eve)).status, 200);
  assert.equal((await req("POST", `/api/spaces/${id}/join`, { token: group.data.token, name: "New", ...newAuth() })).status, 410);
});

test("links made before this check existed die with their maker too", async () => {
  // A space whose removed member's links were never revoked (removed under an older kit).
  const { id, owner } = await space();
  const eve = await join(id, owner, "Eve");
  const group = await req("POST", `/api/spaces/${id}/invites`, { kind: "group", role: "editor" }, eve);
  ns.db(id).exec(`UPDATE kit_members SET status = 'removed' WHERE id = '${eve.memberId}'`);
  assert.equal((await req("POST", `/api/spaces/${id}/join`, { token: group.data.token, name: "New", ...newAuth() })).status, 410);
});

test("whoever made a link can list and revoke it; others below admin can't touch it", async () => {
  const { id, owner } = await space();
  const bob = await join(id, owner, "Bob");
  const carl = await join(id, owner, "Carl");
  const bv = await req("POST", `/api/spaces/${id}/invites`, { kind: "view", role: "viewer" }, bob);
  await req("POST", `/api/spaces/${id}/invites`, { kind: "group", role: "editor" }, carl);
  const mine = await req("GET", `/api/spaces/${id}/invites`, undefined, bob);
  assert.equal(mine.status, 200);
  assert.deepEqual(
    mine.data.invites.map((i: { id: string }) => i.id),
    [bv.data.invite.id],
    "an editor sees the links they made",
  );
  assert.equal((await req("GET", `/api/spaces/${id}/invites`, undefined, owner)).data.invites.length, 2, "an admin sees every link");
  assert.equal((await req("DELETE", `/api/spaces/${id}/invites/${bv.data.invite.id}`, undefined, carl)).status, 403, "not someone else's");
  const watching = (await Sock.open(id, `view.${bv.data.token}`))!;
  assert.equal((await req("DELETE", `/api/spaces/${id}/invites/${bv.data.invite.id}`, undefined, bob)).status, 200);
  await watching.wait(() => watching.closed !== undefined);
  assert.equal(watching.closed, 4003);
});

test("a kit op stores only the fields the kit knows", async () => {
  const { id, owner } = await space();
  const o = (await Sock.open(id, key(owner)))!;
  const r = await o.push("member.name", { name: "Olivia", junk: "x".repeat(15000) });
  assert.ok(r.ok);
  const stored = o.ops().find((op) => op.id === r.id);
  assert.deepEqual(stored.body, { name: "Olivia" });
});

test("a message that isn't an object doesn't break the socket", async () => {
  const { id, owner } = await space();
  const o = (await Sock.open(id, key(owner)))!;
  o.send(null);
  o.send(42);
  assert.ok((await o.push("note.add", { text: "still here" })).ok);
});

test("the app checks its kit ops too", async () => {
  const { id, owner } = await space();
  const o = (await Sock.open(id, key(owner)))!;
  const bad = await o.push("space.info", { info: { colour: 12 } });
  assert.equal(bad.reason, "a colour is a word");
  assert.ok((await o.push("space.info", { info: { colour: "teal" } })).ok);
  // Refused means nothing was written.
  assert.deepEqual((await Sock.open(id, key(owner)))!.msgs.find((m) => m.t === "welcome").info, { colour: "teal" });
});

test("an op carries the seq its device had seen, for the app's check", async () => {
  const { id, owner } = await space();
  const o = (await Sock.open(id, key(owner)))!;
  assert.ok((await o.push("note.seen", { expect: 3 }, { seen: 3 })).ok);
  assert.ok((await o.push("note.seen", {}, {})).ok, "missing is missing");
  assert.equal((await o.push("note.seen", { expect: 1 }, { seen: "1" })).reason, "bad seen");
});

test("a view link that expires while open stops receiving", async () => {
  const { id, owner } = await space();
  const view = await req("POST", `/api/spaces/${id}/invites`, { kind: "view", role: "viewer" }, owner);
  const watching = (await Sock.open(id, `view.${view.data.token}`))!;
  ns.db(id).exec(`UPDATE kit_invites SET expires_at = 1 WHERE id = '${view.data.invite.id}'`);
  const o = (await Sock.open(id, key(owner)))!;
  const r = await o.push("note.add", { text: "secret" });
  await sleep(50);
  assert.ok(!watching.ops().some((op) => op.id === r.id), "nothing after expiry");
  assert.equal(watching.closed, 4003);
});

// ---- why a device is refused: only the space's own word is final ----

test("asking why a socket is refused: a removed member is told so, in a way the client can recognise", async () => {
  const { id, owner } = await space();
  const eve = await join(id, owner, "Eve");
  const o = (await Sock.open(id, key(owner)))!;
  assert.ok((await o.push("member.remove", { memberId: eve.memberId })).ok);
  const probe = await req("GET", `/api/spaces/${id}/ws`, undefined, eve);
  assert.equal(probe.status, 403);
  assert.equal(probe.data.code, "removed");
});

test("a device whose key was replaced by a claim is told it's out", async () => {
  const { id, owner } = await space();
  const bob = await join(id, owner, "Bob");
  const claim = await req("POST", `/api/spaces/${id}/invites`, { kind: "personal", memberId: bob.memberId }, owner);
  assert.equal((await req("POST", `/api/spaces/${id}/join`, { token: claim.data.token, ...newAuth() })).status, 200);
  const probe = await req("GET", `/api/spaces/${id}/ws`, undefined, bob);
  assert.equal(probe.status, 403);
  assert.equal(probe.data.code, "replaced");
});

test("a key the space has never seen gets no verdict, only a refusal", async () => {
  const { id, owner } = await space();
  const probe = await req("GET", `/api/spaces/${id}/ws`, undefined, { memberId: owner.memberId, key: newAuth().key });
  assert.equal(probe.status, 403);
  assert.equal(probe.data.code, undefined);
});

test("a deleted space says so, and its id can't be taken again", async () => {
  const { id, owner } = await space();
  assert.equal((await req("DELETE", `/api/spaces/${id}`, undefined, owner)).status, 200);
  const probe = await req("GET", `/api/spaces/${id}/ws`, undefined, owner);
  assert.equal(probe.status, 404);
  assert.equal(probe.data.code, "deleted");
  assert.equal((await req("PUT", `/api/spaces/${id}`, { title: "Mine now", name: "Mallory", ...newAuth() })).status, 409);
  // A space that never existed is only "not found": that's also what a deploy pointing at the wrong place looks like.
  const never = await req("GET", `/api/spaces/${"x".repeat(32)}/ws`, undefined, owner);
  assert.equal(never.status, 404);
  assert.equal(never.data.code, undefined);
});

test("joining with an ordinary invite when already in says so, and registers nothing", async () => {
  const { id, owner } = await space();
  const group = await req("POST", `/api/spaces/${id}/invites`, { kind: "group", role: "editor" }, owner);
  const dana = newAuth();
  const first = await req("POST", `/api/spaces/${id}/join`, { token: group.data.token, name: "Dana", ...dana });
  const again = await req("POST", `/api/spaces/${id}/join`, { token: group.data.token, name: "Dana", ...newAuth() }, { memberId: first.data.memberId, key: dana.key });
  assert.equal(again.status, 200);
  assert.equal(again.data.memberId, first.data.memberId);
  assert.equal(again.data.already, true);
});

test("a space made by an older kit gets the new tables when it wakes", async () => {
  const { id, owner } = await space();
  const eve = await join(id, owner, "Eve");
  // Shape it like schema 1: no table for keys that were taken back.
  ns.db(id).exec("DROP TABLE IF EXISTS kit_gone_keys");
  ns.db(id).exec("DROP TABLE IF EXISTS kit_renames");
  ns.db(id).exec("DROP TABLE IF EXISTS kit_push; DROP TABLE IF EXISTS kit_push_budget");
  ns.db(id).exec("UPDATE kit_meta SET value = '1' WHERE key = 'schema'");
  ns.restart(id);
  const o = (await Sock.open(id, key(owner)))!;
  assert.ok((await o.push("member.remove", { memberId: eve.memberId })).ok);
  assert.equal((await req("GET", `/api/spaces/${id}/ws`, undefined, eve)).data.code, "removed");
  // And the count of a member's own renames (schema 3).
  assert.ok((await o.push("member.name", { name: "Olivia B" })).ok);
  assert.equal((ns.db(id).prepare("SELECT n FROM kit_renames WHERE member_id = ?").get(owner.memberId) as { n: number }).n, 1);
  // And push subscriptions (schema 4).
  assert.ok(ns.db(id).prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'kit_push'").get());
  assert.ok(ns.db(id).prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'kit_push_budget'").get());
  assert.ok((ns.db(id).prepare("PRAGMA table_info(kit_push)").all() as { name: string }[]).some((c) => c.name === "refusals"), "kit_push counts refusals");
  assert.ok((ns.db(id).prepare("PRAGMA table_info(kit_push)").all() as { name: string }[]).some((c) => c.name === "first_refused_at"), "and when the refusals began (schema 5)");
  assert.equal((ns.db(id).prepare("SELECT value FROM kit_meta WHERE key = 'schema'").get() as { value: string }).value, "5");
});

test("a space from 1.2.0-beta.0 (schema 4) gets when its subscriptions' refusals began, and keeps its subscriptions", async () => {
  const { id, owner } = await space();
  const db = ns.db(id);
  db.prepare("INSERT INTO kit_push (key_hash, endpoint, endpoint_hash, p256dh, auth, vapid, created_at, refusals) VALUES ('k', 'https://fcm.googleapis.com/fcm/send/x', 'h', 'p', 'a', 'v', 1, 2)").run();
  db.exec("ALTER TABLE kit_push DROP COLUMN first_refused_at");
  db.exec("UPDATE kit_meta SET value = '4' WHERE key = 'schema'");
  ns.restart(id);
  assert.ok((await Sock.open(id, key(owner)))!, "the space opens");
  assert.equal((db.prepare("SELECT value FROM kit_meta WHERE key = 'schema'").get() as { value: string }).value, "5");
  assert.deepEqual({ ...(db.prepare("SELECT refusals, first_refused_at FROM kit_push").get() as object) }, { refusals: 2, first_refused_at: null });
});
