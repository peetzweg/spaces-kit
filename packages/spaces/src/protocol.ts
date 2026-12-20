/**
 * The wire format between a space's Durable Object and its clients. Everything that changes a space is
 * an op: a small, idempotent record with a client-made id. The server gives each accepted op a `seq`,
 * and every client folds the ops in seq order, so all members end up with the same state.
 */

export type Role = "owner" | "admin" | "editor" | "viewer";

export const ROLES: readonly Role[] = ["owner", "admin", "editor", "viewer"];

/** Higher is more powerful. */
export const RANK: Record<Role, number> = { owner: 3, admin: 2, editor: 1, viewer: 0 };

/** Not `role in RANK`: that's true for "constructor" and friends, which then pass every rank comparison. */
export const isRole = (r: unknown): r is Role => typeof r === "string" && (ROLES as readonly string[]).includes(r);

export interface Op<B = unknown> {
  /** Made by the client (a UUID), so a retried push can't create a duplicate. */
  id: string;
  kind: string;
  /**
   * The version of this kind's body, an integer from 1; missing means 1. Bump it when a body changes
   * shape. The server rejects versions its `canApply` doesn't know; reducers skip them (see README).
   */
  v?: number;
  body: B;
  /** Member id of whoever wrote it. Set by the server; a client can't claim to be someone else. */
  author?: string;
  /** Client clock when the op was made, for display only. Ordering is by `seq`. */
  at: number;
  /**
   * The highest `seq` the device had when it made the op: what the author had seen. Optional, never
   * stored or sent back; the app's `canApply` may use it to refuse a change made without having seen a
   * newer one (an edit made offline, after someone else changed the same thing).
   */
  seen?: number;
  /** Server order. Missing while the op is still only on this device. */
  seq?: number;
}

/**
 * `active`: has at least one device key. `placeholder`: a name an admin added ("Anna, not joined yet");
 * nobody can act as them until a claim link is used. `left` and `removed` are tombstones: the row stays
 * so the name still resolves in old ops ("left, but still owes 12 €").
 */
export type MemberStatus = "active" | "placeholder" | "left" | "removed";

export interface Member {
  /** Random, per space. Safe to put in op bodies (payer, assignee): it never changes. */
  id: string;
  name: string;
  role: Role;
  status: MemberStatus;
  joinedAt: number;
}

/** Still part of the space (an active member or a placeholder), as opposed to a tombstone. */
export const isPresent = (m: Pick<Member, "status">) => m.status === "active" || m.status === "placeholder";

/** Ops every space understands; the space's Durable Object applies them to its own tables. */
export type SystemOp =
  | { kind: "space.title"; body: { title: string } }
  /** Replace the app-defined info (admins). */
  | { kind: "space.info"; body: { info: SpaceInfo } }
  /** Hand the space over: `memberId` becomes the owner, the old owner an admin (owner only). */
  | { kind: "space.owner"; body: { memberId: string } }
  /** Add a placeholder member (admins). The op's id becomes the member's id, so it works offline. */
  | { kind: "member.add"; body: { name: string; role?: Exclude<Role, "owner"> } }
  | { kind: "member.role"; body: { memberId: string; role: Exclude<Role, "owner"> } }
  /** Remove someone (admins), or leave (yourself). The member stays as a tombstone. */
  | { kind: "member.remove"; body: { memberId: string } }
  /** Change your own display name, or (admins) a placeholder's. */
  | { kind: "member.name"; body: { name: string; memberId?: string } }
  | JoinRecord;

/**
 * What the space writes into its own log when someone comes in through a link, in the same transaction
 * as the membership change. The op's `author` is the member it's about; `at` is when the link was used.
 * Informational (see `INFORMATIONAL_KINDS`): a client can't push them, and folding them changes nothing.
 */
export type JoinRecord =
  /**
   * Someone came in through an invite. `by`: who made the link. `was`: the member existed already, as a
   * placeholder (added by name, taking their place now) or as someone who had left or been removed (back
   * through a claim link). Missing: a new member.
   */
  | { kind: "member.join"; body: { by: string; was?: "placeholder" | "left" | "removed" } }
  /** A member who had joined continues on another device through a claim link ("a new phone"); the devices they had are signed out. `by`: who made the link. */
  | { kind: "member.claim"; body: { by: string } };

/** Kinds starting with these belong to the kit. Anything else is the app's. */
export const isSystemKind = (kind: string) => kind.startsWith("space.") || kind.startsWith("member.");

/**
 * Why a space was deleted, when the space says so (`why` beside `code: "deleted"`): `unused` means the
 * space deleted itself, because nobody but its creator joined and nothing was added in its first
 * 30 days (see `UNUSED_AFTER_MS`). Without a `why`, its owner deleted it.
 */
export type DeletedWhy = "unused";

/**
 * The rule for unused spaces, as the protocol states it. A space is **unused** while nobody but the member
 * who created it has ever joined (a device link, the same member on another device, doesn't count) and
 * no op the app counts as use has been accepted (by default: any op outside `space.` and `member.`).
 * Setting it up doesn't count: the title, the app's info (a currency), adding people by name, renaming,
 * roles, invite links. An unused space is deleted `deleteUnusedAfterMs` (30 days) after it was created
 * on the server; once used, never for this. Apps may change the time, turn it off, or count other ops.
 */
export const UNUSED_AFTER_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Kit ops that only record something: written by the space, never pushed by a client, and nothing a
 * client keeps depends on them (the member list arrives as `members`). A client that doesn't know them
 * has lost nothing, so a "some entries need a newer version" notice never counts them. Added 2026-11-28.
 */
export const INFORMATIONAL_KINDS: readonly string[] = ["member.join", "member.claim"];

export const isInformationalKind = (kind: string) => INFORMATIONAL_KINDS.includes(kind);

/**
 * Display names are free text chosen per space ("Anna", "Papa 🚲"): not unique, never used to identify
 * anyone (ids do that). Only cleaned up: no control or text-direction characters, spaces collapsed,
 * at most 40 characters. Returns "" if nothing is left.
 */
export function cleanName(raw: unknown): string {
  const text = String(raw ?? "")
    .normalize("NFC")
    // Control characters, and the bidi overrides that can make a name render as something else.
    .replace(/[\p{Cc}‪-‮⁦-⁩]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
  return [...text].slice(0, 40).join("").trim();
}

/**
 * The member ops, applied to a member list the way the server would if it accepts them. The client uses
 * it to show its own pending changes (a placeholder added offline) before the server's list arrives.
 */
export function applyMemberOp(members: Member[], op: Op, me: string | undefined): Member[] {
  const b = (op.body ?? {}) as { name?: unknown; role?: unknown; memberId?: unknown };
  const patch = (id: unknown, change: Partial<Member>) => members.map((m) => (m.id === id ? { ...m, ...change } : m));
  switch (op.kind) {
    case "member.add": {
      const name = cleanName(b.name);
      if (!name || members.some((m) => m.id === op.id)) return members;
      return [...members, { id: op.id, name, role: isRole(b.role) && b.role !== "owner" ? b.role : "editor", status: "placeholder", joinedAt: op.at }];
    }
    case "member.name":
      return cleanName(b.name) ? patch(b.memberId ?? me, { name: cleanName(b.name) }) : members;
    case "member.role":
      return isRole(b.role) && b.role !== "owner" ? patch(b.memberId, { role: b.role }) : members;
    case "member.remove":
      return patch(b.memberId, { status: b.memberId === me ? "left" : "removed" });
    case "space.owner":
      return members.some((m) => m.id === b.memberId) ? members.map((m) => (m.id === b.memberId ? { ...m, role: "owner" } : m.role === "owner" ? { ...m, role: "admin" } : m)) : members;
    default:
      return members;
  }
}

export type ClientMsg =
  /** Sent on every (re)connect, and to resync: "I have everything up to `since`". */
  | { t: "hello"; since: number }
  /** The last `ops` message said there's more: send the next page after `since`. */
  | { t: "more"; since: number }
  | { t: "push"; ops: Op[] };

/**
 * What a space has for this device's push subscription, in `welcome` to a member's socket, when the
 * server sends pushes at all. `endpoint`: the first 16 hex digits of the SHA-256 of the endpoint it has
 * for this device, or null for none. `vapid`: the public key pushes are signed with now; a subscription
 * made for another one must be made again. The client compares and puts or deletes only on a mismatch.
 */
export interface PushState {
  endpoint: string | null;
  vapid: string;
}

export type ServerMsg =
  /**
   * `seq`: the last seq in the log right now, so the client can tell when it has caught up.
   * `expiresAt`: while nobody has used the space yet, when it will be deleted for that (`UNUSED_AFTER_MS`).
   */
  | { t: "welcome"; me: string; role: Role; title: string; info: SpaceInfo; members: Member[]; seq: number; expiresAt?: number; push?: PushState }
  /**
   * Ops with `seq`, in order. `prev` is the seq just before the first one: a client whose last seq is
   * lower has missed something and says `hello` again. `more`: ask for the next page.
   */
  | { t: "ops"; ops: Op[]; prev: number; more?: boolean }
  /** These ids are in the log (or already were). */
  | { t: "ack"; ids: string[] }
  /** Refused for good. The client drops the op and keeps the reason. */
  | { t: "reject"; id: string; reason: string }
  /** Too many ops at once. Nothing is wrong with them: push these again after the wait. */
  | { t: "busy"; ids: string[]; retryAfterMs: number }
  | { t: "members"; members: Member[] }
  /** The space's deletion date changed: `null` once it has been used, and it stays. */
  | { t: "expiry"; expiresAt: number | null }
  /** Sent by the app's own server code (`SpaceDO.broadcast`); never stored. */
  | { t: "app"; data: unknown };

/**
 * WebSocket subprotocol. Browsers can't set headers on a socket and URLs get logged, so the credentials
 * ride along as a second subprotocol: `key.<memberId>.<key>` for a member, `view.<token>` for a view link.
 */
export const WS_PROTOCOL = "spaces.v1";

/** WebSocket close codes the client acts on. */
export const CLOSE = {
  /** Removed from the space, never a member, or the view link stopped working. Don't reconnect. */
  REMOVED: 4003,
  /** The owner deleted the space. */
  DELETED: 4004,
} as const;

/**
 * `personal`: for one person; dead once used. With `memberId` it's a claim link: whoever opens it
 * becomes that existing member (a placeholder joining, or "this is Anna again" after a lost phone).
 * `group`: for posting in a group chat; several uses, short-lived.
 * `view`: a public read-only link. Nobody joins: no member row, no name; anyone with the link can watch
 * the space live, however many people that is.
 * `device`: made by a member for themselves, to add another of their own devices. One use, one hour.
 * All can be revoked. Only a hash of each token is stored, so the server can't hand a link out again.
 *
 * A link doesn't change who a device already is: a device link, or a claim link, opened on a device
 * that's in the space as another member is refused (`other-member`), a claim link unless the join says
 * `switchMember` (and never for the owner, who is told to hand the space over first). And links are counted: `SpaceConfig.maxLinks`, `maxLinksPerMember`.
 */
export type InviteKind = "personal" | "group" | "view" | "device";

const HOUR = 60 * 60 * 1000;

export const INVITE_DEFAULTS: Record<InviteKind, { ttlMs: number; uses: number }> = {
  personal: { ttlMs: 7 * 24 * HOUR, uses: 1 },
  group: { ttlMs: 24 * HOUR, uses: 50 },
  // `uses` is never counted down for view links; it's 1 so "still works" reads the same for every kind.
  view: { ttlMs: 30 * 24 * HOUR, uses: 1 },
  device: { ttlMs: HOUR, uses: 1 },
};

export interface Invite {
  /** Public id, for listing and revoking. Not the token. */
  id: string;
  kind: InviteKind;
  /** The role a new member gets; for a claim or device link, the role the member has. */
  role: Role;
  /** Set on a claim or device link: the member it's for. */
  memberId?: string;
  createdBy: string;
  createdAt: number;
  expiresAt: number;
  usesLeft: number;
  /** Who a personal invite is for, as its maker wrote it. */
  forName?: string;
}

/**
 * What an app wants people to know about a space before and after joining: a currency, a date, how many
 * photos each person may add. Opaque to the kit, at most 2 KB of JSON. Shown on the invite preview, so
 * don't put anything here that only members should see.
 */
export type SpaceInfo = Record<string, unknown>;

export const MAX_INFO_BYTES = 2048;

/** Extras when making an invite. A device link keeps neither `forName` nor `note`: it's for the person who made it. */
export interface InviteOptions {
  /** Who it's for: suggested as their display name on the join screen. */
  forName?: string;
  /** A short message shown on the join screen (max 280 characters). */
  note?: string;
  /** Makes a personal invite a claim link for this existing member. */
  memberId?: string;
}

/**
 * What opening an invite link shows, before joining. A dead link tells nothing about the space (unless
 * this device is already in it).
 */
export interface InvitePreview {
  status: "ok" | "used" | "revoked" | "expired";
  /**
   * This device is already in the space: just open it. If `invite.memberId` is set and isn't this
   * member's id, the link is for another member, and joining with it is refused (`other-member`).
   */
  member?: { id: string; role: Role; name: string };
  space?: { title: string; info: SpaceInfo; members: number };
  invite?: {
    role: Role;
    kind: InviteKind;
    invitedBy?: string;
    /** The name to suggest: who a personal invite is for, or the member a claim link is for. */
    forName?: string;
    /** A claim or device link: joining continues as this existing member. */
    memberId?: string;
    note?: string;
    expiresAt: number;
  };
  /**
   * Names on the list that nobody has joined as yet, when the link is an ordinary invite that works.
   * Joining with `as: <id>` takes that member's place instead of adding a new person.
   */
  placeholders?: { id: string; name: string }[];
}

/** What a device holds to prove it's a member: sent as `Authorization: Bearer <memberId>.<key>`. */
export interface MemberAuth {
  memberId: string;
  key: string;
}

/** Ids and keys are made on the device (so a lost response can be retried) and checked for shape here. */
export const ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
export const KEY_PATTERN = /^[A-Za-z0-9_-]{32,128}$/;

/** `GET /api/spaces/:id/export`: everything the space holds, for a backup or to move elsewhere. */
export interface SpaceExport {
  format: "spaces-kit/export@1";
  space: { id: string; title: string; info: SpaceInfo; createdAt: number; exportedAt: number };
  members: Member[];
  ops: Op[];
}

// ---- push notifications ----

/** How soon a push should arrive; push services hold back the lower ones on a phone saving battery. */
export type PushUrgency = "very-low" | "low" | "normal" | "high";

/** One notice in a push: what the app's `notify` said, and the ops it asked to carry, when they fit. */
export interface PushNotice {
  data?: unknown;
  ops?: Op[];
}

/**
 * What a device's service worker gets in a push, under the one key `spacesKit` (decrypted by the browser).
 * The app's `render` turns it into a notification. `space.title` and `author.name` are hints: a later,
 * end-to-end encrypted version may leave them out, and a worker must manage without. `to`: the member
 * this device is in the space. `truncated`: notices left out because the push couldn't hold them.
 */
export interface PushMessage {
  v: 1;
  space: { id: string; title?: string };
  to: string;
  author: { id: string; name?: string };
  tag?: string;
  seq: number;
  notices: PushNotice[];
  truncated?: number;
}

/** The message the kit's service worker posts to an open window when a notification is tapped (`onPushOpen`). */
export const PUSH_OPEN_MESSAGE = "spaces-kit:push-open";

/** A push's plaintext: everything the kit sends sits under one key, so other keys stay free (Declarative Web Push's). */
export interface PushPayload {
  spacesKit: PushMessage;
}
