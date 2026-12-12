// Joining and claiming are written into the space's log by the space itself (review 2026-11-27, 11):
// `member.join` and `member.claim`, with who made the link, in the same transaction as the change.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BASE, device, serve, until } from "../src/testing/harness.ts";
import { EqualsSpace } from "./spaces.ts";
import { Sock, join, key, newAuth, req, space } from "../src/testing/wire.ts";

const ns = serve(EqualsSpace);

/** The space's own records, in log order, as a socket opened now gets them. */
async function records(id: string, as: { memberId: string; key: string }) {
  const s = (await Sock.open(id, key(as)))!;
  await s.wait((m) => m.t === "ops").catch(() => undefined);
  const ops = s.ops().filter((op) => op.kind === "member.join" || op.kind === "member.claim");
  s.close();
  return ops;
}

const rows = (id: string) => (ns.db(id).prepare("SELECT count(*) AS n FROM kit_ops").get() as { n: number }).n;

test("someone joining through an invite is in the log: as themselves, with who made the link", async () => {
  const { id, owner } = await space();
  const before = Date.now();
  const anna = await join(id, owner, "Anna");
  const [rec, ...more] = await records(id, owner);
  assert.equal(more.length, 0);
  assert.equal(rec.kind, "member.join");
  assert.equal(rec.author, anna.memberId);
  assert.deepEqual(rec.body, { by: owner.memberId }, "nothing but the kit's fields");
  assert.equal(rec.v, undefined);
  assert.equal(rec.seq, 1);
  assert.ok(rec.at >= before && rec.at <= Date.now(), "when the link was used, by the server's clock");
});

test("a group link names the editor who made it", async () => {
  const { id, owner } = await space();
  const eve = await join(id, owner, "Eve");
  const group = await req("POST", `/api/spaces/${id}/invites`, { kind: "group", role: "editor" }, eve);
  const dana = await req("POST", `/api/spaces/${id}/join`, { token: group.data.token, name: "Dana", ...newAuth() });
  const rec = (await records(id, owner)).at(-1);
  assert.equal(rec.author, dana.data.memberId);
  assert.deepEqual(rec.body, { by: eve.memberId });
});

test("taking over a name added before, with a claim link or from the list, says it was a placeholder", async () => {
  const { id, owner } = await space();
  const o = (await Sock.open(id, key(owner)))!;
  const anna = await o.push("member.add", { name: "Anna" });
  const ben = await o.push("member.add", { name: "Ben" });
  const eve = await join(id, owner, "Eve");
  // Anna gets her own link from Eve.
  const claim = await req("POST", `/api/spaces/${id}/invites`, { kind: "personal", memberId: anna.id }, eve);
  assert.equal((await req("POST", `/api/spaces/${id}/join`, { token: claim.data.token, ...newAuth() })).data.memberId, anna.id);
  // Ben comes in through the group link and says he's on the list already.
  const group = await req("POST", `/api/spaces/${id}/invites`, { kind: "group", role: "editor" }, owner);
  assert.equal((await req("POST", `/api/spaces/${id}/join`, { token: group.data.token, as: ben.id, ...newAuth() })).data.memberId, ben.id);

  const [, a, b] = await records(id, owner);
  assert.deepEqual([a.kind, a.author, a.body], ["member.join", anna.id, { by: eve.memberId, was: "placeholder" }]);
  assert.deepEqual([b.kind, b.author, b.body], ["member.join", ben.id, { by: owner.memberId, was: "placeholder" }]);
});

test("a new-phone link is never silent: the claim is in the log, and the old device hears it after", async () => {
  const { id, owner } = await space();
  const eve = await join(id, owner, "Eve");
  const bob = await join(id, owner, "Bob");
  const watching = (await Sock.open(id, key(owner)))!;
  const old = (await Sock.open(id, key(bob)))!;
  const link = await req("POST", `/api/spaces/${id}/invites`, { kind: "personal", memberId: bob.memberId }, eve);
  const before = rows(id);
  assert.equal((await req("POST", `/api/spaces/${id}/join`, { token: link.data.token, ...newAuth() })).data.memberId, bob.memberId);
  assert.equal(rows(id), before + 1, "one line, nothing else");

  // Everyone connected gets it live: the member list first, then the op.
  const msg = await watching.wait((m) => m.t === "ops" && m.ops.some((op: { kind: string }) => op.kind === "member.claim"));
  const claim = msg.ops[0];
  assert.deepEqual([claim.author, claim.body], [bob.memberId, { by: eve.memberId }]);
  assert.equal(msg.prev, claim.seq - 1);
  assert.ok(watching.msgs.findIndex((m) => m.t === "members") < watching.msgs.indexOf(msg));
  assert.equal(await until(() => old.closed), 4003);
  assert.equal((await req("GET", `/api/spaces/${id}/ws`, undefined, bob)).data.code, "replaced");
});

test("someone who left and comes back through a claim link is back, not new", async () => {
  const { id, owner } = await space();
  const anna = await join(id, owner, "Anna");
  assert.equal((await req("POST", `/api/spaces/${id}/leave`, undefined, anna)).status, 200);
  const link = await req("POST", `/api/spaces/${id}/invites`, { kind: "personal", memberId: anna.memberId }, owner);
  assert.equal((await req("POST", `/api/spaces/${id}/join`, { token: link.data.token, ...newAuth() })).status, 200);
  const rec = (await records(id, owner)).at(-1);
  assert.deepEqual([rec.kind, rec.author, rec.body], ["member.join", anna.memberId, { by: owner.memberId, was: "left" }]);
});

test("nothing is logged twice or for nothing: a retried join, opening an invite when in, your own device, a refused join", async () => {
  const { id, owner } = await space();
  const group = await req("POST", `/api/spaces/${id}/invites`, { kind: "group", role: "editor" }, owner);
  const dana = newAuth();
  await req("POST", `/api/spaces/${id}/join`, { token: group.data.token, name: "Dana", ...dana });
  const after = rows(id);
  // The answer got lost: the same request again.
  assert.equal((await req("POST", `/api/spaces/${id}/join`, { token: group.data.token, name: "Dana", ...dana })).status, 200);
  // Opened again on the device that's in.
  assert.equal((await req("POST", `/api/spaces/${id}/join`, { token: group.data.token, name: "Dana", ...newAuth() }, dana)).data.already, true);
  // Dana's own laptop.
  const mine = await req("POST", `/api/spaces/${id}/invites`, { kind: "device" }, dana);
  assert.equal((await req("POST", `/api/spaces/${id}/join`, { token: mine.data.token, ...newAuth() })).status, 200);
  // A link that's dead.
  await req("DELETE", `/api/spaces/${id}/invites/${group.data.invite.id}`, undefined, owner);
  assert.equal((await req("POST", `/api/spaces/${id}/join`, { token: group.data.token, name: "Late", ...newAuth() })).status, 410);
  assert.equal(rows(id), after);
});

test("a client can't write these itself", async () => {
  const { id, owner } = await space();
  const anna = await join(id, owner, "Anna");
  const o = (await Sock.open(id, key(owner)))!;
  assert.equal((await o.push("member.join", { by: anna.memberId })).reason, "only the space writes this");
  assert.equal((await o.push("member.claim", { by: anna.memberId })).reason, "only the space writes this");
});

test("a group from before keeps its history as it was, and new joins go after it", async () => {
  // Shaped like today's: joins that left no trace, an app op, a member added by name, and a restart (a deploy).
  const { id, owner } = await space();
  const eve = await join(id, owner, "Eve");
  ns.db(id).exec("DELETE FROM kit_ops");
  const o = (await Sock.open(id, key(owner)))!;
  await o.push("note.add", { text: "dinner" });
  await o.push("member.add", { name: "Anna" });
  ns.restart(id);
  const before = (await Sock.open(id, key(eve)))!.ops().map((op) => op.kind);
  assert.deepEqual(before, ["note.add", "member.add"], "nothing invented for joins that happened before");
  const carl = await join(id, eve, "Carl");
  const ops = (await Sock.open(id, key(owner)))!.ops();
  assert.deepEqual(ops.map((op) => op.kind), ["note.add", "member.add", "member.join"]);
  assert.deepEqual([ops[2].seq, ops[2].author, ops[2].body], [ops[1].seq + 1, carl.memberId, { by: eve.memberId }]);
});

test("a client whose reducer doesn't know them folds on as before, and a signed-out device knows why", async () => {
  const { id, owner } = await space();
  type Notes = { notes: string[] };
  const notes = { initial: { notes: [] } as Notes, apply: (s: Notes, op: { kind: string; body: unknown }) => (op.kind === "note.add" ? { notes: [...s.notes, (op.body as { text: string }).text] } : s) };
  const group = await req("POST", `/api/spaces/${id}/invites`, { kind: "group", role: "editor" }, owner);
  const phone = await device();
  await phone.joinSpace(`${BASE}/join/${id}#${group.data.token}`, "Bob");
  const c = phone.openSpace(id, notes);
  assert.ok(await c.whenSynced(3000));
  await c.dispatch("note.add", { text: "taxi" });
  assert.ok(await c.whenSynced(3000));
  assert.deepEqual(c.view.state.notes, ["taxi"]);
  const bob = c.view.space!.me!;

  // Bob's new phone, through a link the owner made.
  const link = await req("POST", `/api/spaces/${id}/invites`, { kind: "personal", memberId: bob }, owner);
  const newPhone = await device();
  await newPhone.joinSpace(`${BASE}/join/${id}#${link.data.token}`);
  const n = newPhone.openSpace(id, notes);
  assert.ok(await n.whenSynced(3000));
  assert.deepEqual(n.view.state.notes, ["taxi"], "the records change nothing in the fold");
  assert.deepEqual(
    (await newPhone.store.ops(id)).map((op) => op.kind),
    ["member.join", "note.add", "member.claim"],
    "but are kept, like any op",
  );

  assert.equal(await until(() => c.view.status === "denied"), true);
  assert.equal((await phone.store.space(id))!.denied, "replaced");
  c.close();
  await c.open();
  await until(() => c.view.space?.denied);
  assert.equal(c.view.space!.denied, "replaced", "and still knows on the next open");
});
