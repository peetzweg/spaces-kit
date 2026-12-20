// The kit's client and service worker module with push notifications: a browser's Push API faked in
// front of the real client and server, a fake push service behind them, and the worker's handlers driven
// with fake events.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { beforeEach, test } from "node:test";
import { isPresent, RANK, type Op, type PushMessage } from "../src/protocol.ts";
import { SPACE_DEFAULTS, SpaceDO, generateVapidKeys, type ApplyContext, type Notice, type NotifyContext, type SpaceConfig, type StoredOp } from "../src/server/index.ts";
import { defaultTag, handlePush, notificationFor, readPush } from "../src/sw.ts";
import { BASE, device, pushService, serve, setIntercept, setOffline, settled, until, type Device } from "../src/testing/harness.ts";
import { pushDevice, type PushDevice } from "../src/testing/push.ts";
import { Sock, key, req, space, type Auth } from "../src/testing/wire.ts";

class NotesSpace extends SpaceDO {
  protected override readonly config: SpaceConfig = { ...SPACE_DEFAULTS, inviteRole: "editor" };
  protected canApply(op: Op, ctx: ApplyContext) {
    return RANK[ctx.author.role] >= RANK.editor && op.kind.startsWith("note.");
  }
  protected override notify(ops: readonly StoredOp[], ctx: NotifyContext): Notice[] {
    return ops.some((o) => o.kind === "note.add") ? [{ to: ctx.members().filter(isPresent).map((m) => m.id), data: { notes: 1 }, tag: "notes" }] : [];
  }
}

const vapid = { ...(await generateVapidKeys()), subject: "mailto:ops@example.com" };
const ns = serve(NotesSpace, { env: { SPACES_VAPID_PUBLIC_KEY: vapid.publicKey, SPACES_VAPID_PRIVATE_KEY: vapid.privateKey, SPACES_VAPID_SUBJECT: vapid.subject } });
const rows = (id: string) => ns.db(id).prepare("SELECT * FROM kit_push").all() as { endpoint: string; key_hash: string }[];
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
type Notes = { notes: string[] };
const notes = { initial: { notes: [] } as Notes, apply: (s: Notes) => s };

// ---- a browser's Push API, enough for the client ----

class FakeSubscription {
  constructor(
    readonly device: PushDevice,
    readonly options: { applicationServerKey: ArrayBuffer },
    private readonly manager: FakePushManager,
  ) {}
  get endpoint() {
    return this.device.subscription.endpoint;
  }
  toJSON() {
    return { endpoint: this.endpoint, keys: this.device.subscription.keys };
  }
  async unsubscribe() {
    this.manager.current = null;
    return true;
  }
}
class FakePushManager {
  current: FakeSubscription | null = null;
  subscribes = 0;
  /** The browser can't reach its push service on the next subscribe. */
  failNext = false;
  async getSubscription() {
    return this.current;
  }
  async subscribe({ applicationServerKey }: { applicationServerKey: Uint8Array }) {
    const key = new Uint8Array(applicationServerKey).buffer as ArrayBuffer;
    if (this.current && Buffer.compare(Buffer.from(this.current.options.applicationServerKey), Buffer.from(key)) !== 0) throw Object.assign(new Error("another key"), { name: "InvalidStateError" });
    if (browser.permission === "denied") throw Object.assign(new Error("denied"), { name: "NotAllowedError" });
    browser.permission = "granted";
    if (this.failNext) {
      this.failNext = false;
      throw Object.assign(new Error("Registration failed - push service error"), { name: "AbortError" });
    }
    this.subscribes++;
    this.current ??= new FakeSubscription(await pushDevice(), { applicationServerKey: key }, this);
    return this.current;
  }
}
const browser = { permission: "default" as NotificationPermission, manager: new FakePushManager() };
const registration = { pushManager: browser.manager, getNotifications: async () => [] };
Object.assign(globalThis, {
  PushManager: FakePushManager,
  Notification: {
    get permission() {
      return browser.permission;
    },
    requestPermission: async () => (browser.permission = browser.permission === "denied" ? "denied" : "granted"),
  },
});
Object.defineProperty(globalThis, "navigator", {
  configurable: true,
  value: { userAgent: "test", maxTouchPoints: 0, serviceWorker: { ready: Promise.resolve(registration), getRegistration: async () => registration, addEventListener() {}, removeEventListener() {} } },
});

beforeEach(() => {
  pushService.reset();
  browser.permission = "default";
  browser.manager.current = null;
  browser.manager.failNext = false;
  setOffline(false);
  setIntercept(undefined);
});

/** Counts the PUTs of a subscription to each space from here on (passing them through, or answering with `answer`). */
function countPuts(answer?: (spaceId: string) => Response | undefined) {
  const puts = new Map<string, number>();
  setIntercept((request) => {
    const m = request.method === "PUT" && new URL(request.url).pathname.match(/^\/api\/spaces\/([^/]+)\/push$/);
    if (!m) return undefined;
    puts.set(m[1]!, (puts.get(m[1]!) ?? 0) + 1);
    return answer?.(m[1]!);
  });
  return (spaceId: string) => puts.get(spaceId) ?? 0;
}

/** The key the browser's current subscription was made for. */
const keyOfCurrent = () => Buffer.from(browser.manager.current!.options.applicationServerKey).toString("base64url");

/** Connects afresh, so the space welcomes the device again. */
async function reconnect(c: { close(): void; open(): Promise<unknown>; view: { status: string } }) {
  c.close();
  await c.open();
  assert.ok(await until(() => c.view.status === "live", 3000), "live again");
}

/** Olivia's space with Dana on a device of her own, connected. */
async function withDana() {
  const { id, owner } = await space();
  const group = await req("POST", `/api/spaces/${id}/invites`, { kind: "group", role: "editor" }, owner);
  const d = await device();
  await d.joinSpace(`${BASE}/join/${id}#${group.data.token}`, "Dana");
  const c = d.openSpace(id, notes);
  assert.ok(await c.whenSynced(3000));
  return { id, owner, d, c };
}

test("enable: the browser asks, subscribes for the server's key, and the space has it; Dana hears of Olivia's note", async () => {
  const { id, owner, d } = await withDana();
  assert.equal(d.pushAvailability(), "prompt");
  await d.preparePush();
  assert.equal(await d.enablePush(id), "on");
  assert.equal(d.pushAvailability(), "granted");
  assert.equal(await d.pushWanted(id), true);
  assert.equal(rows(id).length, 1);
  assert.equal(rows(id)[0]!.endpoint, browser.manager.current!.endpoint);
  const o = (await Sock.open(id, key(owner)))!;
  assert.ok((await o.push("note.add", { text: "Taxi" })).ok);
  await settled();
  assert.equal(pushService.pushes.length, 1);
  const message = (await browser.manager.current!.device.read(pushService.pushes[0]!.body)).spacesKit as PushMessage;
  assert.equal(message.author.name, "Olivia");
});

test("declined: denied, nothing stored, nothing wished", async () => {
  const { id, d } = await withDana();
  browser.permission = "denied";
  assert.equal(d.pushAvailability(), "denied");
  assert.equal(await d.enablePush(id), "denied");
  assert.equal(rows(id).length, 0);
  assert.equal(await d.pushWanted(id), false);
});

test("the space lost the subscription (a 410): the next welcome puts it back, without asking", async () => {
  const { id, d, c } = await withDana();
  await d.preparePush();
  assert.equal(await d.enablePush(id), "on");
  ns.db(id).exec("DELETE FROM kit_push");
  const asked = browser.manager.subscribes;
  await reconnect(c);
  assert.ok(await until(() => rows(id).length === 1), "put again on welcome");
  assert.equal(browser.manager.subscribes, asked, "the browser's subscription was reused");
});

test("a welcome that matches puts nothing; a wish turned off deletes what the space still has", async () => {
  const { id, d, c } = await withDana();
  await d.preparePush();
  await d.enablePush(id);
  const before = rows(id)[0]!;
  await reconnect(c);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(rows(id)[0]!.endpoint, before.endpoint);
  // Turned off while the server couldn't be told: the next welcome says it still has one, and it goes.
  await d.store.patchSpace(id, { push: false });
  await reconnect(c);
  assert.ok(await until(() => rows(id).length === 0), "deleted on welcome");
});

test("disable: no row, no wish, and the browser's subscription goes when no space wants it", async () => {
  const { id, d } = await withDana();
  await d.preparePush();
  await d.enablePush(id);
  await d.disablePush(id);
  assert.equal(rows(id).length, 0);
  assert.equal(await d.pushWanted(id), false);
  assert.equal(browser.manager.current, null);
});

test("the browser couldn't reach its push service: failed, but the wish is kept and the next welcome subscribes", async () => {
  const { id, d, c } = await withDana();
  await d.preparePush();
  browser.manager.failNext = true;
  assert.equal(await d.enablePush(id), "failed");
  assert.equal(await d.pushWanted(id), true, "the switch stays on, and means it");
  assert.equal(rows(id).length, 0);
  await reconnect(c);
  assert.ok(await until(() => rows(id).length === 1), "subscribed and stored on the next connect");
  assert.equal(rows(id)[0]!.endpoint, browser.manager.current?.endpoint);
});

test("forgetting a space while offline: the browser's subscription is replaced, so the space's copy stops working", async () => {
  const { id, d } = await withDana();
  await d.preparePush();
  await d.enablePush(id);
  const before = browser.manager.current!.endpoint;
  setOffline(true);
  await d.forgetSpace(id);
  setOffline(false);
  assert.equal(rows(id).length, 1, "the space couldn't be told");
  assert.notEqual(browser.manager.current?.endpoint, before, "but what it has is dead now (the push service answers 410)");
});

test("forgetting a space here stops its pushes (the key itself stays valid)", async () => {
  const { id, d } = await withDana();
  await d.preparePush();
  await d.enablePush(id);
  await d.forgetSpace(id);
  assert.equal(rows(id).length, 0);
});

test("the server's key changed: the old subscription is replaced and the space gets the new endpoint", async () => {
  const { id, d, c } = await withDana();
  await d.preparePush();
  await d.enablePush(id);
  const oldEndpoint = browser.manager.current!.endpoint;
  // A subscription made for another key: the browser has one for a key the server no longer signs with.
  browser.manager.current = new FakeSubscription(await pushDevice(), { applicationServerKey: new Uint8Array(65).fill(4).buffer as ArrayBuffer }, browser.manager);
  ns.db(id).exec("UPDATE kit_push SET endpoint_hash = 'stale'");
  await reconnect(c);
  assert.ok(await until(() => rows(id)[0]?.endpoint === browser.manager.current?.endpoint && rows(id)[0]?.endpoint !== oldEndpoint));
  assert.equal(rows(id)[0]!.key_hash, hash((await d.store.space(id))!.key!));
});

/** Dana's device in a space of Olivia's, joined over HTTP; no socket opened, so no welcome has told it anything. */
async function danaJoins(d: Device, id: string, owner: Auth) {
  const link = await req("POST", `/api/spaces/${id}/invites`, { kind: "group", role: "editor" }, owner);
  await d.joinSpace(`${BASE}/join/${id}#${link.data.token}`, "Dana");
}

test("syncPush tells every space that wants pushes about a new subscription, not only those with a socket open", async () => {
  const { id, d, c } = await withDana();
  const other = await space();
  await danaJoins(d, other.id, other.owner);
  await d.preparePush();
  assert.equal(await d.enablePush(id), "on");
  assert.equal(await d.enablePush(other.id), "on");
  c.close();
  // The browser lost its subscription (cleared site data, the push service expired it).
  browser.manager.current = null;
  await d.syncPush();
  const now = browser.manager.current!.endpoint;
  assert.ok(now);
  assert.equal(rows(id)[0]!.endpoint, now);
  assert.equal(rows(other.id)[0]!.endpoint, now, "the space whose socket isn't open has it too");
  // Told already: nothing put again.
  const at = (ns.db(other.id).prepare("SELECT created_at FROM kit_push").get() as { created_at: number }).created_at;
  await new Promise((r) => setTimeout(r, 5));
  await d.syncPush();
  assert.equal((ns.db(other.id).prepare("SELECT created_at FROM kit_push").get() as { created_at: number }).created_at, at);
});

test("a new subscription is put to each space once, however many paths notice it at the same moment", async () => {
  const { id, d, c } = await withDana();
  const other = await space();
  await danaJoins(d, other.id, other.owner);
  await d.preparePush();
  await d.enablePush(id);
  await d.enablePush(other.id);
  c.close();
  browser.manager.current = null;
  const puts = countPuts();
  // Both at once: the new subscription itself and the round over every space.
  await Promise.all([d.syncPush(), d.syncPush()]);
  assert.equal(puts(id), 1);
  assert.equal(puts(other.id), 1);
  assert.equal(rows(other.id)[0]!.endpoint, browser.manager.current!.endpoint);
});

test("a space that refuses the subscription (400, 403) isn't asked again in the background while the page is open", async () => {
  const { id, d, c } = await withDana();
  const other = await space();
  await danaJoins(d, other.id, other.owner);
  await d.preparePush();
  await d.enablePush(id);
  await d.enablePush(other.id);
  c.close();
  browser.manager.current = null;
  const puts = countPuts((spaceId) => (spaceId === other.id ? Response.json({ error: "not a push service this server knows" }, { status: 400 }) : undefined));
  await d.syncPush();
  await d.syncPush();
  await d.preparePush();
  assert.equal(puts(other.id), 1, "asked once");
  assert.equal(puts(id), 1, "the other space has it");
});

test("a background put answered 409 push-key: the page forgets its key, and the next round subscribes for the new one", async () => {
  const { id, d, c } = await withDana();
  await d.preparePush();
  await d.enablePush(id);
  c.close();
  const env = ns.env as Record<string, unknown>;
  const saved = { ...env };
  const next = await generateVapidKeys();
  Object.assign(env, { SPACES_VAPID_PUBLIC_KEY: next.publicKey, SPACES_VAPID_PRIVATE_KEY: next.privateKey });
  ns.restart(id);
  try {
    browser.manager.current = null;
    await d.syncPush();
    assert.notEqual(keyOfCurrent(), next.publicKey, "first with the key the page had: the space says it's old");
    await d.syncPush();
    assert.equal(keyOfCurrent(), next.publicKey, "then with the new one");
    assert.ok(await until(() => rows(id)[0]?.endpoint === browser.manager.current?.endpoint));
  } finally {
    Object.assign(env, saved);
    ns.restart(id);
  }
});

test("forgetting a space that already removed this device (403): nothing to stop, so the subscription stays", async () => {
  const { id, owner, d, c } = await withDana();
  await d.preparePush();
  await d.enablePush(id);
  const before = browser.manager.current!.endpoint;
  const dana = (await d.store.space(id))!.me!;
  // Her phone is away: it doesn't hear of it, and still takes the space for one it's in.
  c.close();
  const o = (await Sock.open(id, key(owner)))!;
  assert.ok((await o.push("member.remove", { memberId: dana })).ok);
  assert.equal(rows(id).length, 0, "the space dropped it with her key");
  await d.forgetSpace(id);
  assert.equal(browser.manager.current?.endpoint, before, "not replaced: other spaces keep using it");
});

test("the server's key couldn't be fetched (offline): failed, not unsupported, and the wish is kept", async () => {
  const { id, owner } = await space();
  const d = await device();
  await danaJoins(d, id, owner);
  setOffline(true);
  assert.equal(await d.enablePush(id), "failed");
  assert.equal(await d.pushWanted(id), true);
  assert.equal(d.pushAvailability(), "granted", "nothing says the server can't");
  setOffline(false);
  await d.syncPush();
  assert.equal(rows(id).length, 1, "stored once the server could be reached");
});

test("a key the page had from before a rotation: the 409 is answered by subscribing for the new key, once", async () => {
  const { id, d, c } = await withDana();
  await d.preparePush();
  c.close();
  const env = ns.env as Record<string, unknown>;
  const saved = { ...env };
  const next = await generateVapidKeys();
  Object.assign(env, { SPACES_VAPID_PUBLIC_KEY: next.publicKey, SPACES_VAPID_PRIVATE_KEY: next.privateKey });
  ns.restart(id);
  try {
    assert.equal(await d.enablePush(id), "on");
    assert.equal(keyOfCurrent(), next.publicKey, "subscribed for the new key");
    assert.equal(rows(id)[0]!.endpoint, browser.manager.current!.endpoint);
  } finally {
    Object.assign(env, saved);
    ns.restart(id);
  }
});

test("no service worker (vite dev, a failed registration): enable doesn't hang, it fails and keeps the wish", async () => {
  const { id, owner } = await space();
  const d = await device();
  d.configure({ serviceWorkerWaitMs: 30 });
  await danaJoins(d, id, owner);
  const sw = (globalThis.navigator as unknown as { serviceWorker: { ready: Promise<unknown> } }).serviceWorker;
  const ready = sw.ready;
  sw.ready = new Promise(() => {});
  try {
    assert.equal(await d.enablePush(id), "failed");
    assert.equal(await d.pushWanted(id), true);
  } finally {
    sw.ready = ready;
  }
});

test("disabled offline, then forgotten offline, while another space still wants pushes: the subscription is replaced anyway", async () => {
  const { id, d, c } = await withDana();
  const other = await space();
  await danaJoins(d, other.id, other.owner);
  await d.preparePush();
  await d.enablePush(id);
  await d.enablePush(other.id);
  c.close();
  const before = browser.manager.current!.endpoint;
  setOffline(true);
  await d.disablePush(id);
  assert.equal(browser.manager.current?.endpoint, before, "kept: the other space wants it");
  await d.forgetSpace(id);
  setOffline(false);
  assert.equal(rows(id)[0]?.endpoint, before, "the space couldn't be told");
  assert.notEqual(browser.manager.current?.endpoint, before, "but what it has is dead now");
  await d.syncPush();
  assert.equal(rows(other.id)[0]!.endpoint, browser.manager.current!.endpoint, "the other space has the new one");
});

test("a server without push keys: once it has said so, push is unsupported and the switch isn't offered", async () => {
  const env = ns.env as Record<string, unknown>;
  const saved = { ...env };
  delete env.SPACES_VAPID_PRIVATE_KEY;
  try {
    const { id, owner } = await space();
    const d = await device();
    await danaJoins(d, id, owner);
    assert.equal(d.pushAvailability(), "prompt", "not asked yet");
    await d.preparePush();
    assert.equal(d.pushAvailability(), "unsupported");
    assert.equal(await d.enablePush(id), "unsupported");
    assert.equal(browser.permission, "default", "nobody was asked");
  } finally {
    Object.assign(env, saved);
  }
});

test("in Node, without a browser's Push API: unsupported, and nothing breaks", async () => {
  const saved = (globalThis as { PushManager?: unknown }).PushManager;
  delete (globalThis as { PushManager?: unknown }).PushManager;
  try {
    const d = await device();
    assert.equal(d.pushAvailability(), "unsupported");
    assert.equal(await d.enablePush("whatever"), "unsupported");
    await d.syncPush();
  } finally {
    (globalThis as { PushManager?: unknown }).PushManager = saved;
  }
});

// ---- the service worker module ----

const message: PushMessage = { v: 1, space: { id: "s1", title: "Lisbon trip" }, to: "m2", author: { id: "m1", name: "Anna" }, tag: "expenses", seq: 7, notices: [{ data: { what: "Taxi" } }] };

test("readPush takes the kit's messages only", () => {
  assert.deepEqual(readPush({ spacesKit: message }), message);
  assert.equal(readPush({ title: "someone else's" }), undefined);
  assert.equal(readPush({ spacesKit: { ...message, v: 2 } }), undefined);
  assert.equal(readPush(null), undefined);
});

test("notificationFor: the app's words, the tag per space, and where a tap goes; the generic one when render fails", async () => {
  const render = (m: PushMessage) => ({ title: `${m.author.name} added ${(m.notices[0]!.data as { what: string }).what}`, url: `/g/${m.space.id}` });
  const n = await notificationFor(message, { shown: [], focused: false }, { render });
  assert.equal(n.title, "Anna added Taxi");
  assert.equal(n.options.tag, defaultTag(message));
  assert.deepEqual(n.options.data, { url: "/g/s1", spacesKit: { space: { id: "s1" }, tag: "expenses" } });
  const thrown = await notificationFor(message, { shown: [], focused: false }, { render: () => { throw new Error("unknown data"); } });
  assert.equal(thrown.title, "Lisbon trip", "something is always shown");
  const nothing = await notificationFor(undefined, { shown: [], focused: false }, { render });
  assert.equal(nothing.title, "New activity");
});

test("handlePush: a push always shows a notification and sets the badge; a tap focuses an open window and passes the url", async () => {
  const listeners: Record<string, (e: any) => void> = {};
  const shown: { title: string; options: NotificationOptions; data: unknown; close(): void }[] = [];
  const posted: unknown[] = [];
  const opened: string[] = [];
  let badge: number | undefined;
  const window = { focused: true, focus: async () => {}, postMessage: (m: unknown) => posted.push(m) };
  // The app's own notification, already on screen: not counted in the badge.
  shown.push({ title: "the app's own", options: {}, data: { mine: true }, close() {} });
  const windows: (typeof window)[] = [];
  const scope = {
    registration: {
      scope: "https://app.example/",
      showNotification: async (title: string, options: NotificationOptions) => void shown.push({ title, options, data: options.data, close() {} }),
      getNotifications: async () => shown as unknown as Notification[],
    },
    clients: { matchAll: async () => windows, openWindow: async (url: string) => void opened.push(url) },
    addEventListener: (type: string, fn: (e: any) => void) => (listeners[type] = fn),
  };
  const savedNav = globalThis.navigator;
  Object.assign(globalThis, { registration: scope.registration, clients: scope.clients, addEventListener: scope.addEventListener });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { setAppBadge: async (n: number) => void (badge = n), clearAppBadge: async () => void (badge = 0) } });
  try {
    handlePush({ render: (m) => ({ title: `${m.author.name} added something`, url: `/g/${m.space.id}` }) });
    const wait: Promise<unknown>[] = [];
    listeners.push!({ data: { json: () => ({ spacesKit: message }) }, waitUntil: (p: Promise<unknown>) => wait.push(p) });
    listeners.push!({ data: { json: () => { throw new SyntaxError("not json"); } }, waitUntil: (p: Promise<unknown>) => wait.push(p) });
    await Promise.all(wait);
    assert.deepEqual(shown.map((s) => s.title).sort(), ["Anna added something", "New activity", "the app's own"]);
    assert.equal(badge, 2, "the kit's notifications only");
    // Tapped with no window open: one opens at the url.
    listeners.notificationclick!({ notification: shown.find((s) => s.title.startsWith("Anna")), waitUntil: (p: Promise<unknown>) => wait.push(p) });
    await Promise.all(wait);
    assert.deepEqual(opened, ["/g/s1"]);
    // Tapped with a window open: it's focused and told where to go.
    windows.push(window);
    listeners.notificationclick!({ notification: shown.find((s) => s.title.startsWith("Anna")), waitUntil: (p: Promise<unknown>) => wait.push(p) });
    await Promise.all(wait);
    assert.deepEqual(posted, [{ type: "spaces-kit:push-open", url: "/g/s1", spaceId: "s1" }]);
  } finally {
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: savedNav });
  }
});

test("handlePush: options the browser refuses still show something; the app's own notifications and other pages are left alone", async () => {
  const listeners: Record<string, (e: any) => void> = {};
  const shown: { title: string; options: NotificationOptions }[] = [];
  const posted: unknown[] = [];
  const opened: string[] = [];
  const other = { url: "https://app.example/elsewhere/", focused: true, focus: async () => {}, postMessage: (m: unknown) => posted.push(["other", m]) };
  const scope = {
    registration: {
      scope: "https://app.example/app/",
      showNotification: async (title: string, options: NotificationOptions) => {
        if ((options as { actions?: unknown[] }).actions) throw new TypeError("too many actions");
        shown.push({ title, options });
      },
      // Throws rather than rejects.
      getNotifications: () => {
        throw new Error("not now");
      },
    },
    clients: { matchAll: async () => [other], openWindow: async (url: string) => void opened.push(url) },
    addEventListener: (type: string, fn: (e: any) => void) => (listeners[type] = fn),
  };
  Object.assign(globalThis, { registration: scope.registration, clients: scope.clients, addEventListener: scope.addEventListener });
  handlePush({ render: () => ({ title: "Fancy", actions: [{ action: "a", title: "A" }], data: { app: "maybe the trouble" } } as never), badge: false });
  const wait: Promise<unknown>[] = [];
  listeners.push!({ data: { json: () => ({ spacesKit: message }) }, waitUntil: (p: Promise<unknown>) => wait.push(p) });
  await Promise.all(wait);
  assert.deepEqual(shown.map((n) => n.title), ["Lisbon trip"], "the plain one, after the fancy one was refused");
  assert.deepEqual(shown[0]!.options.data, { url: "https://app.example/app/", spacesKit: { space: { id: "s1" }, tag: "expenses" } }, "only the kit's own data");
  // The app's own notification: not the kit's to handle.
  let closed = false;
  listeners.notificationclick!({ notification: { data: { url: "/mine" }, close: () => (closed = true) }, waitUntil: (p: Promise<unknown>) => wait.push(p) });
  assert.equal(closed, false);
  // The kit's, with only a page outside the app open: a window of the app is opened instead.
  listeners.notificationclick!({ notification: { data: shown[0]!.options.data, close() {} }, waitUntil: (p: Promise<unknown>) => wait.push(p) });
  await Promise.all(wait);
  assert.deepEqual(posted, []);
  assert.deepEqual(opened, ["https://app.example/app/"]);
});
