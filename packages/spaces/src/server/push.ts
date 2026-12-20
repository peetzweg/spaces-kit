/**
 * Who gets which push, and sending them: the part of push notifications that doesn't need the space's
 * storage. `space.ts` hands in the rows it may send to and does what only it can (check a row is still
 * there, delete a dead one); this plans the messages and sends them, at most six at a time.
 */
import type { Member, Op, PushMessage, PushPayload, PushUrgency } from "../protocol.js";
import { MAX_PLAINTEXT_BYTES, encryptPush, importVapidKey, topicFor, vapidToken, type VapidKeys } from "./webpush.js";

/** An op as stored, with its place in the log and its author. */
export type StoredOp = Op & { seq: number; author: string };

/**
 * One thing to tell some members about, from the app's `notify`.
 *
 * - `to`: member ids. The author is always left out, whatever is listed.
 * - `data`: app-defined JSON for the device's service worker, which writes the words.
 * - `ops`: ids of ops in this batch to carry in the push, so the worker can render from the op itself
 *   (dropped first when the push is too full).
 * - `tag`: notices with the same tag go in one push and show as one notification, a newer one replacing
 *   it on the device (and, through `Topic`, at the push service while it waits there).
 * - `urgency`: `normal` unless said.
 */
export interface Notice {
  to: readonly string[];
  data?: unknown;
  ops?: readonly string[];
  tag?: string;
  urgency?: PushUrgency;
}

/** A device's subscription in a space, with who it is: what `kit_push` holds, joined with `kit_keys`. */
export type PushRow = {
  key_hash: string;
  member_id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
};

/** One push to send: to one device, for one tag. */
export interface PlannedPush {
  row: PushRow;
  tag?: string;
  urgency: PushUrgency;
  plaintext: Uint8Array;
}

const URGENCY_RANK: Record<PushUrgency, number> = { "very-low": 0, low: 1, normal: 2, high: 3 };
const isUrgency = (u: unknown): u is PushUrgency => typeof u === "string" && u in URGENCY_RANK;

/**
 * The pushes for one batch: per device and tag, every notice for that device's member, in order.
 * Notices that aren't well formed are skipped. The author's own devices never get one.
 */
export function planPushes({ notices, ops, author, rows, space, seq }: { notices: readonly Notice[]; ops: readonly StoredOp[]; author: Member; rows: readonly PushRow[]; space: { id: string; title: string }; seq: number }): PlannedPush[] {
  const byMember = new Map<string, PushRow[]>();
  for (const row of rows) byMember.set(row.member_id, [...(byMember.get(row.member_id) ?? []), row]);
  const opById = new Map(ops.map((op) => [op.id, op]));
  const groups = new Map<string, { row: PushRow; tag?: string; urgency: PushUrgency; notices: PushMessage["notices"] }>();
  for (const notice of notices) {
    if (!notice || !Array.isArray(notice.to)) continue;
    const tag = typeof notice.tag === "string" && notice.tag ? notice.tag.slice(0, 200) : undefined;
    const urgency = isUrgency(notice.urgency) ? notice.urgency : "normal";
    const carried = Array.isArray(notice.ops) ? notice.ops.flatMap((id) => (opById.has(id) ? [opById.get(id)!] : [])) : [];
    for (const memberId of new Set(notice.to)) {
      if (typeof memberId !== "string" || memberId === author.id) continue;
      for (const row of byMember.get(memberId) ?? []) {
        const key = `${row.key_hash}\0${tag ?? ""}`;
        let group = groups.get(key);
        if (!group) groups.set(key, (group = { row, ...(tag ? { tag } : {}), urgency, notices: [] }));
        if (URGENCY_RANK[urgency] > URGENCY_RANK[group.urgency]) group.urgency = urgency;
        group.notices.push({ ...(notice.data !== undefined ? { data: notice.data } : {}), ...(carried.length ? { ops: carried } : {}) });
      }
    }
  }
  return [...groups.values()].map(({ row, tag, urgency, notices: n }) => {
    const message: PushMessage = { v: 1, space: { id: space.id, title: space.title }, to: row.member_id, author: { id: author.id, name: author.name }, ...(tag ? { tag } : {}), seq, notices: n };
    return { row, ...(tag ? { tag } : {}), urgency, plaintext: fit(message) };
  });
}

const enc = new TextEncoder();

/**
 * The message as bytes that fit one push: carried ops go first (from the last notice back), then notices
 * from the end, counted in `truncated`. The device still gets a push, and can say "and 3 more".
 */
export function fit(message: PushMessage): Uint8Array {
  const m = structuredClone(message);
  const bytes = () => enc.encode(JSON.stringify({ spacesKit: m } satisfies PushPayload));
  let out = bytes();
  while (out.length > MAX_PLAINTEXT_BYTES) {
    const withOps = m.notices.findLastIndex((n) => n.ops?.length);
    if (withOps >= 0) delete m.notices[withOps]!.ops;
    else if (m.notices.length) {
      m.notices.pop();
      m.truncated = (m.truncated ?? 0) + 1;
    } else {
      // Nothing left to drop but the hints: a very long title or name.
      delete m.space.title;
      delete m.author.name;
      out = bytes();
      break;
    }
    out = bytes();
  }
  return out;
}

/** Runs `work` over `items`, at most `limit` at a time (a Durable Object's six connections). */
export async function pool<T>(items: readonly T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const lane = async () => {
    while (next < items.length) await work(items[next++]!);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
}

/** What sending needs from the space: settings, and the two things only it can check or change. */
export interface SendContext {
  vapid: VapidKeys;
  /** The space sending, for the `Topic` (see `topicFor`). */
  spaceId: string;
  ttlSeconds: number;
  /** A cached VAPID token for an audience, or a new one (see `space.ts`, kept in memory). */
  token(audience: string): Promise<string>;
  /** Is this row still there, for this endpoint, in a space that still exists? Asked right before sending. */
  stillThere(row: PushRow): boolean;
  /** The push service says the subscription is gone (404, 410): delete exactly this row. */
  gone(row: PushRow): void;
  /** The push service refused this push with another 4xx (not 404, 410 or 429): may be counted, and dropped after a few in a row (see `space.ts`). */
  refused?(row: PushRow, status: number): void;
  /** The push service took it: the refusal count starts again. */
  delivered?(row: PushRow): void;
  /** Overall deadline for the batch. */
  signal: AbortSignal;
}

/** How long one push may take, from when it starts (not from when it was queued). */
export const PUSH_TIMEOUT_MS = 10_000;

/**
 * Sends one push. A dead subscription (404, 410) is reported to `gone`. Another 4xx (but 429) is reported
 * to `refused`, which deletes the row only after several in a row, and only while the same push service
 * takes other pushes: one may be our own mistake (a bad
 * header, a bad token), and deleting on it would unsubscribe everyone after one bad deploy. A 429, a 5xx
 * or a network failure is logged and the push is dropped, not retried.
 */
export async function sendPush(push: PlannedPush, ctx: SendContext): Promise<void> {
  if (ctx.signal.aborted || !ctx.stillThere(push.row)) return;
  const { row } = push;
  const host = new URL(row.endpoint).host;
  try {
    const [token, body, topic] = await Promise.all([ctx.token(new URL(row.endpoint).origin), encryptPush(row, push.plaintext), push.tag ? topicFor(row.auth, ctx.spaceId, push.tag) : undefined]);
    // Checked again: the row may have gone while the token and the body were made.
    if (ctx.signal.aborted || !ctx.stillThere(row)) return;
    const headers: Record<string, string> = {
      Authorization: `vapid t=${token}, k=${ctx.vapid.publicKey}`,
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
      TTL: String(ctx.ttlSeconds),
    };
    // `normal` is the default, and saying it has been refused by a push service before.
    if (push.urgency !== "normal") headers.Urgency = push.urgency;
    if (topic) headers.Topic = topic;
    const res = await fetch(row.endpoint, {
      method: "POST",
      headers,
      body: new Uint8Array(body).buffer as ArrayBuffer,
      redirect: "manual",
      signal: AbortSignal.any([AbortSignal.timeout(PUSH_TIMEOUT_MS), ctx.signal]),
    });
    if (res.ok) {
      ctx.delivered?.(row);
      return void (await res.body?.cancel());
    }
    if (res.status === 404 || res.status === 410) {
      ctx.gone(row);
      return void (await res.body?.cancel());
    }
    if (res.status >= 400 && res.status < 500 && res.status !== 429) ctx.refused?.(row, res.status);
    console.warn(JSON.stringify({ event: "spaces.push.refused", status: res.status, host, detail: await readSome(res, 512) }));
  } catch (e) {
    console.warn(JSON.stringify({ event: "spaces.push.failed", host, error: String((e as Error)?.message ?? e) }));
  }
}

/** At most `limit` bytes of a response body, as text, for a log line. */
async function readSome(res: Response, limit: number): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return "";
  const parts: Uint8Array[] = [];
  let n = 0;
  try {
    while (n < limit) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      parts.push(value);
      n += value.length;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const all = new Uint8Array(n);
  let at = 0;
  for (const p of parts) {
    all.set(p, at);
    at += p.length;
  }
  return new TextDecoder().decode(all.slice(0, limit));
}

/** Makes VAPID tokens with one imported key; `space.ts` caches the tokens themselves. */
export async function tokenMaker(vapid: VapidKeys): Promise<(audience: string, expiresAt: number) => Promise<string>> {
  const key = await importVapidKey(vapid);
  return (audience, expiresAt) => vapidToken(key, { audience, subject: vapid.subject, expiresAt });
}
