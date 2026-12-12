// The kit's client against the real server code, in one process: devices with their own storage.
// Each block started as a reproduction from the review of 2026-11-27.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BASE, device, serve, setIntercept, until } from "../src/testing/harness.ts";
import { EqualsSpace } from "./spaces.ts";
import { Sock, join, key, newAuth, req, space } from "../src/testing/wire.ts";

const ns = serve(EqualsSpace);
type Notes = { notes: string[] };
const notes = { initial: { notes: [] } as Notes, apply: (s: Notes, op: { kind: string; body: unknown }) => (op.kind === "note.add" ? { notes: [...s.notes, (op.body as { text: string }).text] } : s) };

/** A device that has joined `id` through a group link made by `owner`, connected and caught up. */
async function joined(id: string, owner: { memberId: string; key: string }) {
  const group = await req("POST", `/api/spaces/${id}/invites`, { kind: "group", role: "editor" }, owner);
  const d = await device();
  const link = `${BASE}/join/${id}#${group.data.token}`;
  await d.joinSpace(link, "Dana");
  const c = d.openSpace(id, notes);
  assert.ok(await c.whenSynced(3000), "synced after joining");
  return { d, c, link };
}

test("joining again with a link, on a device that's already in, keeps it in", async () => {
  const { id, owner } = await space();
  const { d, c, link } = await joined(id, owner);
  const before = (await d.store.space(id))!.key;
  await d.joinSpace(link, "Dana");
  await d.acceptLink(link, "Dana");
  assert.equal((await d.store.space(id))!.key, before, "the key it had is the key it keeps");
  assert.ok(await c.whenSynced(3000));
  assert.equal(c.view.status, "live");
  await c.dispatch("note.add", { text: "still me" });
  assert.ok(await c.whenSynced(3000));
});

test("an op sent again with an id the server already has doesn't stay pending", async () => {
  const { id, owner } = await space();
  const { d, c } = await joined(id, owner);
  const opId = d.uid();
  await c.dispatch("note.add", { text: "once" }, { id: opId });
  assert.ok(await c.whenSynced(3000));
  await c.dispatch("note.add", { text: "once" }, { id: opId });
  assert.ok(await c.whenSynced(3000), "synced");
  assert.equal(c.view.pending, 0);
  assert.deepEqual(c.view.state.notes, ["once"]);
});

test("ops carry the seq the device had seen when it made them", async () => {
  const { id, owner } = await space();
  const { c } = await joined(id, owner);
  const o = (await Sock.open(id, key(owner)))!;
  await o.push("note.add", { text: "a" });
  await o.push("note.add", { text: "b" });
  await until(() => c.view.state.notes.length === 2);
  const seq = Math.max(...o.ops().map((op) => op.seq));
  await c.dispatch("note.seen", { expect: seq });
  assert.ok(await c.whenSynced(3000));
  assert.deepEqual(c.view.rejected, []);
});

test("a refusal that isn't the space's verdict (a bad deploy, a firewall) doesn't lock a device out", async () => {
  const { id, owner } = await space();
  const { d, c } = await joined(id, owner);
  // From now on everything about this space answers like a broken deploy would.
  setIntercept((r) => (r.url.includes(id) ? new Response(r.url.endsWith("/ws") ? "no access" : "<html>not found</html>", { status: r.url.endsWith("/ws") ? 403 : 404 }) : undefined));
  for (const s of ns.sockets(id)) s.peer?.drop();
  await until(() => c.view.status === "offline");
  await new Promise((r) => setTimeout(r, 300));
  assert.notEqual(c.view.status, "denied");
  assert.equal((await d.store.space(id))!.denied, undefined, "nothing final is stored");
  setIntercept(undefined);
  assert.ok(await c.whenSynced(15000), "back once the server is");
});

test("a device that was removed while it was away is told so when it comes back", async () => {
  const { id, owner } = await space();
  const { d, c } = await joined(id, owner);
  const me = c.view.space!.me!;
  const myKey = (await d.store.space(id))!.key!;
  // Away: nothing from this device gets through.
  setIntercept((r) => {
    if (r.headers.get("authorization")?.includes(myKey) || r.headers.get("sec-websocket-protocol")?.includes(myKey)) throw new TypeError("fetch failed");
    return undefined;
  });
  for (const s of ns.sockets(id)) if (s.tags.includes(me)) s.peer?.drop();
  const o = (await Sock.open(id, key(owner)))!;
  assert.ok((await o.push("member.remove", { memberId: me })).ok);
  await until(() => c.view.status === "offline");
  setIntercept(undefined);
  assert.equal(await until(() => c.view.status === "denied", 15000), true);
  assert.equal((await d.store.space(id))!.denied, "removed");
});

test("a space marked as out of reach by an older version is asked again, and comes back", async () => {
  const { id, owner } = await space();
  const { d, c } = await joined(id, owner);
  c.close();
  await d.store.patchSpace(id, { denied: "removed" });
  await c.open();
  assert.equal(await until(() => c.view.status === "live", 3000), true);
  assert.equal((await d.store.space(id))!.denied, undefined);
});

test("a space that really was deleted stays deleted on the next open", async () => {
  const { id, owner } = await space();
  const { d, c } = await joined(id, owner);
  assert.equal((await req("DELETE", `/api/spaces/${id}`, undefined, owner)).status, 200);
  assert.equal(await until(() => c.view.status === "denied"), true);
  c.close();
  await c.open();
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(c.view.status, "denied");
  assert.equal((await d.store.space(id))!.denied, "deleted");
});

test("leaving a space this device was already removed from just forgets it", async () => {
  const { id, owner } = await space();
  const eve = await join(id, owner, "Eve");
  const { d, c } = await joined(id, owner);
  const o = (await Sock.open(id, key(owner)))!;
  assert.ok((await o.push("member.remove", { memberId: c.view.space!.me! })).ok);
  await until(() => c.view.status === "denied");
  await d.leaveSpace(id);
  assert.equal(await d.store.space(id), undefined);
  assert.ok(eve && newAuth());
});

test("coming back to the app after a while, a socket that died quietly is noticed and replaced", async () => {
  const { id, owner } = await space();
  // A page: something that can be hidden and shown again.
  const page = Object.assign(new EventTarget(), { visibilityState: "visible" as "visible" | "hidden" });
  (globalThis as { document?: unknown }).document = page;
  try {
    const { c } = await joined(id, owner);
    const me = c.view.space!.me!;
    // iOS suspends the app: the socket is gone on the server's side, and the phone never hears of it.
    for (const s of ns.sockets(id)) if (s.tags.includes(me)) s.detach();
    page.visibilityState = "hidden";
    page.dispatchEvent(new Event("visibilitychange"));
    const realNow = Date.now;
    Date.now = () => realNow() + 60_000;
    page.visibilityState = "visible";
    page.dispatchEvent(new Event("visibilitychange"));
    Date.now = realNow;
    assert.equal(c.view.status, "live", "it still says live");
    const o = (await Sock.open(id, key(owner)))!;
    await o.push("note.add", { text: "while you were away" });
    assert.equal(await until(() => c.view.state.notes.includes("while you were away"), 6000), true);
  } finally {
    delete (globalThis as { document?: unknown }).document;
  }
});

test("closing a client is not a refusal: it doesn't ask the space why, or store anything after", async () => {
  const { id, owner } = await space();
  const { d, c } = await joined(id, owner);
  let asked = 0;
  setIntercept((r) => (r.method === "GET" && r.url.endsWith(`/${id}/ws`) && !r.headers.get("upgrade") ? (asked++, undefined) : undefined));
  try {
    c.close();
    assert.equal((await req("DELETE", `/api/spaces/${id}`, undefined, owner)).status, 200);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(asked, 0);
    assert.equal((await d.store.space(id))!.denied, undefined);
  } finally {
    setIntercept(undefined);
  }
});

test("useSpace gives the same object while the view is the same, and a new one when it changes", async () => {
  const { withClient } = await import("../src/react.ts");
  const d = await device();
  const local = await d.createLocalSpace("Same");
  const c = d.openSpace(local.id, notes);
  await until(() => c.view.status === "local");
  const first = withClient(c.view, c);
  assert.equal(withClient(c.view, c), first, "two renders, one object");
  assert.equal(first.client, c);
  await c.dispatch("note.add", { text: "changed" });
  const second = withClient(c.view, c);
  assert.notEqual(second, first, "a change is a new object");
  assert.deepEqual(second.state.notes, ["changed"]);
  assert.equal(withClient(c.view, c), second);
});

test("a space that was never shared folds only the new op on a change, and keeps its state and members while they're the same", async () => {
  const d = await device();
  const local = await d.createLocalSpace("Counted");
  let applied = 0;
  const counting = { initial: notes.initial, apply: (s: Notes, op: { kind: string; body: unknown }) => (applied++, notes.apply(s, op)) };
  const c = d.openSpace(local.id, counting);
  await until(() => c.view.status === "local");
  for (let i = 0; i < 20; i++) await c.dispatch("note.add", { text: `n${i}` });
  assert.equal(c.view.state.notes.length, 20);
  assert.equal(applied, 20, "each op folded once, not the whole log again on every change");
  const { state, members } = c.view;
  await c.dispatch("member.add", { name: "Anna" });
  assert.equal(c.view.state, state, "a member added: the state is the same object");
  assert.notEqual(c.view.members, members, "and the members a new list");
  const now = c.view.members;
  (c as unknown as { render(p: object): void }).render({});
  assert.equal(c.view.members, now, "nothing changed: the same list");
});

test("a reducer's applyAll folds the log in one go on opening, with the same state as one op at a time", async () => {
  const d = await device();
  const local = await d.createLocalSpace("Batched");
  const first = d.openSpace(local.id, notes);
  await until(() => first.view.status === "local");
  for (let i = 0; i < 5; i++) await first.dispatch("note.add", { text: `n${i}` });
  const batches: number[] = [];
  const batched = { ...notes, applyAll: (s: Notes, ops: readonly { kind: string; body: unknown }[]) => (batches.push(ops.length), ops.reduce(notes.apply, s)) };
  const peek = await d.peekSpace(local.id, batched);
  assert.deepEqual(peek?.state.notes, ["n0", "n1", "n2", "n3", "n4"]);
  assert.deepEqual(batches, [5], "the peek folds its five ops at once");
});

test("peeking at a space that's open on the page answers from its client, without reading the log again", async () => {
  const d = await device();
  const local = await d.createLocalSpace("Open");
  let applied = 0;
  const counting = { initial: notes.initial, apply: (s: Notes, op: { kind: string; body: unknown }) => (applied++, notes.apply(s, op)) };
  const c = d.openSpace(local.id, counting);
  // Still opening: the peek waits for it instead of reading the log at the same time.
  const early = await d.peekSpace(local.id, counting);
  assert.equal(early?.state, c.view.state, "what the client read");
  await c.dispatch("note.add", { text: "one" });
  const before = applied;
  const peek = await d.peekSpace(local.id, counting);
  assert.equal(peek?.state, c.view.state, "the client's own state");
  assert.equal(peek?.space?.title, "Open");
  assert.equal(applied, before, "nothing folded again");
  // Another reducer: read and folded as before.
  assert.deepEqual((await d.peekSpace(local.id, { initial: notes.initial, apply: notes.apply }))?.state.notes, ["one"]);
});
