# Where we are, and what's next

Last updated 2026-12-08. Read this first when picking the work up again.

## Where we are: 1.1.0, the first release on npm

The kit's 1.0.0 was a private release (`@peetzweg/spaces-kit` on GitHub Packages); on npm the package is `spaces-kit`. Since 2026-12-01 the kit is MIT licensed and releases go to npm from `.github/workflows/release.yml`; what the changelog lists under "1.1.0" is the first npm release. The guide is the README; changes are in `packages/spaces/CHANGELOG.md`; the wire protocol in `docs/protocol.md`; decisions and measurements in `docs/spike-results.md` ("1.0").

In short: no accounts and no sessions (member ids and keys), placeholders, claim links, tombstones, leave / hand over / delete / export, an extension surface for apps (`canApply` context, app tables, app routes, op versions), limits, a sturdier client that also runs in Node, transfer links, a starter with a web app and a CLI, a release workflow.

Tests: e2e 159 checks (163 with `RATE_LIMIT_CHECK=1`), UI 59 checks, passing locally. Both suites also run against a deployed Worker (`BASE=https://…`).

## Open Cost Split: its own repo

Open Cost Split, the kit's first real app and its kitchen sink, moved to [github.com/peetzweg/opencostsplit](https://github.com/peetzweg/opencostsplit) on 2026-12-01, history included, and is deployed from there (https://app.opencostsplit.app). Until the kit is on npm it installs it as a packed tarball (its `vendor/`). What building it found in the kit is its `docs/dogfood-spaces-kit.md` ("Still open in the kit").

The 2026-11-28 review of the app (now in that repo) found the kit reusable as it stands: nothing in `packages/spaces/src` knows about expenses, currencies or balances; the only mentions are examples in comments.

## Frontend-agnostic apps (CLI, other clients): done in 1.0

An app's logic isn't tied to one frontend. A CLI, or a client someone else writes, joins the same spaces.

- **Server:** checks every op (`canApply`) and every request against a member key; knows nothing about the UI.
- **App structure:** ops, reducer and rules in a plain module (`src/notes.ts` in the starter); the Worker, the web app and the CLI import it.
- **Kit client:** `configure({ baseUrl, storage })`; storage is an interface, with IndexedDB by default and `fileStorage(dir)` for Node. Links are accepted as text (`parseLink`, `inspectLink`, `acceptLink`).
- **Phone and CLI as the same member:** "Use on another device or CLI" in the app makes a transfer link; `cli link '<url>'` redeems it and gets its own key per space. Later, with accounts, the CLI signs in to the account's keyring with a device-code flow.
- **Protocol doc:** `docs/protocol.md`.

Not checked: Node 22 itself (everything ran on Node 24). `fileStorage` doesn't lock its directory: two processes using the same one at the same time can overwrite each other's files.

## Push notifications: in 1.2 (unreleased, 2026-12-20)

Web Push from the space itself: a `notify` hook on `SpaceDO`, `spaces-kit/sw` for the app's service worker, a per-space, per-device switch in the client (README, "Push notifications"; design and review in `docs/push-plan.md`). Open Cost Split is the first app to use it. Not tried yet on real devices (iOS Home Screen app, Android Chrome); the tests run against an in-memory push service that decrypts what it gets.

Later: Declarative Web Push (iOS 18.4+, the notification shown without the worker), and with end-to-end encryption a `notify` that sees no plaintext (the push then carries the encrypted ops and the device writes the words).

## Next for the kit, in order

Kinds of app the kit should serve:
- **small, structured data** that a group edits: Open Cost Split (built and deployed, in its own repo), lists;
- **files**: a few photos or documents per member, shown to everyone;
- **live state**: positions on a map, what everyone is looking at, presence;
- **many small edits**: a board people draw on together.

Every feature below serves at least two of them.

1. **What the cost-split app turned up** and is still open (Open Cost Split's [`docs/dogfood-spaces-kit.md`](https://github.com/peetzweg/opencostsplit/blob/main/docs/dogfood-spaces-kit.md), "Still open in the kit"). First: a PWA scaffold in the starter, clients that close, joining as an op.
2. **Files in the space.**
   - Blobs in an app table, behind an app route (a file of a few MB; photos shrunk to ~400 KB on the device), with per-member quotas.
   - Links that work in `<img src>` without headers: short-lived signed URLs.
   - R2 later, only for groups too big for one object (10 GB per object; 5 GB per account on the free plan).
3. **Live channel.** Messages on the existing socket that are never stored: cursors, positions, "slide 12", typing.
   - Presence comes from the open sockets.
   - Each socket keeps its last value in its attachment, so a late joiner sees the current values and nothing touches SQLite.
   - The app decides whether view-link watchers receive it (positions on a map: yes).
   - Per-socket rate and size caps. Apps throttle: ~10/s for cursors while moving, one every few seconds for positions.
   - Check DO WebSocket billing against the pricing page; incoming messages are believed to count 20:1 as requests.
4. **Wrapping up a space** (read-only, grace period for offline devices, then removed to free storage; auto wrap-up of abandoned spaces): `docs/wrap-up-later.md`. It brings the kit's alarm multiplexing (an end time, expiry).
5. **Snapshots / compaction**: the state at seq N plus the ops after it, so a new device doesn't replay the whole log. An app with many small edits (a shared board) needs this first.
6. **Accounts** as a synced keyring (`docs/accounts-later.md`), then passkeys.

Design rule for every app: **offline first**.
- It loads with no network (service worker, local copy).
- Edits work offline and show at once.
- Changes not sent yet are shown quietly, on each entry ("Not sent yet"), not counted anywhere.
- `rejected` ops are shown, not dropped.
- Same-item conflicts: last writer wins. No character-level co-editing (that would need a CRDT; none of the apps needs it).

## Known gaps in 1.0

- The log caps (`maxOps`, `maxBytes`) have no test: nothing reaches 100 000 ops in a test run.
- Nobody can make a claim link for the owner. An owner who loses their only device loses the owner role for that space (the others keep working; nobody can delete it or make admins). A second device or `space.owner` prevents it; accounts fix it properly.
- A removed person can rejoin from a fresh browser through a group link someone else made, as a new member. The links they made themselves stop working when they're removed (review 2026-11-27); the others can be turned off from the list of links.
- The create limit counts by IP address (IPv6 by its /64): people behind one address share 3 new spaces an hour. The daily total (2000) only logs an alert since 2026-12-01, and never stops everyone; someone with many addresses leaves unused spaces behind, which delete themselves after 30 days (protocol, "Unused spaces"). Proof of work or Turnstile on the share button would be the next step if that ever isn't enough.
- Transfer links skip spaces that were never shared (they exist on one device only).
- One UI check failed once in 13 runs against production and not since: after a reload, bob wasn't shown the op the server had refused (it had been shown before the reload). Cause unknown; `ui-smoke.ts` now prints what the page showed if it happens again.

## Open questions

- View links: should watchers see member names? Now an app-level switch, `config.viewersSeeMembers`, default off. For cost splitting a view link is of little use without names.
- One account across all apps, or one per app (`docs/accounts-later.md`).

## Dev notes

- Port 5173 is often taken by another dev server; run this one with `pnpm -F todo exec vite --port 5174 --strictPort` and `BASE=http://localhost:5174`.
- e2e runs with tsx (`pnpm e2e`, or `pnpm -F todo exec tsx scripts/e2e.ts`): its last part imports the kit's TypeScript source.
- The suites create spaces, and creating is limited to 3 an hour per IP. A dev server on this machine isn't counted (the loopback address), so locally they run as often as you like; against a deployed Worker, more than three new spaces in an hour from your address get `429` and e2e says how long to wait.
- Deploy: `pnpm -F todo run deploy` (plain `pnpm deploy` is pnpm's own command).
- Usage: `CF_ACCOUNT_ID=<your account id> apps/todo/scripts/usage.sh [hours]` (the id is in `wrangler whoami`) (run `wrangler whoami` first if the token expired).
