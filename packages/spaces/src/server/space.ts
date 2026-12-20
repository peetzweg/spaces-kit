import { DurableObject } from "cloudflare:workers";
import {
  CLOSE,
  ID_PATTERN,
  INVITE_DEFAULTS,
  KEY_PATTERN,
  MAX_INFO_BYTES,
  RANK,
  WS_PROTOCOL,
  cleanName,
  isPresent,
  isRole,
  isSystemKind,
  type ClientMsg,
  type Invite,
  type InviteKind,
  type InviteOptions,
  type InvitePreview,
  type JoinRecord,
  type Member,
  type MemberAuth,
  type MemberStatus,
  type Op,
  type Role,
  type ServerMsg,
  type SpaceExport,
  type SpaceInfo,
  UNUSED_AFTER_MS,
  type DeletedWhy,
  type PushState,
} from "../protocol.js";
import { HANDOFF_TTL_MS } from "../handoff.js";
import { planPushes, pool, sendPush, tokenMaker, type Notice, type PushRow, type StoredOp } from "./push.js";
import { PUSH_HOSTS, checkEndpoint, checkKeys, isCurvePoint, vapidFromEnv, type VapidKeys } from "./webpush.js";

/**
 * A failure may carry the space's verdict on the caller (`code`, see `refusal`), which clients treat as
 * final; `other-member` is final for the link that was tried, not for the caller's own membership.
 * `retryAfter`: seconds until it will work, for a `429`.
 */
export type Result<T = object> = ({ ok: true } & T) | { ok: false; error: string; status: number; code?: Verdict | "taken" | "other-member" | "push-key"; retryAfter?: number };

/** What the space can say for certain about a device it won't let in. */
export type Verdict = "removed" | "replaced" | "revoked" | "deleted";

/** Per-space limits and switches. Override `config` in a subclass to change them. */
export interface SpaceConfig {
  /** Largest op body, in bytes of JSON. */
  maxOpBytes: number;
  /**
   * The space is full once the log holds this many ops: app ops are refused, new members too, and of the
   * kit's own ops only what a full space still needs (see `FULL_RESERVE_OPS`).
   */
  maxOps: number;
  /** The same, once the space's database (log and app tables) is this big, in bytes. */
  maxBytes: number;
  /**
   * Members and placeholders together. People who left or were removed don't count here, though their
   * rows stay (so their names still resolve) and are sent with the member list.
   */
  maxMembers: number;
  /**
   * Invite, claim and view links that still work (not used up, expired or revoked, and whoever made
   * them may still make them), in the whole space. One more is refused until one is used, runs out or
   * is revoked. Device links aren't counted here: every member makes those, so they must not be able to
   * use up what inviting needs.
   */
  maxLinks: number;
  /**
   * Links that still work, per member who made them. Counted twice over: invite, claim and view links
   * together, where one more is refused; and device links, where one more replaces the member's oldest
   * (only the newest are of use, and an app makes them without being asked, for the installed app), so
   * a device link is never refused for how many there are.
   */
  maxLinksPerMember: number;
  /** How many ops a member may push per minute over time (and, counted by itself, how many links they may make)… */
  opsPerMinute: number;
  /** …and how many at once, e.g. after working offline. */
  opsBurst: number;
  /** Whether people watching through a view link get the member list (names and roles). */
  viewersSeeMembers: boolean;
  /**
   * The lowest role that may bring people in. `"admin"` (the default): admins invite and add
   * placeholders, for roles below their own. `"editor"`: a group of equals, where editors too make
   * invite and view links, add placeholders and name them, and make claim links for placeholders, all
   * for their own role or lower. Removing people, changing roles, the title and the info stay with admins.
   */
  inviteRole: Role;
  /**
   * The lowest role that may make a claim link for someone who has already joined (a new phone) or
   * has left: whoever opens it is that member from then on, and the devices they had are signed out.
   * `"admin"` (the default): admins, for anyone below them. Lowered together with `inviteRole`, that
   * role does it too, for their own role or lower, but never for someone an admin removed.
   */
  claimRole: Role;
  /**
   * How long a space may stay unused before it deletes itself, from when it was created on the server
   * (`UNUSED_AFTER_MS`, 30 days). Unused: nobody but its creator has joined, and no op that
   * `countsAsUse` has been accepted. `false`: never. Checked by the space's alarm, again when it fires.
   */
  deleteUnusedAfterMs: number | false;
  /**
   * Push notifications (optional; `PUSH_DEFAULTS` when left out). `pushHosts`: the push services a
   * subscription may point at (`PUSH_HOSTS`). `pushTtlSeconds`: how long a push service keeps a push for a
   * device that's off (at least 1). `maxPushesPerBatch`: the most pushes one batch of ops sends; the Free
   * plan allows 50 outgoing requests per incoming one, the Paid plan 10,000, so raise it there for big
   * spaces. `pushBurst` and `pushesPerMinute`: how many batches one member's ops may notify others about,
   * at once and over time; past that their ops still sync, nobody is buzzed. `spacePushBurst` and
   * `spacePushesPerMinute`: the same for everyone in the space together, so new members (a multi-use
   * invite, joined and left over and over) can't each bring a full bucket of their own.
   */
  pushHosts?: readonly string[];
  pushTtlSeconds?: number;
  maxPushesPerBatch?: number;
  pushBurst?: number;
  pushesPerMinute?: number;
  spacePushBurst?: number;
  spacePushesPerMinute?: number;
}

/** What push notifications use when `SpaceConfig` doesn't say. */
export const PUSH_DEFAULTS = {
  pushHosts: PUSH_HOSTS,
  pushTtlSeconds: 24 * 60 * 60,
  maxPushesPerBatch: 40,
  pushBurst: 10,
  pushesPerMinute: 4,
  spacePushBurst: 30,
  spacePushesPerMinute: 12,
} as const satisfies Required<Pick<SpaceConfig, "pushHosts" | "pushTtlSeconds" | "maxPushesPerBatch" | "pushBurst" | "pushesPerMinute" | "spacePushBurst" | "spacePushesPerMinute">>;

/** The space's own row in `kit_push_budget`: not a member id (those never have a `*`). */
const SPACE_BUDGET = "*space";
/** Refusals in a row (a 4xx other than 404, 410 or 429) after which a subscription is deleted. */
export const PUSH_REFUSALS_BEFORE_DROP = 5;
/** …and over at least this long, from the first of them. */
export const PUSH_REFUSALS_SPAN_MS = 3 * 24 * 60 * 60 * 1000;

/**
 * The Worker's secrets for push notifications (`generateVapidKeys` makes the pair). Without all three,
 * nothing is ever sent and the push routes answer 501.
 */
export interface PushEnv {
  SPACES_VAPID_PUBLIC_KEY?: string;
  SPACES_VAPID_PRIVATE_KEY?: string;
  /** `mailto:…` or `https://…`: who push services can reach about these pushes. */
  SPACES_VAPID_SUBJECT?: string;
}

/** What `notify` gets besides the ops: the same as `canApply`, and the space itself. */
export interface NotifyContext extends ApplyContext {
  space(): { id: string; title: string; info: SpaceInfo };
}

export const SPACE_DEFAULTS: SpaceConfig = {
  maxOpBytes: 16 * 1024,
  maxOps: 100_000,
  maxBytes: 100 * 1024 * 1024,
  maxMembers: 200,
  maxLinks: 200,
  maxLinksPerMember: 20,
  opsPerMinute: 120,
  opsBurst: 600,
  viewersSeeMembers: false,
  inviteRole: "admin",
  claimRole: "admin",
  deleteUnusedAfterMs: UNUSED_AFTER_MS,
};

/** How many new spaces to allow from one address, and when to raise the alarm about all of them. */
export interface CreateLimit {
  /**
   * New spaces from one IP address (IPv6: its /64) in any 60 minutes. Over it: `429`, with
   * `Retry-After` saying when the next one will go through.
   */
  perIpPerHour: number;
  /**
   * Not a limit: when this many spaces have been created in a day (UTC), and at every further multiple
   * of it, the Worker logs `{ event: "spaces.create.daily-alert", … }` at warning level, for an alert to
   * pick up. Creating never stops for everyone. `0`: never logged.
   */
  perDay: number;
}

/** What `allowCreate` decided: go ahead, or wait this many seconds. */
export type CreateVerdict = { ok: true } | { ok: false; retryAfter: number };

/**
 * The name of the one object per app that counts new spaces instead of being a space. It isn't a
 * valid space id, so no route can reach it.
 */
export const CREATE_LIMITER = "kit:create-limiter";

/**
 * The name of the one object per app that keeps handoffs (src/handoff.ts): links a device leaves for
 * the copy of the app installed from it, encrypted, for an hour, handed out once. Not a valid space id.
 */
export const HANDOFFS = "kit:handoffs";

/** How many handoffs one IP address may leave in a clock hour. A tab leaves one when it opens, and again every 40 minutes or so. */
export const HANDOFF_PUTS_PER_IP_HOUR = 60;

/**
 * What a full space (at `maxOps` or `maxBytes`) still takes above its caps, so it can be looked after:
 * this many more ops, and `FULL_RESERVE_BYTES` more bytes, whichever runs out first. The ops are drawn only by admins
 * and the owner (the bytes are measured on the whole database, so any member's device links and keys
 * above the cap use them up too), and only with `space.title`, `space.info`, `member.role` and the renaming of
 * someone added by name. Removing someone, leaving and handing the space over are never refused for
 * size, inside the reserve or past it. Small against the defaults (1%), and plenty for the hundred or
 * so changes it takes to wind a space down; fixed, so an app can't forget to set it.
 */
export const FULL_RESERVE_OPS = 1000;
/** See `FULL_RESERVE_OPS`. A megabyte: 250 changes of the largest `space.info`, or a few thousand of anything else. */
export const FULL_RESERVE_BYTES = 1024 * 1024;

/**
 * How often a member may rename themselves (`member.name` for their own name) in a day (UTC). Counted
 * in the space's own table, so it doesn't start over when the space hibernates: a rename is an op in
 * the log everyone shares, and the lowest role may push it.
 */
export const SELF_RENAMES_PER_DAY = 20;

/** What `canApply` and `onApplied` can look at. */
export interface ApplyContext {
  /** Who is pushing the op, with their role right now. */
  author: Member;
  /** Any member by id, tombstones and placeholders included. */
  member(id: string): Member | undefined;
  /** Everyone, in joining order, tombstones and placeholders included. */
  members(): Member[];
  /** An earlier op from the log. */
  op(id: string): Op | undefined;
  /** Who wrote an earlier op. */
  authorOf(opId: string): string | undefined;
}

/** Who is calling an app route: a member, or someone watching through a view link. */
export type Requester = { member: Member; viewer?: undefined } | { member?: undefined; viewer: true };

const MAX_OPS_PER_PUSH = 100;
const PAGE_OPS = 500;
const PAGE_BYTES = 1024 * 1024;
const MAX_KEYS_PER_MEMBER = 10;
/**
 * Keys that were taken back, remembered per member, so a device that comes back with one is told it's
 * out and why. The newest: twice what a member can have at once, so every device signed out by the last
 * claim or removal is still told, and the one before. Older ones get "no access" without a `code`.
 */
const GONE_KEYS_KEPT_PER_MEMBER = 2 * MAX_KEYS_PER_MEMBER;
/** Links that no longer work, remembered per member who made them, so a late click is told why. The oldest go first. */
const DEAD_LINKS_KEPT_PER_MEMBER = 100;
const HOUR = 60 * 60 * 1000;
/** A Durable Object's simultaneous outgoing connections: more just wait in a queue. */
const PUSH_CONNECTIONS = 6;
/** How long one batch's pushes may take in all. */
const PUSH_BATCH_DEADLINE_MS = 60_000;
const DAY = 24 * HOUR;

const fail = (status: number, error: string) => ({ ok: false, error, status }) as const;
const NO_SPACE = fail(404, "no such space");

/**
 * One instance per space (a list, a group, a trip). It is the only authority over who is in the space,
 * what role they have, and which ops are accepted. It holds every member's live socket, using the
 * hibernation API, so an idle space costs nothing.
 *
 * Apps subclass it: `canApply` decides which of their ops are accepted, `migrations` and `onApplied`
 * keep app-owned tables, `onRequest` adds HTTP routes. Nothing is stored for a space id until `init`.
 */
export abstract class SpaceDO<E = unknown> extends DurableObject<E> {
  /**
   * May this app op go into the log? Return true, or false / a reason to show the author. Check the
   * kind and `op.v` first and refuse what you don't know. Runs for app ops only; `space.*` and
   * `member.*` are the kit's. A throw rejects the op as "invalid op".
   */
  protected abstract canApply(op: Op, ctx: ApplyContext): boolean | string;

  /**
   * May this kit op (`space.*`, `member.*`) go into the log, as far as the app is concerned? Runs before
   * the kit's own checks, which still apply: return true to leave it to the kit, false or a reason to
   * refuse. For rules about the app's settings in `space.info` (a currency that can't change once there
   * are expenses), or about people ("not while they still owe"). The default lets everything through.
   */
  protected canApplySystem(_op: Op, _ctx: ApplyContext): boolean | string {
    return true;
  }

  /**
   * Called once for each accepted app op, in log order, in the same transaction that stores it: the
   * place to keep app-owned tables in step. A throw undoes the op and rejects it.
   */
  protected onApplied(_op: Op & { seq: number; author: string }, _ctx: ApplyContext): void {}

  /**
   * Who hears about these ops on their devices, and what their service worker gets to write the
   * notification from (`Notice`). Called once per batch that was stored (a socket's push, a join, a leave),
   * after everyone connected has the ops, with the state after the whole batch. Kit ops are in it too
   * (someone joined). The author is never notified, nor anyone without a subscription here. The default:
   * nobody. What it throws is logged; the ops are stored either way.
   *
   * A batch is not a burst: five ops typed over two minutes are five batches. Give notices the same `tag`
   * and the device shows one notification, replaced, instead of five.
   */
  protected notify(_ops: readonly StoredOp[], _ctx: NotifyContext): readonly Notice[] {
    return [];
  }

  /**
   * Does this accepted op mean the space is used, so it's never deleted as unused? By default, any op
   * of the app's own (outside `space.` and `member.`): setting a space up (title, info, people added by
   * name, links) doesn't count. Joining always counts, whatever this says. Called for every op the log
   * takes, kit ops included, until one counts.
   */
  protected countsAsUse(op: Op): boolean {
    return !isSystemKind(op.kind);
  }

  /**
   * SQL for app-owned tables. Each entry runs once per space, in order: add entries, never edit old
   * ones. Table names starting with `kit_` are the kit's.
   */
  protected migrations(): readonly string[] {
    return [];
  }

  /**
   * Requests to `/api/spaces/:id/app/*`, from a member or a view-link watcher (already checked).
   * `path` is what comes after `/app`.
   */
  protected onRequest(_request: Request, _who: Requester, _path: string): Response | Promise<Response> {
    return new Response("not found", { status: 404 });
  }

  protected readonly config: SpaceConfig = SPACE_DEFAULTS;
  /** The space's own SQLite. Read anything; write only to your own tables. */
  protected readonly sql: SqlStorage;

  /** False until `init`: nothing is written for ids nobody created. */
  private exists: boolean;
  /** Op rate per member. In memory: a space that's been idle long enough to hibernate starts fresh. */
  private buckets = new Map<string, { tokens: number; at: number }>();
  /** Signed VAPID tokens, by push service origin (`vapidJwt`). */
  private vapidTokens = new Map<string, { t: string; exp: number; k: string }>();
  /** The VAPID key imported once per wake, for the public key it was made from. */
  private signer?: { publicKey: string; make: Promise<(audience: string, expiresAt: number) => Promise<string>> };

  constructor(ctx: DurableObjectState, env: E) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    // A read, so waking an object for a made-up id leaves nothing behind.
    this.exists = this.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'kit_meta'").toArray().length > 0;
    if (this.exists) this.migrate();
  }

  private createTables() {
    this.sql.exec(`
      CREATE TABLE kit_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE kit_members (id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL, status TEXT NOT NULL, joined_at INTEGER NOT NULL);
      CREATE TABLE kit_keys (hash TEXT PRIMARY KEY, member_id TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE kit_invites (hash TEXT PRIMARY KEY, id TEXT NOT NULL, kind TEXT NOT NULL, role TEXT NOT NULL, member_id TEXT, created_by TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, uses_left INTEGER NOT NULL, for_name TEXT, note TEXT);
      CREATE TABLE kit_ops (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, v INTEGER NOT NULL DEFAULT 1, body TEXT NOT NULL, author TEXT NOT NULL, at INTEGER NOT NULL);
    `);
    this.setMeta("schema", "1");
  }

  /** Each space brings its own tables up to date when it wakes: the kit's (by `schema`), then the app's. */
  private migrate() {
    const kit = KIT_MIGRATIONS;
    for (let done = Number(this.meta("schema") ?? 1); done - 1 < kit.length; done++) {
      this.ctx.storage.transactionSync(() => {
        this.sql.exec(kit[done - 1]!);
        this.setMeta("schema", String(done + 1));
      });
    }
    const steps = this.migrations();
    for (let done = Number(this.meta("appSchema") ?? 0); done < steps.length; done++) {
      this.ctx.storage.transactionSync(() => {
        this.sql.exec(steps[done]!);
        this.setMeta("appSchema", String(done + 1));
      });
    }
    this.startExpiry();
  }

  /**
   * Decides, once per space, whether it is used already or gets a deletion date (and an alarm for it).
   * A new space gets one when it's created. A space from before the rule (2026-12-01) gets it the first
   * time it wakes after the deploy, read from what it holds: so it has its full time from then, never less.
   */
  private startExpiry() {
    const ttl = this.config.deleteUnusedAfterMs;
    if (ttl === false || this.meta("used") || this.meta("expiresAt")) return;
    const now = Date.now();
    if (this.wasUsed({ before: true })) return this.setMeta("used", String(now));
    const at = now + ttl;
    this.setMeta("expiresAt", String(at));
    void this.ctx.storage.setAlarm(at);
  }

  /**
   * Read from what a space holds: someone besides its owner has joined, or the log has an op that counts
   * as use. `before`: for a space from before the rule, where a removed member may have joined (nothing
   * marked it then), so they count, as does a placeholder that was removed: kept, the safe side. Since
   * the rule, a join marks the space used as it happens, and a removed name is just a removed name.
   */
  private wasUsed({ before = false } = {}) {
    const joined = before ? "status != 'placeholder'" : "status IN ('active', 'left')";
    if (this.sql.exec(`SELECT 1 FROM kit_members WHERE role != 'owner' AND ${joined} LIMIT 1`).toArray().length) return true;
    for (const r of this.sql.exec<OpRow>("SELECT * FROM kit_ops ORDER BY seq")) if (this.countsAsUse(toOp(r))) return true;
    return false;
  }

  /** When an unused space will be deleted; undefined once it's used (or the app turned the rule off). */
  private expiresAt(): number | undefined {
    const at = this.meta("expiresAt");
    return at && !this.meta("used") ? Number(at) : undefined;
  }

  /**
   * The space is used: it is never deleted for being unused. Inside the caller's transaction; what has
   * to wait until it's stored (telling everyone, dropping the alarm) goes into `after`.
   */
  private markUsed(after: (() => void)[]) {
    if (this.meta("used")) return;
    const had = this.expiresAt() !== undefined;
    this.setMeta("used", String(Date.now()));
    if (!had) return;
    after.push(() => {
      void this.ctx.storage.deleteAlarm();
      this.emit({ t: "expiry", expiresAt: null }, false);
    });
  }

  // ---- RPC, called by the Worker ----

  /**
   * Create the space with `owner` as its owner. The device makes the member id and key, so a create
   * whose answer got lost can simply be sent again.
   */
  async init(spaceId: string, owner: MemberAuth & { name: string }, title: string, info: SpaceInfo = {}): Promise<Result<{ created: boolean; expiresAt?: number }>> {
    const problem = checkAuthShape(owner) ?? checkInfo(info);
    if (problem) return fail(400, problem);
    const keyHash = await sha256(owner.key);
    const expiresAt = () => this.expiresAt();
    if (this.exists) return this.memberByKey(owner.memberId, keyHash)?.role === "owner" ? { ok: true, created: false, ...withExpiry(expiresAt()) } : fail(409, "space exists");
    // A deleted space's id stays taken: whoever knew it can't make a space its old members would rejoin.
    // Except for its owner, when it deleted itself for being unused: nobody else was ever in it, and a
    // device of theirs that comes back with entries it couldn't send in time puts it back (the client's `revive`).
    if (this.wasDeleted()) {
      if (!this.ownerMayRevive(owner.memberId, keyHash)) return fail(409, "space exists");
      this.sql.exec("DROP TABLE kit_deleted");
      this.sql.exec("DROP TABLE IF EXISTS kit_deleted_keys");
    }
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      this.createTables();
      this.setMeta("spaceId", spaceId);
      this.setMeta("createdAt", String(now));
      this.setMeta("title", title);
      this.setMeta("info", JSON.stringify(info));
      this.sql.exec("INSERT INTO kit_members (id, name, role, status, joined_at) VALUES (?, ?, 'owner', 'active', ?)", owner.memberId, owner.name, now);
      this.sql.exec("INSERT INTO kit_keys (hash, member_id, created_at) VALUES (?, ?, ?)", keyHash, owner.memberId, now);
    });
    this.exists = true;
    this.migrate();
    return { ok: true, created: true, ...withExpiry(expiresAt()) };
  }

  /**
   * Asked on the `CREATE_LIMITER` object only, before a space is created: may this IP make another one?
   * Counted in that object's own table, so the limit is exact, unlike a per-location rate limiter: one
   * row per new space, kept for the hour it counts in (with the address, which is all it's kept for).
   * Over the limit, the answer says how long until the oldest of those is an hour old. The day's total
   * is only watched: crossing `perDay` (and each multiple) is logged for an alert, and nobody is refused.
   */
  async allowCreate(ip: string, limit: CreateLimit): Promise<CreateVerdict> {
    const now = Date.now();
    const day = Math.floor(now / DAY);
    this.sql.exec("CREATE TABLE IF NOT EXISTS kit_creates (scope TEXT PRIMARY KEY, period INTEGER NOT NULL, n INTEGER NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS kit_create_times (ip TEXT NOT NULL, at INTEGER NOT NULL)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS kit_create_times_ip ON kit_create_times (ip, at)");
    // An hour later a row counts for nothing. (Also the per-clock-hour counts of before 2026-12-01.)
    this.sql.exec("DELETE FROM kit_create_times WHERE at <= ?", now - HOUR);
    this.sql.exec("DELETE FROM kit_creates WHERE scope != 'all'");
    const mine = this.sql.exec<{ at: number }>("SELECT at FROM kit_create_times WHERE ip = ? ORDER BY at", ip).toArray();
    if (mine.length >= limit.perIpPerHour) {
      const freed = (mine[mine.length - limit.perIpPerHour]?.at ?? now) + HOUR;
      const retryAfter = Math.max(1, Math.ceil((freed - now) / 1000));
      // Structured, without the address: how often people meet the limit, for deciding about it.
      console.log({ event: "spaces.create.limited", perIpPerHour: limit.perIpPerHour, retryAfter });
      return { ok: false, retryAfter };
    }
    this.sql.exec("INSERT INTO kit_create_times (ip, at) VALUES (?, ?)", ip, now);
    const today = this.sql.exec<{ period: number; n: number }>("SELECT period, n FROM kit_creates WHERE scope = 'all'").toArray()[0];
    const n = (today?.period === day ? today.n : 0) + 1;
    this.sql.exec("INSERT INTO kit_creates (scope, period, n) VALUES ('all', ?, ?) ON CONFLICT(scope) DO UPDATE SET period = excluded.period, n = excluded.n", day, n);
    if (limit.perDay > 0 && n % limit.perDay === 0)
      console.warn({ event: "spaces.create.daily-alert", created: n, perDay: limit.perDay, day: new Date(day * DAY).toISOString().slice(0, 10), message: `${n} new spaces today (UTC), the alert is at ${limit.perDay}; creating goes on, the per-address limit is the brake` });
    return { ok: true };
  }

  /**
   * Asked on the `HANDOFFS` object only: keep `blob` under `id` for an hour (src/handoff.ts). Whoever
   * left it first may replace it, by sending the same `proof` (only its hash is kept). One that has
   * been taken stays taken: `code: "taken"`, so the tab that left it knows the app got it. Counted
   * per IP and hour, exactly, like new spaces.
   */
  async putHandoff(ip: string, id: string, proof: string, blob: string): Promise<Result<{ expiresAt: number }>> {
    const now = Date.now();
    const hour = Math.floor(now / 3_600_000);
    this.handoffTables();
    const n = this.sql.exec<{ n: number }>("SELECT n FROM kit_handoff_puts WHERE ip = ? AND period = ?", ip, hour).toArray()[0]?.n ?? 0;
    if (n >= HANDOFF_PUTS_PER_IP_HOUR) return fail(429, "too many requests; try again later");
    this.sql.exec("INSERT INTO kit_handoff_puts (ip, period, n) VALUES (?, ?, ?) ON CONFLICT(ip) DO UPDATE SET period = excluded.period, n = excluded.n", ip, hour, n + 1);
    if (n === 0) this.sql.exec("DELETE FROM kit_handoff_puts WHERE period < ?", hour);
    // Gone an hour after the last write; one that was taken is remembered for a day, to say so.
    this.sql.exec("DELETE FROM kit_handoffs WHERE expires_at < ?", now - DAY);
    const writer = await sha256(proof);
    const row = this.sql.exec<{ writer: string; taken_at: number | null; expires_at: number }>("SELECT writer, taken_at, expires_at FROM kit_handoffs WHERE id = ?", id).toArray()[0];
    if (row && row.writer !== writer) return fail(403, "not yours");
    if (row?.taken_at) return { ok: false, error: "this handoff was taken", status: 410, code: "taken" } as const;
    const expiresAt = now + HANDOFF_TTL_MS;
    this.sql.exec("INSERT INTO kit_handoffs (id, writer, blob, expires_at, taken_at) VALUES (?, ?, ?, ?, NULL) ON CONFLICT(id) DO UPDATE SET blob = excluded.blob, expires_at = excluded.expires_at", id, writer, blob, expiresAt);
    return { ok: true, expiresAt };
  }

  /** Asked on the `HANDOFFS` object only: hand out what's kept under `id`, once. */
  async takeHandoff(id: string): Promise<Result<{ blob: string }>> {
    const now = Date.now();
    this.handoffTables();
    const row = this.sql.exec<{ blob: string | null; taken_at: number | null; expires_at: number }>("SELECT blob, taken_at, expires_at FROM kit_handoffs WHERE id = ?", id).toArray()[0];
    if (row?.taken_at) return { ok: false, error: "this handoff was taken", status: 410, code: "taken" } as const;
    if (!row?.blob || row.expires_at <= now) return fail(404, "nothing here");
    // Taken: the link is dropped at once, and the row stays only to tell the tab that left it.
    this.sql.exec("UPDATE kit_handoffs SET blob = NULL, taken_at = ?, expires_at = ? WHERE id = ?", now, now, id);
    return { ok: true, blob: row.blob };
  }

  private handoffTables() {
    this.sql.exec("CREATE TABLE IF NOT EXISTS kit_handoffs (id TEXT PRIMARY KEY, writer TEXT NOT NULL, blob TEXT, expires_at INTEGER NOT NULL, taken_at INTEGER)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS kit_handoff_puts (ip TEXT PRIMARY KEY, period INTEGER NOT NULL, n INTEGER NOT NULL)");
  }

  /**
   * Make a link. Links are held to what the space may store, like everything else in it: a rate per
   * member, and a number that may work at a time per member and per space (`config.maxLinksPerMember`,
   * `config.maxLinks`). Once the space is at its size cap (`config.maxBytes`), no invite or view link is
   * made; a device link and a claim link still are (another device, a lost phone: a full space needs
   * them as much as any, and their number is bounded). A refusal stores nothing.
   */
  async createInvite(auth: MemberAuth, role: Role, kind: InviteKind = "personal", opts: InviteOptions = {}): Promise<Result<{ token: string; invite: Invite }>> {
    const authed = await this.authed(auth);
    if (!authed) return fail(403, "not a member");
    // A string, before anything compares it: an array (`["view"]`) reads as "view" where it's looked up
    // or stored and as nothing where it's compared, which let a view link through without its checks.
    if (typeof kind !== "string" || !Object.hasOwn(INVITE_DEFAULTS, kind)) return fail(400, "bad invite kind");
    // The same bucket ops go through, counted by itself, so a device catching up on ops can still share.
    if (!this.takeToken(`links:${authed.id}`)) return { ...fail(429, "too many requests; try again shortly"), retryAfter: Math.max(1, Math.ceil(60 / this.config.opsPerMinute)) };
    const token = randomToken(24);
    const hash = await sha256(token);
    // No await from here to the writes, so two requests can't both take the last free place.
    const me = this.member(authed.id);
    if (me?.status !== "active") return fail(403, "not a member");
    const now = Date.now();
    this.forgetLinks(me.id, now);
    const perMember = this.config.maxLinksPerMember ?? SPACE_DEFAULTS.maxLinksPerMember;
    const perSpace = this.config.maxLinks ?? SPACE_DEFAULTS.maxLinks;
    let memberId: string | undefined;
    /** A claim link: the member it's for. */
    let claimed: string | undefined;
    if (kind === "device") {
      // For yourself, whatever your role: another of your own devices.
      memberId = me.id;
      role = me.role;
    } else {
      if (!this.mayInvite(me)) return fail(403, "only admins can invite");
      if (opts.memberId !== undefined) {
        // A claim link: whoever opens it becomes this member, with the role the member has.
        const target = this.member(String(opts.memberId));
        if (kind !== "personal") return fail(400, "only a personal invite can be for an existing member");
        if (!target) return fail(404, "no such member");
        if (!this.mayClaimFor(me, target)) return fail(403, "not allowed for " + me.role);
        memberId = claimed = target.id;
        role = target.role;
      }
      // Same rule as changing roles: you can only hand out roles below your own, so only the owner makes admins.
      else if (!isRole(role) || !this.mayGive(me, role)) return fail(403, "cannot invite at or above your own role");
      if (kind === "view" && role !== "viewer") return fail(400, "view links are read-only");
      // A full space takes no link for someone new, and none to watch through. A claim link it does:
      // for a lost phone there is no other way back in, and one works per member at a time.
      if (!claimed && this.sql.databaseSize >= this.config.maxBytes) return fail(403, "this space is full");
      // What still works (the same test the list and the join apply: a link whose maker may no longer
      // make it counts for nothing), without device links, and without the claim link this one is about to replace.
      const working = this.sql
        .exec<InviteRow>("SELECT * FROM kit_invites WHERE kind != 'device' AND expires_at > ? AND uses_left > 0", now)
        .toArray()
        .filter((r) => this.linkStatus(r) === "ok" && !(claimed && r.kind === "personal" && r.member_id === claimed));
      const free = "revoke one, or wait until one is used or runs out";
      if (working.filter((r) => r.created_by === me.id).length >= perMember) return fail(409, `you have ${perMember} links that still work, the most one member can have; ${free}`);
      if (working.length >= perSpace) return fail(409, `this space has ${perSpace} links that still work, the most it can have; ${free}`);
    }
    if (kind === "device") {
      // Never refused for how many there are, so the newest works: one more than a member may have ends their oldest.
      const oldest = "SELECT hash FROM kit_invites WHERE created_by = ? AND kind = 'device' AND expires_at > ? AND uses_left > 0 ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET ?";
      this.sql.exec(`UPDATE kit_invites SET uses_left = -1 WHERE hash IN (${oldest})`, me.id, now, Math.max(0, perMember - 1));
    }
    // One link per person: a new one replaces any that hasn't been used, so a link sent to the
    // wrong chat stops working the moment the right one is made.
    if (claimed) this.sql.exec("UPDATE kit_invites SET uses_left = -1 WHERE member_id = ? AND kind = 'personal' AND uses_left > 0", claimed);
    // A device link is for the person who made it: there's nobody to name or to write a note to.
    const forName = kind === "device" ? null : cleanName(opts.forName) || null;
    const note = kind === "device" ? null : String(opts.note ?? "").trim().slice(0, 280) || null;
    const invite: Invite = { id: randomToken(9), kind, role, memberId, createdBy: me.id, createdAt: now, expiresAt: now + INVITE_DEFAULTS[kind].ttlMs, usesLeft: INVITE_DEFAULTS[kind].uses };
    this.sql.exec(
      "INSERT INTO kit_invites (hash, id, kind, role, member_id, created_by, created_at, expires_at, uses_left, for_name, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      hash,
      invite.id,
      kind,
      role,
      memberId ?? null,
      me.id,
      now,
      invite.expiresAt,
      invite.usesLeft,
      forName,
      note,
    );
    return { ok: true, token, invite };
  }

  /**
   * Links that are used up, revoked or expired are kept a while, so a late click gets a clear answer,
   * then forgotten: 30 days after they'd have expired, device links after one day (nobody but their maker
   * ever held one). And of the links `makerId` made, only the newest `DEAD_LINKS_KEPT_PER_MEMBER` dead
   * ones are kept at all, so making and revoking links over and over leaves nothing behind that adds up.
   */
  private forgetLinks(makerId: string, now: number) {
    this.sql.exec("DELETE FROM kit_invites WHERE expires_at < ? OR (kind = 'device' AND expires_at < ?)", now - 30 * DAY, now - DAY);
    const dead = "created_by = ? AND (uses_left <= 0 OR expires_at <= ?)";
    this.sql.exec(
      `DELETE FROM kit_invites WHERE ${dead} AND hash NOT IN (SELECT hash FROM kit_invites WHERE ${dead} ORDER BY created_at DESC, rowid DESC LIMIT ?)`,
      makerId,
      now,
      makerId,
      now,
      DEAD_LINKS_KEPT_PER_MEMBER,
    );
  }

  /**
   * Links that still work. Admins see everyone's; whoever else may invite sees the ones they made.
   * Device links are their maker's business only.
   */
  async listInvites(auth: MemberAuth): Promise<Result<{ invites: Invite[] }>> {
    const me = await this.authed(auth);
    if (!me || !this.mayInvite(me)) return fail(403, "only admins can see invites");
    const all = RANK[me.role] >= RANK.admin;
    const invites = this.sql
      .exec<InviteRow>("SELECT * FROM kit_invites WHERE expires_at > ? AND uses_left > 0 AND kind != 'device' ORDER BY created_at DESC", Date.now())
      .toArray()
      .filter((r) => (all || r.created_by === me.id) && this.linkStatus(r) === "ok")
      .map(
        (r): Invite => ({
          id: r.id,
          kind: r.kind,
          role: r.member_id ? (this.member(r.member_id)?.role ?? r.role) : r.role,
          memberId: r.member_id ?? undefined,
          createdBy: r.created_by,
          createdAt: r.created_at,
          expiresAt: r.expires_at,
          usesLeft: r.uses_left,
          ...(r.for_name ? { forName: r.for_name } : {}),
        }),
      );
    return { ok: true, invites };
  }

  /** Kill a link. Whoever made it; admins also those of others for roles below their own, the owner any. */
  async revokeInvite(auth: MemberAuth, inviteId: string): Promise<Result> {
    const me = await this.authed(auth);
    if (!me) return fail(403, "not a member");
    const invite = this.sql.exec<InviteRow>("SELECT * FROM kit_invites WHERE id = ?", inviteId).toArray()[0];
    const own = invite?.created_by === me.id;
    if (!own && RANK[me.role] < RANK.admin) return fail(403, "only admins can revoke invites");
    if (!invite) return fail(404, "no such invite");
    if (!own && RANK[invite.role] >= RANK[me.role]) return fail(403, "not allowed for " + me.role);
    // Keep the row, used up, so whoever clicks it later is told it was revoked rather than "not valid".
    this.sql.exec("UPDATE kit_invites SET uses_left = -1 WHERE id = ?", inviteId);
    // Everyone watching through a view link is cut off at once.
    for (const ws of this.ctx.getWebSockets(`view:${inviteId}`)) ws.close(CLOSE.REMOVED, "link revoked");
    return { ok: true };
  }

  /**
   * What an invite link is for, shown before joining. Whoever holds the token was invited, so it needs
   * no membership. A dead link reveals nothing about the space, except to a device that's already in it.
   */
  async preview(token: string, auth?: MemberAuth): Promise<Result<{ preview: InvitePreview }>> {
    const invalid = fail(404, "this invite link isn't valid");
    if (!this.exists) return invalid;
    const me = auth && (await this.authed(auth));
    const invite = await this.inviteByToken(token);
    if (!invite) return invalid;
    const status = this.linkStatus(invite);
    const preview: InvitePreview = { status, ...(me ? { member: { id: me.id, role: me.role, name: me.name } } : {}) };
    if (status === "ok" || me) {
      const target = invite.member_id ? this.member(invite.member_id) : undefined;
      preview.space = { title: this.meta("title") ?? "", info: this.info(), members: this.presentCount() };
      preview.invite = {
        role: target?.role ?? invite.role,
        kind: invite.kind,
        invitedBy: this.member(invite.created_by)?.name,
        forName: target?.name ?? invite.for_name ?? undefined,
        memberId: target?.id,
        note: invite.note ?? undefined,
        expiresAt: invite.expires_at,
      };
      // Names added before their people joined: whoever comes in through an ordinary invite may be one
      // of them already, and can say so instead of becoming a second person.
      if (status === "ok" && !invite.member_id && invite.kind !== "view" && invite.kind !== "device") {
        const open = this.members().filter((m) => m.status === "placeholder" && RANK[m.role] <= RANK[invite.role]);
        if (open.length) preview.placeholders = open.map((m) => ({ id: m.id, name: m.name }));
      }
    }
    return { ok: true, preview };
  }

  /**
   * Join with an invite token. `joiner` carries the id and key the device made; `name` is needed for a
   * new member. A claim or device link continues as the member it's bound to, so the answer says who
   * you are. Sending the same request again (the answer got lost) changes nothing, for as long as the
   * link is remembered (`forgetLinks`).
   *
   * With an ordinary invite, `as` names a placeholder to join as instead of becoming a new member: the
   * person was on the list already. Only a placeholder, and only one the invite's role covers.
   *
   * `current` is the membership the device says it has already. If that's right and the link is for
   * another member, nothing is registered and the link stays unused (`code: "other-member"`): a link
   * can't turn the device that opens it into its sender. A device link never does; a claim link only
   * with `switchMember`, the person's own word that they want to be that member here from now on. Never
   * for the owner: the device would stop being the owner, and a space can't be left without one.
   *
   * A full space (at `maxOps` or `maxBytes`) takes no new member. Another device of a member, a claim
   * and joining as a name that was added before still work: they add no one.
   */
  async join(
    token: string,
    joiner: MemberAuth & { name?: string; as?: string; switchMember?: boolean },
    current?: MemberAuth,
  ): Promise<Result<{ memberId: string; role: Role; title: string; already?: true }>> {
    if (!this.exists) return fail(403, "this invite link isn't valid");
    const problem = checkAuthShape(joiner);
    if (problem) return fail(400, problem);
    const [tokenHash, keyHash] = await Promise.all([sha256(String(token)), sha256(joiner.key)]);
    const already = current && (await this.authed(current));
    // No await from here to the writes, so two people can't both redeem a single-use link.
    const title = this.meta("title") ?? "";
    const done = (m: Member) => ({ ok: true, memberId: m.id, role: m.role, title }) as const;
    const invite = this.sql.exec<InviteRow>("SELECT * FROM kit_invites WHERE hash = ?", tokenHash).toArray()[0];
    if (!invite) return fail(403, "this invite link isn't valid");
    if (invite.kind === "view") return fail(400, "this is a view-only link; nobody joins with it");
    // This device's key is registered already: a retry or a double submit.
    const mine = this.sql.exec<{ member_id: string }>("SELECT member_id FROM kit_keys WHERE hash = ?", keyHash).toArray()[0];
    const retried = mine && this.member(mine.member_id);
    if (retried) return done(retried);
    // Opening an ordinary invite when you're already in changes nothing and uses nothing. `already`
    // tells the device that its offer wasn't registered: it keeps the key it has. The same for a device
    // link of your own, opened on a device that's in as you: it has nothing to add there, and a key
    // registered for it each time would push out your oldest device once there are ten.
    if (already && (!invite.member_id || (invite.kind === "device" && invite.member_id === already.id))) return { ...done(already), already: true };
    // Checked now, not only when it was made: whoever made it must still be in, and still allowed to
    // hand out what it gives (an editor's link for a member who has since become an admin is dead).
    const status = this.linkStatus(invite);
    if (status !== "ok") return fail(410, `this invite link ${{ revoked: "was revoked", used: "was already used", expired: "has expired" }[status]}`);
    // The device proved it's one member, and the link is for another. Registering its new key there
    // would make it that member (and, on the kit's client, drop the key it had): what whoever sent the
    // link wants, never what its opener does. A device link is only ever for its maker's own devices.
    if (already && invite.member_id && invite.member_id !== already.id) {
      if (!(invite.kind === "personal" && joiner.switchMember === true))
        return { ...fail(409, `this link is for another member of this space; this device is already in it as ${already.name}`), code: "other-member" };
      // Switching is leaving as who you were. The owner can't leave, by any door: with the owner's only
      // device gone to another member, nobody could delete the space or hand it over, ever.
      if (already.role === "owner") return fail(403, "you are this space's owner: hand the space over first, then switch");
    }
    const now = Date.now();
    const prev = this.lastSeq();
    const after: (() => void)[] = [];
    // The membership change, the link used up, the key and the line in the log: all or nothing.
    const result = this.ctx.storage.transactionSync((): { member: Member; record?: Op; signOut?: string } | ReturnType<typeof fail> => {
      let record: JoinRecord | undefined;
      let signOut: string | undefined;
      let member: Member;
      if (invite.member_id) {
        const target = this.member(invite.member_id)!;
        if (invite.kind === "device") {
          // Your own other device: nobody else is affected, and it's nothing the others need to see.
          if (target.status !== "active") return fail(410, "this link's member is no longer in the space");
          // (By rowid among keys of the same millisecond, so it's the oldest that goes, not any one of them.)
          const oldest = "SELECT hash FROM kit_keys WHERE member_id = ? AND hash NOT IN (SELECT hash FROM kit_keys WHERE member_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?)";
          this.dropKeys(target.id, "replaced", `hash IN (${oldest})`, target.id, target.id, MAX_KEYS_PER_MEMBER - 1);
        } else {
          // A claim: this device is the member now. Whatever held their keys before (a lost phone) is out.
          if (!isPresent(target) && this.presentCount() >= this.config.maxMembers) return fail(403, "this space is full");
          this.dropKeys(target.id, "replaced");
          this.sql.exec("UPDATE kit_members SET status = 'active', name = ? WHERE id = ?", cleanName(joiner.name) || target.name, target.id);
          // Never silent: someone who had joined is on another device now, and theirs is signed out.
          record = target.status === "active" ? { kind: "member.claim", body: { by: invite.created_by } } : { kind: "member.join", body: { by: invite.created_by, was: target.status } };
          signOut = target.id;
        }
        member = this.member(target.id)!;
      } else if (joiner.as !== undefined) {
        // Already on the list: this device becomes the placeholder, and what was split with them is theirs.
        // Never someone who has joined: that takes a claim link, made by someone who may.
        if (invite.kind === "group" && current && this.member(current.memberId)?.status === "removed")
          return fail(403, "you were removed from this space; ask an admin for a personal invite");
        const target = this.member(String(joiner.as));
        if (target?.status !== "placeholder") return fail(409, "that name has been taken meanwhile; join as a new person, or ask for a link of your own");
        if (RANK[target.role] > RANK[invite.role]) return fail(403, "this invite can't be used for that member");
        this.sql.exec("UPDATE kit_members SET status = 'active', name = ? WHERE id = ?", cleanName(joiner.name) || target.name, target.id);
        // A link made for them earlier would now sign them out again: it's no longer needed.
        this.sql.exec("UPDATE kit_invites SET uses_left = -1 WHERE member_id = ? AND kind = 'personal' AND uses_left > 0", target.id);
        record = { kind: "member.join", body: { by: invite.created_by, was: "placeholder" } };
        member = this.member(target.id)!;
      } else {
        const name = cleanName(joiner.name);
        if (!name) return fail(400, "pick a name to show the others");
        // A device that says it was removed doesn't get back in through a link meant for a whole chat.
        if (invite.kind === "group" && current && this.member(current.memberId)?.status === "removed")
          return fail(403, "you were removed from this space; ask an admin for a personal invite");
        if (this.member(joiner.memberId)) return fail(409, "that member id is taken; make a new one");
        // Someone new is a row in the member list and a line in the log, for good: not in a full space.
        if (this.presentCount() >= this.config.maxMembers || this.full()) return fail(403, "this space is full");
        this.sql.exec("INSERT INTO kit_members (id, name, role, status, joined_at) VALUES (?, ?, ?, 'active', ?)", joiner.memberId, name, invite.role, now);
        record = { kind: "member.join", body: { by: invite.created_by } };
        member = this.member(joiner.memberId)!;
      }
      this.sql.exec("UPDATE kit_invites SET uses_left = uses_left - 1 WHERE hash = ?", tokenHash);
      this.sql.exec("INSERT INTO kit_keys (hash, member_id, created_at) VALUES (?, ?, ?)", keyHash, member.id, now);
      // Someone joined: the space is used. (Your own other device isn't someone.)
      if (invite.kind !== "device") this.markUsed(after);
      return { member, record: record && this.record(member.id, record, now), signOut };
    });
    if ("ok" in result) return result;
    for (const fn of after) fn();
    // Their devices hear it after the change is stored: the socket's close is final for them.
    if (result.signOut) for (const ws of this.ctx.getWebSockets(result.signOut)) ws.close(CLOSE.REMOVED, "claimed on another device");
    this.emit({ t: "members", members: this.members() });
    if (result.record) this.emit({ t: "ops", ops: [result.record], prev });
    if (result.record) this.schedulePushes([result.record as StoredOp], result.member);
    return done(result.member);
  }

  /** Writes one of the space's own records into the log, as the member it's about. Inside the caller's transaction. */
  private record(author: string, { kind, body }: JoinRecord, at: number): Op {
    const id = crypto.randomUUID();
    const { seq } = this.sql.exec<{ seq: number }>("INSERT INTO kit_ops (id, kind, v, body, author, at) VALUES (?, ?, 1, ?, ?, ?) RETURNING seq", id, kind, JSON.stringify(body), author, at).one();
    return { id, kind, body, author, at, seq };
  }

  /** Leave the space. The same as pushing `member.remove` for yourself, for clients without a socket. */
  async leave(auth: MemberAuth): Promise<Result> {
    const me = await this.authed(auth);
    if (!me) {
      const code = await this.verdict(auth);
      return { ...fail(403, "not a member"), ...(code ? { code } : {}) };
    }
    const after: (() => void)[] = [];
    const prev = this.lastSeq();
    const result = this.accept(me, { id: crypto.randomUUID(), kind: "member.remove", body: { memberId: me.id }, at: Date.now() }, after);
    if (typeof result === "string") return fail(403, result);
    this.emit({ t: "members", members: this.members() });
    this.emit({ t: "ops", ops: [result], prev });
    for (const fn of after) fn();
    this.schedulePushes([result], me);
    return { ok: true };
  }

  /** Delete the space and everything in it, for everyone. Owner only; there's no undo. */
  async destroy(auth: MemberAuth): Promise<Result> {
    // Gone already: asking again (an answer that got lost) is answered the same.
    if (!this.exists && this.wasDeleted()) return { ok: true };
    const me = await this.authed(auth);
    if (!me || me.role !== "owner") return fail(403, "only the owner can delete a space");
    await this.wipe();
    return { ok: true };
  }

  /**
   * This device's push subscription here: what the browser's `PushSubscription` says (`endpoint`, `keys`),
   * and `vapid`, the public key it was made for. Replaces the one it had, and any other row for the same
   * browser (a device that switched member, or got a new key while the old one lived on). `409` with
   * `code: "push-key"` when it was made for another key than the server signs with now: subscribe again.
   */
  async setPush(auth: MemberAuth, sub: { endpoint?: unknown; keys?: unknown; vapid?: unknown }): Promise<Result> {
    const vapid = this.vapid();
    if (!vapid) return fail(501, "push notifications aren't set up on this server");
    if (!this.exists) return NO_SPACE;
    if (checkAuthShape(auth)) return fail(403, "not a member");
    const problem = checkEndpoint(sub?.endpoint, this.pushSetting("pushHosts")) ?? checkKeys(sub?.keys);
    if (problem) return fail(400, problem);
    const endpoint = sub.endpoint as string;
    const keys = sub.keys as { p256dh: string; auth: string };
    // Every await first. From the check of the key to the write, nothing can come in between: a removal
    // or a claim that takes the key back either happened before (refused) or happens after (and deletes it).
    const [keyHash, endpointHash, onCurve] = await Promise.all([sha256(auth.key), sha256(endpoint), isCurvePoint(keys.p256dh)]);
    if (!onCurve) return fail(400, "bad push key");
    if (!this.exists) return NO_SPACE;
    const me = this.memberByKey(auth.memberId, keyHash);
    if (!me) {
      const code = await this.verdict(auth);
      return { ...fail(403, "not a member"), ...(code ? { code } : {}) };
    }
    if (sub.vapid !== vapid.publicKey) return { ...fail(409, "this subscription was made for another push key; subscribe again"), code: "push-key" };
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM kit_push WHERE endpoint = ? AND key_hash != ?", endpoint, keyHash);
      this.sql.exec(
        "INSERT OR REPLACE INTO kit_push (key_hash, endpoint, endpoint_hash, p256dh, auth, vapid, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        keyHash,
        endpoint,
        endpointHash.slice(0, 16),
        keys.p256dh,
        keys.auth,
        vapid.publicKey,
        Date.now(),
      );
    });
    return { ok: true };
  }

  /** No more pushes from this space to this device. Fine to ask when there's nothing to stop. */
  async dropPush(auth: MemberAuth): Promise<Result> {
    if (!this.exists) return NO_SPACE;
    if (checkAuthShape(auth)) return fail(403, "not a member");
    const keyHash = await sha256(auth.key);
    if (!this.exists) return NO_SPACE;
    if (!this.memberByKey(auth.memberId, keyHash)) {
      const code = await this.verdict(auth);
      return { ...fail(403, "not a member"), ...(code ? { code } : {}) };
    }
    this.sql.exec("DELETE FROM kit_push WHERE key_hash = ?", keyHash);
    return { ok: true };
  }

  /**
   * Everything the space holds is deleted, its alarm too. One row stays: devices that were offline are
   * told the space was deleted (and, when it deleted itself, why), not just "not found", which is also
   * what a deploy pointing at the wrong place says; and the id can't be taken again. For a space deleted
   * as unused, the hashes of its owner's keys stay too: that owner, and only they, may create it again.
   */
  private async wipe(why?: DeletedWhy) {
    const owners = why === "unused" ? this.sql.exec<{ hash: string; member_id: string }>("SELECT k.hash, k.member_id FROM kit_keys k JOIN kit_members m ON m.id = k.member_id WHERE m.role = 'owner'").toArray() : [];
    for (const ws of this.ctx.getWebSockets()) ws.close(CLOSE.DELETED, why ?? "space deleted");
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    this.exists = false;
    this.buckets.clear();
    this.sql.exec("CREATE TABLE IF NOT EXISTS kit_deleted (at INTEGER NOT NULL, why TEXT)");
    this.sql.exec("INSERT INTO kit_deleted (at, why) VALUES (?, ?)", Date.now(), why ?? null);
    if (!owners.length) return;
    this.sql.exec("CREATE TABLE IF NOT EXISTS kit_deleted_keys (hash TEXT PRIMARY KEY, member_id TEXT NOT NULL)");
    for (const o of owners) this.sql.exec("INSERT OR REPLACE INTO kit_deleted_keys (hash, member_id) VALUES (?, ?)", o.hash, o.member_id);
  }

  /** Why the space was deleted, if it says: `unused`, or undefined (its owner, or a tombstone from before 2026-12-01). */
  private deletedWhy(): DeletedWhy | undefined {
    const row = this.sql.exec<{ why?: string | null }>("SELECT * FROM kit_deleted LIMIT 1").toArray()[0];
    return row?.why === "unused" ? "unused" : undefined;
  }

  /** May this owner create a space again under the id it had? Only after it deleted itself as unused. */
  private ownerMayRevive(memberId: string, keyHash: string) {
    if (this.deletedWhy() !== "unused") return false;
    return this.sql.exec("SELECT 1 FROM kit_deleted_keys WHERE hash = ? AND member_id = ?", keyHash, memberId).toArray().length > 0;
  }

  // ---- HTTP that needs a real request: the socket, the export, the app's routes ----

  override async fetch(request: Request): Promise<Response> {
    if (!this.exists) {
      if (!this.wasDeleted()) return refuse(404, "no such space");
      const why = this.deletedWhy();
      return refuse(404, why === "unused" ? "this space was deleted because nobody used it" : "this space was deleted", "deleted", why);
    }
    // Durable Objects can't be reached from the internet, only through the Worker, which passes the
    // request on as it came. The credentials in it are checked here, against this space's own tables.
    const { auth, viewToken } = credentials(request);
    const member = auth && (await this.authed(auth));
    let access: SocketAccess | undefined;
    if (member) access = { memberId: member.id, keyHash: await sha256(auth.key) };
    else if (viewToken) {
      const link = await this.inviteByToken(viewToken);
      if (link?.kind === "view" && this.linkStatus(link) === "ok") access = { viewLink: link.id };
    }
    // A plain GET to /ws is also how a client asks why its socket was refused.
    if (!access) return this.refusal(auth, viewToken);

    const [, , , , action, ...rest] = new URL(request.url).pathname.split("/"); // /api/spaces/:id/<action>/…
    if (action === "app") return this.onRequest(request, member ? { member } : { viewer: true }, "/" + rest.join("/"));
    if (action === "export" && request.method === "GET") {
      if (!member || RANK[member.role] < RANK.admin) return new Response("only admins can export", { status: 403 });
      return this.export();
    }
    if (action !== "ws") return new Response("not found", { status: 404 });
    if (request.headers.get("Upgrade") !== "websocket") return new Response("expected a websocket", { status: 426 });
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    // Tags find sockets later: a member's (removal, claim) or a view link's (revoke).
    this.ctx.acceptWebSocket(server, "memberId" in access ? [access.memberId] : [`view:${access.viewLink}`]);
    server.serializeAttachment(access);
    return new Response(null, { status: 101, webSocket: client, headers: { "Sec-WebSocket-Protocol": WS_PROTOCOL } });
  }

  override async webSocketMessage(ws: WebSocket, data: string | ArrayBuffer) {
    const access = ws.deserializeAttachment() as SocketAccess;
    let msg: ClientMsg;
    try {
      msg = JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data));
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;
    if (!this.exists) return ws.close(CLOSE.DELETED, "space deleted");
    if ("viewLink" in access) {
      // Checked on every message, so revoking or expiry applies at once.
      if (!this.viewLinkWorks(access.viewLink)) return ws.close(CLOSE.REMOVED, "link no longer works");
      if (msg.t === "hello") return this.welcome(ws, undefined, Number(msg.since) || 0);
      if (msg.t === "more") return this.sendOps(ws, Number(msg.since) || 0);
      if (msg.t === "push" && Array.isArray(msg.ops)) for (const op of msg.ops.slice(0, MAX_OPS_PER_PUSH)) send(ws, { t: "reject", id: String(op?.id), reason: "view-only link" });
      return;
    }
    // Looked up on every message, not cached on the socket, so a role change applies at once.
    const me = this.member(access.memberId);
    if (me?.status !== "active") return ws.close(CLOSE.REMOVED, "not a member");
    if (msg.t === "hello") return this.welcome(ws, me, Number(msg.since) || 0);
    if (msg.t === "more") return this.sendOps(ws, Number(msg.since) || 0);
    if (msg.t === "push" && Array.isArray(msg.ops)) return this.push(ws, me, msg.ops);
  }

  /**
   * The kit's: a Durable Object has one alarm, and the kit uses it to delete a space that stayed unused
   * (`config.deleteUnusedAfterMs`). Don't override this or call `ctx.storage.setAlarm` in a subclass.
   * Everything is checked again when it fires: a space used meanwhile, or one whose date moved, stays.
   */
  override async alarm() {
    if (!this.exists || this.config.deleteUnusedAfterMs === false) return;
    const at = this.expiresAt();
    if (at === undefined) return;
    // Early (a clock, or an alarm from before a change): not yet.
    if (Date.now() < at) return void (await this.ctx.storage.setAlarm(at));
    if (this.wasUsed()) return this.setMeta("used", String(Date.now()));
    await this.wipe("unused");
  }

  override async webSocketClose(ws: WebSocket, code: number, reason: string) {
    try {
      ws.close(code, reason);
    } catch {
      // Already closed.
    }
  }

  /** `me` undefined: a view-link socket. */
  private welcome(ws: WebSocket, me: Member | undefined, since: number) {
    const push = me ? this.pushState(ws.deserializeAttachment() as SocketAccess) : undefined;
    send(ws, { t: "welcome", me: me?.id ?? "", role: me?.role ?? "viewer", title: this.meta("title") ?? "", info: this.info(), members: me || this.config.viewersSeeMembers ? this.members() : [], seq: this.lastSeq(), ...(me ? withExpiry(this.expiresAt()) : {}), ...(push ? { push } : {}) });
    this.sendOps(ws, since);
  }

  /** One page of the log after `since`. The client asks for the next, so a long log never sits in memory at once. */
  private sendOps(ws: WebSocket, since: number) {
    const viewer = "viewLink" in (ws.deserializeAttachment() as SocketAccess);
    const ops = viewer && !this.config.viewersSeeMembers ? this.opsAfter(since).map(withoutNames) : this.opsAfter(since);
    const last = ops.at(-1)?.seq;
    if (last !== undefined) send(ws, { t: "ops", ops, prev: since, ...(last < this.lastSeq() ? { more: true } : {}) });
  }

  private push(ws: WebSocket, me: Member, incoming: Op[]) {
    const stored: Op[] = [];
    const acked: string[] = [];
    const after: (() => void)[] = [];
    const prev = this.lastSeq();
    let membersChanged = false;
    // More than a push may hold: the client hears "busy" for the rest and sends them again.
    const batch = incoming.slice(0, MAX_OPS_PER_PUSH);
    let busy = incoming.slice(MAX_OPS_PER_PUSH);
    for (const [i, op] of batch.entries()) {
      const problem = this.validate(op);
      if (problem) {
        send(ws, { t: "reject", id: String(op?.id), reason: problem });
        continue;
      }
      // A retry of something already in the log: ack it without checking again. Re-checking could reject
      // (or re-apply) an op the log already has, e.g. after the author's role changed in between.
      if (this.authorOf(op.id) !== undefined) {
        acked.push(op.id);
        continue;
      }
      // Re-read: an earlier op in this batch may have changed our role, or removed us.
      const author = this.member(me.id);
      if (author?.status !== "active") break;
      if (!this.takeToken(me.id)) {
        busy = [...batch.slice(i), ...busy];
        break;
      }
      const result = this.accept(author, op, after);
      if (typeof result === "string") {
        send(ws, { t: "reject", id: op.id, reason: result });
        continue;
      }
      stored.push(result);
      acked.push(op.id);
      if (isSystemKind(op.kind)) membersChanged = true;
    }
    // The member list first: a client drops its own unconfirmed member op when the op comes back, and
    // must already have the list that includes its effect (or the person it just added blinks out).
    if (membersChanged) this.emit({ t: "members", members: this.members() });
    // Ops before the ack, so by the time a client hears "stored" it has the op with its seq.
    if (stored.length) this.emit({ t: "ops", ops: stored, prev });
    if (acked.length) send(ws, { t: "ack", ids: acked });
    const busyIds = busy.flatMap((op) => (typeof op?.id === "string" ? [op.id] : []));
    if (busyIds.length) send(ws, { t: "busy", ids: busyIds, retryAfterMs: Math.ceil(60_000 / this.config.opsPerMinute) });
    for (const fn of after) fn();
    const author = this.member(me.id);
    if (author) this.schedulePushes(stored as StoredOp[], author);
  }

  /**
   * Check one op and, if it's fine, store it (and let the app update its tables), all or nothing.
   * Returns the stored op, or why not. `after` collects what must wait until the op has been sent out.
   */
  private accept(author: Member, op: Op, after: (() => void)[]): (Op & { seq: number; author: string }) | string {
    const system = isSystemKind(op.kind);
    const ctx = this.applyContext(author);
    const v = op.v ?? 1;
    const at = Number(op.at) || Date.now();
    const later: (() => void)[] = [];
    try {
      const result = this.ctx.storage.transactionSync(() => {
        let verdict: boolean | string;
        // A kit op is stored with the fields the kit knows and nothing else.
        let body = op.body ?? null;
        if (system) {
          verdict = this.canApplySystem(op, ctx);
          if (verdict === true) {
            const applied = this.applySystem(author, op, later);
            if (typeof applied === "string") verdict = applied;
            else body = applied.body;
          }
        }
        // The app's data is what fills a space. (What the kit's own ops may still do in a full one: `noRoom`.)
        else if (this.full()) verdict = "this space is full";
        else verdict = this.canApply(op, ctx);
        if (verdict !== true) return verdict || "not allowed for " + author.role;
        const { seq } = this.sql
          .exec<{ seq: number }>("INSERT INTO kit_ops (id, kind, v, body, author, at) VALUES (?, ?, ?, ?, ?, ?) RETURNING seq", op.id, op.kind, v, JSON.stringify(body), author.id, at)
          .one();
        const stored = { id: op.id, kind: op.kind, ...(v !== 1 ? { v } : {}), body, author: author.id, at, seq };
        if (!system) this.onApplied(stored, ctx);
        if (!this.meta("used") && this.countsAsUse(stored)) this.markUsed(later);
        return stored;
      });
      after.push(...later);
      return result;
    } catch (e) {
      // App code choked (a malformed body, a constraint in its own tables). Nothing was stored.
      console.error("op failed", op.kind, e);
      return "invalid op";
    }
  }

  private applyContext(author: Member): ApplyContext {
    return {
      author,
      member: (id) => this.member(id),
      members: () => this.members(),
      op: (id) => this.opById(id),
      authorOf: (id) => this.authorOf(id),
    };
  }

  /**
   * Applies a built-in op to the space's own tables. Returns the body to store (only the fields the kit
   * knows), or why not (and then has written nothing).
   *
   * Kit ops go into the log like any other, so they're held to its caps too. In a full space: removing
   * someone, leaving and handing over always go through (a full space must stay possible to clean up
   * and to pass on); an admin's settings and role changes while the reserve lasts (`FULL_RESERVE_OPS`);
   * a new name on the list and a member's own rename not at all.
   */
  private applySystem(me: Member, op: Op, after: (() => void)[]): { body: Record<string, unknown> } | string {
    const body = (op.body ?? {}) as Record<string, unknown>;
    const admin = RANK[me.role] >= RANK.admin;
    switch (op.kind) {
      case "space.info": {
        if (!admin) return "only admins can change the space's info";
        const problem = checkInfo(body.info) ?? this.noRoom(true);
        if (problem) return problem;
        this.setMeta("info", JSON.stringify(body.info));
        return { body: { info: body.info } };
      }
      case "space.title": {
        if (!admin) return "only admins can rename";
        const title = String(body.title ?? "").trim().slice(0, 120);
        if (!title) return "empty title";
        const full = this.noRoom(true);
        if (full) return full;
        this.setMeta("title", title);
        return { body: { title } };
      }
      case "space.owner": {
        const target = this.member(String(body.memberId));
        if (me.role !== "owner") return "only the owner can hand the space over";
        if (target?.status !== "active" || target.id === me.id) return "no such member";
        // Never refused for size: a full space can always be handed over.
        this.sql.exec("UPDATE kit_members SET role = 'admin' WHERE id = ?", me.id);
        this.sql.exec("UPDATE kit_members SET role = 'owner' WHERE id = ?", target.id);
        return { body: { memberId: target.id } };
      }
      case "member.add": {
        // The op's id is the new member's id: made on the device, so app ops can refer to them at once.
        const name = cleanName(body.name);
        const role = body.role ?? "editor";
        if (!this.mayInvite(me)) return "only admins can add members";
        if (!name) return "empty name";
        if (!isRole(role) || !this.mayGive(me, role)) return "cannot add at or above your own role";
        if (!ID_PATTERN.test(op.id) || this.member(op.id)) return "bad member id";
        // Like someone joining: no new name on the list of a full space, with or without the reserve.
        if (this.presentCount() >= this.config.maxMembers || this.full()) return "this space is full";
        this.sql.exec("INSERT INTO kit_members (id, name, role, status, joined_at) VALUES (?, ?, ?, 'placeholder', ?)", op.id, name, role, Date.now());
        return { body: { name, ...(body.role !== undefined ? { role } : {}) } };
      }
      case "member.role": {
        const target = this.member(String(body.memberId));
        const next = body.role;
        if (!target || !isPresent(target)) return "no such member";
        if (!isRole(next) || next === "owner") return "bad role";
        if (target.role === "owner") return "the owner's role can't change";
        // Admins manage the roles below them; only the owner can make or unmake admins.
        if (!admin || RANK[target.role] >= RANK[me.role] || RANK[next] >= RANK[me.role]) return "not allowed for " + me.role;
        const full = this.noRoom(true);
        if (full) return full;
        this.sql.exec("UPDATE kit_members SET role = ? WHERE id = ?", next, target.id);
        return { body: { memberId: target.id, role: next } };
      }
      case "member.name": {
        const name = cleanName(body.name);
        const target = body.memberId === undefined ? me : this.member(String(body.memberId));
        if (!name) return "empty name";
        if (!target) return "no such member";
        // People name themselves. A placeholder has nobody to do it, so admins can.
        if (target.id !== me.id && !(this.mayInvite(me) && target.status === "placeholder")) return "not allowed for " + me.role;
        // Someone else's name (a placeholder's): an admin's, on the reserve in a full space. Your own:
        // not in a full space, and only so often in a day, counted where hibernating doesn't reset it.
        const full = this.noRoom(admin && target.id !== me.id);
        if (full) return full;
        if (target.id === me.id && !this.takeRename(me.id)) return `you can change your name ${SELF_RENAMES_PER_DAY} times a day; try again tomorrow`;
        this.sql.exec("UPDATE kit_members SET name = ? WHERE id = ?", name, target.id);
        return { body: { name, ...(body.memberId !== undefined ? { memberId: target.id } : {}) } };
      }
      case "member.remove": {
        const target = this.member(String(body.memberId));
        if (!target || !isPresent(target)) return "no such member";
        const leaving = target.id === me.id;
        if (target.role === "owner") return leaving ? "hand the space over before leaving, or delete it" : "the owner can't be removed";
        if (!leaving && (!admin || RANK[target.role] >= RANK[me.role])) return "not allowed for " + me.role;
        // Never refused for size: people can always be removed from a full space, and can always leave it.
        // The row stays as a tombstone: old ops still say who they were. Their keys don't.
        this.sql.exec("UPDATE kit_members SET status = ? WHERE id = ?", (leaving ? "left" : "removed") satisfies MemberStatus, target.id);
        this.dropKeys(target.id, "removed");
        this.sql.exec("DELETE FROM kit_push_budget WHERE member_id = ?", target.id);
        // Links made for them (a device link, an unused claim link) must not bring them back, and links
        // they made (an invite in a chat, a view link) stop vouching for anyone: they're not in any more.
        const views = this.sql.exec<{ id: string }>("SELECT id FROM kit_invites WHERE created_by = ? AND kind = 'view' AND uses_left > 0", target.id).toArray();
        this.sql.exec("UPDATE kit_invites SET uses_left = -1 WHERE (member_id = ? OR created_by = ?) AND uses_left > 0", target.id, target.id);
        after.push(() => {
          for (const ws of this.ctx.getWebSockets(target.id)) ws.close(CLOSE.REMOVED, leaving ? "left" : "removed");
          for (const { id } of views) for (const ws of this.ctx.getWebSockets(`view:${id}`)) ws.close(CLOSE.REMOVED, "link revoked");
        });
        return { body: { memberId: target.id } };
      }
      case "member.join":
      case "member.claim":
        return "only the space writes this";
      default:
        return "unknown op kind";
    }
  }

  /** At a cap: the log holds `maxOps` ops, or the database is `maxBytes` big. Nothing is ever deleted from the log, so it stays full. */
  private full() {
    return this.lastSeq() >= this.config.maxOps || this.sql.databaseSize >= this.config.maxBytes;
  }

  /**
   * Why a kit op can't go into the log for size, if it can't. `reserve`: it's one of an admin's that a
   * full space still takes while it's within the reserve above its caps (`FULL_RESERVE_OPS`, `FULL_RESERVE_BYTES`).
   */
  private noRoom(reserve: boolean): string | undefined {
    const ops = this.lastSeq();
    const bytes = this.sql.databaseSize;
    const { maxOps, maxBytes } = this.config;
    if (ops < maxOps && bytes < maxBytes) return undefined;
    if (reserve && ops < maxOps + FULL_RESERVE_OPS && bytes < maxBytes + FULL_RESERVE_BYTES) return undefined;
    return "this space is full";
  }

  /**
   * One of a member's own renames for today (UTC), if they have one left (`SELF_RENAMES_PER_DAY`).
   * Counted in a table, one row per member, like new spaces per address: the op rate lives in memory
   * and starts over whenever the space hibernates, which is no limit at all on something anyone may push.
   * Inside the caller's transaction.
   */
  private takeRename(memberId: string) {
    const day = Math.floor(Date.now() / DAY);
    const n = this.sql.exec<{ n: number }>("SELECT n FROM kit_renames WHERE member_id = ? AND period = ?", memberId, day).toArray()[0]?.n ?? 0;
    if (n >= SELF_RENAMES_PER_DAY) return false;
    // A count from an earlier day counts for nothing: dropped when someone's first rename of a day comes.
    if (n === 0) this.sql.exec("DELETE FROM kit_renames WHERE period < ?", day);
    this.sql.exec("INSERT INTO kit_renames (member_id, period, n) VALUES (?, ?, ?) ON CONFLICT(member_id) DO UPDATE SET period = excluded.period, n = excluded.n", memberId, day, n + 1);
    return true;
  }

  /** Admins always; with `config.inviteRole` lowered, that role and up. */
  private mayInvite(me: Member) {
    return RANK[me.role] >= Math.min(RANK.admin, RANK[this.config.inviteRole] ?? RANK.admin);
  }

  /** Admins always; with `config.claimRole` lowered, that role and up, if they may invite at all. */
  private mayClaim(me: Member) {
    return this.mayInvite(me) && RANK[me.role] >= Math.min(RANK.admin, RANK[this.config.claimRole] ?? RANK.admin);
  }

  /** Admins hand out roles below their own. Others who may invite, their own role at most. */
  private mayGive(me: Member, role: Role) {
    return RANK[me.role] >= RANK.admin ? RANK[role] < RANK[me.role] : RANK[role] <= RANK[me.role];
  }

  /**
   * May `me` make (or, at the moment it's used, still stand behind) a claim link for `target`? Admins
   * for anyone below them: a placeholder, a lost phone, someone who left or was removed. Others who may
   * invite: for a placeholder, and, where the app's `claimRole` lets them, for someone who has joined or
   * left, at their own role at most. Never for themselves (that's a device link), never for the owner,
   * and never to bring back someone an admin removed.
   */
  private mayClaimFor(me: Member, target: Member) {
    if (target.id === me.id || target.role === "owner") return false;
    if (RANK[me.role] >= RANK.admin) return RANK[target.role] < RANK[me.role];
    const open = target.status === "placeholder" || (this.mayClaim(me) && target.status !== "removed");
    return open && this.mayGive(me, target.role);
  }

  /**
   * Whether a link works, checked whenever it's used, not only when it was made: whoever made it must
   * still be in the space and still allowed to hand out what it gives. A link whose maker can't any
   * more reads as revoked.
   */
  private linkStatus(invite: InviteRow): InvitePreview["status"] {
    const status = inviteStatus(invite);
    if (status !== "ok") return status;
    const maker = this.member(invite.created_by);
    if (maker?.status !== "active") return "revoked";
    if (invite.kind === "device") return invite.member_id === maker.id ? "ok" : "revoked";
    if (!this.mayInvite(maker)) return "revoked";
    if (invite.kind === "view") return "ok";
    if (invite.member_id) {
      const target = this.member(invite.member_id);
      return target && this.mayClaimFor(maker, target) ? "ok" : "revoked";
    }
    return isRole(invite.role) && this.mayGive(maker, invite.role) ? "ok" : "revoked";
  }

  private viewLinkWorks(inviteId: string) {
    const link = this.sql.exec<InviteRow>("SELECT * FROM kit_invites WHERE id = ?", inviteId).toArray()[0];
    return link?.kind === "view" && this.linkStatus(link) === "ok";
  }

  /**
   * Take keys of `memberId` away (all, or those `where` picks): they stop working at once. Their hashes
   * are kept, so a device that comes back with one is told it's out (and why) instead of just "no
   * access", which is all anything else could say. Of one member's, the newest
   * `GONE_KEYS_KEPT_PER_MEMBER`: a member alone can have keys taken back without end (a device link
   * used on an eleventh device, over and over), and what that leaves behind must not add up.
   */
  private dropKeys(memberId: string, why: "removed" | "replaced", where = "1", ...bindings: unknown[]) {
    const mine = `member_id = ? AND (${where})`;
    this.sql.exec(`INSERT OR REPLACE INTO kit_gone_keys (hash, member_id, why, at) SELECT hash, member_id, ?, ? FROM kit_keys WHERE ${mine}`, why, Date.now(), memberId, ...bindings);
    this.sql.exec(`DELETE FROM kit_keys WHERE ${mine}`, memberId, ...bindings);
    // A device whose key is gone gets no more pushes from here: whatever path took the key back.
    this.sql.exec("DELETE FROM kit_push WHERE key_hash NOT IN (SELECT hash FROM kit_keys)");
    this.sql.exec(
      "DELETE FROM kit_gone_keys WHERE member_id = ? AND hash NOT IN (SELECT hash FROM kit_gone_keys WHERE member_id = ? ORDER BY at DESC, rowid DESC LIMIT ?)",
      memberId,
      memberId,
      GONE_KEYS_KEPT_PER_MEMBER,
    );
  }

  /**
   * Why a request with these credentials gets nothing. A verdict (`code`) only when the space itself
   * knows: the key was taken back, the member left or was removed, the view link was revoked or ran
   * out. Clients treat that as final and anything else (an unknown key, a page from a firewall) as a
   * reason to try again later.
   */
  private async refusal(auth: MemberAuth | undefined, viewToken: string | undefined): Promise<Response> {
    const code = await this.verdict(auth, viewToken);
    if (code === "replaced") return refuse(403, "this device was signed out: the member continues on another one", code);
    if (code === "removed") return refuse(403, "not a member any more", code);
    if (code === "revoked") return refuse(403, "this link no longer works", code);
    return refuse(403, "no access");
  }

  /** The space's verdict on credentials it doesn't accept, if it has one (see `refusal`). */
  private async verdict(auth: MemberAuth | undefined, viewToken?: string): Promise<Verdict | undefined> {
    if (auth && !checkAuthShape(auth)) {
      const hash = await sha256(auth.key);
      const gone = this.sql.exec<{ why: string }>("SELECT why FROM kit_gone_keys WHERE hash = ? AND member_id = ?", hash, auth.memberId).toArray()[0];
      if (gone) return gone.why === "replaced" ? "replaced" : "removed";
      // Removed under an older kit, before keys were remembered: the member's tombstone says it.
      const member = this.member(auth.memberId);
      if (member && !isPresent(member)) return "removed";
    } else if (viewToken) {
      const link = await this.inviteByToken(viewToken);
      if (link?.kind === "view") return "revoked";
    }
    return undefined;
  }

  private wasDeleted() {
    return this.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'kit_deleted'").toArray().length > 0;
  }

  private validate(op: Op): string | undefined {
    if (!op || typeof op !== "object") return "not an op";
    if (typeof op.id !== "string" || op.id.length < 8 || op.id.length > 64) return "bad id";
    if (typeof op.kind !== "string" || !/^[a-z][a-z0-9_.-]{0,63}$/i.test(op.kind)) return "bad kind";
    if (op.v !== undefined && (!Number.isInteger(op.v) || op.v < 1 || op.v > 1_000_000)) return "bad version";
    if (op.seen !== undefined && (!Number.isSafeInteger(op.seen) || op.seen < 0)) return "bad seen";
    if (byteLength(JSON.stringify(op.body ?? null)) > this.config.maxOpBytes) return "body too large";
  }

  /** A token bucket per member (and one more per member for making links, `links:<id>`). False: over the rate, try again shortly. */
  private takeToken(memberId: string) {
    const { opsBurst, opsPerMinute } = this.config;
    const now = Date.now();
    const b = this.buckets.get(memberId) ?? { tokens: opsBurst, at: now };
    b.tokens = Math.min(opsBurst, b.tokens + ((now - b.at) / 60_000) * opsPerMinute);
    b.at = now;
    this.buckets.set(memberId, b);
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  }

  private export(): Response {
    const head: Omit<SpaceExport, "ops"> = {
      format: "spaces-kit/export@1",
      space: { id: this.meta("spaceId") ?? "", title: this.meta("title") ?? "", info: this.info(), createdAt: Number(this.meta("createdAt") ?? 0), exportedAt: Date.now() },
      members: this.members(),
    };
    const encoder = new TextEncoder();
    let after = 0;
    // Streamed a page at a time: a full log is far bigger than fits in one message.
    const body = new ReadableStream<Uint8Array>({
      start: (c) => c.enqueue(encoder.encode(JSON.stringify(head).slice(0, -1) + ',"ops":[')),
      pull: (c) => {
        const ops = this.exists ? this.opsAfter(after) : [];
        if (!ops.length) {
          c.enqueue(encoder.encode("]}"));
          return c.close();
        }
        c.enqueue(encoder.encode((after ? "," : "") + ops.map((op) => JSON.stringify(op)).join(",")));
        after = ops.at(-1)!.seq!;
      },
    });
    return new Response(body, { headers: { "content-type": "application/json", "content-disposition": `attachment; filename="space-${head.space.id}.json"` } });
  }

  // ---- for subclasses ----

  /** Any member by id, tombstones and placeholders included. */
  protected member(id: string): Member | undefined {
    const r = this.sql.exec<MemberRow>("SELECT * FROM kit_members WHERE id = ?", id).toArray()[0];
    return r && toMember(r);
  }

  /** Everyone, in joining order, tombstones and placeholders included. */
  protected members(): Member[] {
    return this.sql.exec<MemberRow>("SELECT * FROM kit_members ORDER BY joined_at, rowid").toArray().map(toMember);
  }

  /** The space's id, title and app-defined info. */
  protected space() {
    return { id: this.meta("spaceId") ?? "", title: this.meta("title") ?? "", info: this.info() };
  }

  /**
   * Send something to everyone connected right now, as `{ t: "app", data }`. Never stored: whoever is
   * offline misses it. `viewers: false` keeps it from people watching through a view link.
   */
  protected broadcast(data: unknown, { viewers = true } = {}) {
    this.emit({ t: "app", data }, viewers);
  }

  // ---- storage helpers ----

  private meta(key: string) {
    return this.sql.exec<{ value: string }>("SELECT value FROM kit_meta WHERE key = ?", key).toArray()[0]?.value;
  }

  private setMeta(key: string, value: string) {
    this.sql.exec("INSERT INTO kit_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, value);
  }

  /** The active member these credentials belong to, if they're right. */
  private async authed(auth: MemberAuth | undefined): Promise<Member | undefined> {
    if (!this.exists || !auth || checkAuthShape(auth)) return undefined;
    const hash = await sha256(auth.key);
    return this.exists ? this.memberByKey(auth.memberId, hash) : undefined;
  }

  private memberByKey(memberId: string, keyHash: string) {
    // Looked up by the hash of a 256-bit random key, so there's nothing for a timing attack to narrow down.
    const found = this.sql.exec("SELECT 1 FROM kit_keys WHERE hash = ? AND member_id = ?", keyHash, memberId).toArray().length > 0;
    const m = found ? this.member(memberId) : undefined;
    return m?.status === "active" ? m : undefined;
  }

  private info(): SpaceInfo {
    return JSON.parse(this.meta("info") ?? "{}");
  }

  private presentCount() {
    return this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM kit_members WHERE status IN ('active', 'placeholder')").one().n;
  }

  private async inviteByToken(token: string) {
    const hash = await sha256(String(token));
    return this.exists ? this.sql.exec<InviteRow>("SELECT * FROM kit_invites WHERE hash = ?", hash).toArray()[0] : undefined;
  }

  private authorOf(opId: string) {
    return this.sql.exec<{ author: string }>("SELECT author FROM kit_ops WHERE id = ?", opId).toArray()[0]?.author;
  }

  private opById(id: string) {
    const r = this.sql.exec<OpRow>("SELECT * FROM kit_ops WHERE id = ?", id).toArray()[0];
    return r && toOp(r);
  }

  /** The highest seq in the log; also how many ops it holds, since nothing is ever deleted from it. */
  private lastSeq() {
    return this.sql.exec<{ seq: number | null }>("SELECT max(seq) AS seq FROM kit_ops").one().seq ?? 0;
  }

  /** The next page after `seq`: at most `PAGE_OPS` ops and about `PAGE_BYTES`, but always at least one. */
  private opsAfter(seq: number): Op[] {
    const page: Op[] = [];
    let bytes = 0;
    for (const r of this.sql.exec<OpRow>("SELECT * FROM kit_ops WHERE seq > ? ORDER BY seq LIMIT ?", seq, PAGE_OPS)) {
      bytes += r.body.length;
      if (page.length && bytes > PAGE_BYTES) break;
      page.push(toOp(r));
    }
    return page;
  }

  // ---- push notifications ----

  /** The VAPID keys from the Worker's environment, or undefined when push isn't set up. */
  private vapid(): VapidKeys | undefined {
    return vapidFromEnv((this.env ?? {}) as PushEnv);
  }

  private pushSetting<K extends keyof typeof PUSH_DEFAULTS>(key: K): NonNullable<SpaceConfig[K]> {
    return (this.config[key] ?? PUSH_DEFAULTS[key]) as NonNullable<SpaceConfig[K]>;
  }

  /** For `welcome`: what this space has for the socket's device, when the server sends pushes at all. */
  private pushState(access: SocketAccess): PushState | undefined {
    const vapid = this.vapid();
    if (!vapid || !("keyHash" in access) || !access.keyHash) return undefined;
    const row = this.sql.exec<{ endpoint_hash: string; vapid: string }>("SELECT endpoint_hash, vapid FROM kit_push WHERE key_hash = ?", access.keyHash).toArray()[0];
    // A row made for an old key is as good as none: the device must subscribe again anyway.
    return { endpoint: row && row.vapid === vapid.publicKey ? row.endpoint_hash : null, vapid: vapid.publicKey };
  }

  /**
   * After a batch is stored and sent to the sockets: asks the app who hears about it, plans one push per
   * device and tag, and sends them in the background (the open fetches keep the object awake; `waitUntil` is
   * for the tests' `settled()`). Never throws, never holds anything up.
   */
  private schedulePushes(ops: readonly StoredOp[], author: Member) {
    if (!ops.length || !this.exists) return;
    const vapid = this.vapid();
    if (!vapid) return;
    const ctx: NotifyContext = { ...this.applyContext(author), space: () => this.space() };
    let notices: readonly Notice[];
    try {
      notices = this.notify(ops, ctx) ?? [];
    } catch (e) {
      console.error("notify failed", e);
      return;
    }
    if (!Array.isArray(notices) || !notices.length) return;
    // Only through kit_keys and active members: a row whose key is gone can't be sent to, whatever left it.
    const rows = this.sql
      .exec<PushRow>(
        "SELECT p.key_hash, k.member_id, p.endpoint, p.p256dh, p.auth FROM kit_push p JOIN kit_keys k ON k.hash = p.key_hash JOIN kit_members m ON m.id = k.member_id WHERE m.status = 'active' AND p.vapid = ?",
        vapid.publicKey,
      )
      .toArray();
    if (!rows.length) return;
    let planned;
    try {
      planned = planPushes({ notices, ops, author, rows, space: { id: this.meta("spaceId") ?? "", title: this.meta("title") ?? "" }, seq: this.lastSeq() });
    } catch (e) {
      console.error("push planning failed", e);
      return;
    }
    if (!planned.length) return;
    if (!this.takePushTokens(author.id)) {
      console.warn(JSON.stringify({ event: "spaces.push.over-budget", author: author.id, pushes: planned.length }));
      return;
    }
    const max = this.pushSetting("maxPushesPerBatch");
    if (planned.length > max) {
      console.warn(JSON.stringify({ event: "spaces.push.capped", pushes: planned.length, sent: max }));
      // Not always the same ones left out: a random max of them.
      for (let i = planned.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [planned[i], planned[j]] = [planned[j]!, planned[i]!];
      }
      planned = planned.slice(0, max);
    }
    this.ctx.waitUntil(this.deliver(planned, vapid));
  }

  private async deliver(planned: Parameters<typeof sendPush>[0][], vapid: VapidKeys) {
    const signal = AbortSignal.timeout(PUSH_BATCH_DEADLINE_MS);
    const rowKey = (row: PushRow) => `${row.key_hash} ${row.endpoint}`;
    // Every refusal of a row in this batch (a device gets one push per tag), and the rows a push reached.
    const refused = new Map<string, { row: PushRow; statuses: number[] }>();
    const reached = new Set<string>();
    const ctx = {
      vapid,
      spaceId: this.meta("spaceId") ?? "",
      ttlSeconds: Math.max(1, Math.floor(this.pushSetting("pushTtlSeconds"))),
      signal,
      token: (audience: string) => this.vapidJwt(vapid, audience),
      stillThere: (row: PushRow) => this.exists && this.sql.exec("SELECT 1 FROM kit_push WHERE key_hash = ? AND endpoint = ?", row.key_hash, row.endpoint).toArray().length > 0,
      gone: (row: PushRow) => {
        if (this.exists) this.sql.exec("DELETE FROM kit_push WHERE key_hash = ? AND endpoint = ?", row.key_hash, row.endpoint);
      },
      refused: (row: PushRow, status: number) => {
        const seen = refused.get(rowKey(row));
        if (seen) seen.statuses.push(status);
        else refused.set(rowKey(row), { row, statuses: [status] });
      },
      delivered: (row: PushRow) => {
        reached.add(rowKey(row));
        if (this.exists) this.sql.exec("UPDATE kit_push SET refusals = 0, first_refused_at = NULL WHERE key_hash = ? AND endpoint = ? AND refusals > 0", row.key_hash, row.endpoint);
      },
    };
    await pool(planned, PUSH_CONNECTIONS, (p) => sendPush(p, ctx));
    if (!this.exists || !refused.size) return;
    // A subscription its push service keeps refusing (made for another key, say) is counted, and deleted
    // once it has been refused PUSH_REFUSALS_BEFORE_DROP batches in a row over at least
    // PUSH_REFUSALS_SPAN_MS: in a two-person space, or for the only iPhone in a group, nothing else would
    // ever tell it apart. The span gives a deploy with a wrong key pair days to be noticed; a row deleted
    // anyway comes back by itself, as the next `welcome` tells the device it has none here. And when a
    // batch of several pushes was refused everywhere as unauthorized, the fault is ours, not the devices':
    // nothing is counted.
    // Counted once per row and batch, however many of its pushes were refused; not at all when another of
    // its pushes got through in the same batch.
    const all = [...refused.entries()].filter(([key]) => !reached.has(key)).map(([, r]) => r);
    const rows = new Set(planned.map((p) => rowKey(p.row)));
    if (!reached.size && rows.size > 1 && all.length === rows.size && all.every((r) => r.statuses.every((s) => s === 401 || s === 403))) {
      console.error(JSON.stringify({ event: "spaces.push.all-unauthorized", devices: rows.size, hint: "check SPACES_VAPID_PUBLIC_KEY and SPACES_VAPID_PRIVATE_KEY are one pair" }));
      return;
    }
    const now = Date.now();
    for (const { row } of all) {
      this.sql.exec("UPDATE kit_push SET refusals = refusals + 1, first_refused_at = COALESCE(first_refused_at, ?) WHERE key_hash = ? AND endpoint = ?", now, row.key_hash, row.endpoint);
      this.sql.exec(
        "DELETE FROM kit_push WHERE key_hash = ? AND endpoint = ? AND refusals >= ? AND first_refused_at <= ?",
        row.key_hash,
        row.endpoint,
        PUSH_REFUSALS_BEFORE_DROP,
        now - PUSH_REFUSALS_SPAN_MS,
      );
    }
  }

  /**
   * A VAPID token for a push service, kept in memory and used until an hour before it runs out (12 h), so
   * a batch to many devices signs one per push service. Not stored: endpoints on the wildcard hosts may
   * each be a host of their own, and signing again after a wake is cheap.
   */
  private async vapidJwt(vapid: VapidKeys, audience: string): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    const kept = this.vapidTokens.get(audience);
    if (kept && kept.k === vapid.publicKey && kept.exp - now > 60 * 60) return kept.t;
    if (this.signer?.publicKey !== vapid.publicKey) this.signer = { publicKey: vapid.publicKey, make: tokenMaker(vapid) };
    const exp = now + 12 * 60 * 60;
    const t = await (await this.signer.make)(audience, exp);
    if (this.vapidTokens.size >= 32) this.vapidTokens.clear();
    this.vapidTokens.set(audience, { t, exp, k: vapid.publicKey });
    return t;
  }

  /**
   * One batch that notifies others, from this author's bucket and the space's. False: over either budget;
   * nobody is buzzed, and neither bucket is charged. Kept in `kit_push_budget`, so a space that hibernates
   * between bursts doesn't give a full bucket back.
   */
  private takePushTokens(memberId: string) {
    const now = Date.now();
    const level = (id: string, burst: number, perMinute: number) => {
      const row = this.sql.exec<{ tokens: number; at: number }>("SELECT tokens, at FROM kit_push_budget WHERE member_id = ?", id).toArray()[0];
      return Math.min(burst, row ? row.tokens + (Math.max(0, now - row.at) / 60_000) * perMinute : burst);
    };
    const mine = level(memberId, this.pushSetting("pushBurst"), this.pushSetting("pushesPerMinute"));
    const space = level(SPACE_BUDGET, this.pushSetting("spacePushBurst"), this.pushSetting("spacePushesPerMinute"));
    const ok = mine >= 1 && space >= 1;
    const write = (id: string, tokens: number) => this.sql.exec("INSERT OR REPLACE INTO kit_push_budget (member_id, tokens, at) VALUES (?, ?, ?)", id, tokens, now);
    // Someone who has left or been removed (their leave is the batch) keeps no row: they can't push again.
    if (this.member(memberId)?.status === "active") write(memberId, ok ? mine - 1 : mine);
    else this.sql.exec("DELETE FROM kit_push_budget WHERE member_id = ?", memberId);
    write(SPACE_BUDGET, ok ? space - 1 : space);
    return ok;
  }

  /** Ops go to everyone watching; who the members are only to members (unless the app shows viewers too). */
  private emit(msg: ServerMsg, toViewers = msg.t === "ops" || (msg.t === "members" && this.config.viewersSeeMembers)) {
    const text = JSON.stringify(msg);
    // Watchers without the member list don't get names through the log either.
    const forViewers = msg.t === "ops" && !this.config.viewersSeeMembers ? JSON.stringify({ ...msg, ops: msg.ops.map(withoutNames) }) : text;
    const works = new Map<string, boolean>();
    for (const ws of this.ctx.getWebSockets()) {
      const access = ws.deserializeAttachment() as SocketAccess;
      if ("viewLink" in access) {
        if (!toViewers) continue;
        // A view link that expired (or lost its maker) while the socket was open stops here.
        if (!works.has(access.viewLink)) works.set(access.viewLink, this.viewLinkWorks(access.viewLink));
        if (!works.get(access.viewLink)) {
          ws.close(CLOSE.REMOVED, "link no longer works");
          continue;
        }
      }
      try {
        ws.send("viewLink" in access ? forViewers : text);
      } catch {
        // A socket mid-close. If it lives on, the next ops message shows it the gap and it resyncs.
      }
    }
  }
}

/** `keyHash`: the device's key, for its push state in `welcome` (missing on sockets from before 1.2). */
type SocketAccess = { memberId: string; keyHash?: string } | { viewLink: string };

type MemberRow = { id: string; name: string; role: Role; status: MemberStatus; joined_at: number };
type OpRow = { seq: number; id: string; kind: string; v: number; body: string; author: string; at: number };
type InviteRow = {
  hash: string;
  id: string;
  kind: InviteKind;
  role: Role;
  member_id: string | null;
  created_by: string;
  created_at: number;
  expires_at: number;
  uses_left: number;
  for_name: string | null;
  note: string | null;
};

const toMember = (r: MemberRow): Member => ({ id: r.id, name: r.name, role: r.role, status: r.status, joinedAt: r.joined_at });
const toOp = (r: OpRow): Op => ({ id: r.id, kind: r.kind, ...(r.v !== 1 ? { v: r.v } : {}), body: JSON.parse(r.body), author: r.author, at: r.at, seq: r.seq });

/** The kit's own migrations, by `schema`: entry 0 takes a space from schema 1 to 2. Add entries; never edit old ones. */
const KIT_MIGRATIONS = [
  // 2: hashes of keys taken back, so a device that comes back with one can be told why it's out.
  "CREATE TABLE IF NOT EXISTS kit_gone_keys (hash TEXT PRIMARY KEY, member_id TEXT NOT NULL, why TEXT NOT NULL, at INTEGER NOT NULL)",
  // 3: how often each member renamed themselves today (`SELF_RENAMES_PER_DAY`), so the count survives hibernation.
  "CREATE TABLE IF NOT EXISTS kit_renames (member_id TEXT PRIMARY KEY, period INTEGER NOT NULL, n INTEGER NOT NULL)",
  // 4: push subscriptions, one per device key (`key_hash`, in kit_keys) and one per browser (`endpoint`).
  // `endpoint_hash`: what `welcome` tells the device it has here. `vapid`: the public key it was made for.
  // `refusals`: batches in a row the push service refused it in (`PUSH_REFUSALS_BEFORE_DROP`).
  // `kit_push_budget`: how many batches each member, and the space ("*space"), may still notify others about
  // (`pushBurst`, `spacePushBurst`), so the count survives hibernation.
  "CREATE TABLE IF NOT EXISTS kit_push (key_hash TEXT PRIMARY KEY, endpoint TEXT NOT NULL UNIQUE, endpoint_hash TEXT NOT NULL, p256dh TEXT NOT NULL, auth TEXT NOT NULL, vapid TEXT NOT NULL, created_at INTEGER NOT NULL, refusals INTEGER NOT NULL DEFAULT 0); CREATE TABLE IF NOT EXISTS kit_push_budget (member_id TEXT PRIMARY KEY, tokens REAL NOT NULL, at INTEGER NOT NULL)",
  // 5: when the push service first refused a subscription in the current run of refusals (`PUSH_REFUSALS_SPAN_MS`).
  "ALTER TABLE kit_push ADD COLUMN first_refused_at INTEGER",
];

/** A refusal a client can tell apart from any other 403 or 404: JSON, with a `code` when it's a verdict. */
const refuse = (status: number, error: string, code?: Verdict, why?: DeletedWhy) => Response.json({ error, ...(code ? { code } : {}), ...(why ? { why } : {}) }, { status });

/** `expiresAt` in an answer, only when there is one. */
const withExpiry = (at: number | undefined) => (at === undefined ? {} : { expiresAt: at });

/** A member op as a watcher without the member list sees it: that it happened, not the name. */
const withoutNames = (op: Op): Op => (op.kind === "member.add" || op.kind === "member.name" ? { ...op, body: {} } : op);

function inviteStatus(i: Pick<InviteRow, "uses_left" | "expires_at">): InvitePreview["status"] {
  return i.uses_left < 0 ? "revoked" : i.uses_left === 0 ? "used" : i.expires_at <= Date.now() ? "expired" : "ok";
}

/** `Authorization: Bearer <memberId>.<key>` or `View <token>`; on a socket, the same as subprotocols. */
export function credentials(request: Request): { auth?: MemberAuth; viewToken?: string } {
  const [scheme, value = ""] = (request.headers.get("authorization") ?? "").split(" ");
  const protocols = (request.headers.get("sec-websocket-protocol") ?? "").split(",").map((p) => p.trim());
  const bearer = scheme === "Bearer" ? value : protocols.find((p) => p.startsWith("key."))?.slice(4);
  const viewToken = scheme === "View" ? value : protocols.find((p) => p.startsWith("view."))?.slice(5);
  const dot = bearer?.indexOf(".") ?? -1;
  return { auth: bearer && dot > 0 ? { memberId: bearer.slice(0, dot), key: bearer.slice(dot + 1) } : undefined, viewToken: viewToken || undefined };
}

export function checkAuthShape(auth: MemberAuth): string | undefined {
  if (typeof auth?.memberId !== "string" || !ID_PATTERN.test(auth.memberId)) return "bad member id";
  if (typeof auth.key !== "string" || !KEY_PATTERN.test(auth.key)) return "bad member key";
}

function checkInfo(info: unknown): string | undefined {
  if (!info || typeof info !== "object" || Array.isArray(info)) return "info must be an object";
  if (byteLength(JSON.stringify(info)) > MAX_INFO_BYTES) return "info too large";
}

const byteLength = (text: string) => new TextEncoder().encode(text).length;

function send(ws: WebSocket, msg: ServerMsg) {
  ws.send(JSON.stringify(msg));
}

function randomToken(byteLength: number) {
  const bytes = crypto.getRandomValues(new Uint8Array(byteLength));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function sha256(text: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
