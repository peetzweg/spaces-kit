// Pages on any origin may call the API (CORS): anyone can build their own web frontend. Never with
// credentials (there are none to ride on), never on the app's own pages, and the limits still count
// the address a request comes from, whatever page sent it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { CORS_HEADERS, handleSpacesApi, type SpacesApiOptions } from "../src/server/index.ts";
import { BASE, serve } from "../src/testing/harness.ts";
import { WS_PROTOCOL } from "../src/protocol.ts";
import { EqualsSpace } from "./spaces.ts";
import { key, newAuth, newId, req, space } from "../src/testing/wire.ts";

const spaces = serve(EqualsSpace);
const ELSEWHERE = "https://someones-frontend.example";

/** A request straight to `handleSpacesApi`, from a page on `origin`, with these options. */
async function call(method: string, path: string, init: { body?: unknown; headers?: Record<string, string>; options?: SpacesApiOptions } = {}) {
  const headers = { origin: ELSEWHERE, ...(init.body ? { "content-type": "application/json" } : {}), ...init.headers };
  const request = new Request(BASE + path, { method, headers, body: init.body ? JSON.stringify(init.body) : undefined });
  return handleSpacesApi(request, {}, spaces as never, { createLimit: false, ...init.options });
}

const bearer = (a: { memberId: string; key: string }) => ({ authorization: `Bearer ${a.memberId}.${a.key}` });

function assertOpen(res: Response | null, what: string) {
  assert.ok(res, what);
  assert.equal(res.headers.get("access-control-allow-origin"), "*", `${what}: allow-origin`);
  assert.equal(res.headers.get("access-control-allow-credentials"), null, `${what}: never credentials`);
  assert.equal(res.headers.get("access-control-expose-headers"), CORS_HEADERS.expose, `${what}: exposed headers`);
}

test("a preflight is answered with the methods and headers the API uses, without waking anything", async () => {
  const id = newId();
  for (const [path, method] of [
    [`/api/spaces/${id}`, "PUT"],
    [`/api/spaces/${id}`, "DELETE"],
    [`/api/spaces/${id}/join`, "POST"],
    [`/api/spaces/${id}/invites/abc`, "DELETE"],
    [`/api/spaces/${id}/app/stats`, "PATCH"],
    ["/api/spaces/handoff", "PUT"],
  ] as const) {
    const res = (await call("OPTIONS", path, { headers: { "access-control-request-method": method, "access-control-request-headers": "authorization, content-type" } }))!;
    assert.equal(res.status, 204, path);
    assert.equal(res.headers.get("access-control-allow-origin"), "*");
    assert.equal(res.headers.get("access-control-allow-credentials"), null);
    const methods = res.headers.get("access-control-allow-methods")!.split(", ");
    assert.ok(methods.includes(method), `${method} allowed for ${path}`);
    for (const m of ["GET", "POST", "PUT", "DELETE"]) assert.ok(methods.includes(m), m);
    const headers = res.headers.get("access-control-allow-headers")!.toLowerCase().split(", ");
    assert.deepEqual(headers.sort(), ["authorization", "content-type"]);
    assert.equal(res.headers.get("access-control-max-age"), "86400");
    assert.equal(await res.text(), "");
  }
  // Nothing was stored, or even woken, for the id the preflights named.
  assert.equal(spaces.sockets(id).length, 0);
  assert.equal(spaces.db(id).prepare("SELECT count(*) AS n FROM sqlite_master").get()!.n, 0);
});

test("every API answer carries the headers: successes, refusals and errors alike", async () => {
  // Made and joined from another origin, the way a third-party frontend would.
  const id = newId();
  const owner = newAuth();
  const created = await call("PUT", `/api/spaces/${id}`, { body: { title: "Trip", name: "Olivia", ...owner } });
  assert.equal(created!.status, 200);
  assertOpen(created, "create");
  const invite = await call("POST", `/api/spaces/${id}/invites`, { body: { role: "editor" }, headers: bearer(owner) });
  assertOpen(invite, "invite");
  const { token } = (await invite!.json()) as { token: string };
  const preview = await call("POST", `/api/spaces/${id}/preview`, { body: { token } });
  assert.equal(preview!.status, 200);
  assertOpen(preview, "preview");
  const bob = newAuth();
  const joined = await call("POST", `/api/spaces/${id}/join`, { body: { token, name: "Bob", ...bob } });
  assert.equal(joined!.status, 200);
  assertOpen(joined, "join");

  // Errors and refusals: a page must be able to read why, not just see a network error.
  const cases: [string, Promise<Response | null>, number][] = [
    ["bad space id", call("GET", "/api/spaces/nope/invites"), 400],
    ["no credentials", call("GET", `/api/spaces/${id}/invites`), 401],
    ["unknown route", call("PATCH", `/api/spaces/${id}/whatever`, { headers: bearer(owner) }), 404],
    ["bad join", call("POST", `/api/spaces/${id}/join`, { body: { token: "x".repeat(32), name: "Eve", ...newAuth() } }), 403],
    ["socket refused (from the space itself)", call("GET", `/api/spaces/${id}/ws`, { headers: bearer(newAuth()) }), 403],
    ["socket asked for without upgrading", call("GET", `/api/spaces/${id}/ws`, { headers: bearer(owner) }), 426],
    ["export by an editor", call("GET", `/api/spaces/${id}/export`, { headers: bearer(bob) }), 403],
    ["the app's own route", call("GET", `/api/spaces/${id}/app/stats`, { headers: bearer(owner) }), 404],
    ["no such space", call("GET", `/api/spaces/${newId()}/ws`, { headers: bearer(owner) }), 404],
    ["bad handoff", call("PUT", "/api/spaces/handoff", { body: { id: "x" } }), 400],
    ["no handoff", call("POST", "/api/spaces/handoff/take", { body: { id: "a".repeat(43) } }), 404],
  ];
  for (const [what, pending, status] of cases) {
    const res = await pending;
    assert.equal(res?.status, status, what);
    assertOpen(res, what);
  }

  // The export streams from the space; its file name is readable from another origin.
  const exported = (await call("GET", `/api/spaces/${id}/export`, { headers: bearer(owner) }))!;
  assert.equal(exported.status, 200);
  assertOpen(exported, "export");
  assert.match(exported.headers.get("content-disposition") ?? "", /space-/);
  assert.equal(((await exported.json()) as { members: unknown[] }).members.length, 2);
});

test("the socket opens from a page on any origin: no Origin check, and nothing added to the upgrade", async () => {
  const { id, owner } = await space();
  const res = (await call("GET", `/api/spaces/${id}/ws`, { headers: { upgrade: "websocket", "sec-websocket-protocol": `${WS_PROTOCOL}, ${key(owner)}` } }))!;
  assert.equal(res.status, 101);
  assert.equal(res.headers.get("sec-websocket-protocol"), WS_PROTOCOL);
  assert.equal(res.headers.get("access-control-allow-origin"), null);
});

test("the app's own pages, files and service worker never come through the kit, so they get no CORS headers", async () => {
  for (const path of ["/", "/index.html", "/join/abc", "/transfer", "/sw.js", "/assets/index-abc123.js", "/manifest.webmanifest", "/api/other", "/api/spacesx/1"]) {
    assert.equal(await call("GET", path), null, path);
    assert.equal(await call("OPTIONS", path), null, path);
  }
});

test("an app can turn CORS off, or allow only some origins", async () => {
  const id = newId();
  const off = (await call("GET", `/api/spaces/${id}/invites`, { options: { cors: false } }))!;
  assert.equal(off.status, 401);
  assert.equal(off.headers.get("access-control-allow-origin"), null);
  const offPreflight = (await call("OPTIONS", `/api/spaces/${id}`, { options: { cors: false } }))!;
  assert.equal(offPreflight.headers.get("access-control-allow-origin"), null);
  assert.equal(offPreflight.headers.get("access-control-allow-methods"), null);

  const options: SpacesApiOptions = { cors: { origins: [ELSEWHERE] } };
  const listed = (await call("GET", `/api/spaces/${id}/invites`, { options }))!;
  assert.equal(listed.headers.get("access-control-allow-origin"), ELSEWHERE);
  assert.equal(listed.headers.get("vary"), "Origin");
  const listedPreflight = (await call("OPTIONS", `/api/spaces/${id}`, { options }))!;
  assert.equal(listedPreflight.headers.get("access-control-allow-origin"), ELSEWHERE);
  assert.equal(listedPreflight.headers.get("vary"), "Origin");
  const other = (await call("GET", `/api/spaces/${id}/invites`, { options, headers: { origin: "https://not-listed.example" } }))!;
  assert.equal(other.headers.get("access-control-allow-origin"), null);
  assert.equal(other.headers.get("vary"), "Origin", "caches keep the answers for each origin apart");
});

test("new spaces are still counted per address, whichever page asks", async () => {
  const createLimit = { perIpPerHour: 2, perDay: 100 };
  const create = (ip: string, origin: string) =>
    call("PUT", `/api/spaces/${newId()}`, { body: { title: "x", name: "Ann", ...newAuth() }, headers: { "cf-connecting-ip": ip, origin }, options: { createLimit } });
  assert.equal((await create("198.51.100.7", "https://a.example"))!.status, 200);
  assert.equal((await create("198.51.100.7", "https://b.example"))!.status, 200);
  // A third from the same address is refused, from a page on yet another origin too…
  const third = (await create("198.51.100.7", "https://c.example"))!;
  assert.equal(third.status, 429);
  // …and the page can read why.
  assertOpen(third, "429");
  // Another address, from a page that has already been refused for someone else, is counted on its own.
  assert.equal((await create("198.51.100.8", "https://c.example"))!.status, 200);
});

test("a request through the client's own path (the harness's fetch) carries the headers too", async () => {
  const { id, owner } = await space();
  const res = await fetch(`${BASE}/api/spaces/${id}/invites`, { headers: { ...bearer(owner), origin: ELSEWHERE } });
  assert.equal(res.status, 200);
  assertOpen(res, "list invites");
  assert.equal((await req("GET", `/api/spaces/${id}/invites`, undefined, owner)).status, 200);
});
