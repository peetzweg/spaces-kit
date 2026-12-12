// A space with the kit's defaults: only admins invite, and watchers don't see who's in.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ipKey } from "../src/server/ip.ts";
import { serve } from "../src/testing/harness.ts";
import { PlainSpace } from "./spaces.ts";
import { Sock, join, key, req, space } from "../src/testing/wire.ts";

serve(PlainSpace);

test("watchers without the member list don't get names through the log either", async () => {
  const { id, owner } = await space();
  const view = await req("POST", `/api/spaces/${id}/invites`, { kind: "view", role: "viewer" }, owner);
  const o = (await Sock.open(id, key(owner)))!;
  const added = await o.push("member.add", { name: "Anna Secret" });
  const renamed = await o.push("member.name", { name: "Olivia Secret" });
  const late = (await Sock.open(id, `view.${view.data.token}`))!;
  const live = (await Sock.open(id, `view.${view.data.token}`, 2))!;
  await o.push("member.name", { name: "Olivia Again" });
  await live.wait((m) => m.t === "ops");
  assert.deepEqual(late.msgs.find((m) => m.t === "welcome").members, []);
  const seen = JSON.stringify([...late.msgs, ...live.msgs]);
  assert.ok(!seen.includes("Secret") && !seen.includes("Again"), seen);
  assert.deepEqual(
    late.ops().map((op) => op.id).slice(0, 2),
    [added.id, renamed.id],
    "the ops still arrive, in order, so a watcher's log has no gaps",
  );
});

test("with the defaults, an editor can't list links", async () => {
  const { id, owner } = await space();
  const bob = await join(id, owner, "Bob");
  assert.equal((await req("GET", `/api/spaces/${id}/invites`, undefined, bob)).status, 403);
  assert.equal((await req("POST", `/api/spaces/${id}/invites`, { kind: "group", role: "editor" }, bob)).status, 403);
});

test("new spaces are counted per IPv6 /64, not per address", () => {
  assert.equal(ipKey("203.0.113.7"), "203.0.113.7");
  assert.equal(ipKey("2001:db8:1:2:aaaa::1"), "2001:db8:1:2::/64");
  assert.equal(ipKey("2001:0db8:0001:0002:ffff:ffff:ffff:ffff"), "2001:db8:1:2::/64");
  assert.equal(ipKey("2001:db8::1"), "2001:db8:0:0::/64");
  assert.equal(ipKey("::1"), "0:0:0:0::/64");
  assert.equal(ipKey("::ffff:198.51.100.4"), "198.51.100.4");
});
