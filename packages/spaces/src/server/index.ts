import { ID_PATTERN, cleanName, type InviteKind, type InviteOptions, type MemberAuth, type Role, type SpaceInfo } from "../protocol.js";
import { ipKey, isLoopback } from "./ip.js";
import { HANDOFF_ID_PATTERN, HANDOFF_MAX_BLOB } from "../handoff.js";
import { CREATE_LIMITER, HANDOFFS, checkAuthShape, credentials, type CreateLimit, type PushEnv, type Result, type SpaceDO } from "./space.js";

export { SpaceDO, SPACE_DEFAULTS, PUSH_DEFAULTS, FULL_RESERVE_OPS, FULL_RESERVE_BYTES, SELF_RENAMES_PER_DAY, HANDOFFS, type ApplyContext, type CreateLimit, type CreateVerdict, type NotifyContext, type PushEnv, type Requester, type Result, type SpaceConfig, type Verdict } from "./space.js";
export type { Notice, StoredOp } from "./push.js";
export { generateVapidKeys, PUSH_HOSTS } from "./webpush.js";
import { vapidFromEnv } from "./webpush.js";

/** What the kit reads from the Worker's environment: nothing required. (Push notifications: `PushEnv`.) */
export interface KitEnv extends PushEnv {
  /**
   * Optional: a Workers Rate Limiting binding (`ratelimits` in wrangler.jsonc) for previewing and
   * joining with an invite token, counted per client IP. These store nothing, so a rough limit will do.
   */
  SPACES_ANON_LIMIT?: RateLimit;
}

export interface SpacesApiOptions {
  /**
   * New spaces are the one thing a stranger can make the server store, so they're counted, exactly, in
   * one small Durable Object of the same class: per address (IPv6 per /64) in any hour, and a daily
   * total that's only logged, for an alert, never a wall. `false` turns it off. Requests from the
   * loopback address (a dev server on this machine) aren't counted.
   */
  createLimit?: CreateLimit | false;
  /**
   * Which web pages may call the API from another origin (CORS). `true`, the default: any page, so
   * anyone can build their own web frontend for the app's spaces, as they already could a CLI or a bot.
   * `{ origins }`: only pages from these origins (`https://example.com`, exactly). `false`: no CORS
   * headers, only pages served by this Worker. This only decides what a browser lets a page read; it
   * keeps nobody out, since anything outside a browser never asked.
   */
  cors?: boolean | { origins: readonly string[] };
}

/**
 * 3 new spaces an hour from one address: plenty for a person, who can wait an hour for a fourth (owner,
 * 2026-12-01). 2000 a day is when the Worker logs an alert (`spaces.create.daily-alert`); creating goes on.
 */
export const CREATE_LIMIT_DEFAULTS: CreateLimit = { perIpPerHour: 3, perDay: 2000 };

const json = (data: unknown, status = 200) => Response.json(data, { status });
/**
 * Over the per-address limit for new spaces: `429`, with `Retry-After` and `retryAfter` (both seconds)
 * saying when the next one will go through, so a client can say "in 23 minutes".
 */
function tooManyCreates(retryAfter: number) {
  const minutes = Math.max(1, Math.ceil(retryAfter / 60));
  return Response.json({ error: `too many new spaces from this address; the next one can be made in ${minutes} minute${minutes === 1 ? "" : "s"}`, retryAfter }, { status: 429, headers: { "Retry-After": String(retryAfter) } });
}

/** A refusal as JSON: the sentence, the `code` if the space gave one, and for a `429` when to try again (`retryAfter` and `Retry-After`, seconds). */
const fromResult = (r: Result<object>) =>
  r.ok
    ? json(r)
    : Response.json({ error: r.error, ...(r.code ? { code: r.code } : {}), ...(r.retryAfter ? { retryAfter: r.retryAfter } : {}) }, { status: r.status, ...(r.retryAfter ? { headers: { "Retry-After": String(r.retryAfter) } } : {}) });

/**
 * What a page on another origin needs to call the API. Credentials are never allowed: the API has no
 * cookies, and a member's key travels in `Authorization` (or, for the socket, its subprotocol), which
 * a page only sends when it holds the key. The socket itself needs none of this: browsers don't apply
 * CORS to WebSockets, and the kit doesn't check `Origin`.
 */
export const CORS_HEADERS = {
  /** Every method the kit's routes use, and PATCH for an app's own routes under `/app/`. */
  methods: "GET, POST, PUT, PATCH, DELETE",
  /** `Authorization` carries the member's key or a view token; `Content-Type` is JSON. */
  headers: "Authorization, Content-Type",
  /** The export's file name. (Content-Type and the status are readable anyway.) */
  expose: "Content-Disposition",
  /** A day. Browsers cap it lower (Chrome at two hours) and ask again. */
  maxAge: "86400",
} as const;

/** The origin a response may name in `Access-Control-Allow-Origin`, or undefined for none. */
function allowedOrigin(request: Request, cors: SpacesApiOptions["cors"]): string | undefined {
  if (cors === false) return undefined;
  if (cors === undefined || cors === true) return "*";
  const origin = request.headers.get("origin");
  return origin && cors.origins.includes(origin) ? origin : undefined;
}

/** The CORS headers on an API response. The socket's 101 is left as it is (and has nothing to say to CORS). */
function withCors(response: Response, allow: string | undefined, listed: boolean): Response {
  if (response.status === 101 || (response as Response & { webSocket?: unknown }).webSocket) return response;
  // An app route that set its own CORS headers has decided for itself.
  if (response.headers.has("access-control-allow-origin")) return response;
  if (!allow && !listed) return response;
  // A Durable Object's response has immutable headers: a copy, with the same (streamed) body.
  const out = new Response(response.body, response);
  if (listed) out.headers.append("Vary", "Origin");
  if (allow) {
    out.headers.set("Access-Control-Allow-Origin", allow);
    out.headers.set("Access-Control-Expose-Headers", CORS_HEADERS.expose);
  }
  return out;
}

/** The answer to a browser's preflight: which methods and headers it may send. Nothing is woken for it. */
function preflight(allow: string | undefined, listed: boolean): Response {
  const headers = new Headers({ Allow: `${CORS_HEADERS.methods}, OPTIONS`, "Cache-Control": "no-store" });
  if (listed) headers.set("Vary", "Origin");
  if (allow) {
    headers.set("Access-Control-Allow-Origin", allow);
    headers.set("Access-Control-Allow-Methods", CORS_HEADERS.methods);
    headers.set("Access-Control-Allow-Headers", CORS_HEADERS.headers);
    headers.set("Access-Control-Max-Age", CORS_HEADERS.maxAge);
  }
  return new Response(null, { status: 204, headers });
}

/**
 * The HTTP side of spaces. Returns null for paths it doesn't own, so an app can add its own routes.
 * There are no cookies and no sessions: a member's device sends `Authorization: Bearer <memberId>.<key>`,
 * and the space itself checks it. So there's nothing for another site's page to ride on, and the API
 * answers pages from any origin (CORS, `options.cors`): whoever holds a key may use it from their own
 * frontend. Every response from here carries the CORS headers, errors included; the app's own pages
 * and files, which never come through here, don't.
 *
 *   PUT    /api/spaces/:id               create a space (caller becomes owner)   { title, name, info?, memberId, key }
 *   DELETE /api/spaces/:id               delete it for everyone (owner)
 *   POST   /api/spaces/:id/preview       what an invite link is for              { token }
 *   POST   /api/spaces/:id/join          join with an invite token               { token, name?, memberId, key, as?, switchMember? }
 *   POST   /api/spaces/:id/invites       make an invite link token               { role, kind?, forName?, note?, memberId? }
 *   GET    /api/spaces/:id/invites       invites that still work (admins)
 *   DELETE /api/spaces/:id/invites/:iid  revoke one
 *   POST   /api/spaces/:id/leave         leave the space
 *   GET    /api/spaces/:id/export        everything, as JSON (admins)
 *   GET    /api/spaces/:id/ws            live sync (WebSocket): members, or anyone with a view link
 *   *      /api/spaces/:id/app/*         the app's own routes (`SpaceDO.onRequest`)
 *   PUT    /api/spaces/:id/push          this device's push subscription         { endpoint, keys: { p256dh, auth }, vapid }
 *   DELETE /api/spaces/:id/push          no more pushes to this device from here
 *
 *   GET    /api/spaces/push              the key pushes are signed with          → { publicKey } (501: not set up)
 *
 *   PUT    /api/spaces/handoff           leave a link for the installed app      { id, proof, blob }
 *   POST   /api/spaces/handoff/take      take it, once                           { id }
 *
 * (A handoff is kept for an hour, encrypted with a key the server never sees: src/handoff.ts.)
 */
export async function handleSpacesApi<T extends SpaceDO>(request: Request, env: KitEnv, spaces: DurableObjectNamespace<T>, options: SpacesApiOptions = {}): Promise<Response | null> {
  if (!new URL(request.url).pathname.startsWith("/api/spaces/")) return null;
  const allow = allowedOrigin(request, options.cors);
  // With a list of origins the answer depends on who asks, so caches must keep them apart.
  const listed = typeof options.cors === "object";
  if (request.method === "OPTIONS") return preflight(allow, listed);
  return withCors(await route(request, env, spaces, options), allow, listed);
}

async function route<T extends SpaceDO>(request: Request, env: KitEnv, spaces: DurableObjectNamespace<T>, options: SpacesApiOptions): Promise<Response> {
  const url = new URL(request.url);
  const [spaceId = "", action, sub] = url.pathname.split("/").slice(3);
  // ("handoff" is too short to be a space id.)
  if (spaceId === "handoff") return handoff(request, env, spaces as unknown as DurableObjectNamespace<SpaceDO>, action);
  // ("push" is too short to be a space id too.) The key devices subscribe with; nothing to wake for it.
  if (spaceId === "push" && !action) {
    if (request.method !== "GET") return json({ error: "not found" }, 404);
    const vapid = vapidFromEnv(env);
    return vapid ? json({ publicKey: vapid.publicKey }) : json({ error: "push notifications aren't set up on this server" }, 501);
  }
  if (!ID_PATTERN.test(spaceId)) return json({ error: "bad space id" }, 400);
  // The base class's methods are all the kit calls, whatever the app's subclass adds.
  const object = (name: string) => spaces.get(spaces.idFromName(name)) as unknown as DurableObjectStub<SpaceDO>;
  const stub = object(spaceId);
  const { method } = request;
  const { auth } = credentials(request);
  const body = async () => ((await request.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;
  const ip = ipKey(request.headers.get("cf-connecting-ip") ?? "unknown");
  const tooMany = (when: string) => json({ error: `too many requests; try again ${when}` }, 429);

  // The socket, the export and the app's routes need the request itself; the space checks who's asking.
  if (action === "ws" || action === "export" || action === "app") return stub.fetch(request);

  if (!action && method === "PUT") {
    const { title, name, info, memberId, key } = await body();
    // Your display name in this space.
    const owner = { memberId: String(memberId), key: String(key), name: cleanName(name) };
    // Checked before counting, so only requests that would store something are counted.
    const problem = owner.name ? checkAuthShape(owner) : "pick a name to show the others";
    if (problem) return json({ error: problem }, 400);
    const limit = options.createLimit ?? CREATE_LIMIT_DEFAULTS;
    if (limit && !isLoopback(ip)) {
      const verdict = await object(CREATE_LIMITER).allowCreate(ip, limit);
      if (!verdict.ok) return tooManyCreates(verdict.retryAfter);
    }
    return fromResult(await stub.init(spaceId, owner, String(title ?? "").trim().slice(0, 120) || "Untitled", (info as SpaceInfo) ?? {}));
  }
  if ((action === "preview" || action === "join") && method === "POST" && env.SPACES_ANON_LIMIT && !(await env.SPACES_ANON_LIMIT.limit({ key: ip })).success) return tooMany("in a minute");
  if (action === "preview" && method === "POST") {
    return fromResult(await stub.preview(String((await body()).token ?? ""), auth));
  }
  if (action === "join" && method === "POST") {
    const { token, name, memberId, key, as, switchMember } = await body();
    // `switchMember` counts only as the boolean `true`: it's the person's own word, not something to coerce.
    const joiner = { memberId: String(memberId), key: String(key), name: name === undefined ? undefined : String(name), ...(as === undefined ? {} : { as: String(as) }), ...(switchMember === true ? { switchMember: true } : {}) };
    return fromResult(await stub.join(String(token ?? ""), joiner, auth));
  }

  // Everything else is for members. The space decides; this only saves waking it for nothing.
  if (!auth) return json({ error: "not a member" }, 401);
  const me: MemberAuth = auth;
  if (!action && method === "DELETE") return fromResult(await stub.destroy(me));
  if (action === "leave" && method === "POST") return fromResult(await stub.leave(me));
  if (action === "push" && !sub && method === "PUT") {
    const { endpoint, keys, vapid } = await body();
    return fromResult(await stub.setPush(me, { endpoint, keys, vapid }));
  }
  if (action === "push" && !sub && method === "DELETE") return fromResult(await stub.dropPush(me));
  if (action === "invites" && !sub && method === "POST") {
    const { role, kind, forName, note, memberId } = await body();
    // Anything but a string is refused here, before it's handed to the space (which checks again).
    if (kind !== undefined && kind !== null && typeof kind !== "string") return json({ error: "bad invite kind" }, 400);
    const opts: InviteOptions = { forName: forName as string | undefined, note: note as string | undefined, memberId: memberId as string | undefined };
    return fromResult(await stub.createInvite(me, (role as Role) ?? "editor", (kind as InviteKind) ?? "personal", opts));
  }
  if (action === "invites" && !sub && method === "GET") return fromResult(await stub.listInvites(me));
  if (action === "invites" && sub && method === "DELETE") return fromResult(await stub.revokeInvite(me, sub));
  return json({ error: "not found" }, 404);
}

/** The two handoff routes, on the one object that keeps them (`HANDOFFS`). */
async function handoff(request: Request, env: KitEnv, spaces: DurableObjectNamespace<SpaceDO>, action: string | undefined): Promise<Response> {
  const stub = spaces.get(spaces.idFromName(HANDOFFS)) as unknown as DurableObjectStub<SpaceDO>;
  const ip = ipKey(request.headers.get("cf-connecting-ip") ?? "unknown");
  const body = ((await request.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;
  const id = String(body.id ?? "");
  if (!HANDOFF_ID_PATTERN.test(id)) return json({ error: "bad handoff id" }, 400);
  if (!action && request.method === "PUT") {
    const proof = String(body.proof ?? "");
    const blob = String(body.blob ?? "");
    if (!HANDOFF_ID_PATTERN.test(proof) || !/^[A-Za-z0-9_-]{16,}$/.test(blob) || blob.length > HANDOFF_MAX_BLOB) return json({ error: "bad handoff" }, 400);
    return fromResult(await stub.putHandoff(ip, id, proof, blob));
  }
  if (action === "take" && request.method === "POST") {
    // Like previewing a link: it stores nothing, so a rough limit will do.
    if (env.SPACES_ANON_LIMIT && !(await env.SPACES_ANON_LIMIT.limit({ key: ip })).success) return json({ error: "too many requests; try again in a minute" }, 429);
    return fromResult(await stub.takeHandoff(id));
  }
  return json({ error: "not found" }, 404);
}
