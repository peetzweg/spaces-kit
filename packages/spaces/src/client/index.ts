import ReconnectingWebSocket from "partysocket/ws";
import { PUSH_OPEN_MESSAGE, type PushState } from "../protocol.js";
import {
  CLOSE,
  WS_PROTOCOL,
  applyMemberOp,
  cleanName,
  isInformationalKind,
  isSystemKind,
  type Invite,
  type InviteKind,
  type InviteOptions,
  type InvitePreview,
  type Member,
  type MemberAuth,
  type Op,
  type Role,
  type ServerMsg,
  type SpaceInfo,
} from "../protocol.js";
import { indexedDbStorage, type LocalSpace, type RejectedOp, type SpaceStorage, type StoredOp } from "./store.js";
import { handoffKeys, openHandoff, sealHandoff } from "../handoff.js";

export { indexedDbStorage, type LocalSpace, type RejectedOp, type SpaceStorage, type StoredOp } from "./store.js";

let storage: SpaceStorage = indexedDbStorage;
let baseUrl = "";
/** How long push notifications wait for the service worker: `ready` never settles without one (vite dev, a failed registration). */
let workerWaitMs = 10_000;

/**
 * Where the server is and where this device keeps its data. A browser page served by the app's Worker
 * needs neither. Anything else does: a CLI, a script, a page on another host.
 *
 * - `baseUrl`: the app's origin, e.g. `https://my-app.example`. Used for API calls, the socket, and the
 *   links this client makes.
 * - `storage`: see `SpaceStorage`. `fileStorage(dir)` from `spaces-kit/node` for Node.
 * - `serviceWorkerWaitMs`: how long push notifications wait for the page's service worker before giving
 *   up (`enablePush` then answers `failed`). Default 10 seconds.
 *
 * One configuration per process (or page); call it before anything else.
 */
export function configure(options: { baseUrl?: string; storage?: SpaceStorage; serviceWorkerWaitMs?: number }) {
  if (options.baseUrl !== undefined) baseUrl = options.baseUrl.replace(/\/+$/, "");
  if (options.storage) storage = options.storage;
  if (options.serviceWorkerWaitMs !== undefined) workerWaitMs = Math.max(0, options.serviceWorkerWaitMs);
}

/** This device's storage, whichever is configured. Apps mostly read `store.spaces()`. */
export const store: SpaceStorage = new Proxy({} as SpaceStorage, { get: (_, method) => storage[method as keyof SpaceStorage] });

/** What's in a browser and missing elsewhere. */
const page = globalThis as { location?: { origin: string; pathname: string; hash: string } };

/** The app's origin: configured, or the page's. */
function origin() {
  const url = baseUrl || page.location?.origin;
  if (!url) throw new Error("spaces-kit: outside a browser, call configure({ baseUrl }) first");
  return url;
}

/** crypto.randomUUID needs a secure context; a phone on http://192.168.x.y isn't one. */
export const uid = () => globalThis.crypto?.randomUUID?.() ?? randomHex(16);

const randomHex = (bytes: number) => [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
const randomToken = (bytes: number) =>
  btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(bytes)))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** A fresh member id and its secret key. Made here, on the device; the space only ever stores the key's hash. */
const newMemberAuth = (): MemberAuth => ({ memberId: randomToken(16), key: randomToken(32) });

const bearer = (space: Pick<LocalSpace, "me" | "key"> | undefined) => (space?.me && space.key ? `Bearer ${space.me}.${space.key}` : undefined);

/** One request to the spaces API, as this device's member of `spaceId` if it is one. */
async function request(method: string, spaceId: string, path = "", body?: unknown): Promise<Response> {
  const space = await store.space(spaceId);
  const authorization = bearer(space) ?? (space?.viewToken ? `View ${space.viewToken}` : undefined);
  const res = await fetch(`${origin()}/api/spaces/${spaceId}${path}`, {
    method,
    headers: { ...(authorization ? { authorization } : {}), ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.ok) return res;
  const data = (await res.json().catch(() => ({}))) as { error?: string; code?: string; why?: string; retryAfter?: number };
  const retryAfter = Number(data.retryAfter ?? res.headers.get("retry-after")) || undefined;
  throw Object.assign(new Error(data.error ?? (res.statusText || `HTTP ${res.status}`)), { status: res.status, ...(data.code ? { code: data.code } : {}), ...(data.why ? { why: data.why } : {}), ...(retryAfter ? { retryAfter } : {}) });
}

/**
 * An error from `api`: the HTTP status, and the space's verdict when it gave one (`removed`, `deleted`, …),
 * with `why` for a space that deleted itself (`unused`). `retryAfter`: seconds until it will work, for
 * a `429`. `limit: "create"` marks the one from creating a space (over the per-address limit:
 * `isCreateLimit`), as opposed to making links too fast.
 */
export type ApiError = Error & { status?: number; code?: string; why?: string; retryAfter?: number; limit?: "create" };

/**
 * Whether an error is the server's limit on new spaces from this address, and if so, in how many whole
 * minutes (at least 1) the next one will go through: "You can make another group in 23 minutes".
 * The space stays on this device meanwhile, as it was; sharing it again then puts it on the server.
 * Only for an error from creating a space (`publishSpace`, `shareSpace`, `api.create`): another `429`,
 * such as links made too fast, isn't this.
 */
export function isCreateLimit(e: unknown): { minutes: number } | undefined {
  const { status, retryAfter, limit } = (e ?? {}) as ApiError;
  if (status !== 429 || limit !== "create") return undefined;
  return { minutes: Math.max(1, Math.ceil((retryAfter ?? 3600) / 60)) };
}

/**
 * What `joinSpace` (and so `acceptLink` and `useInvite`'s `accept`) throws when a link is for another
 * member of a space this device is already in: a device or transfer link someone else made, or a claim
 * link opened without `switchMember`. Nothing changed: the link is unused, and this device is who it
 * was. `member` is who that is (`name` as far as this device knows it), to say so: "This link is for
 * another member of this list. You are already in it as Anna."
 */
export type OtherMemberError = ApiError & { code: "other-member"; spaceId: string; member: { id: string; name?: string } };

/** Whether an error says a link is for another member of a space this device is already in (`OtherMemberError`). */
export const isOtherMember = (e: unknown): e is OtherMemberError => (e as ApiError | undefined)?.code === "other-member";

/** A membership of the space that this device holds and hasn't been told is over. */
const working = (space: LocalSpace | undefined) => (space?.shared && space.me && space.key && !space.denied ? (space as LocalSpace & { me: string; key: string }) : undefined);

/** The error for a link that's for another member than `mine`, this device's own: the space's refusal (`from`), or one made here. */
function otherMember(spaceId: string, mine: LocalSpace | undefined, from?: ApiError): OtherMemberError {
  const name = mine?.members?.find((m) => m.id === mine.me)?.name ?? mine?.name;
  const e = from ?? (new Error(`this link is for another member of this space; this device is already in it${name ? ` as ${name}` : ""}`) as ApiError);
  return Object.assign(e, { status: e.status ?? 409, code: "other-member" as const, spaceId, member: { id: mine?.me ?? "", ...(name ? { name } : {}) } });
}

/**
 * What the space says about this device's access, asked over HTTP: `in`, or a verdict it gave itself
 * (`removed`: removed, left, or the view link was revoked; `replaced`: signed out by a claim on another
 * device; `deleted`). Undefined when there's no verdict: offline, a firewall page, a deploy gone wrong.
 * Only a verdict is final.
 */
async function askAccess(spaceId: string): Promise<"in" | NonNullable<LocalSpace["denied"]> | undefined> {
  try {
    await request("GET", spaceId, "/ws");
    return "in";
  } catch (e) {
    const { status, code } = e as ApiError;
    if (status === 426) return "in";
    if (code === "removed" || code === "revoked") return "removed";
    if (code === "deleted" && (e as ApiError).why === "unused") return "unused";
    if (code === "replaced" || code === "deleted") return code;
    return undefined;
  }
}

const call = async <T>(method: string, spaceId: string, path = "", body?: unknown) => (await request(method, spaceId, path, body)).json() as Promise<T>;

/** The HTTP API, one function per route. The helpers further down are what apps normally use. */
export const api = {
  /** `expiresAt`: while it's unused, when the space will delete itself (see `LocalSpace.expiresAt`). */
  create: (id: string, body: MemberAuth & { title: string; name: string; info?: SpaceInfo }) =>
    call<{ created: boolean; expiresAt?: number }>("PUT", id, "", body).catch((e: ApiError) => {
      throw e.status === 429 ? Object.assign(e, { limit: "create" as const }) : e;
    }),
  invite: (id: string, role: Role, kind: InviteKind = "personal", opts: InviteOptions = {}) => call<{ token: string; invite: Invite }>("POST", id, "/invites", { role, kind, ...opts }),
  preview: (id: string, token: string) => call<{ preview: InvitePreview }>("POST", id, "/preview", { token }),
  invites: (id: string) => call<{ invites: Invite[] }>("GET", id, "/invites"),
  revokeInvite: (id: string, inviteId: string) => call<object>("DELETE", id, `/invites/${inviteId}`),
  /**
   * `already`: this device was in already, and the offered key wasn't registered. `switchMember: true`
   * lets a claim link make this device that member although it is in the space as someone else.
   */
  join: (id: string, body: MemberAuth & { token: string; name?: string; as?: string; switchMember?: true }) => call<{ memberId: string; role: Role; title: string; already?: true }>("POST", id, "/join", body),
  leave: (id: string) => call<object>("POST", id, "/leave"),
  destroy: (id: string) => call<object>("DELETE", id),
  export: (id: string) => request("GET", id, "/export"),
  /** This device's push subscription in the space (`enablePush` does all of it). `vapid`: the key it was made for. */
  setPush: (id: string, body: { endpoint: string; keys: { p256dh: string; auth: string }; vapid: string }) => call<object>("PUT", id, "/push", body),
  dropPush: (id: string) => call<object>("DELETE", id, "/push"),
  /** The app's own routes: `SpaceDO.onRequest` on the server. `path` starts with a slash. */
  app: (id: string, path: string, init: { method?: string; body?: unknown } = {}) => request(init.method ?? (init.body ? "POST" : "GET"), id, `/app${path}`, init.body),
};

export interface Reducer<S> {
  initial: S;
  /** Fold one op into the state. Return the state unchanged for kinds and versions it doesn't know. */
  apply: (state: S, op: Op) => S;
  /**
   * Optional: fold many ops at once, with the same result as `ops.reduce(apply, state)`. For a reducer
   * whose `apply` copies its arrays (as an immutable one does), folding a long log one op at a time
   * takes time in the square of its length; this can copy once. Used for the whole log on opening a
   * space, for a batch from the server, and for a peek.
   */
  applyAll?: (state: S, ops: readonly Op[]) => S;
}

/** Fold `ops` into `state` with `reducer`, all at once where it can. */
export const foldOps = <S>(reducer: Reducer<S>, state: S, ops: readonly Op[]): S => (!ops.length ? state : reducer.applyAll ? reducer.applyAll(state, ops) : ops.reduce(reducer.apply, state));

export type Status = "loading" | "local" | "connecting" | "live" | "offline" | "denied";

export interface SpaceView<S> {
  space?: LocalSpace;
  state: S;
  /**
   * Who is in the space, tombstones and placeholders included: the server's list with this device's
   * unconfirmed member changes on top. For a space that isn't shared yet, just you and your placeholders.
   */
  members: Member[];
  status: Status;
  /** Ops on this device the server hasn't confirmed yet. */
  pending: number;
  /** Ops the server refused, oldest first. They stay (across reloads) until dismissed. */
  rejected: RejectedOp[];
}

/**
 * One space on this device: its ops in IndexedDB, folded into state with the app's reducer, and (once
 * shared) kept in sync with the space's Durable Object. Writes apply locally first and are pushed
 * when there's a connection, so the app works the same offline.
 */
export class SpaceClient<S> {
  /** The fold of every confirmed op, in server order. Pending ops are applied on top for `view.state`. */
  private base: S;
  /** The highest server seq folded into `base`. */
  private seq = 0;
  /** Not yet confirmed, in the order they were written. */
  private pending = new Map<string, StoredOp>();
  /** Ids of the confirmed ops, so an op sent again with an id the log has isn't stored a second time. */
  private confirmed = new Set<string>();
  /** Asking the space why the socket won't open: not again before this, and waiting longer each time. */
  private probeAfter = 0;
  private probeGap = 0;
  private probing = false;
  /** Sent on the current connection and not answered yet: `flush` doesn't send these again. */
  private inflight = new Set<string>();
  private socket?: ReconnectingWebSocket;
  private everOpened = false;
  private loads = 0;
  /** The server's last seq as of the latest welcome; unknown (so never "caught up") before one. */
  private head = Infinity;
  private retry?: ReturnType<typeof setTimeout>;
  /** Server messages are handled one at a time, in order, even though handling one awaits IndexedDB. */
  private queue: Promise<unknown> = Promise.resolve();
  private ready: Promise<void> = Promise.resolve();
  private listeners = new Set<() => void>();
  private appListeners = new Set<(data: unknown) => void>();
  /** The space as stored. `view.space` is this with the device's unconfirmed title and info on top. */
  private row?: LocalSpace;
  /** Stops listening to the browser's online/offline events, and to the page being hidden and shown. */
  private unwatchNetwork?: () => void;
  /** Set while a `hello` sent to check the connection waits for its `welcome`. */
  private stillThere?: ReturnType<typeof setTimeout>;
  view: SpaceView<S>;

  constructor(
    readonly id: string,
    private readonly reducer: Reducer<S>,
  ) {
    this.base = reducer.initial;
    this.view = { state: reducer.initial, members: [], status: "loading", pending: 0, rejected: [] };
  }

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  getView = () => this.view;

  /** Whether this client folds with `reducer`. */
  uses = (reducer: object) => this.reducer === reducer;

  /**
   * The view once the space has been read from storage. Undefined if that takes longer than `ms`
   * (a storage that doesn't answer): the caller reads it itself.
   */
  opened(ms = 3000): Promise<SpaceView<S> | undefined> {
    if (this.view.status !== "loading") return Promise.resolve(this.view);
    return new Promise((resolve) => {
      const done = (view?: SpaceView<S>) => (clearTimeout(timer), off(), resolve(view));
      const timer = setTimeout(done, ms);
      const off = this.subscribe(() => this.view.status !== "loading" && done(this.view));
    });
  }

  /** Messages the app's server code sent with `SpaceDO.broadcast`. */
  onAppMessage(fn: (data: unknown) => void) {
    this.appListeners.add(fn);
    return () => this.appListeners.delete(fn);
  }

  /** Read the space from IndexedDB and connect if it's shared. Again after this device's access changed. */
  open() {
    this.close();
    return (this.ready = this.load(++this.loads));
  }

  private async load(turn: number) {
    const [space, ops, rejected] = await Promise.all([store.space(this.id), store.ops(this.id), store.rejected(this.id)]);
    // Opened again while reading: the later read is the one that counts.
    if (turn !== this.loads) return;
    const confirmed = ops.filter((o) => o.seq !== undefined).sort((a, b) => a.seq! - b.seq!);
    this.base = foldOps(this.reducer, this.reducer.initial, confirmed);
    this.seq = confirmed.at(-1)?.seq ?? 0;
    this.confirmed = new Set(confirmed.map((o) => o.id));
    this.pending = new Map(ops.filter((o) => o.seq === undefined).sort((a, b) => (a.n ?? 0) - (b.n ?? 0)).map((o) => [o.id, o]));
    const canSync = Boolean(space?.shared && !space.denied);
    this.render({ space, rejected: rejected.sort((a, b) => a.at - b.at), status: !space || space.denied ? "denied" : canSync ? "connecting" : "local" });
    if (canSync) this.connect();
    // Stored as out of reach: ask once more. Until 2026-11 one refusal of any kind was taken as final.
    else if (space?.shared && space.denied) await this.recheck(turn);
  }

  /** A space this device was told it's out of: if the space now lets it in, it was wrong, so sync again. */
  private async recheck(turn: number) {
    const verdict = await askAccess(this.id);
    if (turn !== this.loads) return;
    if (verdict === "in") {
      this.render({ space: await store.patchSpace(this.id, { denied: undefined }), status: "connecting" });
      this.connect();
    } else if (verdict === "unused" && (await this.revive())) return;
    else if (verdict && verdict !== this.row?.denied) this.render({ space: await store.patchSpace(this.id, { denied: verdict }) });
  }

  close() {
    this.head = Infinity;
    clearTimeout(this.retry);
    clearTimeout(this.stillThere);
    this.unwatchNetwork?.();
    this.unwatchNetwork = undefined;
    // Forgotten first: partysocket reports its own close at once, and that isn't news from the space.
    const socket = this.socket;
    this.socket = undefined;
    socket?.close();
    this.inflight.clear();
  }

  /**
   * Make a change. It's stored and shown at once, and sent when there's a connection. Returns the op's
   * id, which for `member.add` is the new member's id. `v` is the body's version if it isn't 1. `id`
   * is for a body that depends on its own op's id (make one with `uid()`); normally the client makes it.
   */
  async dispatch(kind: string, body: unknown, { v, id = uid() }: { v?: number; id?: string } = {}): Promise<string> {
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(id)) throw new Error("an op id is 8 to 64 letters, digits, _ or -");
    await this.ready;
    const space = this.view.space;
    if (!space || space.denied) throw new Error("no access to this space");
    if (space.viewToken) throw new Error("this is a view-only link");
    // The same op again (a second tap that came after the first was stored): it's there already.
    if (this.pending.has(id) || this.confirmed.has(id)) return id;
    keepStorage();
    // On disk before it's on screen: closing the app right after can't lose a write the user saw.
    // `seen`: what this device had of the log, so the app's server can tell an edit made without
    // having seen a newer one.
    const op = await store.addPending({ id, kind, ...(v && v !== 1 ? { v } : {}), body, at: Date.now(), seen: this.seq, author: space.me, spaceId: this.id, pending: 1 });
    this.pending.set(op.id, op);
    // Nobody else will tell a local-only space its new title or info, and the list of spaces reads the stored row.
    if (!space.shared && (kind === "space.title" || kind === "space.info")) {
      const { title, info } = settingsOf(op);
      this.row = (await store.patchSpace(this.id, { ...(title ? { title } : {}), ...(info ? { info } : {}) })) ?? this.row;
      for (const fn of watchers) fn();
    }
    this.render({});
    this.flush();
    return op.id;
  }

  /**
   * Resolves true once this device and the server agree: connected, caught up on the log, nothing
   * left to send. False if that doesn't happen within `timeoutMs`, or access is denied. For programs
   * that do one thing and exit; a UI watches `view` instead.
   */
  whenSynced(timeoutMs = 10_000): Promise<boolean> {
    return new Promise((resolve) => {
      const check = () => {
        const done = this.view.status === "denied" ? false : this.view.status === "live" && this.seq >= this.head && !this.pending.size ? true : undefined;
        if (done !== undefined) finish(done);
      };
      const finish = (result: boolean) => {
        clearTimeout(timer);
        unsubscribe();
        resolve(result);
      };
      const unsubscribe = this.subscribe(check);
      const timer = setTimeout(() => finish(false), timeoutMs);
      check();
    });
  }

  /** Forget that the server refused an op. */
  async dismissRejected(opId: string) {
    await store.dismissRejected(this.id, opId);
    this.render({ rejected: this.view.rejected.filter((r) => r.id !== opId) });
  }

  private connect() {
    const space = this.view.space;
    const credentials = space?.me && space.key ? `key.${space.me}.${space.key}` : space?.viewToken ? `view.${space.viewToken}` : undefined;
    if (this.socket || !credentials) return;
    const url = `${origin().replace(/^http/, "ws")}/api/spaces/${this.id}/ws`;
    const ws = new ReconnectingWebSocket(url, [WS_PROTOCOL, credentials], { maxReconnectionDelay: 10_000 });
    this.socket = ws;
    this.everOpened = false;
    this.watchNetwork(ws);
    // A socket this client has since closed may still deliver events: ignore them.
    const current = () => this.socket === ws;
    ws.addEventListener("open", () => {
      if (!current()) return;
      this.everOpened = true;
      this.probeAfter = this.probeGap = 0;
      // A new connection: whatever was in flight on the old one may not have arrived.
      this.inflight.clear();
      ws.send(JSON.stringify({ t: "hello", since: this.seq }));
      this.flush();
    });
    ws.addEventListener("message", (e) => {
      if (!current()) return;
      const msg = JSON.parse(String(e.data)) as ServerMsg;
      this.queue = this.queue.then(() => (current() ? this.onMessage(msg) : undefined)).catch((err) => console.error("spaces-kit: handling", msg.t, err));
    });
    ws.addEventListener("close", (e) => current() && void this.onClose(ws, e.code).catch((err) => console.error("spaces-kit: after a close", err)));
  }

  /**
   * A phone that loses its network doesn't close its sockets for a while, and the status would go on
   * saying "live". The browser knows sooner: show offline when it says so, and connect afresh (catching
   * up, and sending again what was in flight) the moment it's back.
   */
  private watchNetwork(ws: ReconnectingWebSocket) {
    const unwatchPage = this.watchPage(ws);
    const target = globalThis as { addEventListener?: (type: string, fn: () => void) => void; removeEventListener?: (type: string, fn: () => void) => void };
    if (!target.addEventListener || !target.removeEventListener) return void (this.unwatchNetwork = unwatchPage);
    const offline = () => {
      if (this.socket === ws && (this.view.status === "live" || this.view.status === "connecting")) this.render({ status: "offline" });
    };
    const online = () => {
      if (this.socket !== ws) return;
      this.render({ status: "connecting" });
      ws.reconnect();
    };
    target.addEventListener("offline", offline);
    target.addEventListener("online", online);
    this.unwatchNetwork = () => {
      unwatchPage();
      target.removeEventListener!("offline", offline);
      target.removeEventListener!("online", online);
    };
  }

  /**
   * iOS suspends an installed app's socket without closing it, so after a while in the background the
   * status can say "live" while nothing arrives. Back after more than a few seconds away, ask the space
   * (`hello`); if no `welcome` comes within 3 seconds, connect afresh.
   */
  private watchPage(ws: ReconnectingWebSocket) {
    const doc = (globalThis as { document?: EventTarget & { visibilityState?: string } }).document;
    if (!doc?.addEventListener) return () => {};
    let hiddenAt = 0;
    const change = () => {
      if (this.socket !== ws) return;
      if (doc.visibilityState === "hidden") return void (hiddenAt = Date.now());
      const away = hiddenAt ? Date.now() - hiddenAt : 0;
      hiddenAt = 0;
      if (away < 5000 || ws.readyState !== WebSocket.OPEN) return;
      clearTimeout(this.stillThere);
      this.stillThere = setTimeout(() => {
        if (this.socket !== ws) return;
        this.render({ status: "connecting" });
        ws.reconnect();
      }, 3000);
      this.resync();
    };
    doc.addEventListener("visibilitychange", change);
    return () => doc.removeEventListener("visibilitychange", change);
  }

  private async onClose(ws: ReconnectingWebSocket, code: number) {
    // Said by the space itself, on a socket it had let in: final. Why (removed, or signed out by a claim
    // on another device) is asked over HTTP, so the app can say so; without an answer it's "removed".
    if (code === CLOSE.REMOVED) {
      this.close();
      return this.deny((await askAccess(this.id)) === "replaced" ? "replaced" : "removed");
    }
    // Deleted: by its owner, or by itself for being unused, which the space says over HTTP.
    if (code === CLOSE.DELETED) {
      this.close();
      return this.deny((await askAccess(this.id)) === "unused" ? "unused" : "deleted");
    }
    this.render({ status: "offline" });
    // A refused upgrade looks like any dropped connection (partysocket even reports it as 1000). Ask
    // over HTTP why, and act only on the space's own verdict: a 403 or 404 from anything else (a
    // firewall, a deploy gone wrong) is a reason to try again later, not to give the space up.
    if (this.probing || Date.now() < this.probeAfter) return;
    this.probing = true;
    const verdict = await askAccess(this.id).finally(() => (this.probing = false));
    // Closed or reopened meanwhile: the answer is for a connection nobody is waiting on.
    if (this.socket !== ws) return;
    if (verdict && verdict !== "in") return this.deny(verdict);
    if (verdict === "in") this.probeGap = 0;
    // No answer worth acting on: the socket keeps retrying; asking why waits longer each time, up to 5 minutes.
    else this.probeGap = Math.min(Math.max(this.probeGap * 2, 2000), 300_000);
    this.probeAfter = Date.now() + this.probeGap;
  }

  private async deny(why: NonNullable<LocalSpace["denied"]>) {
    this.close();
    if (why === "unused" && (await this.revive())) return;
    this.render({ space: await store.patchSpace(this.id, { denied: why, expiresAt: undefined }), status: "denied" });
  }

  /**
   * The space deleted itself as unused, but this device holds entries it never got to send (an op of
   * the app's own, outside `space.` and `member.`): real data, which is never let go. If this device is
   * its owner, the space becomes one that lives on this device again, everything in it waiting to be
   * sent, and goes back on the server under the same id (which only its owner may do); offline, or over
   * the limit, it stays here until it's shared. True if it did; false leaves it to `deny`.
   */
  private async revive(): Promise<boolean> {
    const space = await store.space(this.id);
    const ops = await store.ops(this.id);
    if (!space?.me || !space.key || space.role !== "owner") return false;
    const unsent = ops.filter((o) => o.seq === undefined);
    if (!unsent.some((o) => !isSystemKind(o.kind))) return false;
    // A join in the log means someone came in, and then the space wasn't unused: not a case for this.
    if (ops.some((o) => isInformationalKind(o.kind))) return false;
    // In the order the server had them, then this device's own after: a local space's log, all to send.
    // `seen` was about the old log, so it goes.
    const confirmed = ops.filter((o) => o.seq !== undefined).sort((a, b) => a.seq! - b.seq!);
    const again = [...confirmed.map((o, i) => ({ ...o, n: i - confirmed.length })), ...unsent].map(({ seq: _seq, seen: _seen, ...o }) => ({ ...o, pending: 1 as const }));
    this.close();
    await store.putOps(again);
    await store.patchSpace(this.id, { shared: false, denied: undefined, expiresAt: undefined, members: undefined });
    await publishSpace(this.id).catch(() => undefined);
    await this.open();
    return true;
  }

  /** Send what hasn't been sent on this connection yet, oldest first. */
  private flush() {
    if (this.socket?.readyState !== WebSocket.OPEN) return;
    const unsent = [...this.pending.values()].filter((o) => !this.inflight.has(o.id));
    for (let i = 0; i < unsent.length; i += 100) {
      const ops = unsent.slice(i, i + 100).map(({ id, kind, v, body, at, seen }) => ({ id, kind, ...(v ? { v } : {}), body, at, ...(seen !== undefined ? { seen } : {}) }));
      this.socket.send(JSON.stringify({ t: "push", ops }));
      for (const op of ops) this.inflight.add(op.id);
    }
  }

  /** "I have everything up to here, send the rest": on connect, and whenever something seems to be missing. */
  private resync() {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify({ t: "hello", since: this.seq }));
  }

  private async onMessage(msg: ServerMsg) {
    switch (msg.t) {
      case "welcome": {
        clearTimeout(this.stillThere);
        const space = await store.patchSpace(this.id, { role: msg.role, members: msg.members, title: msg.title || this.row?.title, info: msg.info, denied: undefined, expiresAt: msg.expiresAt, ...(msg.me ? { me: msg.me } : {}) });
        this.head = msg.seq ?? 0;
        this.render({ space, status: "live" });
        // In the background: never holds up the messages after it.
        if (msg.push) void reconcilePush(this.id, msg.push);
        break;
      }
      case "ops": {
        // The server sent ops after some we never got (a send failed, a message was dropped): ask again
        // from where we are, and take nothing out of order.
        if (msg.prev > this.seq) return this.resync();
        const fresh = msg.ops.filter((op) => op.seq! > this.seq);
        if (!fresh.length) break;
        await store.putOps(fresh.map((op) => ({ ...op, spaceId: this.id, pending: 0 })));
        this.base = foldOps(this.reducer, this.base, fresh);
        for (const op of fresh) {
          this.confirmed.add(op.id);
          this.pending.delete(op.id);
          this.inflight.delete(op.id);
        }
        this.seq = fresh.at(-1)!.seq!;
        const title = (fresh.findLast((o) => o.kind === "space.title")?.body as { title?: string } | undefined)?.title;
        const info = (fresh.findLast((o) => o.kind === "space.info")?.body as { info?: SpaceInfo } | undefined)?.info;
        this.render(title || info ? { space: await store.patchSpace(this.id, { ...(title ? { title } : {}), ...(info ? { info } : {}) }) } : {});
        if (msg.more) this.socket?.send(JSON.stringify({ t: "more", since: this.seq }));
        break;
      }
      case "ack": {
        for (const id of msg.ids) this.inflight.delete(id);
        // The log has these, and normally they've just arrived as ops. If one hasn't, fetch it.
        if (msg.ids.some((id) => this.pending.has(id))) this.resync();
        break;
      }
      case "reject": {
        const op = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        this.inflight.delete(msg.id);
        if (!op) break;
        const rejected: RejectedOp = { spaceId: this.id, id: op.id, kind: op.kind, ...(op.v ? { v: op.v } : {}), body: op.body, reason: msg.reason, at: op.at };
        await store.reject(rejected);
        this.render({ rejected: [...this.view.rejected, rejected] });
        break;
      }
      case "busy": {
        // Too many at once. They stay pending; send them again after the wait.
        for (const id of msg.ids) this.inflight.delete(id);
        clearTimeout(this.retry);
        this.retry = setTimeout(() => this.flush(), msg.retryAfterMs);
        break;
      }
      case "members": {
        const me = msg.members.find((m) => m.id === this.view.space?.me);
        this.render({ space: await store.patchSpace(this.id, { members: msg.members, ...(me ? { role: me.role } : {}) }) });
        break;
      }
      case "app": {
        for (const fn of this.appListeners) fn(msg.data);
        break;
      }
      case "expiry": {
        this.render({ space: await store.patchSpace(this.id, { expiresAt: msg.expiresAt ?? undefined }) });
        break;
      }
      // Anything else is from a newer server: not for this version.
    }
  }

  private render(patch: Partial<SpaceView<S>>) {
    if ("space" in patch) this.row = patch.space;
    const pending = [...this.pending.values()];
    // A rename or new info made on this device shows at once, like any other op, and goes away again if the server refuses it.
    const space = this.row && pending.reduce<LocalSpace>((row, op) => (op.kind === "space.title" || op.kind === "space.info" ? { ...row, ...settingsOf(op) } : row), this.row);
    const members = membersOf(space, pending);
    this.view = {
      ...this.view,
      ...patch,
      space,
      state: this.withPending(pending),
      // The same array while nobody changed: a screen that lists people needn't draw them again for a status change.
      members: sameMembers(this.view.members, members) ? this.view.members : members,
      pending: pending.length,
    };
    for (const fn of this.listeners) fn();
  }

  /** The last fold of the pending ops on top of `base`, and what it was made of. */
  private folded?: { base: S; ops: StoredOp[]; state: S };

  /**
   * `base` with the pending ops on top. The same state while neither changed (a status change, the
   * member list), and only the new ones folded when ops were added at the end: in a space that was
   * never shared every op stays pending, and folding them all again on each change took time in the
   * square of the log's length (review 2026-11-28, finding 11).
   */
  private withPending(pending: StoredOp[]): S {
    const last = this.folded;
    const kept = last && last.base === this.base && last.ops.length <= pending.length && last.ops.every((op, i) => pending[i] === op);
    const state = kept ? foldOps(this.reducer, last.state, pending.slice(last.ops.length)) : foldOps(this.reducer, this.base, pending);
    this.folded = { base: this.base, ops: pending, state };
    return state;
  }
}

/** Two member lists that say the same thing. (A few hundred at most, compared on each render of a view.) */
const sameMembers = (a: Member[], b: Member[]) => a === b || (a.length === b.length && JSON.stringify(a) === JSON.stringify(b));

/** The title or info a `space.title` / `space.info` op sets, if it's well-formed. */
function settingsOf(op: Pick<Op, "kind" | "body">): { title?: string; info?: SpaceInfo } {
  const body = (op.body ?? {}) as { title?: unknown; info?: unknown };
  if (op.kind === "space.title") {
    const title = String(body.title ?? "").trim().slice(0, 120);
    return title ? { title } : {};
  }
  return op.kind === "space.info" && body.info && typeof body.info === "object" && !Array.isArray(body.info) ? { info: body.info as SpaceInfo } : {};
}

/** The members a view shows: the stored list (or, before sharing, just this device) with pending member ops on top. */
function membersOf(space: LocalSpace | undefined, pending: Op[]): Member[] {
  // Local-only: the space is just this device, as its owner.
  const known: Member[] = space?.shared ? (space.members ?? []) : space?.me ? [{ id: space.me, name: space.name ?? "", role: "owner", status: "active", joinedAt: space.createdAt }] : [];
  return pending.filter((op) => isSystemKind(op.kind)).reduce((members, op) => applyMemberOp(members, op, space?.me), known);
}

// ---- every space on this device ----

const clients = new Map<string, SpaceClient<unknown>>();
const watchers = new Set<() => void>();

/** Called whenever the list of spaces on this device changes (created, joined, forgotten). */
export function onSpacesChanged(fn: () => void) {
  watchers.add(fn);
  return () => void watchers.delete(fn);
}

/** The space's row in IndexedDB changed under an open client (joined, claimed, started watching): reload it. */
async function changed(spaceId: string) {
  await clients.get(spaceId)?.open();
  for (const fn of watchers) fn();
}

/** The one client for a space on this page, opened on first use. Every caller must pass the same reducer. */
export function openSpace<S>(id: string, reducer: Reducer<S>): SpaceClient<S> {
  let client = clients.get(id) as SpaceClient<S> | undefined;
  if (!client) {
    client = new SpaceClient(id, reducer);
    clients.set(id, client as SpaceClient<unknown>);
    void client.open();
  }
  return client;
}

/**
 * A space as this device has it stored, folded with `reducer`, without opening it: no socket, no
 * client kept. For a list of spaces that shows something from each one (a balance, an unread count)
 * without holding a connection per row. Undefined if the space isn't on this device.
 *
 * A space that's already open on this page (with the same reducer) is answered from its client, which
 * has folded everything already: nothing is read or folded again. One that's still opening is waited
 * for, so the log isn't read twice at once.
 */
export async function peekSpace<S>(id: string, reducer: Reducer<S>): Promise<Pick<SpaceView<S>, "space" | "state" | "members" | "pending"> | undefined> {
  const open = clients.get(id) as SpaceClient<S> | undefined;
  const view = open?.uses(reducer) ? await open.opened() : undefined;
  if (view) return view.space ? { space: view.space, state: view.state, members: view.members, pending: view.pending } : undefined;
  const [space, ops] = await Promise.all([store.space(id), store.ops(id)]);
  if (!space) return undefined;
  const confirmed = ops.filter((o) => o.seq !== undefined).sort((a, b) => a.seq! - b.seq!);
  const pending = ops.filter((o) => o.seq === undefined).sort((a, b) => (a.n ?? 0) - (b.n ?? 0));
  return { space, state: foldOps(reducer, reducer.initial, [...confirmed, ...pending]), members: membersOf(space, pending), pending: pending.length };
}

/** Create a space on this device only. Nothing touches the server until it's shared. */
export async function createLocalSpace(title: string, { info, name }: { info?: SpaceInfo; name?: string } = {}): Promise<LocalSpace> {
  const { memberId, key } = newMemberAuth();
  const space: LocalSpace = { id: randomHex(16), title, info, name: cleanName(name) || undefined, me: memberId, key, shared: false, createdAt: Date.now() };
  await store.putSpace(space);
  await changed(space.id);
  return space;
}

/** Remove a space from this device: its ops, its key. On the server nothing changes (see `leaveSpace`). */
export async function forgetSpace(spaceId: string) {
  // The key stays valid on the server (this only forgets the space here): tell it to stop the pushes first.
  const space = working(await store.space(spaceId));
  // A 403 or 404 is the space's own answer (this device's key is gone, or the space is): it has no
  // subscription for it any more, so that counts as dropped. Only no answer at all doesn't.
  const dropped = !space || (await api.dropPush(spaceId).then(() => true, (e: ApiError) => e?.status === 403 || e?.status === 404));
  clients.get(spaceId)?.close();
  clients.delete(spaceId);
  await store.deleteSpace(spaceId);
  await changed(spaceId);
  // Couldn't tell it (offline): once forgotten, nothing here could stop those pushes later, whatever this
  // device last wanted (a `disablePush` offline may not have reached it either). So the browser's
  // subscription goes, and the space's copy of it dies with it (the push service answers 410). The spaces
  // that still want pushes are given the new one (`syncPush`).
  if (!dropped && hasPush()) await renewBrowserSubscription().catch(() => {});
}

/** The display name this device used last, to suggest it for the next space. Each space keeps its own. */
export const lastName = {
  get: () => store.lastName(),
  set: (name: string) => store.setLastName(name),
};

/**
 * Put a local space on the server, with this device as its owner; a no-op if it's there already.
 * `name` is how the others will see you in this space.
 */
export async function publishSpace(spaceId: string, name?: string) {
  const space = await store.space(spaceId);
  if (!space?.me || !space.key) throw new Error("no such space");
  if (space.shared) return;
  const displayName = cleanName(name) || space.name;
  if (!displayName) throw new Error("pick a name to show the others");
  const { expiresAt } = await api.create(space.id, { title: space.title, name: displayName, info: space.info, memberId: space.me, key: space.key });
  lastName.set(displayName);
  await store.patchSpace(spaceId, { shared: true, role: "owner", name: displayName, denied: undefined, expiresAt });
  await changed(spaceId);
}

/**
 * Make an invite link. `personal` links work once, `group` links for a day, `view` links let anyone
 * watch. With `memberId` it's a claim link for that member: a placeholder, or someone who lost their device.
 */
export async function createInvite(spaceId: string, { role = "editor", kind = "personal", ...opts }: { role?: Exclude<Role, "owner">; kind?: Exclude<InviteKind, "device"> } & InviteOptions = {}) {
  const { token, invite } = await api.invite(spaceId, kind === "view" ? "viewer" : role, kind, opts);
  return { url: inviteUrl(spaceId, token), invite };
}

/** `publishSpace`, then `createInvite`: what a "Share" button does. `name` is needed the first time only. */
export async function shareSpace(spaceId: string, { name, ...invite }: { name?: string } & Parameters<typeof createInvite>[1] = {}) {
  await publishSpace(spaceId, name);
  return createInvite(spaceId, invite);
}

// ---- links ----

/** `/join/<space>#<token>`: an invite, a claim link, a device link or a view link. Only the space knows which. */
export interface JoinLink {
  type: "join";
  spaceId: string;
  token: string;
  /** Where the link points, if it was a full URL. */
  origin?: string;
}

/** `/transfer#<space>.<token>,…`: one device link per space. */
export interface TransferLink {
  type: "transfer";
  passes: { spaceId: string; token: string }[];
  origin?: string;
}

export type Link = JoinLink | TransferLink;

/**
 * Invite and view links look like `/join/<space>#<token>`. The token sits after the `#`, which browsers
 * never send to a server: it isn't in any access log, and it's where an encryption key can go later.
 */
export const inviteUrl = (spaceId: string, token: string) => `${origin()}/join/${spaceId}#${token}`;

/**
 * Read a link someone pasted (or the page's own address): which space, which token. Nothing is sent
 * anywhere. Undefined if it isn't one of the kit's links. `inspectLink` asks the space what it's for.
 */
export function parseLink(url: string): Link | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url.trim(), NO_ORIGIN);
  } catch {
    return undefined;
  }
  const from = parsed.origin === NO_ORIGIN ? {} : { origin: parsed.origin };
  const fragment = parsed.hash.slice(1);
  const join = parsed.pathname.match(/^\/join\/([A-Za-z0-9_-]{8,64})\/?$/);
  if (join && fragment) return { type: "join", spaceId: join[1]!, token: fragment, ...from };
  if (!/^\/transfer\/?$/.test(parsed.pathname)) return undefined;
  const passes = fragment.split(",").flatMap((pass) => {
    const m = pass.match(/^([A-Za-z0-9_-]{8,64})\.([A-Za-z0-9_-]+)$/);
    return m ? [{ spaceId: m[1]!, token: m[2]! }] : [];
  });
  return passes.length ? { type: "transfer", passes, ...from } : undefined;
}

/** The base for a link given as a path only. */
const NO_ORIGIN = "http://no-origin.invalid";

const pageLink = () => (page.location ? parseLink(page.location.pathname + page.location.hash) : undefined);

/** The space id and token if this page is an invite (or view, or claim) link. */
export function inviteFromLocation() {
  const link = pageLink();
  return link?.type === "join" ? link : undefined;
}

/** The passes if this page is a transfer link. */
export function transferFromLocation() {
  const link = pageLink();
  return link?.type === "transfer" ? link.passes : undefined;
}

function asJoinLink(link: string | Pick<JoinLink, "spaceId" | "token">) {
  const parsed = typeof link === "string" ? parseLink(link) : link;
  if (!parsed || "passes" in parsed) throw new Error("not an invite link");
  return parsed;
}

/**
 * Ask the space what a link is for, without using it: an `invite` for a new member, a `claim` (join as
 * an existing member), a `device` link (another device of a member), a `view` link, or a `transfer`
 * (several device links). For all but a transfer, `preview` says what a join screen would show.
 */
export async function inspectLink(link: string | Link): Promise<{ kind: "invite" | "claim" | "device" | "view" | "transfer"; link: Link; preview?: InvitePreview }> {
  const parsed = typeof link === "string" ? parseLink(link) : link;
  if (!parsed) throw new Error("not a spaces link");
  if (parsed.type === "transfer") return { kind: "transfer", link: parsed };
  const { preview } = await api.preview(parsed.spaceId, parsed.token);
  const kind = preview.invite?.kind;
  return { kind: kind === "view" || kind === "device" ? kind : preview.invite?.memberId ? "claim" : "invite", link: parsed, preview };
}

/**
 * Do what a link is for, whatever it is: join, watch, or add another device's spaces. `name` is how
 * the others will see you, needed only when joining as a new member. Returns the ids of the spaces
 * this device now has. This is all a CLI needs for "paste a link here".
 */
export async function acceptLink(link: string | Link, name?: string): Promise<string[]> {
  const { kind, link: parsed, preview } = await inspectLink(link);
  if (parsed.type === "transfer") return (await acceptTransfer(parsed.passes)).spaces;
  if (kind === "view") await openViewLink(parsed, preview?.space?.title);
  else await joinSpace(parsed, name);
  return [parsed.spaceId];
}

/** Keep watching a space through a view link (the URL, or its space id and token): read-only, no name, not a member. */
export async function openViewLink(link: string | Pick<JoinLink, "spaceId" | "token">, title = "") {
  const { spaceId, token } = asJoinLink(link);
  const existing = await store.space(spaceId);
  // Already a member here: membership beats a view link.
  if (existing?.shared && !existing.viewToken && !existing.denied) return;
  await store.putSpace({ id: spaceId, title: title || existing?.title || "", shared: true, role: "viewer", viewToken: token, createdAt: existing?.createdAt ?? Date.now() });
  await changed(spaceId);
}

/**
 * Join from an invite link: the URL as pasted, or its space id and token. `name` is how the others
 * will see you; a claim or device link already knows who you are, so there it's optional. Safe to call
 * again if the answer never arrived.
 *
 * `as` is for someone who was added by name before they joined and came in through an ordinary invite:
 * the id of that placeholder (from the preview's `placeholders`). They join as that member.
 *
 * A device that is already in the space stays who it is: a link for another member (a device or
 * transfer link someone else made, a claim link) is refused with an `OtherMemberError` (`isOtherMember`),
 * unused, and the key this device holds is never replaced by one for a different member. The one
 * exception is a claim link with `switchMember: true`, for a person who said they want to be that
 * member here from now on (they were added by name, and joined as a second person by mistake): this
 * device then drops the membership it had, so ask first, in plain words. A device link is never one:
 * for it the flag is neither sent nor acted on, whatever the server is. Nor is the owner's device: it
 * throws ("hand the space over first"), since a space whose owner key is gone can't be deleted or
 * handed over by anyone.
 */
export async function joinSpace(link: string | Pick<JoinLink, "spaceId" | "token">, name?: string, { as, switchMember }: { as?: string; switchMember?: boolean } = {}) {
  const { spaceId, token } = asJoinLink(link);
  const displayName = cleanName(name) || undefined;
  // Only where there is a membership to switch from, and only for a link the space says is a claim link.
  const switching = switchMember === true && !!working(await store.space(spaceId)) && (await isClaimToSwitchTo(spaceId, token));
  let joined: Awaited<ReturnType<typeof api.join>> | undefined;
  let offer = await store.joinOffer(spaceId, newMemberAuth);
  for (let attempt = 0; !joined; attempt++) {
    joined = await api.join(spaceId, { token, name: displayName, ...(as ? { as } : {}), ...(switching ? { switchMember: true as const } : {}), ...offer }).catch(async (e: ApiError) => {
      // Refused by the space: it knows this device as another member than the link's.
      if (isOtherMember(e)) throw otherMember(spaceId, await store.space(spaceId), e);
      // Someone in the space already has that (random) id. Offer another, once.
      if (e.status !== 409 || e.code || attempt) throw e;
      await store.clearJoinOffer(spaceId);
      offer = await store.joinOffer(spaceId, newMemberAuth);
      return undefined;
    });
  }
  if (displayName) lastName.set(displayName);
  const existing = await store.space(spaceId);
  // Already in: the server registered nothing, and the key this device has is the one that works.
  if (joined.already) {
    await store.clearJoinOffer(spaceId);
    if (existing?.key && existing.me === joined.memberId) await store.patchSpace(spaceId, { title: joined.title, role: joined.role, denied: undefined });
    return void (await changed(spaceId));
  }
  // The answer names another member than the one this device is. The space refuses that itself while
  // this device's membership works, so this is a server from before it did, or a membership that ended
  // without this device hearing of it. Asked, not assumed: only then is what's stored here replaced.
  const mine = working(existing);
  if (mine && mine.me !== joined.memberId && !switching) {
    const access = await askAccess(spaceId);
    if (access === "in") {
      await store.clearJoinOffer(spaceId);
      throw otherMember(spaceId, mine);
    }
    // No answer: the offer is kept, so asking again later gets the same answer from the space.
    if (!access) throw new Error("couldn't check this device's membership of the space; try again");
  }
  await store.clearJoinOffer(spaceId);
  await store.putSpace({ id: spaceId, title: joined.title, role: joined.role, me: joined.memberId, key: offer.key, name: displayName, shared: true, createdAt: existing?.createdAt ?? Date.now() });
  await changed(spaceId);
}

/**
 * Whether `switchMember` goes with this link, asked of the space (with this device's membership, so
 * the answer says who the device is there now). Only a claim link: a device link is its maker's alone,
 * and a server from before 2026-12-11 would register this device under them whatever is sent, so the
 * flag must not be what makes the client go along. And never on the owner's device, which throws: the
 * space refuses it too, but an older one wouldn't.
 */
async function isClaimToSwitchTo(spaceId: string, token: string) {
  const { preview } = await api.preview(spaceId, token);
  const claim = preview.invite?.kind === "personal" && !!preview.invite.memberId;
  if (claim && preview.member?.role === "owner" && preview.invite?.memberId !== preview.member.id)
    throw Object.assign(new Error("you are this space's owner: hand the space over first, then switch") as ApiError, { status: 403 });
  return claim;
}

/** Leave a space and drop it from this device. Your name stays on what you did there. */
export async function leaveSpace(spaceId: string) {
  // Out already (the space said so itself): there's nothing to leave, only to forget.
  await api.leave(spaceId).catch((e: ApiError) => {
    if (!e.code) throw e;
  });
  await forgetSpace(spaceId);
}

/** Delete a space for everyone (owner only), or one that was never shared from this device. No undo. */
export async function deleteSpace(spaceId: string) {
  if ((await store.space(spaceId))?.shared) await api.destroy(spaceId);
  await forgetSpace(spaceId);
}

/** Everything the server holds for a space, as a JSON file (`SpaceExport`). Admins and the owner. */
export const exportSpace = async (spaceId: string) => (await api.export(spaceId)).blob();

// ---- another device: a second phone, the installed app, a CLI ----

/**
 * A link that adds this device's spaces to another device: open it there (or paste it into a CLI) and
 * call `acceptTransfer`. It holds a one-time, one-hour pass for each shared space, made by the space
 * for this member; no key leaves this device, the other one gets its own. With `spaceId`, a link for
 * just that space. Spaces that aren't shared yet live only here and are returned as `skipped`.
 *
 * Throws when no pass could be made: the server's own answer when it gave one (an `ApiError`, e.g. a
 * `429` for links made too fast, with `retryAfter`), "couldn't reach the server" only when it didn't.
 * A full space still makes them: device links aren't held to a space's size.
 */
export async function createTransferLink({ spaceId }: { spaceId?: string } = {}) {
  const spaces = (await store.spaces()).filter((s) => !spaceId || s.id === spaceId);
  const mine = spaces.filter((s) => s.shared && s.key && !s.denied);
  const made = await Promise.allSettled(mine.map(async (s) => `${s.id}.${(await api.invite(s.id, "viewer", "device")).token}`));
  const passes = made.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
  if (!passes.length) {
    if (!mine.length) throw new Error("no shared spaces to move");
    // Refused is not unreachable: what the server said is what the person can act on.
    const refused = made.flatMap((r) => (r.status === "rejected" && (r.reason as ApiError | undefined)?.status ? [r.reason as ApiError] : []))[0];
    throw refused ?? new Error("couldn't reach the server");
  }
  return { url: `${origin()}/transfer#${passes.join(",")}`, count: passes.length, skipped: spaces.filter((s) => !mine.includes(s)) };
}

/**
 * Add the spaces from a transfer link (the URL as pasted, or its passes) to this device. A pass works
 * once. Returns the ids of the spaces added, and how many passes worked and didn't.
 *
 * It only ever adds: a space this device is already in stays as it is, with the member and key it
 * has. A pass of this member's own changes nothing there and stays unused (it counts as added); a pass
 * for another member of such a space (someone else's transfer link) is refused, unused, and its space
 * id is in `otherMember`, to tell the person. So it is safe to call without asking, as the installed
 * app does at launch with what `takeHandoff` returns. (A space from a server older than 2026-12-11
 * registers a pass of the member's own as one more key and this device goes on with that one.)
 */
export async function acceptTransfer(link: string | TransferLink["passes"]) {
  const parsed = typeof link === "string" ? parseLink(link) : undefined;
  const passes = typeof link !== "string" ? link : parsed?.type === "transfer" ? parsed.passes : undefined;
  if (!passes) throw new Error("not a transfer link");
  const results = await Promise.allSettled(passes.map((p) => joinSpace(p)));
  const spaces = passes.flatMap((p, i) => (results[i]!.status === "fulfilled" ? [p.spaceId] : []));
  const otherMember = passes.flatMap((p, i) => (results[i]!.status === "rejected" && isOtherMember((results[i] as PromiseRejectedResult).reason) ? [p.spaceId] : []));
  return { spaces, added: spaces.length, failed: passes.length - spaces.length, otherMember };
}

// ---- the installed app: a copy of the app on the same device, with storage of its own (src/handoff.ts) ----

export { HANDOFF_PARAM, HANDOFF_SECRET_KEY, handoffSecret, newHandoffSecret } from "../handoff.js";

async function handoffCall(method: string, path: string, body: unknown) {
  const res = await fetch(`${origin()}/api/spaces/handoff${path}`, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const data = (await res.json().catch(() => ({}))) as { blob?: string; error?: string; code?: string };
  return { status: res.status, data };
}

/**
 * Leave this device's spaces for the copy of the app that's installed from it, under `secret` (the one
 * the page's head script put in the manifest: `handoffHeadScript`). It's a transfer link like
 * `createTransferLink` makes (one single-use, one-hour pass per shared space), with `extra` after it as
 * more comma-separated parts of the app's own, sealed with a key made from the secret and kept by the
 * server for an hour. Call it again to replace it with a fresh one before that hour is up.
 *
 * Returns how many spaces it carries, or `{ taken: true }` once the installed app has taken one left
 * under this secret: then stop, and use a new secret next time. Throws when there's nothing shared to
 * carry, when the server refused (its own sentence and status, as from `createTransferLink`), or when
 * there's no server to reach.
 */
export async function postHandoff(secret: string, { extra }: { extra?: string } = {}): Promise<{ count: number; skipped: LocalSpace[] } | { taken: true }> {
  const { id, proof, key } = await handoffKeys(secret);
  const link = await createTransferLink();
  const blob = await sealHandoff(key, [link.url, extra].filter(Boolean).join(","));
  const { status, data } = await handoffCall("PUT", "", { id, proof, blob });
  if (status === 410 && data.code === "taken") return { taken: true };
  if (status !== 200) throw Object.assign(new Error(data.error ?? `HTTP ${status}`), { status });
  return { count: link.count, skipped: link.skipped };
}

/**
 * In the installed app: the link left under `secret` (`handoffSecret(location.hash)`), handed out once,
 * for `acceptTransfer`. Undefined when nothing is there: none was left yet, it's over an hour old, or
 * it was taken already. Throws when the server can't be reached, so it can be tried again.
 */
export async function takeHandoff(secret: string): Promise<string | undefined> {
  const { id, key } = await handoffKeys(secret);
  const { status, data } = await handoffCall("POST", "/take", { id });
  if (status === 404 || status === 410) return undefined;
  if (status !== 200 || !data.blob) throw Object.assign(new Error(data.error ?? `HTTP ${status}`), { status });
  return openHandoff(key, data.blob);
}

let askedToPersist = false;

/**
 * Ask the browser, once, not to evict this site's storage (Safari drops IndexedDB after a week
 * without a visit). The data is the user's only copy until it syncs, so ask on the first write.
 */
function keepStorage() {
  if (askedToPersist) return;
  askedToPersist = true;
  void (globalThis.navigator as Navigator | undefined)?.storage?.persist?.().catch(() => false);
}

// ---- push notifications ----

/**
 * Whether this device can get push notifications, and what's in the way:
 * - `unsupported`: no Web Push here (an old browser, Node, the CLI);
 * - `install`: iOS or iPadOS in a Safari tab: it works once the app is added to the Home Screen;
 * - `denied`: the person said no, and only the browser's settings can change that;
 * - `prompt`: it will ask; `granted`: it may.
 */
export type PushAvailability = "unsupported" | "install" | "denied" | "prompt" | "granted";

const hasPush = () => typeof navigator !== "undefined" && "serviceWorker" in navigator && typeof PushManager !== "undefined" && typeof Notification !== "undefined";

/** iPhone, iPod, or iPad (which says it's a Mac, but has touch), and not the Home Screen app. */
function iosOutsideTheApp() {
  if (typeof navigator === "undefined") return false;
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
  const standalone = (navigator as Navigator & { standalone?: boolean }).standalone === true || (globalThis as { matchMedia?: (q: string) => { matches: boolean } }).matchMedia?.("(display-mode: standalone)").matches;
  return ios && !standalone;
}

export function pushAvailability(): PushAvailability {
  if (!hasPush()) return iosOutsideTheApp() ? "install" : "unsupported";
  // The server said it sends no pushes (501): nothing to ask the person for.
  if (serverSendsPush === false) return "unsupported";
  return Notification.permission === "granted" ? "granted" : Notification.permission === "denied" ? "denied" : "prompt";
}

/** Whether the person asked for this space's pushes on this device (`LocalSpace.push`). */
export async function pushWanted(spaceId: string) {
  return (await store.space(spaceId))?.push === true;
}

/** What the server said about pushes: true (here's the key), false (501, it sends none), undefined (not asked yet, or no answer). */
let serverSendsPush: boolean | undefined;
type KeyAnswer = { key: string } | { none: true } | { failed: true };
let keyRequest: { at: number; answer: Promise<KeyAnswer> } | undefined;
/**
 * The key the server signs pushes with; `none` when it doesn't send pushes (501), `failed` when it couldn't
 * be asked (offline, a 5xx). Asked once a day per page, and told the new one by every `welcome`; a failed
 * ask is asked again next time.
 */
function keyAnswer(): Promise<KeyAnswer> {
  if (keyRequest && Date.now() - keyRequest.at < 24 * 60 * 60 * 1000) return keyRequest.answer;
  const request = {
    at: Date.now(),
    answer: fetch(`${origin()}/api/spaces/push`)
      .then(async (r): Promise<KeyAnswer> => {
        const key = r.ok ? ((await r.json()) as { publicKey?: string }).publicKey : undefined;
        if (key) return (serverSendsPush = true), { key };
        if (r.status === 501) return (serverSendsPush = false), { none: true };
        throw new Error(`push key: ${r.status}`);
      })
      .catch((): KeyAnswer => {
        if (keyRequest === request) keyRequest = undefined;
        return { failed: true };
      }),
  };
  keyRequest = request;
  return request.answer;
}
const pushKey = async () => {
  const a = await keyAnswer();
  return "key" in a ? a.key : undefined;
};
/** A key the server just named (a `welcome`): it replaces what this page had, the prepared one too. */
function knowKey(key: string) {
  serverSendsPush = true;
  keyRequest = { at: Date.now(), answer: Promise.resolve({ key }) };
  if (prepared && prepared.key !== key) prepared = { ...prepared, key };
}
/** Forget the key this page has, so the next ask goes to the server (it answered `409 push-key`). */
function forgetKey() {
  keyRequest = undefined;
  prepared = undefined;
  // Ready again for the next tap, with the new key (iOS: `enablePush` must not wait for it then).
  void prepareAgain();
}
async function prepareAgain() {
  try {
    const [registration, key] = await Promise.all([workerReady(), pushKey()]);
    if (registration && key && !prepared) prepared = { registration, key };
  } catch {
    // Next time, then.
  }
}

async function workerReady(): Promise<ServiceWorkerRegistration | undefined> {
  let cancel = () => {};
  try {
    return await Promise.race([
      navigator.serviceWorker.ready,
      new Promise<undefined>((r) => {
        const timer = setTimeout(r, workerWaitMs);
        cancel = () => clearTimeout(timer);
      }),
    ]);
  } finally {
    cancel();
  }
}

/** What `enablePush` needs at hand before the tap, so the tap goes straight to the browser. */
let prepared: { registration: ServiceWorkerRegistration; key: string } | undefined;

/**
 * Gets the service worker and the server's key ready, so that `enablePush` can ask the browser the
 * moment the person taps (iOS only counts a tap until the first `await`), and brings every space that
 * wants pushes up to date (`syncPush`). `usePush` calls it; without it, `enablePush` still works where
 * browsers are more lenient.
 */
export async function preparePush() {
  if (!hasPush()) return;
  const [registration, key] = await Promise.all([workerReady(), pushKey()]);
  if (registration && key) prepared = { registration, key };
  await syncPush();
}

const toB64url = (bytes: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromB64url = (text: string) => Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (text.length % 4)) % 4)), (c) => c.charCodeAt(0));
const keyOf = (sub: PushSubscription) => (sub.options?.applicationServerKey ? toB64url(sub.options.applicationServerKey) : undefined);
/** Made for `key`, as far as the browser says: one that doesn't say (`options` is missing) is taken as right, or it would be replaced on every connect. */
const madeFor = (sub: PushSubscription, key: string) => {
  const k = keyOf(sub);
  return k === undefined || k === key;
};
const sha256Hex = async (text: string) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))].map((b) => b.toString(16).padStart(2, "0")).join("");
/** `LocalSpace.pushSent` for a subscription. */
const sentMark = async (endpoint: string, key: string) => (await sha256Hex(`${endpoint} ${key}`)).slice(0, 16);

/**
 * Changes to the browser's subscription, one at a time: every space's welcome asks at once, and two
 * replacing an old subscription together would unsubscribe each other's new one. (Per page: two tabs can
 * still race, which the next welcome heals.)
 */
let subscribing: Promise<unknown> = Promise.resolve();
function serially<T>(fn: () => Promise<T>): Promise<T> {
  const next = subscribing.then(fn);
  subscribing = next.catch(() => {});
  return next;
}

/**
 * The browser's subscription for `key`. One per site, shared by every space. One made for another key
 * is unsubscribed first (its endpoint then stops working for every space, and they're all given the new
 * one: `syncPush`). `create`: make one if there's none (needs the permission already, or a tap).
 */
function browserSubscription(registration: ServiceWorkerRegistration, key: string, create: boolean): Promise<PushSubscription | undefined> {
  return serially(async () => {
    let sub = await registration.pushManager.getSubscription();
    const before = sub?.endpoint;
    if (sub && !madeFor(sub, key)) {
      await sub.unsubscribe();
      sub = null;
    }
    if (!sub && create) sub = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: fromB64url(key) });
    // A new subscription: every space that wants pushes has the old one, which no longer works.
    if (sub && sub.endpoint !== before) void putEverywhere(sub, key);
    return sub ?? undefined;
  });
}

/** PUTs on the way, by space and subscription: a new subscription is told to a space once, however many paths ask at the same moment. */
const putting = new Map<string, Promise<void>>();
/**
 * Spaces that refused a subscription for good (400: a push service it doesn't take; 403: this device is
 * out), by space and subscription: not asked again in the background for as long as the page is open.
 */
const refusedPuts = new Set<string>();

/**
 * Tells one space about `sub`. In the background (`putEverywhere`) a space that has it already (its
 * `pushSent`, read now, not when the round began) is skipped; `force` is for when the space itself said
 * it hasn't (a welcome) or the person asked (`enablePush`).
 */
async function putSubscription(spaceId: string, sub: PushSubscription, key: string, { force = false } = {}) {
  const mark = await sentMark(sub.endpoint, key);
  const id = `${spaceId} ${mark}`;
  const already = putting.get(id);
  if (already) return already;
  if (!force && (refusedPuts.has(id) || (await store.space(spaceId))?.pushSent === mark)) return;
  // Looked at again after the awaits above: another path may have started this put meanwhile.
  const started = putting.get(id);
  if (started) return started;
  const put = (async () => {
    const { keys } = sub.toJSON() as { keys?: { p256dh: string; auth: string } };
    if (!keys) throw new Error("the browser's subscription has no keys");
    try {
      await api.setPush(spaceId, { endpoint: sub.endpoint, keys, vapid: key });
    } catch (e) {
      // Noted before this put stops being the one on the way, so nothing asks again in between.
      const { status, code } = (e ?? {}) as ApiError;
      if (code !== "push-key" && (status === 400 || status === 403)) refusedPuts.add(id);
      throw e;
    }
    await store.patchSpace(spaceId, { pushSent: mark });
  })();
  putting.set(id, put);
  try {
    await put;
  } finally {
    putting.delete(id);
  }
}

/** Tells every space that wants pushes here about `sub`, over HTTP, unless it has it already: not only the spaces whose sockets are open. */
async function putEverywhere(sub: PushSubscription, key: string) {
  try {
    const mark = await sentMark(sub.endpoint, key);
    for (const space of await store.spaces()) {
      if (!space.push || !working(space) || space.pushSent === mark) continue;
      try {
        await putSubscription(space.id, sub, key);
      } catch (e) {
        console.warn("spaces-kit: push subscription not stored yet", e);
        // The server has another key now: this page asks for it next time (the next welcome brings it too),
        // and the rest of this round, made for the old key, would only be refused the same way.
        if ((e as ApiError)?.code === "push-key") {
          forgetKey();
          return;
        }
      }
    }
  } catch (e) {
    console.warn("spaces-kit: push subscriptions not settled", e);
  }
}

/**
 * Push notifications from this space on this device: asks the browser (call it straight from the tap's
 * handler, as the first thing it does), subscribes, and tells the space. Remembers the wish
 * (`LocalSpace.push`), so a `failed` (the space or the server's key couldn't be reached, no service
 * worker yet) is tried again by itself: when the space's socket next connects, or at `syncPush`.
 */
export async function enablePush(spaceId: string): Promise<"on" | "denied" | "unsupported" | "install" | "failed"> {
  const availability = pushAvailability();
  if (availability === "unsupported" || availability === "install") return availability;
  if (availability === "denied") return "denied";
  // Nothing awaited before the browser is asked: iOS counts the tap only until then.
  const ready = prepared;
  const asking: Promise<PushSubscription | NotificationPermission> = ready
    ? ready.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: fromB64url(ready.key) })
    : Notification.requestPermission();
  let answer: PushSubscription | NotificationPermission | undefined;
  let refused = false;
  try {
    answer = await asking;
  } catch (e) {
    // A subscription for another key is in the way (the server's key changed): permission is there, so
    // it can be replaced without a tap. Anything else: the person said no, or the browser couldn't
    // reach its push service (permission granted: tried again at the next connect).
    refused = (e as Error)?.name !== "InvalidStateError";
  }
  if (answer === "denied" || answer === "default" || Notification.permission !== "granted") return "denied";
  await store.patchSpace(spaceId, { push: true });
  if (refused) return "failed";
  try {
    let key = ready?.key;
    if (!key) {
      const a = await keyAnswer();
      if ("none" in a) {
        // The server sends no pushes: nothing to keep wishing for.
        await store.patchSpace(spaceId, { push: false });
        return "unsupported";
      }
      if ("failed" in a) return "failed";
      key = a.key;
    }
    const registration = ready?.registration ?? (await workerReady());
    if (!registration) return "failed";
    for (let attempt = 0; ; attempt++) {
      const sub = typeof answer === "object" && answer && madeFor(answer, key) ? answer : await browserSubscription(registration, key, true);
      if (!sub) return "failed";
      try {
        await putSubscription(spaceId, sub, key, { force: true });
        if (attempt > 0) prepared = { registration, key };
        return "on";
      } catch (e) {
        // The key this page had is an old one: ask the server for the new one, and subscribe again, once.
        if ((e as ApiError)?.code !== "push-key" || attempt > 0) throw e;
        forgetKey();
        const fresh = await pushKey();
        if (!fresh) return "failed";
        key = fresh;
        answer = undefined;
      }
    }
  } catch (e) {
    console.warn("spaces-kit: push subscription not stored yet", e);
    return "failed";
  }
}

/** No more pushes from this space on this device. The browser's subscription goes when no space wants it. */
export async function disablePush(spaceId: string) {
  await store.patchSpace(spaceId, { push: false, pushSent: undefined });
  if (working(await store.space(spaceId))) await api.dropPush(spaceId).catch(() => {});
  if (!hasPush() || (await store.spaces()).some((s) => s.push)) return;
  const registration = await navigator.serviceWorker.getRegistration();
  if (!registration) return;
  await serially(async () => {
    // Asked again in the queue: an enable that came in meanwhile wants it after all.
    if ((await store.spaces()).some((s) => s.push)) return;
    await (await registration.pushManager.getSubscription())?.unsubscribe();
  });
}

/**
 * Makes sure, when any space wants pushes and the permission is there, that the browser has a
 * subscription for the server's current key and that every such space has been told about it (over
 * HTTP; only those that weren't told this one yet). Call it when the app starts; `preparePush` (and so
 * `usePush`) calls it too. Revoked permission changes nothing stored: granted again, the pushes come back.
 */
export async function syncPush() {
  if (!hasPush() || Notification.permission !== "granted") return;
  if (!(await store.spaces()).some((s) => s.push && working(s))) return;
  const key = await pushKey();
  if (!key) return;
  const registration = await workerReady();
  if (!registration) return;
  const sub = await browserSubscription(registration, key, true).catch((e) => console.warn("spaces-kit: couldn't renew the push subscription", e));
  if (sub) await putEverywhere(sub, key);
}

/** A new browser subscription in place of the one there is (for the spaces that still want pushes). */
async function renewBrowserSubscription() {
  const registration = await navigator.serviceWorker.getRegistration();
  if (!registration) return;
  await serially(async () => {
    await (await registration.pushManager.getSubscription())?.unsubscribe();
  });
  await syncPush();
}

/** What a space's `welcome` said about this device's subscription, made true: a put or a delete, only on a mismatch. */
async function reconcilePush(spaceId: string, state: PushState) {
  try {
    if (!hasPush()) return;
    knowKey(state.vapid);
    const space = working(await store.space(spaceId));
    if (!space) return;
    if (!space.push) {
      if (state.endpoint) await api.dropPush(spaceId);
      return;
    }
    if (Notification.permission !== "granted") return;
    const registration = await workerReady();
    if (!registration) return;
    const sub = await browserSubscription(registration, state.vapid, true);
    if (!sub) return;
    if (state.endpoint !== (await sha256Hex(sub.endpoint)).slice(0, 16)) await putSubscription(spaceId, sub, state.vapid, { force: true });
  } catch (e) {
    console.warn("spaces-kit: push state not settled", e);
  }
}

/**
 * Calls `fn` when the person taps a notification while a window of the app is open: the worker focuses
 * it and passes the notification's `url` here, for the app's router (navigating would reload the app).
 * With no window open, the worker opens one at `url` instead.
 */
export function onPushOpen(fn: (open: { spaceId?: string; url: string }) => void): () => void {
  if (!hasPush()) return () => {};
  const listener = (e: MessageEvent) => {
    const d = e.data as { type?: string; spaceId?: string; url?: string } | undefined;
    if (d?.type === PUSH_OPEN_MESSAGE && typeof d.url === "string") fn({ url: d.url, ...(d.spaceId ? { spaceId: d.spaceId } : {}) });
  };
  navigator.serviceWorker.addEventListener("message", listener);
  return () => navigator.serviceWorker.removeEventListener("message", listener);
}

/**
 * Closes the notifications of a space (all of them without one) and updates the app badge: call it when
 * the person opens the space, so what they're looking at doesn't wait on their lock screen.
 */
export async function clearPushNotifications(spaceId?: string) {
  if (!hasPush()) return;
  const registration = await navigator.serviceWorker.getRegistration();
  if (!registration) return;
  const shown = await registration.getNotifications();
  let left = 0;
  for (const n of shown) {
    const message = (n.data as { spacesKit?: { space?: { id?: string } } } | undefined)?.spacesKit;
    if (!message) continue;
    if (!spaceId || message.space?.id === spaceId) n.close();
    else left++;
  }
  const nav = navigator as Navigator & { setAppBadge?: (n?: number) => Promise<void>; clearAppBadge?: () => Promise<void> };
  await (left ? nav.setAppBadge?.(left) : nav.clearAppBadge?.())?.catch(() => {});
}
