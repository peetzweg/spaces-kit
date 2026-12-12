// A link can't turn the device that opens it into its sender (security review 2026-12-10, finding 1).
// Until then any member, a viewer too, could make a device link, send it to another member, and that
// member's device registered its new key under the sender and dropped the key it had: an owner's too.
// With the kit's defaults (only admins invite), so the sender here is the lowest role there is.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BASE, device, serve, setIntercept } from "../src/testing/harness.ts";
import { PlainSpace } from "./spaces.ts";
import { Sock, join, key, newAuth, req, space } from "../src/testing/wire.ts";

/**
 * The kit's defaults. While `old.server` is set, `join` answers like a server from before 2026-12-11: it
 * doesn't look at who is asking, and knows no `switchMember`. Every join's body is noted in `old.seen`.
 */
const old = { server: false, seen: [] as { switchMember?: boolean }[] };
class Space extends PlainSpace {
  override async join(...[token, joiner, current]: Parameters<PlainSpace["join"]>) {
    old.seen.push(joiner);
    return old.server ? super.join(token, { ...joiner, switchMember: undefined }) : super.join(token, joiner, current);
  }
}
const asOldServer = async <T>(fn: () => Promise<T>) => {
  old.server = true;
  old.seen = [];
  try {
    return await fn();
  } finally {
    old.server = false;
  }
};

const ns = serve(Space);

const keysOf = (id: string, memberId: string) => (ns.db(id).prepare("SELECT count(*) AS n FROM kit_keys WHERE member_id = ?").get(memberId) as { n: number }).n;
const status = async (id: string, token: string) => (await req("POST", `/api/spaces/${id}/preview`, { token })).data.preview?.status;

/** The owner, on the kit's own client, with a shared space; and a viewer who joined it. */
async function setup() {
  const owner = await device();
  const local = await owner.createLocalSpace("Trip");
  await owner.publishSpace(local.id, "Olivia");
  const before = (await owner.store.space(local.id))!;
  assert.equal(before.role, "owner");
  const ownerAuth = { memberId: before.me!, key: before.key! };
  const viewer = await join(local.id, ownerAuth, "Mallory", "viewer");
  return { owner, id: local.id, before, ownerAuth, viewer };
}

test("a viewer's transfer link, opened by the owner, is refused: the link stays unused and the owner's key stays on the device", async () => {
  const { owner, id, before, ownerAuth, viewer } = await setup();
  // The viewer makes a device link for themselves (any member may) and wraps it as a transfer link.
  const pass = await req("POST", `/api/spaces/${id}/invites`, { kind: "device" }, viewer);
  assert.equal(pass.status, 200, JSON.stringify(pass));

  const result = await owner.acceptTransfer(`${BASE}/transfer#${id}.${pass.data.token}`);
  assert.deepEqual(result, { spaces: [], added: 0, failed: 1, otherMember: [id] });

  const after = (await owner.store.space(id))!;
  assert.deepEqual([after.me, after.key, after.role], [before.me, before.key, "owner"], "the device is who it was, with the key it had");
  assert.equal(keysOf(id, viewer.memberId), 1, "no key was registered under the viewer");
  assert.equal(await status(id, pass.data.token), "ok", "and the link wasn't used");
  // The device can still do what only its owner can.
  assert.equal((await owner.api.invite(id, "editor")).invite.role, "editor");
  assert.equal((await req("GET", `/api/spaces/${id}/ws`, undefined, ownerAuth)).status, 426);
  // The link is still what it was made for: the viewer's own other device.
  const mine = await req("POST", `/api/spaces/${id}/join`, { token: pass.data.token, ...newAuth() });
  assert.deepEqual([mine.status, mine.data.memberId, mine.data.role], [200, viewer.memberId, "viewer"]);
  await owner.api.destroy(id);
});

test("the same link as /join/…: joinSpace and a join screen's accept refuse it, with an error an app can show", async () => {
  const { owner, id, before, viewer } = await setup();
  const pass = await req("POST", `/api/spaces/${id}/invites`, { kind: "device" }, viewer);
  const link = `${BASE}/join/${id}#${pass.data.token}`;
  // What a join screen is shown: this device is in already, and the link is for another member.
  const seen = (await owner.inspectLink(link)).preview!;
  assert.deepEqual([seen.member?.id, seen.invite?.memberId, seen.invite?.kind], [before.me, viewer.memberId, "device"]);

  for (const attempt of [() => owner.joinSpace(link, "Olivia"), () => owner.acceptLink(link, "Olivia"), () => owner.joinSpace(link, "Olivia", { switchMember: true })]) {
    const e = await attempt().then(
      () => undefined,
      (e: unknown) => e,
    );
    assert.ok(owner.isOtherMember(e), String(e));
    assert.deepEqual([e.status, e.code, e.spaceId, e.member], [409, "other-member", id, { id: before.me, name: "Olivia" }]);
    assert.match(e.message, /another member of this space.*already in it as Olivia/);
  }
  assert.equal((await owner.store.space(id))!.key, before.key);
  assert.equal(await status(id, pass.data.token), "ok", "a device link is never a way to become someone else, asked for or not");
});

test("the space itself refuses: a request that proves it's one member gets no key under another", async () => {
  const { id, ownerAuth, viewer } = await setup();
  const pass = await req("POST", `/api/spaces/${id}/invites`, { kind: "device" }, viewer);
  for (const extra of [{}, { switchMember: true }]) {
    const j = await req("POST", `/api/spaces/${id}/join`, { token: pass.data.token, ...newAuth(), ...extra }, ownerAuth);
    assert.deepEqual([j.status, j.data.code], [409, "other-member"], JSON.stringify(j));
    assert.equal(j.data.memberId, undefined);
  }
  assert.equal(keysOf(id, viewer.memberId), 1);
  // Without proof of being anyone (a device that isn't in), the link works as before…
  assert.equal((await req("POST", `/api/spaces/${id}/join`, { token: pass.data.token, ...newAuth() })).status, 200);
  // …and so does a member's own link on a device of theirs that's already in.
  const own = await req("POST", `/api/spaces/${id}/invites`, { kind: "device" }, ownerAuth);
  const again = await req("POST", `/api/spaces/${id}/join`, { token: own.data.token, ...newAuth() }, ownerAuth);
  assert.deepEqual([again.status, again.data.memberId], [200, ownerAuth.memberId]);
});

test("a claim link opened by someone who's in already needs their word: switchMember, and only as true", async () => {
  const { id, owner } = await space();
  const o = (await Sock.open(id, key(owner)))!;
  const anna = await o.push("member.add", { name: "Anna" });
  const bob = await join(id, owner, "Bob");
  const claim = await req("POST", `/api/spaces/${id}/invites`, { kind: "personal", memberId: anna.id }, owner);

  for (const extra of [{}, { switchMember: "true" }, { switchMember: 1 }, { switchMember: ["true"] }]) {
    const j = await req("POST", `/api/spaces/${id}/join`, { token: claim.data.token, ...newAuth(), ...extra }, bob);
    assert.deepEqual([j.status, j.data.code], [409, "other-member"], JSON.stringify(extra));
    assert.match(j.data.error, /already in it as Bob/);
  }
  assert.equal(await status(id, claim.data.token), "ok", "refusing used nothing");
  assert.equal(keysOf(id, anna.id), 0);

  const taken = newAuth();
  const j = await req("POST", `/api/spaces/${id}/join`, { token: claim.data.token, ...taken, switchMember: true }, bob);
  assert.deepEqual([j.status, j.data.memberId], [200, anna.id]);
  assert.equal((await req("GET", `/api/spaces/${id}/ws`, undefined, { memberId: anna.id, key: taken.key })).status, 426, "the new key is Anna's");
  assert.equal((await req("GET", `/api/spaces/${id}/ws`, undefined, bob)).status, 426, "Bob is still a member, for whoever holds his key");
  // In the log, as any claim is: never silent.
  const record = await o.wait((m) => m.t === "ops" && m.ops.some((op: { author: string }) => op.author === anna.id));
  assert.deepEqual([record.ops[0].kind, record.ops[0].body], ["member.join", { by: owner.memberId, was: "placeholder" }]);
});

test("a claim link on the kit's client: refused as it is, taken with switchMember, and then this device is that member", async () => {
  const { id, owner } = await space();
  const o = (await Sock.open(id, key(owner)))!;
  const anna = await o.push("member.add", { name: "Anna" });
  const group = await req("POST", `/api/spaces/${id}/invites`, { kind: "group", role: "editor" }, owner);
  const phone = await device();
  await phone.joinSpace(`${BASE}/join/${id}#${group.data.token}`, "Anna B");
  const before = (await phone.store.space(id))!;
  const claim = await req("POST", `/api/spaces/${id}/invites`, { kind: "personal", memberId: anna.id }, owner);
  const link = `${BASE}/join/${id}#${claim.data.token}`;

  const e = await phone.joinSpace(link).then(
    () => undefined,
    (e: unknown) => e,
  );
  assert.ok(phone.isOtherMember(e));
  assert.equal(e.member.id, before.me);
  assert.deepEqual([(await phone.store.space(id))!.me, (await phone.store.space(id))!.key], [before.me, before.key]);

  await phone.joinSpace(link, undefined, { switchMember: true });
  const after = (await phone.store.space(id))!;
  assert.equal(after.me, anna.id);
  assert.notEqual(after.key, before.key);
  assert.equal((await req("GET", `/api/spaces/${id}/ws`, undefined, { memberId: after.me!, key: after.key! })).status, 426);
});

test("acceptTransfer never swaps: not for a claim link's token either, and the rest of the link still arrives", async () => {
  const { owner, id, before, ownerAuth } = await setup();
  // A second space the device isn't in yet, and a claim link for a placeholder in the first, both as passes.
  const other = await space();
  const pass = await req("POST", `/api/spaces/${other.id}/invites`, { kind: "device" }, other.owner);
  const o = (await Sock.open(id, key(ownerAuth)))!;
  const anna = await o.push("member.add", { name: "Anna" });
  const claim = await req("POST", `/api/spaces/${id}/invites`, { kind: "personal", memberId: anna.id }, ownerAuth);

  const result = await owner.acceptTransfer(`${BASE}/transfer#${id}.${claim.data.token},${other.id}.${pass.data.token}`);
  assert.deepEqual(result, { spaces: [other.id], added: 1, failed: 1, otherMember: [id] });
  assert.equal((await owner.store.space(id))!.key, before.key);
  assert.equal((await owner.store.space(other.id))!.me, other.owner.memberId);
  assert.equal(await status(id, claim.data.token), "ok");
});

test("a device's own transfer link, on a device that's in already, changes nothing: same member, same key, and the link isn't used", async () => {
  const { owner, id, before } = await setup();
  const { url } = await owner.createTransferLink({ spaceId: id });
  assert.deepEqual(await owner.acceptTransfer(url), { spaces: [id], added: 1, failed: 0, otherMember: [] });
  const after = (await owner.store.space(id))!;
  assert.deepEqual([after.me, after.key], [before.me, before.key], "was: a new key each time, the one before left registered");
  assert.equal(keysOf(id, before.me!), 1);
  assert.equal(await status(id, url.split(".").pop()!), "ok");
  assert.equal((await owner.api.invites(id)).invites.length, 0, "and its key works");
  // On the wire: `already`, as for an ordinary invite opened again.
  const again = await req("POST", `/api/spaces/${id}/join`, { token: url.split(".").pop()!, ...newAuth() }, { memberId: before.me!, key: before.key! });
  assert.deepEqual([again.status, again.data.memberId, again.data.already], [200, before.me, true]);
});

test("a device redeeming its own transfer links over and over doesn't sign out the member's other device (was: after 10, the oldest key went)", async () => {
  const { owner, id, ownerAuth } = await setup();
  const laptop = await device();
  await laptop.acceptTransfer((await owner.createTransferLink({ spaceId: id })).url);
  const row = (await laptop.store.space(id))!;
  for (let i = 0; i < 12; i++) await laptop.acceptTransfer((await laptop.createTransferLink({ spaceId: id })).url);
  assert.equal((await req("GET", `/api/spaces/${id}/ws`, undefined, ownerAuth)).status, 426, "the first device is still in");
  assert.equal((await laptop.store.space(id))!.key, row.key);
  assert.equal(keysOf(id, ownerAuth.memberId), 2);
});

test("the owner can't switch to another member: the space refuses, and nothing is registered", async () => {
  const { owner, id, before, ownerAuth } = await setup();
  const o = (await Sock.open(id, key(ownerAuth)))!;
  const anna = await o.push("member.add", { name: "Olivia", role: "viewer" });
  const admin = await join(id, ownerAuth, "Ada", "admin");
  // An admin makes a claim link (for a viewer named like the owner) and sends it to the owner.
  const claim = await req("POST", `/api/spaces/${id}/invites`, { kind: "personal", memberId: anna.id }, admin);
  const j = await req("POST", `/api/spaces/${id}/join`, { token: claim.data.token, ...newAuth(), switchMember: true }, ownerAuth);
  assert.deepEqual([j.status, j.data.error, j.data.code], [403, "you are this space's owner: hand the space over first, then switch", undefined]);
  assert.equal(keysOf(id, anna.id), 0);
  assert.equal(await status(id, claim.data.token), "ok", "the link still works for whoever it was meant for");
  assert.equal((await req("GET", `/api/spaces/${id}/ws`, undefined, ownerAuth)).status, 426);

  // On the kit's client: the same sentence, and the device keeps the owner's key.
  const link = `${BASE}/join/${id}#${claim.data.token}`;
  await assert.rejects(owner.joinSpace(link, undefined, { switchMember: true }), /hand the space over first/);
  const still = (await owner.store.space(id))!;
  assert.deepEqual([still.me, still.key, still.role], [before.me, before.key, "owner"]);
  assert.equal(JSON.stringify(await owner.store.spaces()).includes(before.key!), true);

  // A server from before the check would have taken the claim: the client doesn't send it one.
  await asOldServer(async () => {
    await assert.rejects(owner.joinSpace(link, undefined, { switchMember: true }), /hand the space over first/);
    assert.equal(old.seen.length, 0, "nothing was sent to join");
  });
  assert.equal(keysOf(id, anna.id), 0);

  // Handed over, the device is an admin's like any other, and may switch.
  assert.ok((await o.push("space.owner", { memberId: admin.memberId })).ok);
  await owner.joinSpace(link, undefined, { switchMember: true });
  assert.deepEqual([(await owner.store.space(id))!.me, (await owner.store.space(id))!.role], [anna.id, "viewer"]);
});

test("switchMember is never sent, and never acted on, for a device link: not against a server from before the check either", async () => {
  const { owner, id, before, viewer } = await setup();
  const pass = await req("POST", `/api/spaces/${id}/invites`, { kind: "device" }, viewer);
  // This server: refused as any link for another member.
  old.seen = [];
  await assert.rejects(owner.joinSpace({ spaceId: id, token: pass.data.token }, undefined, { switchMember: true }), (e) => owner.isOtherMember(e));
  assert.deepEqual(old.seen.map((j) => j.switchMember), [undefined]);
  // An old one registers the offered key under the viewer whatever is sent. The client must not go along.
  await asOldServer(async () => {
    const e = await owner.joinSpace({ spaceId: id, token: pass.data.token }, undefined, { switchMember: true }).then(
      () => undefined,
      (e: unknown) => e,
    );
    assert.ok(owner.isOtherMember(e), String(e));
    assert.deepEqual(old.seen.map((j) => j.switchMember), [undefined]);
  });
  assert.equal(keysOf(id, viewer.memberId), 2, "the old server took it");
  const after = (await owner.store.space(id))!;
  assert.deepEqual([after.me, after.key, after.role], [before.me, before.key, "owner"], "was: the device became the viewer");
  // A device that isn't in sends no flag either: there is nothing to switch from.
  const fresh = await device();
  old.seen = [];
  await fresh.joinSpace({ spaceId: id, token: (await req("POST", `/api/spaces/${id}/invites`, { kind: "device" }, viewer)).data.token }, undefined, { switchMember: true });
  assert.deepEqual(old.seen.map((j) => j.switchMember), [undefined]);
  assert.equal((await fresh.store.space(id))!.me, viewer.memberId);
});

test("against a server from before the check, the client still keeps the key it has", async () => {
  const { owner, id, before, viewer } = await setup();
  // What such a server answers: the offered key registered under the link's member.
  setIntercept((r) => (r.method === "POST" && r.url.endsWith(`/${id}/join`) ? Response.json({ ok: true, memberId: viewer.memberId, role: "viewer", title: "Trip" }) : undefined));
  try {
    const e = await owner.joinSpace({ spaceId: id, token: "a-token-the-old-server-took" }).then(
      () => undefined,
      (e: unknown) => e,
    );
    assert.ok(owner.isOtherMember(e), String(e));
    assert.deepEqual(e.member, { id: before.me, name: "Olivia" });
    assert.deepEqual(await owner.acceptTransfer([{ spaceId: id, token: "another" }]), { spaces: [], added: 0, failed: 1, otherMember: [id] });
  } finally {
    setIntercept(undefined);
  }
  const after = (await owner.store.space(id))!;
  assert.deepEqual([after.me, after.key, after.role], [before.me, before.key, "owner"]);
});

test("a device whose membership ended without its hearing of it can still come in as someone new", async () => {
  const { id, owner } = await space();
  const group = await req("POST", `/api/spaces/${id}/invites`, { kind: "group", role: "editor" }, owner);
  const phone = await device();
  await phone.joinSpace(`${BASE}/join/${id}#${group.data.token}`, "Bob");
  const before = (await phone.store.space(id))!;
  const o = (await Sock.open(id, key(owner)))!;
  assert.ok((await o.push("member.remove", { memberId: before.me })).ok);
  // The phone was never told (no socket open). The owner sends a new invite.
  const invite = await req("POST", `/api/spaces/${id}/invites`, { kind: "personal", role: "editor" }, owner);
  await phone.joinSpace(`${BASE}/join/${id}#${invite.data.token}`, "Bob again");
  const after = (await phone.store.space(id))!;
  assert.notEqual(after.me, before.me);
  assert.equal((await req("GET", `/api/spaces/${id}/ws`, undefined, { memberId: after.me!, key: after.key! })).status, 426);
});
