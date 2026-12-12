// New spaces: 3 an hour from one address (IPv6: its /64), with how long to wait; the day's total only
// raises an alarm in the logs, and never stops anyone.
import assert from "node:assert/strict";
import { test } from "node:test";
import { CREATE_LIMIT_DEFAULTS, handleSpacesApi, type CreateLimit } from "../src/server/index.ts";
import { BASE, serve } from "../src/testing/harness.ts";
import { EqualsSpace } from "./spaces.ts";
import { newAuth, newId } from "../src/testing/wire.ts";

const spaces = serve(EqualsSpace);
const HOUR = 60 * 60 * 1000;
const realNow = Date.now;
let shift = 0;
Date.now = () => realNow() + shift;

async function create(ip: string, createLimit?: CreateLimit) {
  const request = new Request(`${BASE}/api/spaces/${newId()}`, { method: "PUT", headers: { "content-type": "application/json", "cf-connecting-ip": ip }, body: JSON.stringify({ title: "x", name: "Ann", ...newAuth() }) });
  const res = (await handleSpacesApi(request, {}, spaces as never, createLimit ? { createLimit } : {}))!;
  return { status: res.status, retryAfterHeader: res.headers.get("retry-after"), data: (await res.json()) as { error?: string; retryAfter?: number } };
}

test("the default is 3 new spaces an hour from one address", () => {
  assert.equal(CREATE_LIMIT_DEFAULTS.perIpPerHour, 3);
});

test("IPv4: a fourth new space within the hour waits, and is told for how long", async () => {
  const ip = "198.51.100.20";
  for (let i = 0; i < 3; i++) {
    assert.equal((await create(ip)).status, 200);
    shift += 10 * 60 * 1000;
  }
  // 30 minutes after the first: it frees up in another 30.
  const fourth = await create(ip);
  assert.equal(fourth.status, 429);
  assert.ok(fourth.data.retryAfter! > 29 * 60 && fourth.data.retryAfter! <= 30 * 60, String(fourth.data.retryAfter));
  assert.equal(fourth.retryAfterHeader, String(fourth.data.retryAfter));
  assert.match(fourth.data.error!, /in 30 minutes/);
  // Refused tries aren't counted: asking again changes nothing.
  assert.equal((await create(ip)).status, 429);
  assert.equal((await create("198.51.100.21")).status, 200, "the next address over is someone else");
  // An hour after the first, one more goes through: a sliding hour, not the clock's.
  shift += 30 * 60 * 1000 + 1000;
  assert.equal((await create(ip)).status, 200);
  const next = await create(ip);
  assert.equal(next.status, 429, "and the second is still within its hour");
  assert.ok(next.data.retryAfter! <= 10 * 60);
});

test("IPv6: counted per /64, so a client can't step through the addresses it has", async () => {
  const net = "2001:db8:aa:1";
  for (const host of ["::1", ":0:0:0:2", ":ffff:ffff:ffff:ffff"]) assert.equal((await create(net + (host.startsWith("::") ? host : host))).status, 200);
  assert.equal((await create(`${net}:1234:5678:9abc:def0`)).status, 429, "a fourth address in the same /64");
  assert.equal((await create("2001:db8:aa:2::1")).status, 200, "the next /64 is someone else");
  assert.equal((await create("::ffff:198.51.100.20")).status, 429, "an IPv4 address written as IPv6 is that IPv4 address");
});

test("a dev server on this machine isn't counted", async () => {
  for (let i = 0; i < 6; i++) assert.equal((await create("127.0.0.1")).status, 200);
  for (let i = 0; i < 6; i++) assert.equal((await create("::1")).status, 200);
});

test("the day's total is an alarm in the logs, not a wall", async () => {
  const warned: unknown[] = [];
  const warn = console.warn;
  console.warn = (...args: unknown[]) => void warned.push(args[0]);
  try {
    shift += 24 * HOUR; // a new UTC day: the counter starts again
    const limit = { perIpPerHour: 3, perDay: 4 };
    const statuses: number[] = [];
    for (let i = 0; i < 9; i++) statuses.push((await create(`203.0.113.${i + 1}`, limit)).status);
    assert.deepEqual(statuses, Array(9).fill(200), "nobody is refused for what others did");
    const alerts = warned.filter((w) => (w as { event?: string }).event === "spaces.create.daily-alert") as { created: number; perDay: number; day: string }[];
    assert.deepEqual(alerts.map((a) => a.created), [4, 8], "logged when it's crossed, and at each multiple");
    assert.equal(alerts[0]!.perDay, 4);
    assert.match(alerts[0]!.day, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(!JSON.stringify(alerts).includes("203.0.113"), "no addresses in the logs");
  } finally {
    console.warn = warn;
  }
});
