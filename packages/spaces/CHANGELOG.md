# Changelog

All notable changes to `spaces-kit`. Versions follow [semver](https://semver.org): a breaking
change to the wire protocol, the stored schema, or the exported API is a major version.

## 1.2.0-beta.1 (beta, 2026-12-20)

Follow-ups to the push notifications of 1.2.0-beta.0, from the review of
https://github.com/peetzweg/spaces-kit/pull/27. Stored schema 5 (adds a column; a space from beta.0 is
migrated when it wakes).

- **A subscription its push service keeps refusing is deleted in small spaces too.** Refused in five
  batches in a row over at least three days, instead of five refusals while the same push service
  took other pushes, which never happened in a two-person space or for the only iPhone of a group.
  A batch to several devices, all refused `401`/`403` on every push service, counts for nobody (the
  server's key pair is wrong, not the devices), however many tags it held. Counted once per batch and
  device, and not when another of the device's pushes in that batch got through.
- **Forgetting a space that already dropped this device** (`403`, `404` from its `DELETE`) no longer
  replaces the browser's subscription for every other space.
- **One PUT per space for a new subscription**, however many paths notice it at once; a space that
  refuses it (`400`, `403`) isn't asked again in the background while the page is open; a `409 push-key`
  there makes the page fetch the new key for the next round and the next tap, and ends that round.
- **No push-budget rows for people who left or were removed.**
- Docs: the space-wide push budget means a join/leave loop silences the space until it refills, and why.

## 1.2.0-beta.0 (beta, 2026-12-20)

### Push notifications

A space can now tell members' devices what happened while the app is closed, over Web Push, with no
push service or SDK of the app's own. Additive: an app that does nothing gets nothing, and a server
without VAPID keys sends nothing and answers the new routes with `501`. README, "Push notifications";
`docs/protocol.md`, "Push notifications".

- **Server.** A `notify(ops, ctx)` hook on `SpaceDO` returns who hears about a stored batch and what
  their service worker gets (`Notice`: `to`, `data`, `ops` to carry, `tag`, `urgency`). The space
  encrypts each push for its device (RFC 8291), pads it to one size, signs it (VAPID, RFC 8292) and
  sends at most six at a time after the batch is stored. The author is never notified. New secrets
  `SPACES_VAPID_PUBLIC_KEY`, `SPACES_VAPID_PRIVATE_KEY`, `SPACES_VAPID_SUBJECT` (`generateVapidKeys`,
  also from `spaces-kit/node`). New `SpaceConfig` fields with `PUSH_DEFAULTS`: `pushHosts`,
  `pushTtlSeconds`, `maxPushesPerBatch` (40), `pushBurst` (10), `pushesPerMinute` (4), and for the
  whole space `spacePushBurst` (30), `spacePushesPerMinute` (12). A subscription the push service
  refuses five times in a row (a `4xx` other than `404`, `410`, `429`), while taking other pushes, is
  deleted.
- **Routes.** `GET /api/spaces/push` (the public key), `PUT` and `DELETE /api/spaces/:id/push` (this
  device's subscription). `welcome` carries `push: { endpoint, vapid }` for a member's socket, so a
  client puts or deletes only when its subscription is out of date.
- **Client.** `pushAvailability`, `enablePush` (call it from the click: iOS asks for that),
  `disablePush`, `preparePush`, `syncPush` (call it at start: it tells every space that wants pushes
  about the browser's current subscription, over HTTP), `onPushOpen`, `clearPushNotifications`; React
  `usePush`. What a device wants is stored with the space (`LocalSpace.push`, `LocalSpace.pushSent`),
  and leaving or forgetting a space deletes its subscription. `configure({ serviceWorkerWaitMs })`: how
  long push calls wait for the service worker (10 s).
- **Service worker.** New entry `spaces-kit/sw`: `handlePush({ render })` shows the app's notification
  (or a plain one, so iOS keeps the permission), routes a tap to an open window, and keeps the badge.
- **Testing.** The harness takes `serve(Class, { env })`, keeps `ctx.waitUntil` work (`settled()`),
  and answers push services in memory (`pushService`); `pushDevice()` subscribes and decrypts what
  arrives.

Stored data: two new tables per space, `kit_push` (one row per subscribed device key) and
`kit_push_budget` (the push rate limits), made when a space next wakes (kit schema 4). A subscription is deleted with its key. Existing spaces need nothing.

## 1.1.0

The first release on npm, and under a new name: the package is `spaces-kit` (1.0.0 was
`@peetzweg/spaces-kit`), so imports read `spaces-kit/server`, `spaces-kit/client` and so on. The install
guide is `@spaces-kit/install-guide`.

1.0.0 was a private release that nobody outside this repository installed, so
the breaking changes below, each marked "Changed (breaking)", come as a minor version this once. From
here on a breaking change is a major version, as said above.

### A link can't make a device someone else, and links are counted (2026-12-11, security review 2026-12-10)

Two findings from a security review before the repository went public.

A device or claim link continues as the member it was made for, and the client stored whoever the
answer named. So any member, a viewer too, could make a device link (or wrap one as a transfer link),
send it to another member, and that member's device registered its new key under the sender and
dropped the key it had. An owner on one device could then never delete the space, make admins or hand
it over.

And nothing counted links: any member could make device links without end, each kept 30 days past its
hour and accepted past the size cap, about 1.4 KB apiece with a note and a name.

A re-check of that fix, the same day, found more of the second kind, and one thing the fix broke. The
kit's own ops (`member.*`, `space.*`) counted toward a space's caps without being held to them: a viewer
filled a log with renames of themselves, 600 at a time, after which nobody could add an entry. Joining
and leaving in a loop wrote past the caps too. And a space at its size cap could make no link of any
kind, for good: no second device, no way back in after a lost phone. All of it is below, marked
"(re-check)".

Stored data: one new table per space, `kit_renames` (how often each member renamed themselves today),
made when a space next wakes (kit schema 3). Device links made from now on store no name and no note,
dead links are forgotten sooner, and of the keys taken back from a member the newest 20 are kept
(below). Existing spaces need nothing.

#### Changed (breaking)

- **`POST /join` refuses a link for another member** when the request's `Authorization` is a working
  membership of the space: `409` with `{ code: "other-member" }`. Nothing is registered and the link
  stays unused. For a device link always; for a claim link unless the body has `switchMember: true`.
  A request without valid `Authorization` is answered as before.
  **A client must** send its `Authorization` with `/join` when it holds a membership of the space
  (the kit's always did), must not retry this `409` with another member id, and must never replace a
  membership it holds with another member's unless the person asked for that.
- **`joinSpace` throws instead of swapping.** The error is an `OtherMemberError` (`isOtherMember(e)`;
  `e.member` is who this device is in the space, `e.spaceId` which space). `acceptLink` and
  `useInvite`'s `accept` throw the same. **An app must** show it in plain words where it shows join
  errors, and should check the preview first: `preview.member` and `preview.invite.memberId` both set
  and different is this case. The join screen of an app that offered a "Join" button there no longer
  works for it.
- **`acceptTransfer` never changes who a device is in a space**, and its result has a new field,
  `otherMember: string[]`: the spaces whose pass was refused for that reason (they count in `failed`
  too). An app's transfer screen should say so, and should not say the link came "from your other
  device": it can't know.
- **`POST /invites` can now refuse for room**: `409` when the member has `maxLinksPerMember` invite,
  claim and view links that still work, or the space has `maxLinks`; `403` "this space is full" at
  `maxBytes`; `429` with `Retry-After` and `retryAfter` when links are made faster than ops may be
  pushed. `createInvite`, `shareSpace` and `api.invite` throw these as `ApiError`s. Apps that only show
  the message need nothing.
- **`SpaceConfig` has two more fields**, `maxLinks` and `maxLinksPerMember`. A `config` written as
  `{ ...SPACE_DEFAULTS, … }` gets the defaults; one that lists every field needs both added.
- **A device link keeps no `forName` and no `note`**: they're ignored on `POST /invites` with
  `kind: "device"`, and its preview shows the member's own name and no note.
- **A dead device link is forgotten a day after it expired** (it was 30 days), and **only the newest
  100 dead links of one member are remembered**. A forgotten link is an unknown one: `403` on `/join`
  and `404` on `/preview` instead of `410` and a `status`.
- **One more device link than `maxLinksPerMember` revokes that member's oldest** instead of adding to
  them. `createTransferLink` and `postHandoff` never fail for how many there are, nor for a full space;
  for links made too fast they do (`429`), like any call that makes one.
- **`isCreateLimit(e)` is true only for the limit on new spaces**: an error from `publishSpace`,
  `shareSpace` or `api.create` (`ApiError.limit === "create"`). It was true for any `429`, and making
  links too fast is one now.
- **`kind` on `POST /invites` must be a string.** An array such as `["view"]` was read as the kind it
  holds in one place and as none in another, which skipped the check that view links are read-only. `400`.
- **The kit's own ops are held to `maxOps` and `maxBytes`** (re-check). In a full space, `member.add`
  and `member.name` for yourself are rejected, "this space is full". `space.title`, `space.info`,
  `member.role` and `member.name` for a placeholder, from an admin or the owner, are accepted on a
  reserve of `FULL_RESERVE_OPS` (1000) ops and `FULL_RESERVE_BYTES` (1 MB) above the caps, then
  rejected. `member.remove` and `space.owner` are never refused for size. It was: all of them accepted
  whatever the size. **An app must** show the reason of a rejected kit op as it does for its own (the
  client keeps it in `rejected`); one that told people "member and settings changes always work" should
  stop.
- **A member renames themselves 20 times a day** (`SELF_RENAMES_PER_DAY`, per member and UTC day, stored
  with the space) (re-check). One more is rejected: "you can change your name 20 times a day; try again
  tomorrow". Naming a placeholder isn't counted this way.
- **A full space takes no new member** (re-check): `POST /join` for someone new answers `403` "this
  space is full" when the space is at `maxOps` or `maxBytes`, as it did at `maxMembers`, and the link
  stays unused. A device link, a claim link and joining `as` a placeholder still work. `joinSpace`
  throws it as an `ApiError`; show the message.
- **A device link of your own, opened on a device that's in the space as you, is a no-op** (re-check):
  `POST /join` answers `already: true`, registers nothing and leaves the link unused. It registered one
  more key each time, the client went on with that one, and after ten the member's oldest device was
  signed out. `acceptTransfer` counts such a pass in `added` as before. A client that handles `already`
  for an ordinary invite needs nothing.
- **`switchMember` from the owner is refused** (re-check): `403`, "you are this space's owner: hand the
  space over first, then switch". The owner's device became the other member and the client dropped the
  owner key, which left a space nobody could delete or hand over. `joinSpace` throws the same sentence
  before it sends anything, so also against an older server. **An app must not** offer the switch to an
  owner (`preview.member.role === "owner"`); the todo app's join screen says why instead.
- **The client never sends `switchMember` for a device link, and never acts on it** (re-check). Against
  a server from before 2026-12-11, `joinSpace(deviceLink, name, { switchMember: true })` made the device
  its sender. With `switchMember: true` on a device that's in the space, `joinSpace` now asks for the
  link's preview first (one more request).
- **Links whose maker may no longer make them don't count** toward `maxLinks` and `maxLinksPerMember`
  (re-check). They read as revoked and aren't listed, so an owner could be told "revoke one" with
  nothing to revoke.
- **Of the keys taken back from a member, the newest 20 are remembered** (re-check); they were kept
  without end, one more for every device link a member used past their tenth key. A device that comes
  back with an older one gets `403` without a `code` instead of `replaced`.
- **`createTransferLink` and `postHandoff` throw the server's answer** when it refused (an `ApiError`
  with `status`, and `retryAfter` for a `429`) (re-check). It was "couldn't reach the server" for any
  failure; that message now means only that.

#### Added

- **`switchMember`**: `POST /join { …, switchMember: true }`, `joinSpace(link, name, { switchMember:
  true })`, `accept(name, { switchMember: true })`. With a claim link, on a device that's in the space
  as someone else: become that member here and drop the membership the device had. For someone who was
  added by name and joined as a second person. Only the boolean `true` counts. Say what happens before
  offering it; the todo app's join screen does.
- **`SpaceConfig.maxLinksPerMember`** (20) and **`SpaceConfig.maxLinks`** (200): links that still work,
  per member who made them and per space. Device links are counted apart from invite, claim and view
  links and don't count toward `maxLinks`, so a viewer can't use up what inviting needs.
- `FULL_RESERVE_OPS`, `FULL_RESERVE_BYTES` and `SELF_RENAMES_PER_DAY`, exported from `spaces-kit/server`
  (re-check). Constants, not `SpaceConfig` fields: a `config` that lists every field needs nothing added.
- `isOtherMember(e)`, `OtherMemberError`, `ApiError.limit`; `Result.retryAfter` on the server, sent as
  `Retry-After` and `retryAfter`.
- `docs/protocol.md`: "A link for another member", "Links: how many", "A full space, and renames", the
  `other-member` row under "Refusals", the rows from "Reserve of a full space" to "Keys taken back
  remembered" under "Limits a client will meet", two security notes, of which "What a member can make
  a space store, and what not yet" lists what is still only slowed.

#### Fixed

- `joinSpace` no longer stores the key it offered when the space answered `already` for a membership
  this device doesn't hold (the key was never registered).
- **A device link and a claim link are made in a full space** (re-check). The first version of this
  change refused every kind of link at `maxBytes`; an invite and a view link still are.
- The starter's "Make invite link" and "Make a link" show the server's sentence when a link is refused
  (re-check); a refusal was an unhandled rejection and nothing on the screen.
- The todo app and the starter say "This link is for another member of this list. You are already in
  it as …" where they used to offer the swap, and their transfer screens no longer claim the link is
  from "your other device".

### Spam: 3 new spaces an hour, an alert instead of a wall, and unused spaces go (2026-12-01)

Creating a space is the one thing a stranger can make the server store. The rules now:
three new spaces an hour from one address is plenty for a person; nothing may stop creating for
everyone; and a space nobody used is deleted after 30 days, never one that someone put data in.

#### Changed (breaking)

- **`CREATE_LIMIT_DEFAULTS.perIpPerHour` is 3** (was 60), in any 60 minutes rather than per clock hour.
  The `429` carries `Retry-After` and `retryAfter` (seconds). Loopback addresses aren't counted.
- **`CreateLimit.perDay` no longer refuses.** Reaching it (and each multiple) logs
  `{ event: "spaces.create.daily-alert", … }` with `console.warn`. A refused create logs
  `spaces.create.limited`. Neither logs an address.
- **`SpaceDO.alarm()` is the kit's**: unused spaces. It was reserved already.
- `LocalSpace.denied` may be `"unused"`.

#### Added

- **Unused spaces delete themselves** after `SpaceConfig.deleteUnusedAfterMs` (`UNUSED_AFTER_MS`, 30 days;
  `false` turns it off), checked by the space's alarm and again when it fires. Unused: nobody but the
  creator ever joined, and no op `SpaceDO.countsAsUse` (default: any op outside `space.` and `member.`)
  was accepted. Spaces from before get their 30 days from the first time they wake after the deploy.
  On the wire: `expiresAt` in the create's answer and in `welcome`, `{ t: "expiry", expiresAt: null }`
  when it's used, and `{ code: "deleted", why: "unused" }` once it's gone. Its owner may create the id
  again; the client does so (`revive`) when it holds entries it never got to send.
- Client: `LocalSpace.expiresAt`, `isCreateLimit(error)` (minutes to wait), `ApiError.retryAfter` / `why`.
- Testing harness: the alarm (`setAlarm`, `getAlarm`, `deleteAlarm`), `Namespace.alarmAt`,
  `fireAlarm`, `clearAlarm`.
- `docs/protocol.md`: "Unused spaces".

### Any origin may call the API (2026-12-01)

A web page on another origin can now use the API, so anyone can build a web frontend of their own for
an app's spaces, as they already could a CLI or a bot. Holding a member key is what lets you in, not the
page; the API has no cookies and no sessions, so another site has nothing to ride on.

#### Added

- **CORS on every answer from `handleSpacesApi`**, errors included: `Access-Control-Allow-Origin: *`
  and `Access-Control-Expose-Headers: Content-Disposition`, never `Allow-Credentials`. A preflight
  (`OPTIONS` under `/api/spaces/`) is answered `204` with `Access-Control-Allow-Methods: GET, POST, PUT,
  PATCH, DELETE`, `Access-Control-Allow-Headers: Authorization, Content-Type` and
  `Access-Control-Max-Age: 86400`, without waking a space. The socket's upgrade is unchanged: browsers
  don't apply CORS to WebSockets, and the kit checks no `Origin`. The app's own pages, files and service
  worker never come through `handleSpacesApi` and get no headers. An app route that sets
  `Access-Control-Allow-Origin` itself keeps its own.
- **`SpacesApiOptions.cors`**: `true` (the default, any origin), `{ origins: [...] }` (only those, with
  `Vary: Origin`) or `false` (none, as before). `CORS_HEADERS` is exported from `/server`.
- `docs/protocol.md`: "Calling from a web page" and "Security notes" (nothing is ambient; a frontend
  holds your keys; another site's page can make its visitors' browsers call the API, counted per
  visitor's address).

### Open source (2026-12-01)

The kit is MIT licensed and published to npm (`pnpm add spaces-kit`), with provenance, instead
of privately on GitHub Packages. No token or `.npmrc` is needed to install it any more; the starter's
`.npmrc` is gone. The API, the wire protocol and the stored schema are unchanged. It is experimental, and
the READMEs say so: they may still change, with a major version when they do.

#### Added

- **`spaces-kit/testing`**, published: the kit's server and client in one Node process, for an
  app's own tests (`serve`, `device`, `until`, `req`, `Sock`, …), and `spaces-kit/testing/register`,
  the module hook that stands in for `cloudflare:workers`. It was in the repository's `test/` folder and
  left out of the package; now it is `src/testing/`, built with the rest. Node 22.13 or later
  (`node:sqlite`). No new dependencies.

### The installed app gets its spaces (2026-11-30)

On iOS an app added to the Home Screen from Safari starts with storage of its own: none of Safari's
localStorage, IndexedDB, Cache Storage or cookies comes along (measured on iOS 26.5 and 27.0), and
links tapped anywhere open in Safari. So it opened empty, and the only way across was a transfer
link made in Safari and pasted into the app within the hour. What does come along is the manifest's
`start_url`, read by Safari when the page loads, fragment included.

Stored data: two tables in the one `kit:handoffs` object (`kit_handoffs`, `kit_handoff_puts`), made
when first used. Spaces are unchanged.

#### Added

- **`spaces-kit/handoff`**: `handoffHeadScript({ manifests, href })`, a few lines for the
  page's `<head>` in place of its `<link rel="manifest">`: they add the link, the plain manifest
  (`href`, or `data-manifest` on `<html>`), and in a Safari tab on an iPhone or iPad a copy whose
  `start_url` ends in `#handoff=<secret>` (a secret made once and kept in localStorage under
  `HANDOFF_SECRET_KEY`). Safari takes the first manifest link it sees: one in the HTML is fetched at
  once, and changing or replacing it from a script afterwards changes nothing. `handoffSecret(hash)`,
  `newHandoffSecret()`, and the sealing they share.
- **`postHandoff(secret, { extra? })`** (client): leaves a transfer link, sealed with a key made from
  the secret, with the server for an hour. `{ taken: true }` once the installed app took one.
- **`takeHandoff(secret)`** (client): the link, once, for `acceptTransfer`.
- **`PUT /api/spaces/handoff`** and **`POST /api/spaces/handoff/take`**, on one Durable Object of the
  app's class named `kit:handoffs` (`HANDOFFS`), like the create limiter: an encrypted blob under an
  id, kept an hour, replaced only with the same proof, handed out once, then answered `410 taken`
  for a day; 60 writes an hour per IP, counted exactly. The server never sees the secret or the link.


### Faster with big spaces (2026-11-28, review 2026-11-28 stage 3)

#### Changed

- **`useSpace` returns the same object while the view is the same**, in every component that asks for
  it. Until now it was a new object on every render, so a `useMemo` that listed it never held and a
  memoised child given it always rendered again.
- **A view keeps its `state` while neither the confirmed fold nor the pending ops changed**, and
  folds only the ops added since the last time. A status change no longer folds the pending ops
  again, and in a space that was never shared (every op pending) a change no longer folds the whole
  log: that took time in the square of its length.
- **A view keeps its `members` array while the members are the same.**
- **`peekSpace` answers from a client that's open on the page** (with the same reducer): its view,
  folded already, without reading the log or folding it again. One that's still opening is waited
  for (3 s at most, then storage is read as before), so a list that opens its newest spaces and peeks
  at all of them reads each log once.

#### Added

- `Reducer.applyAll(state, ops)`, optional: fold many ops at once, with the same result as
  `ops.reduce(apply, state)`. The client uses it for the whole log when a space opens, for a batch
  from the server, for the pending ops and in `peekSpace`. An immutable reducer copies its arrays on
  every op, so a long log folded one op at a time takes time in the square of its length.
- `foldOps(reducer, state, ops)`: `applyAll` where the reducer has it, else `apply` one by one.
- `SpaceClient.opened()`: the view once the space has been read from storage; `SpaceClient.uses(reducer)`.

### Joins and claims in the log (2026-11-28, review 2026-11-27 finding 11)

Stored data: none new; the ops go into `kit_ops` like any other. Existing spaces keep their logs as
they are: joins from before aren't written after the fact.

#### Added

- **The space writes who came in into its own log**, in the same transaction as the membership change:
  `member.join` `{ by, was? }` (a new member; `was: "placeholder"` for taking over a member added by
  name, by claim link or `as`; `"left"`/`"removed"` for coming back) and `member.claim` `{ by }` (a
  member who had joined continues on another device, and their old devices are signed out). `author`
  is the member it's about, `by` whoever made the link, `at` when it was used. Device links and joins
  that change nothing write nothing. A client can't push either kind.
- `INFORMATIONAL_KINDS` and `isInformationalKind(kind)` in `protocol`: kit ops that only record
  something. A reducer may ignore them; a "needs a newer version" notice never counts them.
- `JoinRecord` (the two ops' types), part of `SystemOp`.
- `LocalSpace.denied` can be `"replaced"`: signed out because a claim link for this member was opened
  on another device. After a `4003` close the client asks `GET /ws` why; without an answer it's
  `"removed"`, as before.

### From the review of 2026-11-27

Stored data: kit schema 2 adds one table (`kit_gone_keys`), created when a space wakes; a deleted
space keeps one row (`kit_deleted`). Existing spaces and devices keep working without a step.

#### Changed

- **Links are checked when they're used**, not only when they're made: whoever made one must still be
  in the space and still allowed to hand out what it gives. Otherwise it reads as `revoked` (preview,
  join `410`, the list, view sockets). An editor's claim link for someone who has since become an admin
  or the owner is dead, and so is any link made by someone who left or was removed, including links
  made before this release.
- **Removing someone (or leaving) revokes every link they made** and closes view sockets on them, as
  well as the links made for them.
- **Listing and revoking links**: whoever may invite lists the links they made (`GET /invites`; admins
  still see everyone's) and revokes them (`DELETE /invites/:id`). `Invite` has `forName`.
- **Kit op bodies are stored with the kit's fields only** (`member.name` is `{ name, memberId? }`, and
  so on); names as cleaned. A view-link watcher without the member list gets `member.add` and
  `member.name` with an empty body.
- **A deleted space's id can't be created again** (`409`).

#### Added

- `SpaceDO.canApplySystem(op, ctx)`: the app's say over kit ops (a currency that can't change once
  there are expenses). Runs before the kit's own checks; the default accepts.
- `Op.seen`: the highest seq the device had when it made the op. The client sends it with every op;
  the server passes it to `canApply` and doesn't store it. For refusing a change made without having
  seen a newer one.
- Refusals that are a verdict carry a `code`: `GET /ws` (and `/leave`) answer `403 { code: "removed" |
  "replaced" | "revoked" }`, or `404 { code: "deleted" }`, only when the space itself knows (the key
  was taken back, the member left or was removed, the view link was revoked or ran out, the space was
  deleted). Anything else has no `code`.
- `POST /join` answers `already: true` when a device that's in opens an ordinary invite again.
- `ApiError` (`status`, `code`) for errors from `api`.

#### Fixed

- `joinSpace` and `acceptLink` on a device that's already in kept the offered key the server never
  registered, and the device was locked out of the space for good. It keeps its key now.
- One `403` or `404` from anything (a firewall page, a deploy pointing at the wrong place) was stored as
  "removed" or "deleted" for good. The client now acts only on a `4003`/`4004` close or a `code`, backs
  off otherwise, and asks a space stored as out of reach once more each time it's opened.
- A device removed while it was offline never found out: after the first connection, partysocket reports
  a refused reconnect as `1000`, and the client only asked why on `1006`. It asks on every refused
  reconnect now, at most every few seconds and then less often.
- Back in the app after a while, a socket that died quietly (iOS suspends them) could go on saying
  `live`. The client asks the space and reconnects if no `welcome` comes within 3 seconds.
- An op dispatched again with an id this device already has (confirmed or pending) isn't stored twice
  and doesn't stay pending.
- A view link that expires while its socket is open is cut off at the next op.
- `leaveSpace` on a space this device was already removed from forgets it instead of failing.
- The IndexedDB connection is let go when a newer version wants to upgrade, when the browser drops it,
  or when opening failed, and opened again on the next call.
- A socket message that isn't an object is ignored instead of throwing.
- New spaces are counted per IPv6 /64, not per address.

#### Tests

- `pnpm -F spaces-kit test`: the kit's server and client in one Node process: `node:sqlite`
  under the Durable Object, the Worker behind `fetch`, sockets in memory, devices with their own
  `fileStorage`. Apps in this repo use it as `spaces-kit/testing` (not published).

### From building Open Cost Split

Found by the first real app on the kit (Open Cost Split, then `apps/costsplit`; the full list is in its [`docs/dogfood-spaces-kit.md`](https://github.com/peetzweg/opencostsplit/blob/main/docs/dogfood-spaces-kit.md)).
Additive, with one change of behaviour (under "Changed"): a member has one working claim link at a time.

#### Added

- `config.inviteRole` on `SpaceDO` (default `"admin"`, as before). With `"editor"`, a space is a group
  of equals: editors make invite, group and view links, add placeholders and name them, and make claim
  links for placeholders, all for their own role at most. Taking over a member who has joined,
  removing people, roles, the title and the info stay with admins.
- `config.claimRole` on `SpaceDO` (default `"admin"`, as before). Lowered together with `inviteRole`,
  that role also makes claim links for members who have joined (a new phone) or left, for their own
  role at most; never for the owner, themselves, or someone who was removed.
- Joining as a placeholder through an ordinary invite. The preview of a `personal` or `group` invite
  that works lists `placeholders` (`{ id, name }`, at or below the invite's role), and
  `POST /join { as }`, `joinSpace(link, name, { as })` and `useInvite().accept(name, { as })` join as
  that member instead of adding a new one. Only a placeholder can be taken this way; anyone who has
  joined answers `409`.
- `client.dispatch(kind, body, { id })`: an op id made beforehand (with `uid()`), for a body that
  depends on its own op's id.
- `peekSpace(id, reducer)`: a space folded from this device's storage without opening it (no socket,
  no client kept), for a list of spaces that shows something from each.

#### Changed

- One claim link per member works at a time: making a new one revokes any unused one for the same
  member, and joining as a placeholder through an ordinary invite revokes the claim link made for
  them. Before, every claim link ever made for someone stayed usable until it expired, and a later
  one would sign out whoever had joined with an earlier one.

#### Fixed

- `space.info` changed in a space that isn't shared yet is stored and shown, as `space.title` already
  was. The list of spaces (`useSpaces`) hears about both.
- A title or info change made on this device shows at once in `view.space`, like any other op, and
  goes away again if the server refuses it. Before, it showed only once the server had confirmed it.
- `status` goes to `offline` as soon as the browser says the network is gone, and the client connects
  again the moment it is back. Before, a phone that lost its network went on saying `live` until the
  socket noticed, which can take a minute.
- The server sends the new member list before the ops that changed it. A device that added someone by
  name used to lose them from `view.members` for a moment (its own unconfirmed op was dropped before
  the list that includes the person had arrived), and a form listing members flickered.

## 1.0.0

The first release. It replaces the pre-1.0 spike (cookie sessions through Better Auth and D1) and
shares no stored data with it.

### Identity

- No accounts and no sessions. A device makes a random member id and a secret key per space; the space
  stores only the key's hash. Requests send `Authorization: Bearer <memberId>.<key>`, sockets the same
  as a subprotocol. A 1.0 app needs one Durable Object class and nothing else: no D1, no secrets.
- The list of "my spaces" is the device's IndexedDB.
- A member can have several device keys. A device link (one use, one hour) adds a key;
  `createTransferLink` bundles one per shared space to move to another device.

### Members

- Placeholders (`member.add`): a name an admin adds before the person joins. The op's id is the member's id.
- Claim links: a personal invite bound to an existing member. Whoever opens it becomes that member; used
  for placeholders, and to get back in after losing a device (the old keys stop working).
- People who leave or are removed stay as tombstones (`status: "left" | "removed"`), so their names
  still resolve in old ops.
- Leave (`leaveSpace`), hand over (`space.owner`), delete for everyone (`deleteSpace`), export as JSON
  (`exportSpace`).

### For apps

- `SpaceDO`: `canApply(op, ctx)` with the author, the member list and earlier ops; `onApplied` and
  `migrations` for app-owned tables (in the same transaction as the op); `onRequest` for routes under
  `/api/spaces/:id/app/*`; `broadcast` for messages that aren't stored; protected `sql`, `member`,
  `members`, `space`; `config` for limits.
- Ops have a version field `v`. Kinds and versions the server doesn't know are rejected; reducers skip them.

### Other clients

- The client runs outside a browser: `configure({ baseUrl, storage })`. Storage is an interface
  (`SpaceStorage`); IndexedDB is the default, `fileStorage(dir)` from `spaces-kit/node` keeps
  it in files for Node 22+.
- Links as text: `parseLink`, `inspectLink`, `acceptLink`; `joinSpace`, `openViewLink` and
  `acceptTransfer` take a pasted URL. `createTransferLink({ spaceId })` for one space.
- `client.whenSynced()` for programs that do one thing and exit.
- `docs/protocol.md` in the repository describes the wire protocol for clients in other languages.
- `SpaceDO.alarm()` is reserved for the kit.

### Limits

- Op rate per member (token bucket; the client is told `busy` and retries), op log and database size
  caps, op body size in bytes, members per space, paged catch-up.
- New spaces are counted exactly, per IP per hour and in total per day, in one Durable Object of the
  app's class (`createLimit`). An optional Workers Rate Limiting binding covers previewing and joining.
- Nothing is stored for a space id until the space is created.

### Client

- Pending ops are ordered by a counter kept in IndexedDB, not the clock.
- Ops the server refuses are kept with the reason until dismissed.
- A missed message is detected (`prev` on every `ops` message) and fetched again.
- Server messages are handled one at a time; each op is sent once per connection.
- State is folded incrementally instead of from scratch on every change.
- `navigator.storage.persist()` is requested on the first write.
