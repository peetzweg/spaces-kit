# The spaces protocol (`spaces.v1`)

For writing a client in any language. The TypeScript client in `packages/spaces/src/client` is one implementation of this; the types are in `packages/spaces/src/protocol.ts`, and `apps/todo/scripts/e2e.ts` exercises all of it with plain `fetch` and `WebSocket`.

> **Experimental.** `spaces.v1` may still change. A breaking change will get a new subprotocol version and a note in `packages/spaces/CHANGELOG.md`.

Everything is JSON over HTTPS and one WebSocket per space, on the app's own origin (e.g. `https://my-app.example`). There are no cookies and no sessions. The API can be called from a web page on any origin (see "Calling from a web page"), so a frontend of your own doesn't have to be served by the app.

## Identity

- A **space id** is chosen by whoever creates the space: 8–64 characters of `A-Z a-z 0-9 _ -`. The kit's client uses 32 hex characters.
- A **member id** has the same shape. A **member key** is 32–128 characters of the same alphabet; use at least 32 random bytes, base64url.
- The client makes both, before the request that registers them (create or join), and keeps them. The space stores only `SHA-256(key)`. If the answer to a create or join is lost, send the same request again with the same id and key: it's answered the same and nothing is used twice. For a join that holds while the space remembers the link (see "Links: how many"). Once the link is forgotten the same request gets `403` like any unknown token, although the key it registered works: after a `403` for a join you sent before, ask `GET /ws` with that id and key before giving up.
- A member can have up to 10 keys, one per device. A device link adds one; an eleventh takes the oldest away: that key stops working, and the device that held it is told `replaced` on its next request. A socket that device already had open is not closed by this: it goes on reading and writing as that member until it drops. To sign every device of a member out at once, sockets included, use a claim link.

**Proving membership.** On HTTP requests:

```
Authorization: Bearer <memberId>.<key>
```

On the socket, as a second WebSocket subprotocol (browsers can't set headers there, and URLs get logged): `key.<memberId>.<key>`. A view link's token is sent the same two ways: `Authorization: View <token>`, or the subprotocol `view.<token>`.

## HTTP

All paths start with `/api/spaces/<spaceId>`. Success is `200` with `{ "ok": true, … }`. Failure is a status code with `{ "error": "a sentence for the user" }`.

| Request | Auth | Body | Answer |
| --- | --- | --- | --- |
| `PUT` (no further path) | none | `{ title, name, info?, memberId, key }` | `{ created, expiresAt? }`. Creates the space with that member as owner. `created: false` if it's a repeat by the same owner. `expiresAt`: when it will be deleted if nobody uses it (see "Unused spaces"). `409` if the id is taken (also by a space that was deleted, except by its own owner after it deleted itself as unused). `429` over the create limit, with `Retry-After` and `retryAfter`, both in seconds: when the next one will go through |
| `POST /preview` | optional | `{ token }` | `{ preview }`, see below. `404` for an unknown token or space |
| `POST /join` | optional | `{ token, name?, memberId, key, as?, switchMember? }` | `{ memberId, role, title, already? }`. The answer's `memberId` is who you are: for a claim or device link, or with `as`, it's the existing member, not the id you offered. `already: true`: you were in already (an ordinary invite opened again, or a device link of your own on a device that's in as you); nothing was used, and the offered key was **not** registered, so keep the key you have. `name` is required for a new member. `as` is the id of a placeholder from the preview: with an ordinary invite, join as that member instead of as a new one (`name`, if sent, renames them). `switchMember: true` (the boolean, nothing else counts): see "A link for another member". `403` unknown token; `as` names a member above the invite's role; "this space is full" for someone new when the space has as many members as it may or is full (see "A full space"), the link stays unused; or `switchMember` from the owner; `410` used / revoked / expired (see "Links" for what revokes one, and how long a dead link is remembered); `409` with `code: "other-member"`: you are in the space already and the link is for another member (nothing was registered, the link is unused); `409` without a `code`: the offered member id is taken (offer another), or `as` isn't a placeholder (any more); `400` a view link or a missing name |
| `POST /invites` | member | `{ role?, kind?, forName?, note?, memberId? }` | `{ token, invite }`. `kind`, a string: `personal` (default), `group`, `view`, `device`; anything else is `400`. Admins only (or the app's `inviteRole` and up, for their own role at most), except `device`, which any member makes for themselves; a device link keeps no `forName` and no `note`. `memberId` with `personal` makes a claim link, and revokes any unused claim link for the same member. For a placeholder, whoever may invite; for a member who has joined or left, admins (or the app's `claimRole` and up, for their own role at most), and for one who was removed, admins only. Never for the owner or yourself. Links are counted (see "Links: how many"): `409` you, or the space, have as many links that still work as there may be; `403` "this space is full" for an invite or a view link once the space is at its size cap (a device link and a claim link are still made); `429` with `Retry-After` and `retryAfter` (seconds) made too fast, any kind |
| `GET /invites` | whoever may invite | | `{ invites }`: those that still work, without device links. An admin gets everyone's; anyone else the ones they made. Each is `{ id, kind, role, memberId?, forName?, createdBy, createdAt, expiresAt, usesLeft }` |
| `DELETE /invites/<inviteId>` | its maker, or admin | | Revokes it. View-link sockets on it are closed. Admins revoke others' links for roles below their own |
| `POST /leave` | member | | Leaves. The owner can't (`403`). A device that's out already gets `403` with a `code` (see "Refusals") |
| `DELETE` (no further path) | owner | | Deletes the space and all its data. Sent again after it worked, it answers the same |
| `GET /export` | admin | | A JSON document: `{ format: "spaces-kit/export@1", space, members, ops }` |
| `GET /ws` | member or view | | The WebSocket. Without an `Upgrade` header it's a probe: `426` you'd get in; `403` or `404` you wouldn't, final only with a `code` (see "Refusals") |
| any `/app/…` | member or view | app-defined | The app's own routes |

Sending `Authorization` with `/preview` and `/join` tells the space this device is already a member: the preview then includes `member`, joining with an ordinary invite is a no-op that returns the existing membership, and a link for another member is refused (below). A client that holds a membership of the space MUST send it with `/join`.

### A link for another member (protocol change, 2026-12-11)

A device or claim link continues as the member it was made for, and a client stores the `memberId` the answer names. So a link from someone else could turn the device that opened it into its sender: any member, a viewer too, makes a device link, and a member who opened one sent to them had their new key registered under the sender. Since 2026-12-11:

- **The space refuses.** When `POST /join` carries the `Authorization` of an active member and the link is for another member, the answer is `409` with `{ error, code: "other-member" }`. No key is registered and the link stays unused, so it still works for whoever it was meant for.
- **A device link is never an exception.** It adds a device to the member who made it, and nobody else has a use for it.
- **A claim link is one only with `switchMember: true`** in the body: the person's own word that they want to be that member on this device from now on (they were added by name, and joined as a second person by mistake). The claim then goes ahead as any claim does. Without valid `Authorization` a claim link works as before: that is what it is for.
- **Never the owner.** `switchMember` from the space's owner is refused: `403`, "you are this space's owner: hand the space over first, then switch", nothing registered, the link unused. The owner can't leave a space either, for the same reason: with the owner's key dropped, nobody could delete the space or hand it over. After `space.owner` the device is an admin's and may switch.
- **A client MUST NOT replace a membership it holds with another member's**, whatever the answer says, unless the person asked for exactly that: it keeps the member id and key it has. It SHOULD tell them in plain words ("This link is for another member of this list. You are already in it as Anna."), and before sending `switchMember` it SHOULD say what happens: the device stops being the member it was, and unless that member has another device, nobody can act as them again.
- **A client MUST NOT send `switchMember` for a device link, nor when it is the owner, and MUST NOT act on the answer as if it had.** A server from before 2026-12-11 registers the offered key under the link's member whatever is sent, so the flag must never be what makes a client drop the key it holds. The preview says both before anything is sent: `invite.kind`, and `member.role`.
- The preview shows the case before anyone presses anything: `member` (who this device is) and `invite.memberId` (who the link is for) are both there and differ.

### Refusals: what's final

An error body is JSON, `{ error, code? }`. A `code` is the space's own verdict on the credentials sent, and only then is a refusal final:

| Status | `code` | Meaning |
| --- | --- | --- |
| `403` | `removed` | This member left or was removed |
| `403` | `replaced` | This device's key was taken back: the member was claimed on another device (or has too many) |
| `403` | `revoked` | The view link was revoked or ran out, or whoever made it can't stand behind it any more |
| `404` | `deleted` | The owner deleted the space. With `why: "unused"`: the space deleted itself, because nobody used it (see "Unused spaces") |
| `409` | `other-member` | On `POST /join` only. The link is for another member than the one this device is (see "A link for another member"). Final for this link on this device: don't send it again. It says nothing against the membership the device has, which works as before: keep its key, change nothing stored, and tell the person |

A key that was taken back is remembered so its device can be told (`replaced`, `removed`): the newest 20 per member, which covers every device the last claim or removal signed out (10 at most). A device that comes back with an older one gets `403` without a `code`, or `removed` if the member is out.

A `403` or `404` without a `code`, an HTML page, a `5xx` or no answer is not a verdict: a firewall, a deploy that points at the wrong place, or an unknown key all look like that. Stay offline, keep the data, and ask again later with a growing delay. A space a client once stored as out of reach is worth asking again when it's opened. On a socket the space had let in, close codes `4003` and `4004` are verdicts too.

**Preview**: `{ status: "ok" | "used" | "revoked" | "expired", member?, space?: { title, info, members }, invite?: { role, kind, invitedBy?, forName?, memberId?, note?, expiresAt } }`. `space` and `invite` are present when the link works (or you're a member). `invite.memberId` means joining continues as that existing member. `placeholders?: [{ id, name }]` comes with an ordinary invite (`personal` without `memberId`, or `group`) that works: the members added by name that nobody has joined as, at or below the invite's role. A joiner who is one of them sends that id as `as`.

## Links

| Link | Meaning |
| --- | --- |
| `<origin>/join/<spaceId>#<token>` | An invite, claim, device or view link. Which one is in the preview (`invite.kind`, `invite.memberId`) |
| `<origin>/transfer#<spaceId>.<token>,<spaceId>.<token>,…` | One device-link token per space. Redeem each with `POST /join` (no `name`) |

### The installed app's first address (protocol addition, 2026-11-30)

On iOS an app added to the Home Screen has storage of its own (nothing of Safari's comes along) and links open in Safari, so a client there can't redeem a link the person was holding. What comes along is the manifest's `start_url`. A Safari tab may point it at `<start_url>#handoff=<secret>`, where `<secret>` is 32 random bytes (base64url) the tab keeps, and leave a transfer link under it with the server:

| Request | Auth | Body | Answer |
| --- | --- | --- | --- |
| `PUT /api/spaces/handoff` | none | `{ id, proof, blob }` | `{ expiresAt }`. Kept for an hour from this write, replacing what was there. `403` if one is there under `id` that was left with another `proof`; `410` with `code: "taken"` once it has been taken; `429` over 60 writes an hour from one address |
| `POST /api/spaces/handoff/take` | none | `{ id }` | `{ blob }`, once. `404` nothing there (none yet, or over an hour old); `410` taken already |

`id`, `proof` and the key are SHA-256 of `"spaces-kit handoff " + label + ":" + secret` for the labels `id`, `proof` and `key`, base64url without padding (the key raw, for AES-GCM). `blob` is base64url of a 12-byte IV followed by the AES-GCM ciphertext of the transfer link (`<origin>/transfer#…`, with any further comma-separated parts the app adds). The server keeps the hash of `proof`, never the secret; it can't read the link. The installed app reads the secret from its own address, takes the blob and redeems the link like any transfer link: it's another device of the same member.

Tokens are in the fragment, so a browser never sends them to a server; a client reads them from the text. To accept a view link, don't join: connect the socket with the token.

Lifetimes: `personal` one use, 7 days; `group` 50 uses, 24 hours; `view` 30 days, any number of watchers; `device` one use, 1 hour.

A device link, and so each pass in a transfer link, is for the member who made it and nobody else: redeem one only for the person who made it, on another device of theirs. The space refuses it from a device that is in the space as someone else (see "A link for another member").

A link is checked each time it's used, not only when it's made: whoever made it must still be in the space and still allowed to hand out what it gives. Otherwise it reads as `revoked`. So removing someone (or their leaving) ends every link they made, and an editor's claim link for a member who has since become an admin or the owner is dead. A claim link continues as the member with the role they have when it's used.

### Links: how many (protocol addition, 2026-12-11)

A link is a row the space stores, so links are counted like everything else in it. The numbers are the kit's defaults; an app can change them.

- **Invite, claim and view links that still work**: 20 per member who made them, 200 in the space. "Still work" is what `GET /invites` lists for an admin and what `/join` would take: not used up, expired or revoked, and made by someone who is still in the space and may still make such a link (a link of someone demoted since reads as revoked, and doesn't count; it works again if they are promoted back before it runs out, and may then put them one over their number). One more is refused with `409` and a sentence saying which of the two it was; it goes through once one is used, runs out or is revoked (`DELETE /invites/<inviteId>`). A new claim link for a member takes the place of the one before, so it never counts twice.
- **Device links** are counted apart, so the lowest role can't use up what inviting needs: 20 that work per member. One more is not refused: it revokes that member's oldest. Nor is one refused for the space's size. Of all the limits here only the rate refuses a device link, so a client that makes them without being asked (for the installed app) must expect a `429` now and then.
- **Rate.** Making links, of any kind, is counted per member like pushing ops (120 a minute, bursts of 600), in a count of its own. Over it: `429` with `Retry-After` and `retryAfter`, in seconds. The count is kept in memory: it starts over when the space has been idle long enough to hibernate.
- **A full space** (at its size cap) takes no new invite and no new view link: `403`, "this space is full". A device link and a claim link are still made there: nothing is ever deleted from a space, so a full one stays full, and its members still get a second device and a way back in after a lost phone. Each member's are bounded by the counts above, but a member who leaves or is removed leaves their dead device links behind (up to about 37 KB each member, measured), so a full space can still grow by that much for every past member an admin brings back with a claim link.
- **Dead links are remembered for a while**, so a late click is told what happened (`410`, and `status` in the preview): 30 days after they would have expired; a device link one day. Of the links one member made, the newest 100 dead ones are remembered at most. After that a link is unknown: `403` on `/join`, `404` on `/preview`, and a view link's `403` comes without a `code`.

## The socket

`GET /api/spaces/<spaceId>/ws` with subprotocols `spaces.v1` and the credentials. The server answers with `Sec-WebSocket-Protocol: spaces.v1`. Every message is a JSON object with a `t`. Ignore values of `t` you don't know.

Client to server:

| Message | Meaning |
| --- | --- |
| `{ t: "hello", since }` | Sent first, on every connection, and again to resync. `since` is the highest `seq` you have (0 for none) |
| `{ t: "more", since }` | Ask for the next page of ops after `since` |
| `{ t: "push", ops: [op, …] }` | At most 100 ops; the rest come back as `busy` |

Server to client:

| Message | Meaning |
| --- | --- |
| `{ t: "welcome", me, role, title, info, members, seq, expiresAt?, push? }` | The answer to `hello`. `me` is your member id (`""` on a view link). `seq` is the last seq in the log now. `members` is empty for view links unless the app shows it. `expiresAt` (members only): while nobody has used the space, when it will be deleted for that. `push` (members only, when the server sends pushes): see "Push notifications" |
| `{ t: "ops", ops, prev, more? }` | Ops in `seq` order. `prev` is the seq just before the first one. If `prev` is higher than your last seq, you missed something: discard the message and send `hello` again. If `more` is true, send `more` with your new last seq. A view link in a space that doesn't show viewers its members gets `member.add` and `member.name` with an empty body |
| `{ t: "ack", ids }` | These op ids are in the log. The ops themselves arrive (to everyone, you included) in an `ops` message sent just before |
| `{ t: "reject", id, reason }` | Refused for good. Drop the op and tell the user why |
| `{ t: "busy", ids, retryAfterMs }` | Too fast. Nothing is wrong with these ops: push them again after the wait |
| `{ t: "members", members }` | The member list changed |
| `{ t: "app", data }` | Sent by the app's server code; never stored |
| `{ t: "expiry", expiresAt: null }` | The space has just been used: it won't be deleted for being unused. Members only |

Close codes: `4003` removed, never a member, key replaced, or the view link stopped working; `4004` the space was deleted (`GET /ws` says whether it was unused: `why`). Don't reconnect after either. After a `4003`, `GET /ws` with the same credentials says which (`code`, see "Refusals"): `replaced` means a claim link for this member was opened on another device. Anything else: reconnect, `hello` with your last seq, and push again whatever wasn't acked.

## Ops

What a client pushes:

```json
{ "id": "3f0c…", "kind": "todo.add", "v": 1, "body": { "text": "milk" }, "at": 1795680000000 }
```

- `id`: 8–64 characters, unique, made by the client. A UUID. Pushing the same id twice stores it once and acks it both times, so retrying is always safe.
- `kind`: a letter, then up to 63 of `a-z A-Z 0-9 _ . -`. Kinds starting with `space.` or `member.` are the kit's; the rest belong to the app.
- `v`: the body's version, an integer from 1. Leave it out for 1.
- `body`: any JSON, at most 16 KB encoded (in bytes).
- `at`: the client's clock in milliseconds. For display only.
- `seen` (optional): the highest `seq` this client had when it made the op. Not stored and not sent back. The app's server may use it to refuse a change made without having seen a newer one (see "Conflicts"). Send it: a client that doesn't gets the last-writer-wins of before.

What comes back in `ops` messages adds `author` (the member id, set by the server) and `seq` (the server's order, from 1).

**State** is a fold over the ops in `seq` order. A client keeps the confirmed ops, folds them, and applies its own not-yet-confirmed ops on top, in the order it made them. Skip kinds and versions you don't know, but keep them.

**An app's client MUST NOT skip its own app's ops silently.** When the fold skips a confirmed op of the app's kinds (anything outside `space.` and `member.`) because it doesn't know the kind or the version, or can't read the body, the server took something this client can't: its state may be wrong. It MUST look for a newer version of itself right away, and SHOULD switch to it at the next moment that doesn't interrupt anyone. If there is none, it MUST say so where the space is shown, quietly ("A few entries need a newer version"). Informational kit ops never count (below). Open Cost Split counts them in its fold as `unread` and shows the line in the group (`src/ui/Newer.tsx`); its rules for when an update may be switched in are in `src/platform/updates.ts`.

The kit's own ops (`space.title`, `space.info`, `space.owner`, `member.add`, `member.name`, `member.role`, `member.remove`) and who may push them are in the README. They're stored with the fields the kit knows and nothing else, names as cleaned. The app may refuse them too (a currency that can't change once there are expenses). Their effect on the member list arrives as a `members` message; a client doesn't need to fold them. The `members` message is sent before the `ops` message carrying the op that caused it.

### A full space, and renames (protocol change, 2026-12-11)

A space is **full** once its log holds as many ops as it may (100 000) or its database is as big as it may be (100 MB). Nothing is ever deleted from a log, so a full space stays full. Every op counts toward both, the kit's own too, and until 2026-12-11 the kit's own were not held to them: a viewer could fill a log with renames of themselves. Now:

| In a full space | |
| --- | --- |
| An op of the app's | `reject`, "this space is full" |
| `member.add`; `member.name` for yourself | `reject`, "this space is full" |
| `space.title`, `space.info`, `member.role`, `member.name` for someone added by name, from an admin or the owner | Accepted while the **reserve** lasts: 1000 ops and 1 MB above the caps, for all of them together. Then `reject`, "this space is full". From anyone below admin (an editor who may invite, naming someone they added): `reject` at once |
| `member.remove` (removing someone, or leaving), `space.owner` | Always accepted: a full space can be cleaned up, left and handed over to someone who is or was in it (it takes no new member) |
| `POST /join` for someone new | `403`, "this space is full"; the link stays unused. A device link, a claim link and `as` (a name that was added before) still work: they add no one |
| `POST /invites` | At the size cap, no invite and no view link (`403`); a device link and a claim link are made |

**Your own name: 20 times a day.** `member.name` for yourself is accepted 20 times per member and day (UTC), in a space that isn't full. One more is a `reject` with the reason "you can change your name 20 times a day; try again tomorrow": drop it and say so, like any `reject`. The count is stored with the space, so it doesn't start over the way the op rate does. An admin naming someone they added by name isn't counted this way; it is an op like any other.

All of these answers are ones the protocol had: a `reject` with a reason to show, and `403` with a sentence. A client needs no new code for them, only to show the sentence.

Still written above the caps, the reserve aside, and held by the rate alone (which is kept in memory): `member.remove` and `space.owner`, and the line a claim link or `as` writes into the log when it's used (`member.join`, `member.claim`). Leaving happens once per member, and a name added before can be taken once. Whatever repeats needs the owner, an admin, or someone who may make claim links, so the lowest roles have no part in it; but an owner handing a space back and forth with a second member of their own, or an admin making and opening claim links in a loop, adds to a full log for as long as they keep at it.

### Joins and claims in the log (protocol addition, 2026-11-28)

Coming in through a link happens over HTTP (`POST /join`), but since 2026-11-28 the space also writes it into its own log, in the same transaction as the membership change, so everyone sees it. Joins from before then aren't in the log, and nothing is written for them afterwards.

| Kind | Body | When |
| --- | --- | --- |
| `member.join` | `{ by }` | Someone new joined through an invite or a group link |
| `member.join` | `{ by, was: "placeholder" }` | Someone took over a member who was added by name: with a claim link made for them, or with `as` and an ordinary invite |
| `member.join` | `{ by, was: "left" \| "removed" }` | Someone who had left or been removed came back through a claim link |
| `member.claim` | `{ by }` | A member who had joined continues on another device through a claim link ("a new phone"). The devices they had are signed out (`replaced`) |

- `author` is the member it's about: whoever joined, or whose place was taken. `by` is the member id of whoever made the link. `at` is when the link was used, by the server's clock. `v` is 1. The op `id` is the server's own (a UUID). The body has these fields and no others.
- A device link (your own other device, or a transfer link) writes nothing: nobody else is affected. Neither does a join that changes nothing: a retry, or opening an ordinary invite on a device that's in already.
- The `members` message comes first, then the `ops` message with the record, as for any kit op. On a claim, the old devices' sockets are closed (`4003`) after the record is stored; asked over `GET /ws`, they get `403` with `code: "replaced"`. Tell the person plainly that their link was opened on another device.
- A client can't push either kind ("only the space writes this").

**Informational ops.** `member.join` and `member.claim` are informational: written by the space, never pushed by a client, and nothing a client keeps depends on them (the member list arrives as `members`). A client that doesn't know them skips them, as it skips any unknown kind, and has lost nothing. A client that tells its user "some entries need a newer version" for skipped ops MUST NOT count these, and SHOULD count only kinds outside `space.` and `member.`: the kit's ops never need folding, so skipping one of them never leaves a client's state wrong. `INFORMATIONAL_KINDS` in `packages/spaces/src/protocol.ts` lists them.

## Conflicts

The log has one order, `seq`, and every client folds it the same way, so there is never disagreement about what the state is. What the kit doesn't decide is whether a change still makes sense when it arrives: an edit made offline three days ago, after someone else changed the same thing.

For that, an op carries `seen`. The rule is the app's, in its `canApply`; the smallest sound one, and Open Cost Split's:

> An edit of an item is refused when the item was changed after the edit's `seen`, by someone else. The author's own earlier changes don't count (a run of offline edits goes through), and an edit without `seen` is taken as before: the last one in `seq` order wins.

The server keeps, per item, the `seq` and author of the op that last changed it. A refused edit comes back as `reject` with a reason ("someone else changed this expense in the meantime"); the client keeps it among the rejected ops and shows it, and the newer version stays. In Open Cost Split this applies to `expense.edit`. Removing an expense is not checked this way: deleting something is meant whatever its last version was.

Who may change an item at all is the app's rule too. In Open Cost Split, since 2026-11-30, only whoever added an expense or payment changes or removes it, and the group's owner once that member has left or was removed (its [`docs/spec.md`](https://github.com/peetzweg/opencostsplit/blob/main/docs/spec.md) §5), so "someone else changed it" happens with edits the server took before then, or with the owner's fix of a gone member's entry.

**Members**: `{ id, name, role, status, joinedAt }`. `role` is `owner`, `admin`, `editor` or `viewer`. `status` is `active`, `placeholder` (added by name, hasn't joined), `left` or `removed`. The last two are kept so that names in old ops still resolve.

## Limits a client will meet

| | |
| --- | --- |
| Ops per push | 100 |
| Op body | 16 KB of JSON |
| Op rate per member | 120 a minute, bursts of 600; over it: `busy` |
| Catch-up page | 500 ops or about 1 MB; then `more` |
| Log | 100 000 ops or 100 MB per space, ops of every kind counted; then the space is full: app ops are rejected with "this space is full", and see "A full space" for the rest |
| Reserve of a full space | 1000 ops and 1 MB above the caps, for an admin's settings and role changes; removing someone, leaving and handing over are never refused for size. The megabyte is measured on the whole database, so device links, keys and joins written above the cap by any member use it up too |
| Your own name | 20 changes a day (UTC) per member; then `reject` |
| Members | 200 members and names added, together; then joining as someone new, coming back after leaving, and adding a name are refused ("this space is full"). People who left or were removed don't count, and stay in the member list |
| Links that work | 20 invite, claim and view links per member, 200 per space; then `409`. 20 device links per member; then the oldest is revoked. See "Links: how many" |
| Link rate per member | 120 a minute, bursts of 600, counted apart from ops; over it: `429` with `Retry-After`. Device links too |
| Links in a full space | No invite and no view link at the size cap: `403`, "this space is full". Device and claim links are made |
| Dead links remembered | 30 days past their expiry (device links: one day), and at most 100 per member who made them |
| Keys taken back remembered | The newest 20 per member; an older one gets no `code` |
| New spaces | 3 per IP address (IPv6: per /64) in any 60 minutes; then `429` with `Retry-After`. The day's total is only watched: past 2000 the Worker logs an alert, and nobody is refused |
| Unused spaces | Deleted 30 days after they were created on the server (see "Unused spaces") |
| Display names | 40 characters after cleanup |
| Space info | 2 KB of JSON |

These are the kit's defaults; an app can change the per-space ones.

## Unused spaces (protocol addition, 2026-12-01)

Creating a space is the one thing a stranger can make the server store, so a space nobody uses doesn't stay for good. The rule, the same for every client, since every client sees it:

> **A space is deleted 30 days after it was created on the server if, by then, nobody but its creator has ever joined it and no entry was ever added to it. A space that someone put real data in is never deleted for this.**

- **Joining counts.** Anyone coming in through a personal invite, a group link or a claim link, also as a name that was added for them, and also if they've left again since. Your own other device (a device or transfer link) is not someone else and doesn't count.
- **An entry counts.** Any op of the app's own: by default every kind outside `space.` and `member.`. In Open Cost Split, an expense or a payment, also one removed again later.
- **Setting a space up doesn't count.** The title (`space.title`), the app's info such as a currency (`space.info`), adding people by name before they join (`member.add`), renaming them (`member.name`), roles, removing a name, making or revoking invite and view links, someone watching through a view link, and ops the space refused.
- **When.** `expiresAt` is `created + 30 days`, in the create's answer and in `welcome`. Once the space is used it's gone from both, and members who are connected get `{ t: "expiry", expiresAt: null }`. It never comes back, and the date never moves.
- **Spaces from before this rule** (created before 2026-12-01) get the same rule, counted from the first time the space is opened after the rule was deployed (a socket, a preview, any request to it), never from when it was created: nobody's old space goes with less than 30 days' notice. One that's already used then (someone joined, or there are entries) is marked used and kept. One that's never opened again is kept as before.
- **Deleted** means everything the space stored is gone. What stays is that it was deleted and why: `GET /ws` and every other request for it answer `404` with `{ code: "deleted", why: "unused" }`; an open socket is closed with `4004`. The id stays taken, with one exception: the creator's own key may create it again (`PUT` with the same `memberId` and `key`), for a device that still holds entries it couldn't send in time. The space starts empty and that device sends everything it has again. The kit's client does this by itself (`revive`).
- **Apps can change it**, on the server: how long (`SpaceConfig.deleteUnusedAfterMs`, or `false` for never) and which ops count as use (`SpaceDO.countsAsUse`). Joining always counts. A client shows the date it's given and needs to know nothing else.

A client SHOULD tell people, where a space is created, that an unused one is removed after 30 days; SHOULD show the date while the space is unused; and when it's told `why: "unused"`, SHOULD say that the space was removed because nobody used it, rather than letting it disappear.

## Push notifications (protocol addition, 2026-12-20)

Optional: a server with VAPID keys set sends Web Push (RFC 8030, encrypted per RFC 8291, signed per RFC 8292) to the devices that ask for it. A client that never asks gets nothing and needs none of this.

| Request | Auth | Body | Answer |
| --- | --- | --- | --- |
| `GET /api/spaces/push` | none | | `{ publicKey }`: the VAPID public key (base64url, uncompressed P-256 point) to subscribe with. `501` when the server doesn't send pushes (no keys, or keys or a subject it can't use) |
| `PUT /api/spaces/:id/push` | member | `{ endpoint, keys: { p256dh, auth }, vapid }`: the browser's `PushSubscription.toJSON()` plus the key it was made with | `{ ok }`. Replaces this device's subscription in the space (one per member key), and takes the endpoint away from any other key that had it. `400` an endpoint that isn't https on a known push service, at most 2048 bytes, or keys that aren't a P-256 point and 16 bytes; `409` with `code: "push-key"`: made for another key, subscribe again with the current one; `501` not set up |
| `DELETE /api/spaces/:id/push` | member | | `{ ok }`, also when there was nothing to delete, and also on a server that answers the other two with `501`. A key that no longer works gets `403` with the same `code` as any other request would (`removed`, `left`, …) |

A subscription belongs to the member key that saved it, and goes with it: a removal, leaving, a claim on another device or the oldest key being trimmed deletes it. The push service saying it's gone (`404`, `410`) does too, and so does being refused (any other `4xx` but `429`) in five batches in a row that span at least three days; a push it takes starts that count again. When every push of a batch of more than one is refused with `401` or `403`, on every push service, nothing is counted: that is the server's key pair, not the subscriptions. A `429`, a `5xx` or no answer drops that push, which isn't retried.

**In `welcome`**, on a member's socket when the server sends pushes: `push: { endpoint, vapid }`. `endpoint` is the first 16 hex digits of the SHA-256 of the endpoint the space has for this key, or `null` for none (also when it was made for an older key); `vapid` is the current public key. A client that wants pushes compares its own subscription and `PUT`s only when they differ; one that doesn't want them `DELETE`s only when `endpoint` isn't `null`.

**The push.** The body is aes128gcm, one record, always 4000 bytes, so its size says nothing. Headers: `TTL` (a day by default), `Urgency` when not `normal`, and `Topic`, an HMAC of the space id and the app's tag with the subscription's `auth` secret, so a newer push from the same space replaces one still waiting and the push service can't link devices by it. The plaintext is JSON with everything under one key:

```jsonc
{ "spacesKit": {
    "v": 1,
    "space": { "id": "…", "title": "Groceries" },   // title: a hint
    "to": "<member id of this device in the space>",
    "author": { "id": "…", "name": "Alice" },       // name: a hint
    "tag": "todos",                                 // optional
    "seq": 42,                                      // the last seq after the batch
    "notices": [{ "data": { /* app-defined */ }, "ops": [ /* stored ops, with seq and author */ ] }],
    "truncated": 1                                  // optional: notices that didn't fit
} }
```

What the app's `notify` asked for decides `notices`. When they don't fit, the carried ops go first, then notices from the end (`truncated`), then the title and name. `space.title` and `author.name` are hints: a later, end-to-end encrypted version may leave them out, so a client must manage without them. A client must ignore keys it doesn't know, here and at the top level.

The author of a batch is never pushed to, and neither is a member removed in it (their keys are gone before anyone is told). One push goes to each device per batch and tag. A member's batches push to others at most 10 at once, then 4 a minute, and the whole space's at most 30 at once, then 12 a minute; past either their ops are stored and synced as usual, without pushes. So someone joining and leaving in a loop silences the space's pushes until its budget refills, rather than buzzing everyone with each join.

## Calling from a web page

The API answers pages on any origin (CORS), so anyone can build a web frontend of their own for an app's spaces, served from wherever they like, the way they already could a CLI or a bot. Holding a key is what lets you in; the page it runs on doesn't matter.

- Every answer under `/api/spaces/`, errors included, has `Access-Control-Allow-Origin: *` and `Access-Control-Expose-Headers: Content-Disposition` (the export's file name). Never `Access-Control-Allow-Credentials`: there's nothing to send with `credentials: "include"`, and a browser refuses such a request against `*`.
- A preflight (`OPTIONS` on any path under `/api/spaces/`) is answered `204` with `Access-Control-Allow-Methods: GET, POST, PUT, PATCH, DELETE`, `Access-Control-Allow-Headers: Authorization, Content-Type` and `Access-Control-Max-Age: 86400`. It wakes no space.
- The socket needs none of it: browsers don't apply CORS to WebSockets, and the server doesn't check `Origin`. Credentials go in the subprotocol as above.
- The app's own pages, files and service worker get no CORS headers: another origin can call the API, not read the app.

An app may narrow this to some origins or turn it off (the kit's `handleSpacesApi(…, { cors })`). That only changes what a browser lets a page read; it keeps out nothing that isn't a browser.

## Security notes

- **Nothing is ambient.** A request proves membership only with the key it carries (`Authorization`, or the socket's subprotocol). The server sets no cookies and reads none, so a page on another site can't act as a visitor who uses the app: it would need their key, which lives in the app's own storage on its own origin, out of the page's reach. Opening the API to every origin is safe for that reason, and would not be if a cookie or session were ever added. Don't add one.
- **A frontend holds your keys.** Whatever client you use, a page, a CLI, a bot, sees the keys of the spaces you use with it and can do whatever you could. Use one you trust, as with any client; the app's own pages and a third party's don't share storage.
- **A link doesn't change who a device is.** Opening a link someone sent must never cost a device the membership it has: the space refuses to register a key under one member for a request that proves it is another (`other-member`), and a client keeps the key it holds (see "A link for another member"). The one way across is a claim link with `switchMember`, which a client sends only on the person's own word. This rests on the client sending its `Authorization` with `/join`; one that doesn't is, to the space, a device that isn't in yet.
- **What a member can make a space store, and what not yet.** Ops of every kind count toward the log and size caps and are refused at them, the kit's own included, with a fixed reserve for an admin's (see "A full space"); a member's own renames are counted per day on top; links are held by the link caps, keys by 10 per member, keys taken back by 20 per member; someone new is refused once the space is full or has as many members as it may. Until 2026-12-11 links, the kit's own ops and joins were held by none of this. What is left, plainly:
  - **Under the caps, whoever may write can use up what everyone shares, at the rate.** An editor with the app's ops, as intended. One viewer with 20 renames a day, which is 13 years for a default log; viewers in numbers are faster, and whoever lets them in could do it without them. Whoever may invite, by joining and leaving in a loop through links of their own: two log lines and one past member each time, and as someone new each time they have the link counts of a new member (20 that work, 100 dead ones remembered), until the space is full. Past members aren't counted by the member cap and stay in the member list, which is sent whole in `welcome` and `members`; nothing but the log cap bounds how long that list gets.
  - **Above the caps, a few things are only slowed.** Removing, leaving, handing over and the log line of a claim are never refused for size (see the end of "A full space"). They take an owner, an admin or someone who may make claim links.
  - **The rate is kept in memory** and starts over when a space hibernates, for ops and for links. It slows; it bounds nothing by itself. What bounds are the caps and the counts above.
- **Another site's page can make its visitors' browsers call the API.** Any page could already send a blind `POST` (to `/preview`, `/join`, the handoff), without reading the answer; now it can send any request and read the answer. It still holds no one's key, so it can only do what a stranger may: create spaces, preview or join with a token it already has, leave and take a handoff. The limits count the address a request comes from, the visitor's, not the page: new spaces per IP per hour (3), previews, joins and handoffs taken per IP (the app's optional rate-limit binding), handoffs left per IP per hour (60). So one visitor can't do more than they could by themselves, but a busy page can spread requests over many visitors' addresses, the way a botnet could already. Nothing refuses everyone for that (since 2026-12-01 the daily total of new spaces only raises an alert in the Worker's logs); what such a flood leaves behind is unused spaces, which delete themselves after 30 days. Better protection for creating spaces (proof of work, or a challenge) isn't built yet.

## A minimal client

1. Parse the invite link: space id and token.
2. `POST /preview` to show what it's for.
3. Make a member id and key. Store them. `POST /join` with a name. Store the `memberId` from the answer with the key.
4. Open the socket with `spaces.v1` and `key.<memberId>.<key>`. Send `hello` with `since: 0`.
5. Fold the ops as they arrive; ask for `more` while told to.
6. To change something: make an op with a new id and `seen` (your last seq), show it, `push` it, keep it until it's acked or rejected.
7. If the socket is refused, ask `GET /ws` why, and give the space up only on a `code` (see "Refusals").
