// What a device sees of the unused rule: the date while nobody has used the space, nothing once someone
// has, a plain "removed because it wasn't used" when it's gone, and never the loss of an entry it
// couldn't send in time. And the limit on new spaces, said in minutes, with the space kept meanwhile.
import assert from "node:assert/strict";
import { test } from "node:test";
import { device, serve, setIntercept, setOffline, until } from "../src/testing/harness.ts";
import { UNUSED_AFTER_MS } from "../src/protocol.ts";
import { EqualsSpace } from "./spaces.ts";
import { Sock, key, req } from "../src/testing/wire.ts";

const ns = serve(EqualsSpace);
type Notes = { notes: string[] };
const notes = { initial: { notes: [] } as Notes, apply: (s: Notes, op: { kind: string; body: unknown }) => (op.kind === "note.add" ? { notes: [...s.notes, (op.body as { text: string }).text] } : s) };
const realNow = Date.now;
let shift = 0;
Date.now = () => realNow() + shift;

/** A device with a space of its own, shared (on the server), connected. */
async function owned() {
  const d = await device();
  const local = await d.createLocalSpace("Trip", { name: "Olivia" });
  assert.equal(local.expiresAt, undefined, "a space only on this device has no date");
  await d.publishSpace(local.id);
  const c = d.openSpace(local.id, notes);
  assert.ok(await c.whenSynced(3000));
  return { d, c, id: local.id };
}

test("a shared space that nobody uses carries its date, and loses it once something is added", async () => {
  const { d, c, id } = await owned();
  const at = (await d.store.space(id))!.expiresAt!;
  assert.ok(at > Date.now() + UNUSED_AFTER_MS - 60_000 && at <= Date.now() + UNUSED_AFTER_MS, "from the create's answer");
  assert.equal(c.view.space?.expiresAt, at, "and the welcome");
  await c.dispatch("member.add", { name: "Ann" });
  assert.ok(await c.whenSynced(3000));
  assert.equal(c.view.space?.expiresAt, at, "adding a name is setup");
  await c.dispatch("note.add", { text: "milk" });
  assert.ok(await until(() => c.view.space?.expiresAt === undefined), "an entry keeps it, and the device hears so");
  assert.equal((await d.store.space(id))!.expiresAt, undefined);
});

test("deleted as unused: the device says so (`denied: unused`), and can let it go", async () => {
  const { d, c, id } = await owned();
  c.close();
  shift += UNUSED_AFTER_MS + 1000;
  assert.equal(await ns.fireAlarm(id), true);
  await c.open();
  assert.ok(await until(() => c.view.space?.denied === "unused"), String(c.view.space?.denied));
  assert.equal(c.view.status, "denied");
  // A socket open at the moment it goes is told too.
  const second = await owned();
  shift += UNUSED_AFTER_MS + 1000;
  assert.equal(await ns.fireAlarm(second.id), true);
  assert.ok(await until(() => second.c.view.space?.denied === "unused"));
  await d.forgetSpace(id);
  assert.equal(await d.store.space(id), undefined);
});

test("an entry the device couldn't send in time brings the space back: the data is never lost", async () => {
  const { d, c, id } = await owned();
  await c.dispatch("member.add", { name: "Ann" });
  await c.dispatch("space.title", { title: "Lisbon" });
  assert.ok(await c.whenSynced(3000));
  // Offline for a month, with a cost added on the way.
  setOffline(true);
  for (const s of ns.sockets(id)) s.close(1006, "");
  await until(() => c.view.status === "offline");
  await c.dispatch("note.add", { text: "dinner on day 2" });
  shift += UNUSED_AFTER_MS + 1000;
  assert.equal(await ns.fireAlarm(id), true);
  setOffline(false);
  c.close();
  await c.open();
  assert.ok(await until(() => c.view.status === "live" && c.view.pending === 0, 5000), `${c.view.status} ${c.view.pending} ${c.view.space?.denied}`);
  assert.equal(c.view.space?.denied, undefined);
  assert.equal(c.view.space?.shared, true, "on the server again, under the same id");
  assert.deepEqual(c.view.state.notes, ["dinner on day 2"]);
  assert.equal(c.view.space?.title, "Lisbon");
  assert.deepEqual(c.view.members.map((m) => m.name).sort(), ["Ann", "Olivia"], "with the names added before");
  assert.equal(c.view.space?.expiresAt, undefined, "and used, so kept");
  // The server has it all, from the device.
  const o = (await Sock.open(id, key({ memberId: c.view.space!.me!, key: c.view.space!.key! })))!;
  assert.deepEqual(o.ops().map((op) => op.kind), ["member.add", "space.title", "note.add"]);
  o.close();
  void d;
});

test("over the limit on new spaces: the device is told in minutes, and the space stays here until then", async () => {
  const d = await device();
  const local = await d.createLocalSpace("Trip", { name: "Olivia" });
  setIntercept((r) => (r.method === "PUT" && r.url.includes(local.id) ? Response.json({ error: "too many new spaces", retryAfter: 23 * 60 - 10 }, { status: 429, headers: { "Retry-After": "1370" } }) : undefined));
  const error = await d.publishSpace(local.id).then(
    () => undefined,
    (e: unknown) => e,
  );
  setIntercept(undefined);
  assert.deepEqual(d.isCreateLimit(error), { minutes: 23 });
  assert.equal(d.isCreateLimit(new Error("offline")), undefined);
  const kept = (await d.store.space(local.id))!;
  assert.equal(kept.shared, false, "still a space on this device, as it was");
  const c = d.openSpace(local.id, notes);
  await c.dispatch("note.add", { text: "works meanwhile" });
  assert.equal(c.view.status, "local");
  // Later, sharing it goes through.
  await d.publishSpace(local.id);
  assert.ok(await c.whenSynced(3000));
  assert.deepEqual(c.view.state.notes, ["works meanwhile"]);
  assert.equal((await req("GET", `/api/spaces/${local.id}/ws`, undefined, { memberId: kept.me!, key: kept.key! })).status, 426);
});
