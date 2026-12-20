/**
 * The kit's server and client in one Node process, with nothing faked that the kit decides on.
 *
 * - A Durable Object is the real `SpaceDO` subclass over Node's own SQLite (`node:sqlite`), with the
 *   few parts of `DurableObjectState` the kit uses: `storage.sql`, `transactionSync`, `deleteAll`, the
 *   alarm (`setAlarm`, `getAlarm`, `deleteAlarm`; it fires when a test says so: `Namespace.fireAlarm`),
 *   and hibernatable sockets with tags and attachments.
 * - The Worker is the real `handleSpacesApi`, reached through `globalThis.fetch` for one made-up origin.
 * - A socket is a pair of in-memory ends: the client's is a `WebSocket` for partysocket, the server's
 *   is what the Durable Object sees. Messages are delivered on the next turn, in order.
 * - A device is a fresh copy of the kit's client module with its own `fileStorage` directory.
 *
 * Run with `--import spaces-kit/testing/register` (in this package, `./testing/register.mjs`),
 * which maps `cloudflare:workers` to a stand-in.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { handleSpacesApi, type SpaceDO } from "../server/index.js";
import { fileStorage } from "../node.js";
import type { ReceivedPush } from "./push.js";

export const BASE = "http://spaces.test";

// ---- storage ----

class Cursor<T> implements Iterable<T> {
  constructor(private readonly rows: T[]) {}
  toArray() {
    return this.rows;
  }
  one() {
    if (this.rows.length !== 1) throw new Error(`expected exactly one row, got ${this.rows.length}`);
    return this.rows[0]!;
  }
  [Symbol.iterator]() {
    return this.rows[Symbol.iterator]();
  }
}

class Sql {
  constructor(private readonly db: DatabaseSync) {}
  exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]): Cursor<T> {
    // Several statements in one call (the kit's CREATE TABLEs) run as a script, like the runtime does.
    if (query.split(";").filter((s) => s.trim()).length > 1) {
      if (bindings.length) throw new Error("bindings with several statements");
      this.db.exec(query);
      return new Cursor<T>([]);
    }
    const rows = this.db.prepare(query).all(...(bindings as never[]));
    return new Cursor(rows.map((r) => ({ ...r }) as T));
  }
  get databaseSize() {
    const pages = this.db.prepare("PRAGMA page_count").get() as { page_count: number };
    const size = this.db.prepare("PRAGMA page_size").get() as { page_size: number };
    return pages.page_count * size.page_size;
  }
}

/** The client end of a socket: what partysocket holds. */
export class FakeWebSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;
  readyState = 0;
  binaryType = "blob";
  protocol = "";
  server?: ServerSocket;

  constructor(
    readonly url: string,
    protocols?: string | string[],
  ) {
    super();
    const headers = new Headers({ Upgrade: "websocket", "sec-websocket-protocol": [protocols ?? []].flat().join(", ") });
    setTimeout(async () => {
      const res = await route(new Request(url.replace(/^ws/, "http"), { headers })).catch(() => undefined);
      const end = (res as (Response & { webSocket?: ClientEnd }) | undefined)?.webSocket;
      if (this.readyState === 3) return end?.server.close(1000, "client gave up");
      if (res?.status !== 101 || !end) {
        this.readyState = 3;
        this.dispatchEvent(new Event("error"));
        this.dispatchEvent(closeEvent(1006, ""));
        return;
      }
      this.server = end.server;
      end.server.peer = this;
      this.protocol = "spaces.v1";
      this.readyState = 1;
      this.dispatchEvent(new Event("open"));
    });
  }

  send(data: string) {
    if (this.readyState !== 1) throw new Error("socket not open");
    const server = this.server!;
    setTimeout(() => {
      if (!server.closed) void server.state.object?.webSocketMessage(server as unknown as WebSocket, data);
    });
  }

  close(code = 1000, reason = "") {
    if (this.readyState >= 2) return;
    this.readyState = 3;
    const server = this.server;
    if (server && !server.closed) {
      server.detach();
      void server.state.object?.webSocketClose(server as unknown as WebSocket, code, reason);
    }
    setTimeout(() => this.dispatchEvent(closeEvent(code, reason)));
  }

  /** The connection drops without a close frame: a phone going into a tunnel. */
  drop() {
    if (this.readyState >= 2) return;
    this.server?.detach();
    this.readyState = 3;
    setTimeout(() => this.dispatchEvent(closeEvent(1006, "")));
  }
}

const closeEvent = (code: number, reason: string) => Object.assign(new Event("close"), { code, reason, wasClean: code !== 1006 });

/** The server end: what the Durable Object's hibernation API hands around. */
class ServerSocket {
  tags: string[] = [];
  closed = false;
  peer?: FakeWebSocket;
  private attachment: unknown;
  /** Set when the Durable Object accepts it. */
  state!: State;
  serializeAttachment(value: unknown) {
    this.attachment = structuredClone(value);
  }
  deserializeAttachment() {
    return this.attachment;
  }
  send(text: string) {
    if (this.closed) throw new Error("socket closed");
    const peer = this.peer;
    setTimeout(() => peer && peer.readyState === 1 && peer.dispatchEvent(Object.assign(new Event("message"), { data: text })));
  }
  close(code = 1000, reason = "") {
    if (this.closed) return;
    this.detach();
    const peer = this.peer;
    if (peer && peer.readyState < 2) {
      peer.readyState = 3;
      setTimeout(() => peer.dispatchEvent(closeEvent(code, reason)));
    }
  }
  detach() {
    this.closed = true;
    this.state.sockets = this.state.sockets.filter((s) => s !== this);
  }
}

type ClientEnd = { server: ServerSocket };

class State {
  sockets: ServerSocket[] = [];
  object?: SpaceDO;
  /** When the alarm is set for, like the runtime's: one per object, kept across restarts. */
  alarm: number | null = null;
  readonly storage;
  private depth = 0;
  constructor(readonly db: DatabaseSync) {
    const sql = new Sql(db);
    this.storage = {
      sql,
      transactionSync: <T>(fn: () => T): T => {
        const name = `sp${this.depth++}`;
        db.exec(`SAVEPOINT ${name}`);
        try {
          const result = fn();
          db.exec(`RELEASE ${name}`);
          return result;
        } catch (e) {
          db.exec(`ROLLBACK TO ${name}`);
          db.exec(`RELEASE ${name}`);
          throw e;
        } finally {
          this.depth--;
        }
      },
      deleteAll: async () => {
        const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[];
        for (const { name } of tables) db.exec(`DROP TABLE "${name}"`);
      },
      setAlarm: async (at: number | Date) => void (this.alarm = Number(at)),
      getAlarm: async () => this.alarm,
      deleteAlarm: async () => void (this.alarm = null),
    };
  }
  /** Work the object keeps going after a request (pushes): `settled()` waits for it. */
  waitUntil(promise: Promise<unknown>) {
    const p = promise.catch((e) => console.error("waitUntil rejected", e)).finally(() => pending.delete(p));
    pending.add(p);
  }
  acceptWebSocket(ws: ServerSocket, tags: string[] = []) {
    ws.state = this;
    ws.tags = tags;
    this.sockets.push(ws);
  }
  getWebSockets(tag?: string) {
    return this.sockets.filter((s) => !tag || s.tags.includes(tag));
  }
}

// What the runtime has and Node doesn't: a socket pair, and a 101 response that carries one.
(globalThis as Record<string, unknown>).WebSocketPair = class {
  0: ClientEnd;
  1: ServerSocket;
  constructor() {
    const server = new ServerSocket();
    this[0] = { server };
    this[1] = server;
  }
};
const NodeResponse = globalThis.Response;
class Response101 extends NodeResponse {
  constructor(body?: BodyInit | null, init?: ResponseInit & { webSocket?: unknown }) {
    if (init?.status !== 101) {
      super(body, init);
      return;
    }
    super(null, { ...init, status: 200 });
    Object.defineProperties(this, { status: { value: 101 }, webSocket: { value: init.webSocket } });
  }
  static override json(data: unknown, init?: ResponseInit) {
    return NodeResponse.json(data, init);
  }
}
globalThis.Response = Response101 as unknown as typeof Response;

// ---- the Worker ----

type SpaceClass = new (ctx: never, env: never) => SpaceDO;

/** One Durable Object namespace: an object per name, each with its own database that outlives the object. */
export class Namespace {
  private dbs = new Map<string, DatabaseSync>();
  private states = new Map<string, State>();
  constructor(
    private Class: SpaceClass,
    /** The Worker's environment, as every object of the namespace sees it (the push keys, say). */
    readonly env: Record<string, unknown> = {},
  ) {}
  idFromName(name: string) {
    return name;
  }
  get(id: string): SpaceDO {
    let state = this.states.get(id);
    if (!state?.object) {
      if (!this.dbs.has(id)) this.dbs.set(id, new DatabaseSync(":memory:"));
      state ??= new State(this.dbs.get(id)!);
      this.states.set(id, state);
      state.object = new this.Class(state as never, this.env as never);
    }
    return state.object;
  }
  /** The object is evicted and woken again over the same database: what happens after a deploy or hibernation. */
  restart(id: string) {
    const state = this.states.get(id);
    if (state) state.object = undefined;
  }
  /** When the object's alarm is set for, or null. */
  alarmAt(id: string) {
    return this.states.get(id)?.alarm ?? null;
  }
  /** Take the object's alarm away, as if it had never been set (a space stored by an older version). */
  clearAlarm(id: string) {
    const state = this.states.get(id);
    if (state) state.alarm = null;
  }
  /**
   * Fire the object's alarm now, as the runtime would at its time (move `Date.now` there first to be
   * true to it). Woken first if it was evicted. Returns false if no alarm was set.
   */
  async fireAlarm(id: string) {
    const state = this.states.get(id);
    if (state?.alarm == null) return false;
    state.alarm = null;
    await this.get(id).alarm();
    return true;
  }
  /** The database under a space, for checking what's stored or shaping data like an older version's. */
  db(id: string) {
    if (!this.dbs.has(id)) this.dbs.set(id, new DatabaseSync(":memory:"));
    return this.dbs.get(id)!;
  }
  sockets(id: string) {
    return this.states.get(id)?.sockets ?? [];
  }
}

let namespace: Namespace | undefined;
/**
 * Set to answer requests some other way: a bad deploy, a firewall page. Return undefined to pass
 * through; throw to fail like a network that's down for this request.
 */
export let intercept: ((request: Request) => Response | undefined) | undefined;
export const setIntercept = (fn: typeof intercept) => (intercept = fn);
/** No network: every request and new socket fails like a phone in airplane mode. */
export let offline = false;
export const setOffline = (value: boolean) => (offline = value);

async function route(request: Request): Promise<Response> {
  if (offline) throw new TypeError("fetch failed");
  const instead = intercept?.(request);
  if (instead) return instead;
  return (await handleSpacesApi(request, namespace!.env, namespace as never, { createLimit: false })) ?? new NodeResponse("not found", { status: 404 });
}

/** What objects are still doing after their requests (`State.waitUntil`). */
const pending = new Set<Promise<unknown>>();
/** Waits until no object has work left in the background: every push of the batches so far is sent. */
export async function settled() {
  while (pending.size) await Promise.all(pending);
}

/**
 * The push services, in-process: every request to a push service's host is recorded in `pushes` and
 * answered by `answer` (201 unless it says otherwise), never sent anywhere.
 */
export const pushService = {
  pushes: [] as ReceivedPush[],
  answer: (_push: ReceivedPush): number | undefined => undefined,
  /** Forget what was received and answer everything with 201 again. */
  reset() {
    this.pushes = [];
    this.answer = () => undefined;
  },
};
const PUSH_HOST = /^https:\/\/([a-z0-9-]+\.)*(fcm\.googleapis\.com|android\.googleapis\.com|updates\.push\.services\.mozilla\.com|push\.apple\.com|notify\.windows\.com)\//;

async function receivePush(request: Request): Promise<Response> {
  const push: ReceivedPush = { endpoint: request.url, headers: Object.fromEntries(request.headers), body: new Uint8Array(await request.arrayBuffer()) };
  pushService.pushes.push(push);
  const status = pushService.answer(push) ?? 201;
  return new NodeResponse(status === 201 ? null : `status ${status}`, { status });
}

/**
 * Start a server for `Class`: the Worker answers fetches to `BASE`, sockets connect to it. `env` is
 * the Worker's environment (for push: `SPACES_VAPID_*`); requests to push services go to `pushService`.
 */
export function serve(Class: SpaceClass, { env = {} }: { env?: Record<string, unknown> } = {}) {
  namespace = new Namespace(Class, env);
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.url.startsWith(BASE)) return route(request);
    if (PUSH_HOST.test(request.url)) return receivePush(request);
    return realFetch(input, init);
  }) as typeof fetch;
  (globalThis as Record<string, unknown>).WebSocket = FakeWebSocket;
  return namespace;
}

// ---- devices ----

let devices = 0;

/** A device: its own copy of the kit's client, with its own storage. */
export async function device() {
  // A fresh copy of the module per device: the same file under another URL. From the source (in this repo,
  // with tsx) it's index.ts beside this file's folder; from the built package, index.js.
  const ext = import.meta.url.endsWith(".ts") ? "ts" : "js";
  const url = new URL(`../client/index.${ext}?device=${++devices}`, import.meta.url).href;
  const client = (await import(url)) as typeof import("../client/index.js");
  const dir = mkdtempSync(join(tmpdir(), "spaces-kit-test-"));
  client.configure({ baseUrl: BASE, storage: fileStorage(dir) });
  return Object.assign(Object.create(client) as typeof client, { dir });
}

export type Device = Awaited<ReturnType<typeof device>>;

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Wait until `check` returns something truthy, or give up after `ms`. */
export async function until<T>(check: () => T | Promise<T>, ms = 3000): Promise<T | undefined> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value || Date.now() > deadline) return value || undefined;
    await sleep(10);
  }
}
