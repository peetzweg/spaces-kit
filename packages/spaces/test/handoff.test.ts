// Carrying a device's spaces into the copy of the app installed from it (src/handoff.ts): the head
// script in a stand-in Safari tab, the server's one-read drop, and two devices doing it end to end.
import assert from "node:assert/strict";
import { test } from "node:test";
import { HANDOFF_SECRET_KEY, handoffHeadScript, handoffKeys, handoffSecret, newHandoffSecret, openHandoff, sealHandoff } from "../src/handoff.ts";
import { HANDOFF_PUTS_PER_IP_HOUR } from "../src/server/space.ts";
import { BASE, device, serve } from "../src/testing/harness.ts";
import { EqualsSpace } from "./spaces.ts";
import { Sock, key, req, space } from "../src/testing/wire.ts";

serve(EqualsSpace);

// ---- the head script ----

const MANIFEST = { id: "/", start_url: "/", scope: "/", name: "My app", display: "standalone", icons: [{ src: "/icons/a/192.png", sizes: "192x192" }] };

/** Run the head script as a page would, in a stand-in for the browser, and return the manifest link it added. */
async function runHead(env: { standalone?: boolean; touch?: number; installedQuery?: boolean; chosen?: string; stored?: Record<string, string>; safari?: boolean; noStorage?: boolean }) {
  const stored = env.stored ?? {};
  const added: { rel: string; href: string }[] = [];
  const blobs: Blob[] = [];
  const g = {
    navigator: env.safari === false ? { maxTouchPoints: env.touch ?? 5 } : { standalone: env.standalone ?? false, maxTouchPoints: env.touch ?? 5 },
    matchMedia: () => ({ matches: env.installedQuery ?? false }),
    document: {
      documentElement: { getAttribute: (name: string) => (name === "data-manifest" ? (env.chosen ?? null) : null) },
      createElement: () => ({ rel: "", href: "" }),
      head: { appendChild: (el: { rel: string; href: string }) => added.push(el) },
    },
    localStorage: env.noStorage
      ? { getItem: () => { throw new Error("SecurityError"); }, setItem: () => {} }
      : { getItem: (k: string) => stored[k] ?? null, setItem: (k: string, v: string) => void (stored[k] = v) },
    location: { href: "https://split.example/g/abc" },
    URL: Object.assign(function (u: string, b?: string) { return new URL(u, b); }, { createObjectURL: (b: Blob) => (blobs.push(b), `blob:https://split.example/${blobs.length}`) }),
  };
  const script = handoffHeadScript({ manifests: { "/manifest.webmanifest": MANIFEST, "/manifest-b.webmanifest": { ...MANIFEST, name: "B" } }, href: "/manifest.webmanifest" });
  new Function(...Object.keys(g), script)(...Object.values(g));
  assert.equal(added.length, 1, "one manifest link, always");
  assert.equal(added[0]!.rel, "manifest");
  const manifest = blobs[0] ? JSON.parse(await blobs[0].text()) : undefined;
  return { href: added[0]!.href, manifest, stored };
}

test("in a Safari tab on an iPhone, the manifest's start_url carries a secret, made once and kept", async () => {
  const first = await runHead({});
  assert.match(first.href, /^blob:/);
  const secret = first.stored[HANDOFF_SECRET_KEY]!;
  assert.equal(handoffSecret(new URL(first.manifest.start_url).hash), secret);
  assert.equal(first.manifest.start_url, `https://split.example/#handoff=${secret}`, "absolute: a blob: manifest has no address to resolve against");
  assert.equal(first.manifest.id, "https://split.example/", "the same app as before");
  assert.equal(first.manifest.scope, "https://split.example/");
  assert.equal(first.manifest.icons[0].src, "https://split.example/icons/a/192.png");
  assert.equal(first.manifest.name, "My app", "everything else as it was");
  assert.equal(MANIFEST.start_url, "/", "the page's own copy is left alone");
  const again = await runHead({ stored: first.stored });
  assert.equal(again.stored[HANDOFF_SECRET_KEY], secret, "the next load keeps the same secret");
  assert.equal(handoffSecret(new URL(again.manifest.start_url).hash), secret);
});

test("the head script leaves the manifest alone everywhere else", async () => {
  for (const env of [{ standalone: true }, { installedQuery: true }, { touch: 0 }, { safari: false }, { noStorage: true }]) {
    const { href, manifest } = await runHead(env);
    assert.equal(href, "/manifest.webmanifest", JSON.stringify(env));
    assert.equal(manifest, undefined);
  }
  assert.equal((await runHead({ chosen: "/someone-elses.webmanifest" })).href, "/someone-elses.webmanifest", "one it doesn't know, as it is");
});

test("the manifest an earlier script chose is the one the copy is made of", async () => {
  const { manifest } = await runHead({ chosen: "/manifest-b.webmanifest" });
  assert.equal(manifest.name, "B");
  assert.equal((await runHead({ chosen: "/manifest-b.webmanifest", safari: false })).href, "/manifest-b.webmanifest");
});

test("a secret is read from the fragment only when it looks like one", () => {
  const s = newHandoffSecret();
  assert.equal(handoffSecret(`#handoff=${s}`), s);
  assert.equal(handoffSecret(`#a=1&handoff=${s}`), s);
  assert.equal(handoffSecret("#handoff=short"), undefined);
  assert.equal(handoffSecret(""), undefined);
});

test("a sealed link opens only with its own secret", async () => {
  const [a, b] = [await handoffKeys(newHandoffSecret()), await handoffKeys(newHandoffSecret())];
  const blob = await sealHandoff(a.key, "https://x/transfer#abc.def");
  assert.equal(await openHandoff(a.key, blob), "https://x/transfer#abc.def");
  assert.equal(await openHandoff(b.key, blob), undefined);
  assert.notEqual(a.id, b.id);
});

// ---- the server ----

const put = (body: object, ip = "1.2.3.4") => fetch(`${BASE}/api/spaces/handoff`, { method: "PUT", headers: { "content-type": "application/json", "cf-connecting-ip": ip }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, data: (await r.json()) as any }));
const take = (id: string) => req("POST", "/api/spaces/handoff/take", { id });

test("the server hands a handoff out once, and then says it was taken", async () => {
  const { id, proof, key } = await handoffKeys(newHandoffSecret());
  const blob = await sealHandoff(key, "https://x/transfer#abcdefgh.token");
  assert.equal((await take(id)).status, 404, "nothing yet");
  assert.equal((await put({ id, proof, blob })).status, 200);
  const replaced = await sealHandoff(key, "https://x/transfer#abcdefgh.newer");
  assert.equal((await put({ id, proof, blob: replaced })).status, 200, "whoever left it may replace it");
  const got = await take(id);
  assert.equal(got.status, 200);
  assert.equal(await openHandoff(key, got.data.blob), "https://x/transfer#abcdefgh.newer");
  assert.equal((await take(id)).status, 410, "once");
  const again = await put({ id, proof, blob });
  assert.equal(again.status, 410);
  assert.equal(again.data.code, "taken", "the tab that left it learns the app got it");
});

test("only whoever left a handoff may replace it, and nothing odd is kept", async () => {
  const mine = await handoffKeys(newHandoffSecret());
  const theirs = await handoffKeys(newHandoffSecret());
  const blob = await sealHandoff(mine.key, "https://x/transfer#abcdefgh.token");
  assert.equal((await put({ id: mine.id, proof: mine.proof, blob })).status, 200);
  assert.equal((await put({ id: mine.id, proof: theirs.proof, blob: "A".repeat(40) })).status, 403);
  assert.equal(await openHandoff(mine.key, (await take(mine.id)).data.blob), "https://x/transfer#abcdefgh.token");
  assert.equal((await put({ id: "short", proof: mine.proof, blob })).status, 400);
  assert.equal((await put({ id: theirs.id, proof: theirs.proof, blob: "A".repeat(9000) })).status, 400, "too big");
  assert.equal((await put({ id: theirs.id, proof: theirs.proof, blob: "not base64url!" })).status, 400);
  assert.equal((await req("POST", "/api/spaces/handoff/take", { id: "x" })).status, 400);
  assert.equal((await req("GET", "/api/spaces/handoff/take", undefined)).status, 400);
});

test("a handoff is gone an hour after it was left", async () => {
  const { id, proof, key } = await handoffKeys(newHandoffSecret());
  assert.equal((await put({ id, proof, blob: await sealHandoff(key, "https://x/transfer#abcdefgh.t") })).status, 200);
  const now = Date.now;
  Date.now = () => now() + 61 * 60 * 1000;
  try {
    assert.equal((await take(id)).status, 404);
  } finally {
    Date.now = now;
  }
});

test("one IP address may leave only so many handoffs an hour", async () => {
  const { id, proof, key } = await handoffKeys(newHandoffSecret());
  const blob = await sealHandoff(key, "https://x/transfer#abcdefgh.t");
  for (let i = 0; i < HANDOFF_PUTS_PER_IP_HOUR; i++) assert.equal((await put({ id, proof, blob }, "9.9.9.9")).status, 200);
  assert.equal((await put({ id, proof, blob }, "9.9.9.9")).status, 429);
  assert.equal((await put({ id, proof, blob }, "9.9.9.8")).status, 200, "someone else isn't held up");
});

// ---- two devices ----

test("the installed app takes the handoff and is the same member, with a key of its own; Safari stays in", async () => {
  const { id, owner } = await space();
  const group = await req("POST", `/api/spaces/${id}/invites`, { kind: "group", role: "editor" }, owner);
  const safari = await device();
  await safari.joinSpace(`${BASE}/join/${id}#${group.data.token}`, "Dana");
  const before = (await safari.store.space(id))!;

  const secret = newHandoffSecret();
  const posted = await safari.postHandoff(secret, { extra: "rabc" });
  assert.deepEqual(posted, { count: 1, skipped: [] });

  const app = await device();
  const link = await app.takeHandoff(secret);
  assert.ok(link?.startsWith(`${BASE}/transfer#${id}.`), link);
  assert.ok(link!.endsWith(",rabc"), "the app's own part comes along");
  const { added } = await app.acceptTransfer(link!);
  assert.equal(added, 1);
  const there = (await app.store.space(id))!;
  assert.equal(there.me, before.me, "the same member");
  assert.notEqual(there.key, before.key, "with a key of its own");
  assert.equal((await req("GET", `/api/spaces/${id}/ws`, undefined, { memberId: before.me!, key: before.key! })).status, 426, "Safari is still in");
  assert.ok(await Sock.open(id, key({ memberId: there.me!, key: there.key! })), "and so is the app");

  assert.equal(await app.takeHandoff(secret), undefined, "once");
  assert.deepEqual(await safari.postHandoff(secret), { taken: true }, "Safari learns the app has it");
});

test("a tab with nothing shared has nothing to hand off", async () => {
  const lonely = await device();
  await lonely.createLocalSpace("Only here", { name: "Dana" });
  await assert.rejects(lonely.postHandoff(newHandoffSecret()), /no shared spaces/);
});
