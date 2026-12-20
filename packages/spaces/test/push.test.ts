// Push notifications, end to end in one process: the Worker's routes, the space's rules on who hears what,
// the subscription's lifecycle, and what a push service receives (decrypted, as the device would read it).
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { beforeEach, test } from "node:test";
import { isPresent, RANK, type Op } from "../src/protocol.ts";
import { SPACE_DEFAULTS, SpaceDO, generateVapidKeys, type ApplyContext, type Notice, type NotifyContext, type SpaceConfig, type StoredOp } from "../src/server/index.ts";
import { pushService, serve, settled } from "../src/testing/harness.ts";
import { pushDevice, type PushDevice } from "../src/testing/push.ts";
import { Sock, join, key, newAuth, req, space, type Auth } from "../src/testing/wire.ts";

/**
 * Notes, where every `note.add` tells everyone else ("tag" notes, carrying the op), and someone joining
 * tells everyone ("tag" members). A note's body can steer it: `to` (only these), `boom` (notify throws).
 */
class NotesSpace extends SpaceDO {
  protected override readonly config: SpaceConfig = { ...SPACE_DEFAULTS, inviteRole: "editor", claimRole: "editor", maxPushesPerBatch: 3, spacePushBurst: 12 };
  protected canApply(op: Op, ctx: ApplyContext) {
    return RANK[ctx.author.role] >= RANK.editor && op.kind.startsWith("note.");
  }
  protected override notify(ops: readonly StoredOp[], ctx: NotifyContext): Notice[] {
    const everyone = ctx.members().filter(isPresent).map((m) => m.id);
    const notes = ops.filter((o) => o.kind === "note.add");
    if (notes.some((o) => (o.body as { boom?: boolean }).boom)) throw new Error("boom");
    const out: Notice[] = [];
    if (notes.length) {
      const to = (notes[0]!.body as { to?: string[] }).to ?? everyone;
      out.push({ to, data: { notes: notes.length, space: ctx.space().title }, ops: notes.map((o) => o.id), tag: "notes" });
    }
    for (const j of ops.filter((o) => o.kind === "member.join")) out.push({ to: everyone, data: { joined: j.author }, tag: "members", urgency: "low" });
    return out;
  }
}

const vapid = { ...(await generateVapidKeys()), subject: "mailto:ops@example.com" };
const ns = serve(NotesSpace, { env: { SPACES_VAPID_PUBLIC_KEY: vapid.publicKey, SPACES_VAPID_PRIVATE_KEY: vapid.privateKey, SPACES_VAPID_SUBJECT: vapid.subject } });

beforeEach(() => pushService.reset());

const subscribe = (id: string, who: Auth, d: PushDevice, extra: Record<string, unknown> = {}) => req("PUT", `/api/spaces/${id}/push`, { ...d.subscription, vapid: vapid.publicKey, ...extra }, who);
const rows = (id: string) => ns.db(id).prepare("SELECT * FROM kit_push").all() as { key_hash: string; endpoint: string }[];
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const to = (d: PushDevice) => pushService.pushes.filter((p) => p.endpoint === d.subscription.endpoint);

/** A space with Olivia (owner), Bob and Carol, each with a device subscribed. */
async function group() {
  const { id, owner } = await space();
  const bob = await join(id, owner, "Bob");
  const carol = await join(id, owner, "Carol");
  const [od, bd, cd] = await Promise.all([pushDevice(), pushDevice("web.push.apple.com"), pushDevice("updates.push.services.mozilla.com")]);
  for (const [who, d] of [[owner, od], [bob, bd], [carol, cd]] as const) assert.equal((await subscribe(id, who, d)).status, 200);
  pushService.reset();
  return { id, owner, bob, carol, od, bd, cd };
}

test("the key devices subscribe with, from the Worker", async () => {
  const r = await req("GET", "/api/spaces/push");
  assert.equal(r.status, 200);
  assert.equal(r.data.publicKey, vapid.publicKey);
});

test("an op tells the others, once each, never its author; what the device reads is the notice and the op", async () => {
  const { id, owner, bob, od, bd, cd } = await group();
  const s = (await Sock.open(id, key(owner)))!;
  const added = await s.push("note.add", { text: "Taxi" });
  assert.ok(added.ok);
  await settled();
  assert.equal(to(od).length, 0, "not the author");
  assert.equal(to(bd).length, 1);
  assert.equal(to(cd).length, 1);
  const message = (await bd.read(to(bd)[0]!.body)).spacesKit;
  assert.equal(message.v, 1);
  assert.deepEqual(message.space, { id, title: "Trip" });
  assert.equal(message.to, bob.memberId);
  assert.deepEqual(message.author, { id: owner.memberId, name: "Olivia" });
  assert.equal(message.tag, "notes");
  assert.deepEqual(message.notices[0].data, { notes: 1, space: "Trip" });
  assert.equal(message.notices[0].ops[0].id, added.id);
  assert.deepEqual(message.notices[0].ops[0].body, { text: "Taxi" });
  const headers = to(bd)[0]!.headers;
  assert.match(headers.authorization!, new RegExp(`^vapid t=[\\w-]+\\.[\\w-]+\\.[\\w-]+, k=${vapid.publicKey}$`));
  assert.equal(headers["content-encoding"], "aes128gcm");
  assert.equal(headers.ttl, "86400");
  assert.equal(headers.urgency, undefined, "normal isn't said");
  assert.match(headers.topic!, /^[\w-]{32}$/);
  assert.notEqual(to(cd)[0]!.headers.topic, headers.topic, "another device, another topic for the same tag");
  assert.equal(to(bd)[0]!.body.length, 4000);
});

test("a batch of ops is one push per device, and someone without a subscription hears nothing", async () => {
  const { id, owner, bob, bd, cd } = await group();
  const dave = await join(id, owner, "Dave");
  await settled();
  pushService.reset();
  const s = (await Sock.open(id, key(bob)))!;
  const ops = [1, 2, 3].map((n) => ({ id: randomUUID(), kind: "note.add", body: { n }, at: Date.now() }));
  s.send({ t: "push", ops });
  await s.wait((m) => m.t === "ack" && m.ids.length === 3);
  await settled();
  assert.equal(to(bd).length, 0);
  assert.equal(to(cd).length, 1);
  const message = (await cd.read(to(cd)[0]!.body)).spacesKit;
  assert.equal(message.notices[0].data.notes, 3);
  assert.equal(message.notices[0].ops.length, 3);
  assert.equal(pushService.pushes.length, 2, "Olivia and Carol; Dave has no subscription");
  void dave;
});

test("someone joining is told to everyone, at low urgency, and not to the person who joined", async () => {
  const { id, owner, od, bd } = await group();
  await join(id, owner, "Dave");
  await settled();
  assert.equal(to(od).length, 1);
  assert.equal(to(bd).length, 1);
  assert.equal(to(od)[0]!.headers.urgency, "low");
  assert.equal((await od.read(to(od)[0]!.body)).spacesKit.tag, "members");
});

test("only who notify names hears, and a member listed twice gets it once", async () => {
  const { id, owner, bob, carol, bd, cd } = await group();
  const s = (await Sock.open(id, key(owner)))!;
  assert.ok((await s.push("note.add", { to: [bob.memberId, bob.memberId, owner.memberId] })).ok);
  await settled();
  assert.equal(to(bd).length, 1);
  assert.equal(to(cd).length, 0);
  void carol;
});

test("subscribing: a member's key only, the right push key, a real push service, real keys", async () => {
  const { id, owner } = await space();
  const d = await pushDevice();
  assert.equal((await req("PUT", `/api/spaces/${id}/push`, { ...d.subscription, vapid: vapid.publicKey })).status, 401, "no key");
  assert.equal((await subscribe(id, newAuth(), d)).status, 403, "a key the space doesn't know");
  const wrongKey = await subscribe(id, owner, d, { vapid: (await generateVapidKeys()).publicKey });
  assert.equal(wrongKey.status, 409);
  assert.equal(wrongKey.data.code, "push-key");
  assert.equal((await subscribe(id, owner, d, { endpoint: "https://example.com/push" })).status, 400);
  const offCurve = new Uint8Array(65);
  offCurve[0] = 4;
  assert.equal((await subscribe(id, owner, d, { keys: { ...d.subscription.keys, p256dh: Buffer.from(offCurve).toString("base64url") } })).status, 400);
  // A one-element array stringifies to its element: still not a string.
  assert.equal((await subscribe(id, owner, d, { keys: { ...d.subscription.keys, auth: [d.subscription.keys.auth] } })).status, 400, "auth as an array");
  assert.equal((await subscribe(id, owner, d, { keys: { ...d.subscription.keys, p256dh: [d.subscription.keys.p256dh] } })).status, 400, "p256dh as an array");
  assert.equal(rows(id).length, 0);
  assert.equal((await subscribe(id, owner, d)).status, 200);
  assert.equal((await subscribe(id, owner, d)).status, 200, "again: the same row");
  assert.equal(rows(id).length, 1);
  // Watching through a view link: no key, no subscription.
  const view = await req("POST", `/api/spaces/${id}/invites`, { role: "viewer", kind: "view" }, owner);
  assert.equal((await req("PUT", `/api/spaces/${id}/push`, { ...d.subscription, vapid: vapid.publicKey }, { view: view.data.token })).status, 401);
});

test("welcome says what the space has for this device, so the client puts only on a mismatch", async () => {
  const { id, owner } = await space();
  const d = await pushDevice();
  const before = (await Sock.open(id, key(owner)))!;
  assert.deepEqual(before.msgs.find((m) => m.t === "welcome").push, { endpoint: null, vapid: vapid.publicKey });
  await subscribe(id, owner, d);
  const after = (await Sock.open(id, key(owner)))!;
  assert.deepEqual(after.msgs.find((m) => m.t === "welcome").push, { endpoint: hash(d.subscription.endpoint).slice(0, 16), vapid: vapid.publicKey });
  const view = await req("POST", `/api/spaces/${id}/invites`, { role: "viewer", kind: "view" }, owner);
  const watcher = (await Sock.open(id, `view.${view.data.token}`))!;
  assert.equal(watcher.msgs.find((m) => m.t === "welcome").push, undefined, "nothing for a view link");
});

test("stopping: DELETE, and nothing more comes", async () => {
  const { id, owner, bob, bd } = await group();
  assert.equal((await req("DELETE", `/api/spaces/${id}/push`, undefined, bob)).status, 200);
  assert.equal((await req("DELETE", `/api/spaces/${id}/push`, undefined, bob)).status, 200, "again: fine");
  const s = (await Sock.open(id, key(owner)))!;
  assert.ok((await s.push("note.add", {})).ok);
  await settled();
  assert.equal(to(bd).length, 0);
});

test("leaving, being removed and being claimed on another device each end that device's pushes", async () => {
  const { id, owner, bob, carol } = await group();
  const dave = await join(id, owner, "Dave");
  const dd = await pushDevice();
  await subscribe(id, dave, dd);
  assert.equal(rows(id).length, 4);
  // Bob leaves.
  assert.equal((await req("POST", `/api/spaces/${id}/leave`, undefined, bob)).status, 200);
  assert.equal(rows(id).length, 3);
  // Its DELETE afterwards says why, like its PUT would.
  const late = await req("DELETE", `/api/spaces/${id}/push`, undefined, bob);
  assert.equal(late.status, 403);
  assert.ok(late.data.code, "a verdict code");
  // Carol is removed.
  const s = (await Sock.open(id, key(owner)))!;
  assert.ok((await s.push("member.remove", { memberId: carol.memberId })).ok);
  assert.equal(rows(id).length, 2);
  // Dave continues on a new phone: the old one is signed out, and its subscription goes with it.
  const claim = await req("POST", `/api/spaces/${id}/invites`, { kind: "personal", memberId: dave.memberId }, owner);
  const phone = newAuth();
  assert.equal((await req("POST", `/api/spaces/${id}/join`, { token: claim.data.token, ...phone })).status, 200);
  assert.equal(rows(id).length, 1, "only Olivia's");
  await settled();
  pushService.reset();
  assert.ok((await s.push("note.add", {})).ok);
  await settled();
  assert.equal(pushService.pushes.length, 0, "nobody left to tell");
});

test("one browser, one row: a device that becomes another member here keeps no subscription as the first", async () => {
  const { id, owner } = await space();
  const bob = await join(id, owner, "Bob");
  const carol = await join(id, owner, "Carol");
  const d = await pushDevice();
  await subscribe(id, bob, d);
  // The same browser, now with Carol's key (a switch, or a key registered while Bob's lived on).
  await subscribe(id, carol, d);
  const all = rows(id);
  assert.equal(all.length, 1);
  assert.equal(all[0]!.key_hash, hash(carol.key));
  const s = (await Sock.open(id, key(carol)))!;
  assert.ok((await s.push("note.add", {})).ok);
  await settled();
  assert.equal(to(d).length, 0, "Carol's own op: not even as Bob");
});

test("a push service saying gone (404, 410) deletes that subscription; anything else deletes nothing", async () => {
  const { id, owner, bd, cd, od } = await group();
  pushService.answer = (p) => (p.endpoint === bd.subscription.endpoint ? 410 : p.endpoint === cd.subscription.endpoint ? 403 : undefined);
  const s = (await Sock.open(id, key(owner)))!;
  assert.ok((await s.push("note.add", {})).ok);
  await settled();
  const left = rows(id).map((r) => r.endpoint);
  assert.ok(!left.includes(bd.subscription.endpoint), "410: gone");
  assert.ok(left.includes(cd.subscription.endpoint), "403 may be our own mistake: kept");
  assert.ok(left.includes(od.subscription.endpoint));
  pushService.answer = () => 400;
  assert.ok((await s.push("note.add", {})).ok);
  await settled();
  assert.equal(rows(id).length, 2, "400: kept");
});

test("a subscription the push service keeps refusing goes after five refusals in a row; one push it takes starts the count again", async () => {
  const { id, owner, bob, cd } = await group();
  // Another device on Carol's push service, which it takes: the refusals are about her subscription, not us.
  assert.equal((await subscribe(id, bob, await pushDevice("updates.push.services.mozilla.com"))).status, 200);
  let refuse = true;
  pushService.answer = (p) => (p.endpoint === cd.subscription.endpoint && refuse ? 403 : undefined);
  const s = (await Sock.open(id, key(owner)))!;
  const note = async () => {
    assert.ok((await s.push("note.add", {})).ok);
    await settled();
  };
  const refusals = () => (ns.db(id).prepare("SELECT refusals FROM kit_push WHERE endpoint = ?").get(cd.subscription.endpoint) as { refusals: number } | undefined)?.refusals;
  for (let i = 0; i < 4; i++) await note();
  assert.equal(refusals(), 4);
  refuse = false;
  await note();
  assert.equal(refusals(), 0, "taken: counted from zero again");
  refuse = true;
  for (let i = 0; i < 4; i++) await note();
  assert.equal(refusals(), 4, "still there after four");
  await note();
  assert.equal(refusals(), undefined, "the fifth in a row: deleted");
});

test("a push service refusing every push (a bad key after a deploy, say): nothing is counted, nobody is unsubscribed", async () => {
  const { id, owner } = await group();
  pushService.answer = () => 403;
  const s = (await Sock.open(id, key(owner)))!;
  for (let i = 0; i < 7; i++) assert.ok((await s.push("note.add", {})).ok);
  await settled();
  assert.equal(rows(id).length, 3);
  assert.deepEqual(ns.db(id).prepare("SELECT DISTINCT refusals FROM kit_push").all().map((r) => ({ ...r })), [{ refusals: 0 }]);
});

test("a notify that throws leaves the ops stored and sends nothing", async () => {
  const { id, owner } = await group();
  const s = (await Sock.open(id, key(owner)))!;
  const r = await s.push("note.add", { boom: true });
  assert.ok(r.ok);
  await settled();
  assert.equal(pushService.pushes.length, 0);
});

test("one author can't buzz everyone: past their budget, ops still sync and nobody is notified", async () => {
  const { id, owner, bd } = await group();
  const s = (await Sock.open(id, key(owner)))!;
  for (let i = 0; i < 14; i++) assert.ok((await s.push("note.add", { i })).ok);
  await settled();
  assert.equal(to(bd).length, 10, "pushBurst: 10");
  assert.equal(s.ops().filter((o: Op) => o.kind === "note.add").length, 14);
  // Hibernating doesn't hand the bucket back.
  s.close();
  ns.restart(id);
  const again = (await Sock.open(id, key(owner)))!;
  assert.ok((await again.push("note.add", { i: 14 })).ok);
  await settled();
  assert.equal(to(bd).length, 10, "still over budget after the space slept");
});

test("the space has a budget too: members who keep joining (each with a bucket of their own) stop buzzing once it's spent", async () => {
  const { id, owner, od } = await group();
  for (let i = 0; i < 16; i++) await join(id, owner, `Guest ${i}`);
  await settled();
  assert.equal(to(od).length, 12, "spacePushBurst: 12 in this test's config");
  // Spent, ops by someone with a full bucket of their own buzz nobody either.
  pushService.reset();
  const s = (await Sock.open(id, key(owner)))!;
  assert.ok((await s.push("note.add", {})).ok);
  await settled();
  assert.equal(pushService.pushes.length, 0, "nobody heard the note");
});

test("at most maxPushesPerBatch pushes per batch", async () => {
  const { id, owner, bob } = await group();
  const dave = await join(id, owner, "Dave");
  await subscribe(id, dave, await pushDevice());
  await settled();
  pushService.reset();
  const s = (await Sock.open(id, key(bob)))!;
  assert.ok((await s.push("note.add", {})).ok);
  await settled();
  assert.equal(pushService.pushes.length, 3, "four devices to tell, three sent (the config's cap)");
});

test("a space deleted while its pushes are on the way: nothing breaks, nothing is written", async () => {
  const { id, owner } = await group();
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  pushService.answer = () => undefined;
  const s = (await Sock.open(id, key(owner)))!;
  // Hold the first push in flight while the owner deletes the space.
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input instanceof Request ? input.url : input).includes("push")) await held;
    return realFetch(input, init);
  }) as typeof fetch;
  try {
    assert.ok((await s.push("note.add", {})).ok);
    assert.equal((await req("DELETE", `/api/spaces/${id}`, undefined, owner)).status, 200);
    release();
    await settled();
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal((await req("GET", `/api/spaces/${id}/ws`, undefined, owner)).status, 404);
});

test("the export has no subscriptions", async () => {
  const { id, owner, bd } = await group();
  const r = await fetch(`http://spaces.test/api/spaces/${id}/export`, { headers: { authorization: `Bearer ${owner.memberId}.${owner.key}` } });
  const text = await r.text();
  assert.equal(r.status, 200);
  assert.ok(!text.includes(bd.subscription.endpoint) && !text.includes(bd.subscription.keys.auth));
});

test("without the push keys: 501, and spaces work as before", async () => {
  // A second namespace in the same process isn't possible with `serve`; the object reads env as it wakes.
  const { id, owner } = await space();
  const env = ns.env as Record<string, unknown>;
  const saved = { ...env };
  delete env.SPACES_VAPID_PRIVATE_KEY;
  ns.restart(id);
  try {
    assert.equal((await req("GET", "/api/spaces/push")).status, 501);
    assert.equal((await subscribe(id, owner, await pushDevice())).status, 501);
    assert.equal((await req("DELETE", `/api/spaces/${id}/push`, undefined, owner)).status, 200, "stopping works without keys");
    const s = (await Sock.open(id, key(owner)))!;
    assert.equal(s.msgs.find((m) => m.t === "welcome").push, undefined);
    assert.ok((await s.push("note.add", {})).ok);
  } finally {
    Object.assign(env, saved);
  }
});
