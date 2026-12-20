# Push notifications: the plan

Status: revised after review (Fable, 2026-12-20). For spaces-kit 1.2 (additive, opt-in). First app: Open Cost Split.

## What and why

A member gets a notification on their phone or computer when something happens in a space they're in, while
the app is closed: "Anna added Taxi, you owe €8.33". Web Push does this for PWAs on Android (Chrome, in the
browser and installed), on desktop browsers, and on iOS/iPadOS 16.4+ for apps added to the Home Screen.

It goes into the kit, not into each app, because:

- **Subscriptions belong to device keys, and only the kit knows their lifecycle.** A member leaves, is
  removed, continues on a new phone (claim: old devices signed out), a device link trims the oldest of ten
  keys, the space is deleted. Each of those must stop that device's notifications.
- **The rest is generic too:** storing subscriptions, VAPID and RFC 8291 encryption in a Worker, dropping
  dead subscriptions, never notifying the author, a budget per author, the service worker's push and click
  handling, the app badge.

The app decides only **which ops notify whom, with what data**, and **how the device words it**.

## Design rules

1. **Opt-in twice.** The app opts in by implementing a hook; a person opts in per space, per device.
2. **The device writes the words.** The server sends structured data and, where they fit, the ops
   themselves; the app's service worker turns them into a title and a body, in the device's language.
3. **No new runtime dependency.** WebCrypto does ECDH, HKDF, AES-GCM, HMAC and ECDSA in Workers and browsers.
4. **A push never holds an op back.** Failures are logged and dropped; they never block or roll back.
5. **Only a dead subscription is deleted.** Anything that could be our own bug (a bad header, a bad JWT)
   is logged, never "cleaned up": one bad deploy must not unsubscribe everyone.

## Server

### Setup (the app's Worker)

`SPACES_VAPID_PUBLIC_KEY` (base64url, 65-byte uncompressed P-256 point), `SPACES_VAPID_PRIVATE_KEY`
(base64url, 32-byte `d`), `SPACES_VAPID_SUBJECT` (`mailto:…` or `https://…`). `generateVapidKeys()` from
`spaces-kit/server`. Without them push routes answer `501` and nothing is sent.

### Storage: an invariant, not a convention

Kit migration 4:

```sql
CREATE TABLE IF NOT EXISTS kit_push (
  key_hash TEXT PRIMARY KEY,   -- the device's key in kit_keys: one row per device per space
  endpoint TEXT NOT NULL UNIQUE, -- one browser, one row: a device that switched member keeps no row as the old one
  p256dh TEXT NOT NULL, auth TEXT NOT NULL,
  vapid TEXT NOT NULL,         -- which VAPID public key it was made for
  created_at INTEGER NOT NULL
);
```

- **A row is only ever read through `kit_keys` and active `kit_members`** (the send query joins both), so a
  row whose key is gone can never be sent to, whatever path dropped the key.
- `dropKeys` (removed, left, claimed elsewhere, oldest trimmed) ends with
  `DELETE FROM kit_push WHERE key_hash NOT IN (SELECT hash FROM kit_keys)`, in the caller's transaction.
  `wipe` deletes everything. A removed member is never told they were removed by push: their rows go with
  the removal. That is on purpose.
- `PUT` replaces any other row with the same endpoint (a device that switched member, or registered a new
  key while its old one lived on, e.g. after an old server's join).
- Push service `404`/`410`: `DELETE … WHERE key_hash = ? AND endpoint = ?` (a re-subscribe meanwhile survives).
- Not in the export.

### Routes

```
GET    /api/spaces/push        { publicKey }        (Worker only, before the space id check; 501 if not set up)
PUT    /api/spaces/:id/push    { endpoint, keys: { p256dh, auth }, vapid }   this device's subscription
DELETE /api/spaces/:id/push                          stop, for this device
```

- Keyed by the hash of the key in `Authorization`; view links and placeholders have none.
- `PUT` does every `await` first (hashing, importing `p256dh`), then, synchronously: the key is still in
  `kit_keys` for an active member, `vapid` is the current key (else `409`, the client re-subscribes), then
  the insert. Nothing can interleave between the check and the write.
- Checked: `endpoint` is `https:`, default port, no userinfo, ≤ 2 KB, host in `config.pushHosts` on a dot
  boundary. Default: exactly `fcm.googleapis.com`, `android.googleapis.com`,
  `updates.push.services.mozilla.com`; any `*.push.apple.com`, `*.notify.windows.com`. Never a bare
  `googleapis.com` suffix (it hosts user content). `p256dh` 65 bytes, `0x04`, imports as P-256; `auth` 16 bytes.
- Push state for a device comes with the socket's `welcome` (below), so no route to read it.

### The hook

```ts
protected notify(ops: readonly StoredOp[], ctx: NotifyContext): readonly Notice[] { return []; }

interface Notice {
  to: readonly string[];        // member ids; the author is always left out
  data?: unknown;               // app-defined JSON
  ops?: readonly string[];      // ids of ops in this batch to carry in the push, when they fit
  tag?: string;                 // same tag, same notification on the device (it replaces)
  urgency?: "very-low" | "low" | "normal" | "high";
}
```

- Called **once per committed batch** (a socket `push` message, a `join`, a `leave`), after the emits, with
  the state after the whole batch. A batch is not a burst: an offline flush of 250 ops is three batches, and
  five expenses typed over two minutes are five. Visible coalescing is the device's job (same `tag`, and
  `render` gets what's already on screen).
- `NotifyContext` = `ApplyContext` + `space()`. A throwing `notify` is logged; the ops are stored anyway.
- **Not E2E-proof:** with ciphertext bodies the server can't choose recipients from the body, and iOS
  forbids receiving and then showing nothing. In 2.0 recipients would come from the author's client as
  plaintext routing on the op. Carrying ops in the push is the part that survives unchanged.

### Delivery

- **Planned synchronously** right after the emits: for each notice, the recipient devices (join through
  `kit_keys`/`kit_members`, author's member left out), grouped per device and per `tag`: one push per
  (device, tag), `urgency` the highest, notices in order.
- **Budget per author:** a token bucket separate from the op rate (`pushBurst` 10, `pushesPerMinute` 4 per
  author, counted per batch that notifies). Over it: no push, logged; the ops sync as always.
- **Sent under `ctx.waitUntil`** in all three places, never awaited in the handler.
- **A pool of 6** (a Durable Object's simultaneous connections), each send's 10 s timeout starting when it
  starts, an overall deadline of 60 s per batch. At most `config.maxPushesPerBatch` sends (default 40: the
  Free plan allows 50 subrequests per request; raise it on Paid, 10,000). Logged when it cuts.
- Before each send, synchronously: the space still `exists`, the row is still there with the same endpoint.
- `fetch(endpoint, { method: "POST", redirect: "manual" })`, headers `TTL` (`pushTtlSeconds`, default 1 day,
  ≥ 1), `Urgency` only when not `normal`, `Topic` = base64url(HMAC-SHA256(row.auth, tag)) cut to 32 chars
  (per device: the push service can't tell which devices share a space), `Content-Encoding: aes128gcm`,
  `Authorization: vapid t=<jwt>, k=<publicKey>`. Error bodies: at most 512 bytes read, for the log.
- **Responses:** `2xx` sent; `404`/`410` delete the row; anything else logged, never deleted.
- **VAPID JWT:** ES256, `aud` the endpoint's origin, `exp` now + 12 h, `sub` the subject. Kept in `kit_meta`
  per audience and reused until an hour before it expires, so a waking space doesn't mint a new one.

### The payload (plaintext, before RFC 8291)

One top-level key, so a later release can wrap it in a Declarative Web Push envelope without a clash
(`web_push`, `notification`, `mutable`, `app_badge` stay unused):

```json
{ "spacesKit": { "v": 1, "space": { "id": "…", "title": "Lisbon trip" }, "to": "<recipient member id>",
  "author": { "id": "…", "name": "Anna" }, "tag": "…", "seq": 1234,
  "notices": [ { "data": { … }, "ops": [ { "id", "kind", "v", "author", "at", "seq", "body" } ] } ],
  "truncated": 0 } }
```

- `title` and `author.name` are hints (with E2E they may go).
- Padded to a fixed size (one 4096-byte record) so the length says nothing about the kind of notice.
- Too big: carried ops are dropped first, then notices from the end (`truncated` counts them).

### Encryption

`src/server/webpush.ts` on WebCrypto: RFC 8291 + RFC 8188 aes128gcm (fresh ECDH pair and 16-byte salt per
message, one record of rs 4096, padding after the `0x02` delimiter), RFC 8292 VAPID. Tested against the
RFC 8291 Appendix A vector (salt and sender key injectable in tests only) and by round trip.

## Push state over the socket

The socket's attachment gets the device's key hash. `welcome` adds `push: { endpoint: <first 16 hex of
sha256(endpoint)> | null, vapid: <current public key> | null }` for member sockets. The client compares with
its own subscription and `PUT`s only on a mismatch: no extra request per launch, no Durable Object woken
for nothing.

## Client (`spaces-kit/client`)

```ts
type PushAvailability = "unsupported" | "install" | "denied" | "prompt" | "granted";
pushAvailability(): PushAvailability
enablePush(spaceId): Promise<"on" | "denied" | "unsupported" | "install" | "failed">
disablePush(spaceId): Promise<void>
pushWanted(spaceId): boolean        // LocalSpace.push: the person's choice, kept when permission is revoked
syncPush(): Promise<void>           // permission and VAPID key check at start
onPushOpen(fn: (open: { spaceId, url }) => void): () => void
clearPushNotifications(spaceId?): Promise<void>
```

- `install`: iOS/iPadOS outside the Home Screen app (iPadOS counted by touch points, it says Mac).
- **`enablePush` must be the first thing in a click handler**: `Notification.requestPermission()` before any
  other `await`. Then the VAPID key (cached, refreshed daily), `pushManager.subscribe({ userVisibleOnly:
  true, applicationServerKey })` (reused when its key matches), `PUT`. `failed` when the `PUT` fails: the
  wish is kept and the next `welcome` retries.
- **Key change:** a new VAPID key means `unsubscribe()` then `subscribe()`, which changes the endpoint for
  every space: each space is `PUT` again as its socket welcomes.
- `disablePush`: `DELETE`, wish off; the browser subscription goes when no space wants it.
- On `welcome`, `SpaceClient` `PUT`s when the space's state doesn't match this browser's subscription and
  the wish is on (and `DELETE`s when the wish is off but the space has one).
- `forgetSpace` sends `DELETE` first, best effort. `leaveSpace` needs nothing.
- React: `usePush(spaceId)` → `{ availability, wanted, enable, disable }`; `enable` must be called directly
  in `onClick`.
- Node: `"unsupported"`.

## Service worker (`spaces-kit/sw`, new export)

```ts
import { handlePush } from "spaces-kit/sw";

handlePush({
  render: async (message, { shown, focused }) => ({ title, body, tag, url, ...anyNotificationOptions }),
});
```

- `render` may be async (to read the app's language from IndexedDB), gets the notifications of this tag
  already on screen (may be empty) and whether a window of the app is focused, must tolerate `data` it
  doesn't know (a worker can be older or newer than the server). Nothing returned or a throw: a generic
  notification is shown anyway (iOS revokes the permission of a web app whose pushes show nothing). A
  replacement of the same tag is silent unless `renotify` is set.
- `notificationclick`: if a window of the app is open, focus it and `postMessage` the `url` (the client's
  `onPushOpen` routes; `navigate()` would reload the app); else `openWindow(url)`.
- Badge: `setAppBadge(count of notifications on screen)` where supported; `clearPushNotifications` closes a
  space's and updates it.
- For a Workbox `injectManifest` worker (vite-plugin-pwa `strategies: "injectManifest"`). No `generateSW`
  recipe: the app writes `render` anyway, so it has its own worker file.

## Testing

- **Unit:** RFC 8291 vector, round trips, VAPID JWT verifies, padding/size cap, `Topic` derivation, host
  checks, `render` fallback.
- **Harness:** `ctx.waitUntil`, outbound fetch to push hosts recorded by a fake push service, `pushDevice()`
  subscriptions a test can decrypt, `pushesSettled()`. Tests:
  - subscribe needs a member key; views, removed members, a key dropped between check and write can't;
  - author never hears; only subscribed active members; one push per (device, tag); author budget;
  - leave, removal, claim, device trimming, switching member (endpoint unique) remove the rows; `410`
    deletes only the matching row; `400`/`403` delete nothing; wipe mid-delivery; not in the export;
  - not set up → `501`; wrong VAPID key → `409`; throwing `notify`; the per-batch cap; `welcome` push state.
- **Todo app:** `notify` + a worker, so `apps/todo/scripts/e2e.ts` checks the routes against a real Worker.
- **Real devices, by hand:** Android Chrome, iOS Home Screen app, desktop Chrome and Safari.

## Docs

README "Push notifications" (setup, hook, client, worker, iOS rules, privacy notes: one browser endpoint
links a device across spaces for the operator), `docs/protocol.md` (routes, `welcome.push`, payload),
`CHANGELOG.md` (1.2.0, additive).

## Open Cost Split (after the kit release)

- `notify`: an expense involving you that isn't yours, a payment to or from you, someone joining; one tag
  per space; the expense op carried so the worker renders "Anna added Taxi · you owe €8.33".
- Worker: switch to `injectManifest`; `render` in en/de/es from a small module.
- The ask is a card with its own button (iOS needs the tap to go straight to `enablePush`), shown after
  sharing a group or when someone joins; a per-group switch in settings; in a Safari tab, "Add to Home
  Screen to get notifications".

## Out of scope for 1.2

Retries and a queue, quiet hours, per-kind preferences in the kit, notification actions, Declarative Web
Push (later, as the iOS safety net: the payload's single key leaves room), closing a trimmed device's
socket (a separate fix), E2E.

## Implementation review (Fable, 2026-12-20)

Fixed after the review of the code:

- `Topic` is an HMAC of the space id and the tag: one browser has one subscription for every space, so two spaces using the same tag replaced each other's waiting pushes.
- The service worker always shows something: each lookup has a default, `render` gets 5 seconds, a notification the browser refuses is shown again plain, and the badge can't fail the push. Taps on the app's own notifications, and pages outside the worker's scope, are left alone; a failed `focus()` opens a window.
- `enablePush` keeps the wish when the browser can't reach its push service (`failed`, subscribed on the next connect), and clears it when the server sends no pushes (`unsupported`).
- The per-author budget is stored (`kit_push_budget`, in migration 4), so hibernating doesn't refill it.
- Forgetting a space while offline replaces the browser's subscription, so the space's copy dies (410) instead of pushing to a device that can no longer stop it.
- Re-subscribing is one at a time across spaces; the push key is asked again after a failure and once a day; a subscription that doesn't say its key is taken as right.
- The batch cap leaves out a random set, not always the same devices.
- VAPID tokens are kept in memory, not in `kit_meta` (wildcard hosts could grow it without bound).
- The VAPID env is validated (`vapidFromEnv`): an unusable key or a subject that isn't `mailto:`/`https:` means 501.

Not changed: Chrome endpoints on hosts outside `PUSH_HOSTS` (one was mentioned but couldn't be confirmed; an app adds hosts with `pushHosts`). Not tested yet: device trimming deleting the row, a view-link credential on the push routes.
