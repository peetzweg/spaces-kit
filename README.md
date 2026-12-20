<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/hero-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="docs/brand/hero-light.svg">
    <img src="docs/brand/hero-light.svg" width="100%" alt="spaces-kit: shared spaces for local-first PWAs. Nobody needs an account.">
  </picture>
</h1>

<p align="center">
  <a href="https://www.npmjs.com/package/spaces-kit"><img alt="npm" src="https://img.shields.io/npm/v/spaces-kit?style=flat-square&label=npm&labelColor=0A0A0A&color=6E6E6E"></a>
  <a href="LICENSE"><img alt="MIT licensed" src="https://img.shields.io/badge/license-MIT-6E6E6E?style=flat-square&labelColor=0A0A0A"></a>
</p>

<p align="center">
  <a href="https://peetzweg.github.io/spaces-kit/">Website</a> · <a href="https://peetzweg.github.io/spaces-kit/docs/">Docs</a> · <a href="docs/protocol.md">Wire protocol</a> · <a href="templates/starter">Starter</a> · <a href="#faq">FAQ</a> · <a href="packages/spaces/CHANGELOG.md">Changelog</a>
</p>

Shared spaces for local-first PWAs, on Cloudflare Durable Objects. A space is a todo list, a group that splits costs, a trip being planned: something a few people change together. People join through invite links and pick a name. **Nobody needs an account.**

> **Experimental.** spaces-kit is young, and two real apps run on it so far (see [Built with spaces-kit](#built-with-spaces-kit)). The API, the wire protocol and the stored schema may still change. A breaking change gets a new major version and a note in the changelog, and majors may come often for a while: pin the version you build on.

The package is [`spaces-kit`](https://www.npmjs.com/package/spaces-kit) on npm, MIT licensed. This repo also holds its example app (`apps/todo`) and a starter to copy (`templates/starter`). Clients in other languages need only the wire protocol: [`docs/protocol.md`](docs/protocol.md).

```sh
pnpm add spaces-kit
```

## Built with spaces-kit

- **[Open Cost Split](https://opencostsplit.app)**: splitting costs with friends. Send the group a link, add what you paid, see who owes whom. A web app, a Worker and a CLI; [its code](https://github.com/peetzweg/opencostsplit) is open.
- **[Memory Mix](https://memorymix.pages.dev/)**: a few photos from each friend, made into a slideshow you watch together. It ends on the date you pick; [its code](https://github.com/peetzweg/memorymix) is open.

## Concepts

<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/architecture-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="docs/brand/architecture-light.svg">
    <img src="docs/brand/architecture-light.svg" width="100%" alt="How a space works: devices keep local copies in IndexedDB or files and sync ordered ops over WebSockets with one Cloudflare Durable Object and its own SQLite database.">
  </picture>
</p>

**Space.** One Durable Object with its own SQLite database: the members, the invites, and an append-only log of ops. An app needs one Durable Object class and nothing else. No D1, no KV, no secrets.

**Op.** Every change is a small record: `{ id, kind, body, v?, at }`. The device makes the id, so sending an op twice stores it once. The space gives each accepted op a `seq`. Every device folds the ops in `seq` order with the app's reducer and ends up with the same state.

**Local first.** A space starts on one device, in IndexedDB. It reaches the server when it's first shared. Writes show at once and sync when there's a connection; offline is the same code path.

**Member.** A row in the space: a random id, a display name, a role, a status. The id never changes, so apps can put it in op bodies (who paid, who it's assigned to).

| Status | Meaning |
| --- | --- |
| `active` | Joined, with at least one device |
| `placeholder` | A name an admin added ("Anna, not joined yet"). Nobody can act as them until they claim it |
| `left`, `removed` | Tombstones. The row stays, so old ops still show the name ("left, but still owes 12 €") |

**Member key.** What a device holds instead of a session. The device makes a random secret per space; the space stores only its hash. Requests send `Authorization: Bearer <memberId>.<key>`. A member can have several devices, each with its own key. The list of "my spaces" is the device's IndexedDB; the server has no such list.

**Roles.** `owner` > `admin` > `editor` > `viewer`. The kit enforces them for its own ops (inviting, removing, renaming, roles). What a role may do with the app's ops is the app's `canApply`.

**Links.** All look like `/join/<spaceId>#<token>`. The token is after the `#`, so it never reaches a server log. The space stores a hash of it.

<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/links-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="docs/brand/links-light.svg">
    <img src="docs/brand/links-light.svg" width="100%" alt="Invite links place the token after # so it never reaches server logs. Five kinds: personal (1 use, 7 days), claim (1 use, 7 days), group (50 uses, 24 hours), view (unlimited watchers, 30 days), device (1 use, 1 hour).">
  </picture>
</p>

| Kind | For | Lifetime |
| --- | --- | --- |
| `personal` | One person | One use, 7 days |
| `personal` with `memberId` (a claim link) | An existing member: a placeholder joining, or someone who lost their phone. Whoever opens it becomes that member; devices that held the member's keys before are signed out | One use, 7 days |
| `group` | A group chat | 50 uses, 24 hours |
| `view` | Anyone. They watch live but don't join: no member row, no name | 30 days |
| `device` | Yourself: another device of your own (see transfer links) | One use, 1 hour |

Admins make, list and revoke links, and hand out roles below their own. An app where everyone is equal (friends splitting costs) sets `config.inviteRole: "editor"`: then editors too make invite, group and view links, add placeholders, and make claim links for placeholders, for their own role at most, and list and revoke the links they made. Admins list and revoke everyone's.

A link is checked when it's used, not only when it's made: whoever made it must still be in the space and still allowed to hand out what it gives, or it reads as revoked. Removing someone (or their leaving) ends every link they made. `config.claimRole: "editor"` on top of that lets them make a claim link for someone who has already joined or has left, again for their own role at most: "send Anna her link again, she has a new phone".

A link never changes who a device already is. Opened on a device that's in the space as someone else, a device link is refused, and a claim link is too unless the person says they want to switch (see "Join flow"). And links are counted: so many that work per member and per space (see "Limits").

## Start a new app

Start from `templates/starter`. It is a complete small app (shared notes): Vite, React, a Worker, one `SpaceDO` subclass, `wrangler.jsonc`, and a CLI that uses the same spaces (`pnpm cli`). It depends on the published package, so it works on its own, outside this repo.

```sh
npx degit peetzweg/spaces-kit/templates/starter my-app   # or: cp -R spaces-kit/templates/starter my-app
cd my-app && git init
pnpm install
pnpm dev                                 # Worker and Durable Objects run inside Vite
pnpm run deploy                          # to Cloudflare; `wrangler login` first
```

Then rename it (`name` in `package.json` and `wrangler.jsonc`; the `NotesSpace` class in `worker/index.ts` and twice in `wrangler.jsonc`, before the first deploy) and replace `src/notes.ts` with your app's ops. The starter's own README lists its files.

**Working on the kit and an app together.** Check both out side by side and point the dependency at the kit's folder:

```json
"spaces-kit": "link:../spaces-kit/packages/spaces"
```

That uses the kit's TypeScript source directly: no build step, and Vite reloads on changes. Run `pnpm install` in the kit's checkout too (the kit's own dependencies resolve from there), and keep `resolve.dedupe: ["react", "react-dom"]` in the app's Vite config (the starter has it). Switch back to a version before deploying from CI.

The package has seven entry points:

| Import | Runs in | What |
| --- | --- | --- |
| `spaces-kit/protocol` | both | Types, roles, `cleanName`, limits. No dependencies |
| `spaces-kit/server` | Worker | `SpaceDO`, `handleSpacesApi` |
| `spaces-kit/client` | browser, Node | `SpaceClient`, sharing and joining helpers, the storage interface |
| `spaces-kit/react` | browser | `useSpace`, `useSpaces`, `useInvite`. React is an optional peer |
| `spaces-kit/node` | Node 22+ | `fileStorage(dir)`: the client's storage as files, for a CLI or a bot |
| `spaces-kit/handoff` | browser | Carries spaces from a Safari tab into the app installed from it on iOS, see "Another device" |
| `spaces-kit/testing` | Node 22.13+, tests only | The kit's server and client in one process, for your app's tests, see "Testing your app" |

## Server

```ts
import { handleSpacesApi, SpaceDO, type ApplyContext, type KitEnv } from "spaces-kit/server";
import type { Op } from "spaces-kit/protocol";

interface Env extends KitEnv {
  SPACE: DurableObjectNamespace<ExpenseGroup>;
  ASSETS: Fetcher;
}

export class ExpenseGroup extends SpaceDO<Env> {
  protected canApply(op: Op, ctx: ApplyContext) { /* … */ }
}

export default {
  async fetch(request, env) {
    return (await handleSpacesApi(request, env, env.SPACE)) ?? env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
```

`handleSpacesApi` answers `/api/spaces/*` and returns `null` for everything else. The routes are listed above the function in `packages/spaces/src/server/index.ts`. There are no cookies, so no CSRF surface: a request is let in only by the member key it carries. So the API answers pages on any origin (CORS, below), and the app's own pages and files, which never come through `handleSpacesApi`, get no CORS headers.

**CORS.** Every answer under `/api/spaces/`, errors included, has `Access-Control-Allow-Origin: *` (never with credentials), and preflights are answered without waking a space: anyone can build a web frontend of their own for your app's spaces, as they can a CLI or a bot. `handleSpacesApi(request, env, env.SPACE, { cors: { origins: ["https://example.com"] } })` allows only those origins, `{ cors: false }` none. That changes only what a browser lets a page read; it keeps out nothing that isn't a browser. The headers and the security notes are in `docs/protocol.md`. Don't add cookies or sessions to an app's routes under `/api/spaces/:id/app/`: they'd be open to every site.

### `canApply(op, ctx)`: which app ops are accepted

Required. Called for every op whose kind doesn't start with `space.` or `member.` (those are the kit's). Return `true` to accept. Return `false` or a string to reject; the string is shown to the author. A throw rejects the op as "invalid op" without affecting the rest of the batch.

```ts
protected canApply(op: Op, ctx: ApplyContext) {
  if ((op.v ?? 1) !== 1) return "unknown op version; update the app";
  if (RANK[ctx.author.role] < RANK.editor) return false;
  const b = op.body as { payer: string; total: number; shares: Record<string, number> };
  switch (op.kind) {
    case "expense.add": {
      const everyone = [b.payer, ...Object.keys(b.shares)];
      if (!everyone.every((id) => ctx.member(id))) return "someone in this expense isn't in the group";
      if (Object.values(b.shares).reduce((a, n) => a + n, 0) !== b.total) return "the shares don't add up to the total";
      return true;
    }
    default:
      return "unknown op kind; update the app";
  }
}
```

`ctx` has:

| | |
| --- | --- |
| `author` | The member pushing the op, with their role right now |
| `member(id)`, `members()` | Any member, tombstones and placeholders included. Use `isPresent(m)` for "still in the space" |
| `op(id)`, `authorOf(id)` | An earlier op from the log |

`this.sql` is the space's SQLite, for reading your own tables in the check.

`op.seen`, when the client sent it, is the highest `seq` it had when it made the op: what its author had seen. Use it to refuse a change made without having seen a newer one (`docs/protocol.md`, "Conflicts"). The kit's client always sends it.

### `canApplySystem(op, ctx)`: the app's say over the kit's ops

Optional. Called for `space.*` and `member.*` ops before the kit's own checks, which still apply. Return `true` to leave it to the kit, `false` or a string to refuse. For rules about the app's part of `space.info` ("the currency can't change once there are expenses") or about people ("not while they still owe").

### App tables: `migrations()` and `onApplied(op, ctx)`

To check an op against the current state ("does this expense exist?", "is the list full?"), keep that state in a table of your own.

```ts
protected override migrations() {
  // Each entry runs once per space, in order. Add entries; never edit old ones.
  return ["CREATE TABLE expenses (id TEXT PRIMARY KEY, payer TEXT NOT NULL, total INTEGER NOT NULL)"];
}

protected override onApplied(op: Op & { seq: number; author: string }) {
  if (op.kind === "expense.add") this.sql.exec("INSERT INTO expenses (id, payer, total) VALUES (?, ?, ?)", op.id, …);
  if (op.kind === "expense.remove") this.sql.exec("DELETE FROM expenses WHERE id = ?", …);
}
```

`onApplied` runs for each accepted app op, in log order, in the same transaction that stores the op. If it throws, the op is not stored and is rejected. Table names starting with `kit_` belong to the kit. The log stays the source of truth: clients never see your tables, they fold the ops.

### App routes: `onRequest(request, who, path)`

Requests to `/api/spaces/:id/app/*` arrive here after the kit has checked the caller. `who` is `{ member }` or `{ viewer: true }` (a view link). `path` is what follows `/app`. From the client: `api.app(spaceId, "/stats")`.

### The rest of the subclass surface

| | |
| --- | --- |
| `this.sql` | The space's `SqlStorage`. Read anything; write only your own tables |
| `this.member(id)`, `this.members()`, `this.space()` | Members; the space's `{ id, title, info }` |
| `this.broadcast(data, { viewers })` | Send `{ t: "app", data }` to everyone connected right now. Never stored. The client receives it in `client.onAppMessage(fn)` |
| `config` | Limits and switches, see below. `protected override readonly config = { ...SPACE_DEFAULTS, maxMembers: 50 }` |

### The kit's own ops

Pushed like any op, with `client.dispatch(kind, body)`.

| Kind | Body | Who |
| --- | --- | --- |
| `space.title` | `{ title }` | admins |
| `space.info` | `{ info }`: app-defined JSON, at most 2 KB, shown on the invite preview | admins |
| `space.owner` | `{ memberId }`: hand the space over; the old owner becomes an admin | owner |
| `member.add` | `{ name, role? }`: a placeholder. The op's id is the member's id | admins (or `config.inviteRole` and up) |
| `member.name` | `{ name, memberId? }` | yourself, 20 times a day (`SELF_RENAMES_PER_DAY`); for placeholders, whoever may add them |
| `member.role` | `{ memberId, role }` | admins, for roles below their own |
| `member.remove` | `{ memberId }` | admins; yourself (that's leaving) |

They go into the log like the app's ops and count toward `maxOps` and `maxBytes`. What a full space still takes of them is under "Limits".

Two more are written by the space itself, never pushed: `member.join` (`{ by, was? }`: someone came in through a link, as a new member, or taking over a placeholder, or back after leaving) and `member.claim` (`{ by }`: a member continues on another device; the old one is signed out). The author is the member it's about, `by` who made the link. They're informational: the member list doesn't come from them, a reducer can ignore them, and an app shows them in its activity feed if it likes. Details in `docs/protocol.md` ("Joins and claims in the log").

## Client

<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/lifecycle-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="docs/brand/lifecycle-light.svg">
    <img src="docs/brand/lifecycle-light.svg" width="100%" alt="Local-first lifecycle: 1. Start locally in IndexedDB, 2. Publish and share a link on first share, 3. Sync live or offline by folding confirmed ops in seq order with pending local ops on top.">
  </picture>
</p>

```ts
import { createLocalSpace, openSpace, shareSpace } from "spaces-kit/client";

const reducer = {
  initial: { expenses: [] },
  apply(state, op) { /* fold one op; return state unchanged for kinds and versions you don't know */ },
};

const space = await createLocalSpace("Lisbon trip", { info: { currency: "EUR" } });  // on this device only
const client = openSpace(space.id, reducer);
const id = await client.dispatch("expense.add", { … });   // stored, shown, synced when online
const { url } = await shareSpace(space.id, { name: "Phil", role: "editor", kind: "group" });
```

`client.view` (and `useSpace` in React) has:

| | |
| --- | --- |
| `state` | The reducer's fold of every confirmed op in server order, with this device's unconfirmed ops on top |
| `members` | The member list, with unconfirmed member changes applied. For a local-only space: you, and placeholders you added |
| `space` | The `LocalSpace` row: `id`, `title`, `info`, `shared`, `role`, `me` (your member id), `name` (yours here), `denied`, `viewToken` (set when this device only watches through a view link). A title or info change made here shows at once. `role` is unset until the space is shared: treat a local space as yours |
| `status` | `loading`, `local` (not shared), `connecting`, `live`, `offline`, `denied` (removed, or the space was deleted: `space.denied` says which, `unused` when it deleted itself). In a browser it follows the `online` / `offline` events, so it changes as soon as the phone knows |
| `pending` | How many ops still have to reach the server |
| `rejected` | Ops the server refused, with the reason. Kept across reloads until `client.dismissRejected(id)` |

Functions in `spaces-kit/client`:

| | |
| --- | --- |
| `createLocalSpace(title, { info, name })` | A space on this device. Your member id (`space.me`) exists from here on |
| `openSpace(id, reducer)` | The one `SpaceClient` for a space on this page. It stays open (and connected) until the page goes away or the space is forgotten |
| `peekSpace(id, reducer)` | `{ space, state, members, pending }` folded from this device's storage, without opening the space: for a list of spaces that shows something from each. It is what this device last saw; open the space to bring it up to date |
| `client.dispatch(kind, body, { v?, id? })` | Make a change. Returns the op's id. `id` (from `uid()`) only when the body depends on its own op's id |
| `publishSpace(id, name)` | Put a local space on the server; you become its owner |
| `createInvite(id, { role, kind, forName, note, memberId })` | An invite link. With `memberId`: a claim link |
| `shareSpace(id, { name, … })` | `publishSpace` then `createInvite` |
| `inviteFromLocation()`, `joinSpace(link, name, { as?, switchMember? })`, `openViewLink(link)` | The join side. `link` is the URL as text, or `{ spaceId, token }`. `useInvite` wraps these |
| `isOtherMember(error)` | Whether a join was refused because the link is for another member of a space this device is already in; then `error.member` is who this device is there. See "Join flow" |
| `parseLink(url)`, `inspectLink(url)`, `acceptLink(url, name)` | For links that arrive as text (pasted, scanned): read one, ask the space what it is, or just do what it's for |
| `configure({ baseUrl, storage })` | Only outside a page served by the app's Worker, see "Other clients" |
| `leaveSpace(id)`, `deleteSpace(id)`, `forgetSpace(id)` | Leave; delete for everyone (owner); drop from this device only |
| `exportSpace(id)` | A `Blob` of JSON: the space, members, every op (`SpaceExport`). Admins |
| `createTransferLink({ spaceId? })`, `transferFromLocation()`, `acceptTransfer(link)` | Another device, below |
| `api` | The HTTP routes one to one, including `api.invites`, `api.revokeInvite`, `api.app` |
| `store`, `onSpacesChanged(fn)` | This device's storage; a callback when the list of spaces changes |
| `client.whenSynced(timeoutMs)` | Resolves when connected, caught up, and nothing is left to send. For scripts; a UI watches `view` |

React (`spaces-kit/react`):

```tsx
const { state, members, status, pending, rejected, space, client } = useSpace(id, reducer);
const { spaces } = useSpaces();                                    // every space on this device
const { preview, loading, error, accept } = useInvite(spaceId, token);
```

The kit draws nothing. `apps/todo/src/App.tsx` has every screen once: list of spaces, a space, share, people, join, transfer.

### Join flow

`useInvite(spaceId, token)` fetches a preview without joining: the space's title and info, who invited, the role, the note, who it's for, how many are in, and whether the link still works. `accept(name)` joins (or, for a view link, starts watching). Call it from a button: joining on page load lets a link preview that runs scripts use up a single-use link.

Display names are free text, per space, not unique, at most 40 characters; control and text-direction characters are removed. People rename themselves with `member.name`, up to 20 times a day; one more is rejected with a sentence saying so, which lands in `rejected` like any refused op.

**A link for another member.** A device that's in a space stays who it is there. If it opens a link that is for another member (a device or transfer link someone else made, or a claim link), the space registers nothing, the link stays unused, and `joinSpace` / `accept` throw an error for which `isOtherMember(e)` is true: say it in plain words ("This link is for another member of this list. You are already in it as Anna."). The preview shows the case beforehand: `preview.member` and `preview.invite.memberId` are both set and differ. Without this, any member, a viewer too, could send a device link to the owner and have the owner's device become the sender's, its owner key gone.

For a claim link there is one way across, for someone who was added by name and then joined as a second person: `joinSpace(link, name, { switchMember: true })` or `accept(name, { switchMember: true })`. The device then is that member and drops the membership it had, so offer it only with a sentence about what happens (the todo app's join screen has one): unless the old member is on another device too, nobody can act as them again. Don't offer it to the owner (`preview.member.role`): the space refuses, and `joinSpace` throws "hand the space over first", because a space whose owner key is gone can't be deleted or handed over by anyone. A device link is never taken this way: the client doesn't send the flag for one, and doesn't act on it against an older server either.

### Placeholders and claim links

```ts
const annaId = await client.dispatch("member.add", { name: "Anna" });   // works offline; usable in op bodies at once
const { url } = await createInvite(spaceId, { memberId: annaId });       // Anna opens it and is that member
```

The same call for an active member is the lost-phone path ("this is Anna again"): the new device becomes the member and the old keys stop working, so say so where the link is made. It also brings back someone who left or was removed, as themselves. An admin can do this for roles below their own; with `config.claimRole` lowered, so can that role, for its own role at most and not for someone who was removed. Nobody can do it for the owner, so an owner should add a second device or hand the space over before changing phones.

One claim link per member works at a time: making a new one revokes the one before, so sending a link again is safe.

Someone who was added by name may arrive through an ordinary invite instead, a link dropped in a group chat. The preview of such a link lists the names nobody has joined as (`preview.placeholders`, only those the invite's role covers), and `joinSpace(link, name, { as: id })` or `accept(name, { as: id })` joins as that member instead of adding a second one. Only a placeholder can be taken this way, never someone who has joined.

### Another device

No account means a second device starts empty: a new phone, the installed app (which on iOS doesn't share storage with Safari), a CLI. `createTransferLink()` on the first device returns one link holding a one-hour, single-use pass for each shared space; `createTransferLink({ spaceId })` makes it for one space. On the other device, `acceptTransfer(link)` (from a button, or a CLI command) joins each space as the same member, with a key of its own. Both devices keep working. Spaces that were never shared aren't on any server and come back as `skipped`.

A transfer link is for the person who made it, and `acceptTransfer` only ever adds: a space the device is in already keeps the member and key it has. A pass of your own for such a space changes nothing and stays unused (it counts in `added`). A pass for another member of such a space (a transfer link someone else sent) is refused and left unused, and the result's `otherMember` lists those spaces, next to `added` and `failed`, so the app can say so. `createTransferLink` throws when no pass could be made, with the server's own sentence if it answered (links made too fast: a `429`), so show `e.message`. Word the screen that redeems one accordingly: the link says nothing about whose device it came from.

Give this a visible place in the app, so people find it when they need it. The todo app and the starter show a card, "Use on another device or CLI", with the link, a copy button and a QR code.

**The installed app on iOS** is the second device nobody thinks of: added to the Home Screen from Safari, it opens with storage of its own and none of Safari's spaces, and links tapped anywhere open in Safari, not in it. The kit carries the spaces over at install time (`spaces-kit/handoff`):

1. In the page's `<head>`, **instead of** a `<link rel="manifest">`: `<script>${handoffHeadScript({ manifests, href })}</script>` (`manifests`: every manifest the page may link, by its `href`). It adds the link: the plain manifest, and in a Safari tab on an iPhone or iPad a copy whose `start_url` ends in `#handoff=<secret>`. Safari takes the first manifest link it sees and reads it while the page loads: a link in the HTML is fetched at once and can't be changed afterwards, and a script module is too late.
2. In that tab, once there's something shared: `postHandoff(localStorage.getItem(HANDOFF_SECRET_KEY))`, and again before the hour is up while the tab is in use. It leaves a transfer link with the server, encrypted with a key made from the secret, for an hour; `{ taken: true }` once the installed app has it.
3. In the installed app, at launch: `handoffSecret(location.hash)`, then `takeHandoff(secret)` and `acceptTransfer(link)`. Clear the fragment from the address. This is the one place a link is redeemed without a press, and it is safe to: `acceptTransfer` never replaces a membership the device holds with another member's, so whatever the link carries, it can only add spaces.

The secret never leaves the phone (it's after the `#`), and what it unlocks works once, for an hour. Open Cost Split's [`src/platform/handoff.ts`](https://github.com/peetzweg/opencostsplit/blob/main/src/platform/handoff.ts) is a complete app side.

The first write on a device calls `navigator.storage.persist()`, so the browser is less likely to evict what hasn't synced yet.

## Push notifications

A member's devices can be told when something happens in a space while the app is closed: Web Push, from the space itself, with no push service of your own and no third-party SDK. It works in Chrome, Edge and Firefox, on Android, and on iOS 16.4+ in an app added to the Home Screen (not in a Safari tab).

**1. Keys.** Pushes are signed with a VAPID key pair, made once per app and kept as Worker secrets:

```sh
node -e 'import("spaces-kit/node").then(async (k) => console.log(await k.generateVapidKeys()))'
wrangler secret put SPACES_VAPID_PUBLIC_KEY
wrangler secret put SPACES_VAPID_PRIVATE_KEY
wrangler secret put SPACES_VAPID_SUBJECT   # mailto:you@example.com: who push services can reach
```

Without all three (or with a key or subject it can't use: the subject must be `mailto:` or `https:`) nothing is sent and the push routes answer `501`, so an app can ship the code first. Keep the pair: a new public key means every device subscribes again (the client does that by itself the next time the app opens).

**2. Who hears about what: `notify(ops, ctx)`.** Called once per stored batch (a push from a socket, a join, a leave), after everyone connected has the ops. Return a notice per thing to tell:

```ts
protected override notify(ops: readonly StoredOp[], ctx: NotifyContext): Notice[] {
  const added = ops.filter((op) => op.kind === "todo.add");
  if (!added.length) return [];
  const others = this.members().filter((m) => m.status === "active").map((m) => m.id);
  return [{ to: others, ops: added.map((op) => op.id), data: { added: added.length }, tag: "todos" }];
}
```

| Field | |
| --- | --- |
| `to` | Member ids. The author is always left out, and so is anyone without a subscription here |
| `data` | App-defined JSON for the service worker, which writes the words. Keep it small: a push holds about 3.9 KB |
| `ops` | Ids of ops in this batch to carry along, so the worker can render from the op itself. Dropped first when the push is too full |
| `tag` | Notices with the same tag show as one notification, replaced by the next. A batch is not a burst: five ops typed over two minutes are five batches, so give them one tag |
| `urgency` | `very-low`, `low`, `normal` (default) or `high` |

`ctx` is what `canApply` gets (`author`, `member(id)`) plus `space()`. What `notify` throws is logged; the ops are stored either way. One push goes to each device per batch and tag, holding every notice for it.

**3. The service worker** writes the notification, in the device's language, from what the space sent (`spaces-kit/sw`). With vite-plugin-pwa that's `strategies: "injectManifest"` and a worker of your own:

```ts
import { handlePush } from "spaces-kit/sw";

handlePush({
  render: (message, { shown }) => ({
    title: message.space.title ?? "Todo",
    body: `${message.author.name ?? "Someone"} added ${message.notices[0]?.ops?.[0]?.body.text ?? "something"}`,
    url: `/#/s/${message.space.id}`,
  }),
});
```

`render` may be async and must cope with `data` it doesn't know (a worker can be older or newer than the Worker). Nothing returned, or a throw: a plain notification with the space's title is shown, because iOS takes the permission away from an app whose push shows nothing. `shown` holds the notifications of this space and tag still on screen, to merge into ("Anna added 3 todos"). Tapping one focuses an open window and hands it the url (`onPushOpen`, below) instead of reloading the app; with no window open it opens the url. The app badge counts the kit's notifications on screen. Note that `handlePush` shows something for every push, the kit's or not (a generic "New activity" for others), since iOS requires it: an app with a push source of its own handles those in `render`'s `fallback` or before the kit's listener.

**4. The client.** Push is per space and per device, and asked for by the person:

| | |
| --- | --- |
| `pushAvailability()` | `unsupported` (no Web Push here, or the server has said it sends none), `install` (iOS in a Safari tab: add to Home Screen first), `denied`, `prompt` or `granted` |
| `enablePush(spaceId)` | Asks for permission if needed, subscribes and tells the space. **Call it straight from the click handler**, before any `await`: iOS refuses a permission prompt that isn't. → `on`, `denied`, `install`, `unsupported` (also: the server sends no pushes) or `failed` (the space, the key or the service worker couldn't be reached: the wish is kept and tried again at the next connect or `syncPush`) |
| `disablePush(spaceId)` | Stops this space's pushes to this device; the last one unsubscribes the browser |
| `preparePush()` | Fetches the key and waits for the service worker ahead of the click, so `enablePush` has nothing to wait for; then `syncPush` |
| `syncPush()` | **Call it when the app starts.** If any space wants pushes and the permission is there: makes sure the browser has a subscription for the server's key, and tells every such space about it over HTTP (only those not told yet), not just the ones whose socket is open |
| `onPushOpen(fn)` | A notification was tapped while the app was open: `{ spaceId, url }`. Route there (without it, a tap only focuses the open window) |
| `clearPushNotifications(spaceId?)` | Take a space's notifications off the screen, when its screen opens |
| `usePush(spaceId)` | React: `{ availability, wanted, enable, disable }`, and `preparePush` on mount |

What the device wants is kept with the space. On every connect the space says which subscription it has for this device (in `welcome`), and the client puts or deletes it only when that's out of date: a new push key, a browser that dropped its subscription. When the browser's subscription is replaced, every space that wants pushes is told (`syncPush`). Leaving a space deletes it; so does forgetting one, and when the space can't be reached then (offline), the browser's subscription is replaced instead, so the copy the space keeps stops working.

**What the push services see.** The message is encrypted for the device (RFC 8291) and padded to one size, so Google, Apple and Mozilla see neither what happened nor how much was said. They do see that a device gets a push, when, and from which server. The space keeps each device's endpoint next to its key; it goes when the key goes (removed, left, claimed elsewhere) or when the push service says the subscription is gone (`404`, `410`). `notify` runs on the server, so it can't survive end-to-end encryption as it is; carrying the ops in the push can, which is why it's there.

**Limits.** At most 40 pushes per batch (`maxPushesPerBatch`: the Free plan allows 50 outgoing requests per incoming one, the Paid plan 10,000, so raise it there for big spaces), six at a time, 10 seconds each. One member's ops buzz others at most 10 times at once and 4 times a minute after that (`pushBurst`, `pushesPerMinute`); past it their ops still sync, nobody is buzzed. The whole space's ops buzz at most 30 times at once and 12 a minute (`spacePushBurst`, `spacePushesPerMinute`), so people who keep joining can't each bring a budget of their own. The price: someone joining and leaving in a loop with a group link spends the space's budget, and the space is quiet until it refills (a few minutes after the loop stops). Quiet was chosen over noisy: a flood of "X joined" on everyone's phone is the harm; the ops themselves still sync. A push waits at the push service for a device that's off for up to a day (`pushTtlSeconds`); one the push service refuses with a `429` or a `5xx` is dropped, not retried, and a subscription it refuses (any other `4xx`) in five batches in a row, over at least three days, is deleted: in a two-person space nothing else could tell it apart. Every push of a batch of several refused as unauthorized (`401`, `403`) everywhere counts for nobody: that's the server's key, not the devices. A deleted subscription comes back by itself: the next `welcome` tells the device the space has none. Subscriptions may point only at known push services (`PUSH_HOSTS`, `pushHosts`).

## Other clients: a CLI, a bot, someone else's app

The server doesn't care what's on the other end. It checks every op in `canApply` and every request against a member key. So keep the app's ops, reducer and rules in a plain module with no React and no DOM (`src/notes.ts` in the starter): the Worker, the web app and anything else import the same file.

The kit's client runs in Node 22+ as it is (global `fetch` and `WebSocket`). Tell it where the server is and where to keep its data:

```ts
import { acceptLink, configure, openSpace } from "spaces-kit/client";
import { fileStorage } from "spaces-kit/node";
import { homedir } from "node:os";
import { join } from "node:path";

configure({ baseUrl: "https://my-app.example", storage: fileStorage(join(homedir(), ".my-app")) });

const [spaceId] = await acceptLink(pastedUrl, "Phil");   // a transfer link, an invite, a claim, a view link
const client = openSpace(spaceId!, reducer);
await client.dispatch("expense.add", { … });
await client.whenSynced();
client.close();
```

- `configure` is once per process. In a browser page served by the app's Worker, nothing needs configuring.
- **A web frontend of your own**, on any origin: the same client in a page served from anywhere, with `configure({ baseUrl: "https://my-app.example" })` (storage stays the browser's IndexedDB, on the page's origin). The API sends CORS headers for that. `apps/todo/scripts/e2e-cors.ts` does it in headless Chrome: two pages on another origin create, invite, join and sync.
- `fileStorage(dir)` writes `device.json` and one JSON file per space, readable by the user only (they hold member keys). It rewrites a space's file on each change and expects one process at a time: right for a CLI, not for a busy server. For anything else, implement `SpaceStorage` (15 methods, in `client/store.ts`).
- **The same person on phone and CLI:** the app shows a transfer link, the CLI redeems it. `templates/starter/cli/index.ts` is a complete example in about 120 lines: `link`, `join`, `ls`, `show`, `add`, `watch`.
- **A client in another language** needs none of this package: `docs/protocol.md` describes the endpoints, the auth, the socket messages and the op format.

## Testing your app

`spaces-kit/testing` runs your real `SpaceDO` subclass and the kit's client in one Node process: the Durable Object over Node's own SQLite, the Worker reached through `fetch`, sockets in memory. No Cloudflare, no browser. Load its module hook first (it stands in for `cloudflare:workers`):

```sh
node --import spaces-kit/testing/register --test        # or tsx, for tests in TypeScript
```

```ts
import { device, serve, until } from "spaces-kit/testing";
import { NotesSpace } from "../worker/index.ts";

serve(NotesSpace);                                   // the Worker answers at BASE
const anna = await device(), ben = await device();   // each its own client and storage
const space = await anna.createLocalSpace("Groceries", {});
const { url } = await anna.shareSpace(space.id, { name: "Anna", kind: "group" });
await ben.joinSpace(url, "Ben");
```

`req`, `Sock`, `space` and `join` talk to the same server over plain HTTP and sockets, the way a client in another language would. `setOffline(true)` and `setIntercept(fn)` cut the network or answer for it; `serve(...)` returns the namespace, with `restart(id)` (the object wakes again over the same database) and `db(id)`. Only for tests: importing it replaces `globalThis.Response`, and `serve` replaces `fetch` and `WebSocket`. It adds no dependencies to an install.

## Changing ops later

Ops are stored forever and replayed on every device, including ones running an old build.

- **Versions.** When a body changes shape, write the new shape with `client.dispatch(kind, body, { v: 2 })`. `v` missing means 1.
- **The server rejects what it doesn't know.** `canApply` should refuse unknown kinds and versions, so deploy the Worker before the client that writes them. A client older than the Worker never writes them.
- **Reducers skip what they don't know** and return the state unchanged. The op stays in the device's log, so after the app updates, the fold picks it up.
- Kinds starting with `space.` or `member.` are the kit's; unknown ones are rejected.
- Messages on the socket have a `t`; clients ignore values of `t` they don't know. The socket subprotocol is `spaces.v1`.

## Limits

Defaults, per space (`SPACE_DEFAULTS`); override `config` in the subclass.

| | Default | When it's hit |
| --- | --- | --- |
| `maxOpBytes` | 16 KB of JSON, in bytes | Rejected: "body too large" |
| `opsPerMinute`, `opsBurst` | 120 per minute, 600 at once, per member | Not rejected: the client is told `busy`, keeps the ops, and sends them again |
| `maxOps` | 100 000 ops in the log, of every kind | The space is full: app ops rejected, "this space is full". What else a full space takes is below |
| `maxBytes` | 100 MB of SQLite (log and app tables) | Same |
| `maxMembers` | 200 members and placeholders | Joining as someone new, coming back after leaving, and adding a name refused. People who left or were removed don't count |
| `maxLinks` | 200 invite, claim and view links that still work, per space | One more is refused (`409`) until one is used, runs out or is revoked |
| `maxLinksPerMember` | 20 links that still work, per member who made them | Invite, claim and view links: one more is refused (`409`). Device links, counted apart: one more revokes that member's oldest |
| `viewersSeeMembers` | `false` | Whether view-link watchers get the member list |
| `inviteRole` | `"admin"` | The lowest role that may invite and add placeholders, see "Links" |
| `claimRole` | `"admin"` | The lowest role that may make a claim link for someone who has joined or left. Only counts for roles that may invite |

Fixed: 100 ops per push, 10 device keys per member (an eleventh takes the oldest key away; a socket that device has open lasts until it drops, and only a claim link closes it), catch-up in pages of 500 ops or about 1 MB, 100 dead links and 20 keys that were taken back remembered per member, a member's own name changed 20 times a day (`SELF_RENAMES_PER_DAY`), and the reserve of a full space (`FULL_RESERVE_OPS`, `FULL_RESERVE_BYTES`: 1000 ops and 1 MB above the caps).

**A full space** is one at `maxOps` or `maxBytes`. Nothing is ever deleted from a log, so it stays full; what it still takes is what it needs to be looked after, and nothing else:

| In a full space | |
| --- | --- |
| The app's ops | Rejected |
| `member.add`, and `member.name` for yourself | Rejected |
| `space.title`, `space.info`, `member.role`, `member.name` for a placeholder, from an admin or the owner | Accepted on the reserve: 1000 ops and 1 MB above the caps, for all of them together, then rejected. The reserve is small on purpose and fixed: enough to wind a space down (a last title, roles taken back), not somewhere to keep working. Its megabyte is measured on the whole database, so what any member still writes above the cap (device links, keys) uses it up too; removing people then still works, changing roles doesn't |
| `member.remove` (removing, leaving), `space.owner` | Always accepted, whatever the size: a full space can be cleaned up, left and handed over to someone who is or was in it (it takes no new member, so an owner who was always alone can only export and delete it) |
| Someone new joining | Refused (`403`), the link unused. Another device, a claim link and joining as a name added before still work |
| Making links | At `maxBytes`: no invite, no view link. Device links and claim links are made |

Every refusal is the sentence "this space is full", as a `reject` on the socket or a `403`, so an app that shows the server's sentences needs nothing new. An app's own `canApplySystem` runs before these checks, as before.

**Links** are rows the space stores, so they're counted. Making one, of any kind, is counted per member like pushing ops (`opsPerMinute`, `opsBurst`, in a count of its own; over it, `429` with `Retry-After`). "Links that still work" are the ones `api.invites` lists for an admin: a link whose maker left, was removed or was demoted below what it gives reads as revoked and doesn't count (after a demotion it works again if they are promoted back before it runs out). Device links are counted apart from the others because every member makes them, a viewer too, and an app makes them without being asked (a handoff for the installed app): they must not use up what inviting needs, so one more is never refused for how many there are or for the space's size. For being made too fast it is: `createTransferLink` and `postHandoff` throw that `429` like any call. A device link stores no name and no note. Links that are used, revoked or expired are remembered so a late click is told why, for 30 days past their expiry (device links: one day), and of one member's links only the newest 100 dead ones, so one member making and revoking links in a loop leaves nothing that adds up. (Whoever may invite can come back as someone new and start over with a count of their own. That is held by the caps: each new member is two lines in the log, and a space at `maxBytes` makes no invite.)

At the door:

- **New spaces** are the one thing a stranger can make the server store (in a space they made they're its owner, held to the caps above and to the reserve of a full space; what an owner can still add to a full log is at the end of this section), so they're counted: 3 per IP address (IPv6: per /64) in any 60 minutes, by default; over it, `429` with `Retry-After` (seconds), and the client's `isCreateLimit(error)` gives the minutes to show ("You can make another group in 23 minutes"). The count is exact. It lives in one small Durable Object of your class (named `kit:create-limiter`, not a valid space id) and costs one extra row written per new space; IP addresses are kept there for the hour they count in. The day's total is an alarm, not a wall: at 2000 (and each multiple) the Worker logs `{ event: "spaces.create.daily-alert", created, perDay, day }` at warning level for an alert to pick up, and creating goes on. Requests from the loopback address (a dev server on this machine) aren't counted. Change it: `handleSpacesApi(request, env, env.SPACE, { createLimit: { perIpPerHour: 10, perDay: 5000 } })`, or `createLimit: false`.
- **Unused spaces delete themselves** 30 days after they were created on the server, if nobody but the creator joined and nothing was added (the rule is in `docs/protocol.md`, "Unused spaces": other frontends see it). The space's alarm is set when it's created and checks again when it fires. `config.deleteUnusedAfterMs` changes the time (`false`: never), and `countsAsUse(op)` which ops count (default: the app's own, not `space.*` / `member.*`); joining always counts. The client keeps the date in `LocalSpace.expiresAt` while there is one, says `denied: "unused"` once it's gone, and puts a space back on the server by itself if this device still holds entries it couldn't send in time. Tell people where they create a space.
- **Previewing and joining** store nothing, so a rough limit will do: an optional [Workers Rate Limiting](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/) binding named `SPACES_ANON_LIMIT`, counted per IP. It is per Cloudflare location and approximate (measured: a 20-per-minute limit let 42 of 60 quick requests through), which is why it isn't used for creating.

```jsonc
"ratelimits": [{ "name": "SPACES_ANON_LIMIT", "namespace_id": "1002", "simple": { "limit": 120, "period": 60 } }]
```

Many people can share one IP (mobile networks, offices), so neither limit should be tight.

Nothing is stored for a space id that was never created: previews, joins and sockets for made-up ids are answered from an empty object. Deleting a space removes everything it stored.

The rate per member is kept in memory, for ops and for links, so it starts fresh once a space has been idle long enough to hibernate: it slows, and bounds nothing by itself. What bounds a space are the caps and the counts: the log and size caps for ops of every kind, with the reserve; 20 a day for a member's own name, stored with the space; the link caps; 10 keys per member; and no new member in a full space. Three things they don't bound, so you know:

- **The member list.** `maxMembers` counts who is in. People who left or were removed stay in the list (their names still resolve in old ops), and the whole list is sent to every device that connects. Whoever may invite can make it long by joining and leaving through links of their own, two log lines and one past member a time, until the log cap ends it.
- **A full log still grows, slowly, through what is never refused**: removing someone, leaving, handing over, and the line a claim link writes when it's used. Leaving happens once per member; what repeats takes the owner, an admin or whoever may make claim links, and goes at the op and link rate. But an owner handing the space back and forth with a second member of their own, or an admin making and opening claim links in a loop, can keep adding to it. The second costs more than its log lines: a member brought back who makes device links and leaves again leaves those rows behind, about 37 KB per past member (measured).
- **Under the caps, room is shared.** Anyone who may write uses up what everyone has, at their rate: editors with the app's ops, and a viewer with 20 renames a day.

## Not in 1.0

| | Why not yet |
| --- | --- |
| Accounts, passkeys | Not needed to join, and most people use one device. Later an account is a synced keyring of member keys (one `UserDO` per account); spaces won't change. Plan: `docs/accounts-later.md` |
| Ephemeral channel (presence, live positions, typing) | Needs client-to-server messages that are never stored, with their own rate limits. `broadcast` covers server-to-client today |
| Files on R2 | Photos don't belong in SQLite (5 GB per account on the free plan). Needs upload URLs and per-member quotas |
| Alarms (an end time), wrapping up a space | A space gets wrapped up (read-only, grace period), then removed to free storage: `docs/wrap-up-later.md`. A Durable Object has one alarm and the kit uses it (unused spaces) and will multiplex it, so **don't override `alarm()`** in a subclass |
| Snapshots and compaction | A new device replays the whole log. Fine up to the default caps; needed before raising them much |
| End-to-end encryption | Op bodies are opaque to the kit and tokens already sit in the URL fragment, so it fits later. `canApply` would then see ciphertext, which changes what the server can check |

Known gap: someone removed from a space can come back from a fresh browser through a group link someone else made, as a new member. With no accounts a fresh browser is a new person, so turn such links off when removing someone (`api.invites`, `api.revokeInvite`). The links the removed person made stop working by themselves.

## FAQ

### Is it local-first if a server orders the ops?

A space starts on one device, in IndexedDB, and reaches the server only when it's first shared. Every write shows at once and is kept on the device, online or not: offline is the same code path. The server adds one thing, the order. It gives each op it accepts a `seq`, and every device folds the ops in that order, so all of them end up with the same state.

### How are conflicts resolved? Is it a CRDT?

No CRDT, and no merge step. Two people who change the same thing offline both send their op. The app's reducer sees both, in `seq` order, and decides: one that sets a field keeps the later value. The server can also refuse an op in `canApply`, for example one made without having seen a newer change (`op.seen`), and the device that sent it is told why.

### Anyone with the link can join?

Yes: a link is a pass, so whoever holds it can use it while it works. That's why links are short-lived and counted. A personal link works once, for 7 days; a group link 50 times, for 24 hours; a device link once, for an hour. The token sits after the `#`, so it never reaches a server log, and the space stores only its hash. Admins see every link that works and can turn any of them off.

### No accounts: what if I lose my phone?

Your membership is a key on each of your devices. If you added another device with a device link, that one still works. If not, an admin of the space makes you a claim link (see "Placeholders and claim links"): opening it makes your new device you again, and the lost phone is signed out. A space you were alone in, on that one phone, can't be reached again.

Accounts may come later, as a synced keyring of member keys. Spaces won't change for it.

### What happens when someone is removed?

Their keys stop working and every link they made stops working. One gap is known: with no accounts, a fresh browser is a new person, so they can come back through a group link someone else made, as a new member. Turn such links off when you remove someone (`api.invites`, `api.revokeInvite`).

### Is it end-to-end encrypted?

Not yet. The server reads op bodies, which is how `canApply` can check them. The kit itself never looks inside a body, and tokens already sit in the URL fragment, so encryption fits later. The server would then check less.

### Is it tied to Cloudflare?

The server is, today: each space is a Durable Object. Clients aren't. The wire protocol, `spaces.v1`, is documented on its own ([`docs/protocol.md`](docs/protocol.md)), and a client in another language needs none of this package. For tests the server already runs in plain Node, over Node's own SQLite (`spaces-kit/testing`), but there is no adapter for another host yet.

### How is it different from Yjs or Automerge?

Those are CRDT libraries: they merge edits made at the same time, which a shared text editor needs. spaces-kit keeps one ordered log per space instead, and spends its effort on the part around sync: who is in a space, invite links, roles, a second device, all without accounts. For a list, a budget or a trip plan among friends, an ordered log is enough.

### Can a CLI or a bot join a space?

Yes. The kit's client runs in Node 22+ as it is and joins with a link, like a browser (see "Other clients"). [Open Cost Split](https://github.com/peetzweg/opencostsplit)'s CLI is built that way.

### Is it ready to use?

It's experimental, and two apps run on it: [Open Cost Split](https://opencostsplit.app) and [Memory Mix](https://memorymix.pages.dev/). The API, the wire protocol and the stored schema may still change; a breaking change gets a new major version and a note in the changelog. Pin the version you build on. Spaces already stored are migrated by the kit when they wake.

## This repo

The kit, its example app and the starter. Two real apps on the kit live in their own repos: Open Cost Split (a web app, a Worker and a CLI, at [github.com/peetzweg/opencostsplit](https://github.com/peetzweg/opencostsplit)) and Memory Mix (a shared slideshow app, at [github.com/peetzweg/memorymix](https://github.com/peetzweg/memorymix)).

| Path | What |
| --- | --- |
| `packages/spaces` | The package, `spaces-kit`. `CHANGELOG.md` is there |
| `packages/spaces/test` | The kit's own tests (`pnpm -F spaces-kit test`), on the same harness apps get as `spaces-kit/testing` (`src/testing`) |
| `apps/todo` | The example app, and the test bed: `scripts/e2e.ts` (protocol, and the kit's client in Node; 159 checks), `scripts/ui-smoke.ts` (the UI in headless Chrome, 59 checks) and `scripts/e2e-cors.ts` (the client in a page on another origin, against the built Worker; 15 checks) |
| `packages/install-guide` | `@spaces-kit/install-guide`: an animated "Add to Home Screen" guide for iOS and Android, as a web component. Independent of the kit; see its README |
| `templates/starter` | What a new app starts from: a web app and a CLI on one ops module |
| `scripts/check-starter.sh` | Packs the package, installs the tarball in a fresh copy of the starter, typechecks and builds it, starts its CLI |
| `docs/protocol.md` | The wire protocol, for clients in other languages |
| `docs/NEXT.md` | Where things stand and what's next |
| `site` | The website, plain files served by GitHub Pages (`.github/workflows/pages.yml`) |
| `docs/brand` | The mark, hero, and diagrams embedded in this README |

```sh
pnpm install
pnpm typecheck
pnpm -r test                               # unit tests; no server needed
pnpm dev                                   # the todo app on http://localhost:5173
pnpm e2e                                   # with the dev server running; runs with tsx
pnpm ui
pnpm -F todo build && (cd apps/todo && pnpm exec wrangler dev --port 5301 --ip 127.0.0.1)   # the built Worker, then:
BASE=http://127.0.0.1:5301 pnpm -F todo e2e:cors
scripts/check-starter.sh
```

Both suites take `BASE=https://…` to run against a deployed Worker. CI (`.github/workflows/ci.yml`) runs the typecheck, the unit tests, both e2e suites and the todo app's UI suite against `vite dev`, the cross-origin suite against the todo app's built Worker (`vite dev` adds CORS headers of its own) on every push to `main` and every pull request. Every step blocks. `RATE_LIMIT_CHECK=1 pnpm e2e` also checks the create limit, from a made-up address (a dev server on this machine isn't counted; against a deployed Worker it's your own, which then waits up to an hour for its next new space).

**Releasing.** Set the version in `packages/spaces/package.json`, add a section to `packages/spaces/CHANGELOG.md`, commit, then `git tag v1.2.3 && git push origin v1.2.3`. The workflow in `.github/workflows/release.yml` checks the tag against the version, runs the typecheck, the unit tests and the starter check, and publishes to npm with provenance. The install guide is released the same way with a tag `install-guide-v0.2.0`. Publish only through that workflow: `npm publish` from a checkout would ship exports that point at the TypeScript source (`pnpm pack` is what applies `publishConfig`).

**Contributing.** [CONTRIBUTING.md](CONTRIBUTING.md) says how to set up and what a pull request needs. A security problem goes to [SECURITY.md](SECURITY.md), not into an issue.

## License

[MIT](LICENSE)
