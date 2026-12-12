# Spike results

## Phase 1: local (`vite dev` with the Cloudflare plugin), 2026-11-09 ✅

Everything ran inside `vite dev`: Worker, Durable Objects and D1 in workerd, the same runtime as production. Two scripts check it:

- `apps/todo/scripts/e2e.ts`: the protocol, with simulated devices (cookie jars). **30/30 pass.**
- `apps/todo/scripts/ui-smoke.ts`: the real UI in headless Chrome, three users. **20/20 pass**, 3 runs in a row.

| Question | Result |
| --- | --- |
| Works with no account at all? | ✅ Lists and todos live in IndexedDB; nothing touches the server until you share |
| Share without signing up? | ✅ First share starts a guest session silently, puts the list on the server, makes a link |
| Friend joins by link, sees history, edits live both ways? | ✅ |
| Offline edits sync on reconnect, retries don't duplicate? | ✅ Client-made op ids + `ON CONFLICT DO NOTHING` |
| Roles enforced by the server? | ✅ Viewer can't write; editor can't remove others' todos or change roles; owner can |
| Role change applies on an open connection? | ✅ Role is read on every message |
| Guest → account keeps memberships? | ✅ Via `onLinkAccount` → `rekey` in each space; old socket closed with 4009 and reconnects as the account |
| Second device: guest there signs in to the existing account? | ✅ Memberships merge, higher role wins, no stray guest member |
| Removal? | ✅ Socket closed with 4003; the client's HTTP probe gets 403; gone from the index |
| Bundle sizes | Worker 785 KB (187 KB gzip; the free plan allows 3 MB compressed). Client 279 KB (89 KB gzip) |

Bug found and fixed: ops were shown before IndexedDB committed them, so a reload right after adding could lose one. They're now written first.

Observations:

- Better Auth 1.7 uses D1 directly; its schema is generated from the kit's options (`pnpm -F todo auth:schema`).
- 25 HTTP requests + socket opens for the whole e2e run (3–5 users). Consistent with the ~15 requests per active space per day estimate.
- The guest → account rekey is eager and best-effort: if a space's DO were unreachable at that moment, that one membership would stay on the deleted guest id. Options: `disableDeleteAnonymousUser` + a retry, or an alias table. Fine for now; logged as a known gap.

## Phase 2: on Cloudflare

Deployed 2026-11-09 to a workers.dev address (D1 `spaces-todo`, region EEUR).

- [x] `wrangler d1 create spaces-todo`, id in `wrangler.jsonc`, `pnpm -F todo db:migrate:remote`
- [x] `wrangler secret put BETTER_AUTH_SECRET`; `BETTER_AUTH_URL` in `wrangler.jsonc` vars is production, `.dev.vars` overrides it locally; `pnpm -F todo run deploy` (plain `pnpm deploy` is pnpm's own command)
- [x] Both scripts with `BASE=` the deployed address: **e2e 30/30, UI 20/20**, unchanged from local
- [x] Usage (`CF_ACCOUNT_ID=… apps/todo/scripts/usage.sh [hours]`). Both suites together (e2e: 5 devices; UI: 3 browsers, ~60 edits): **54 Worker requests, 0 errors**; D1 11 write queries / 31 rows written, 1 read query (the session cookie cache keeps auth checks off D1). App files aren't counted: only `/api/*` runs the Worker.
  - Whole deployment, 2026-11-09 to 2026-11-22 (both suites plus some manual use): Worker 74 requests, 0 errors. DOs: 69 requests, **1.35 s active time in total**, 145 rows written, 354 read, 100 outgoing socket messages. 3 objects with stored data (the API lists objects by hashed id only; `space_index` in D1 has the names)
  - Free-plan headroom: that's ~0.07% of one day's DO requests. Hibernation means open-but-idle sockets cost no duration
- [ ] GitHub OAuth app (callback `/api/auth/callback/github`), then Google
- [ ] **iOS installed PWA + OAuth redirect**: Home Screen apps have their own cookie jar; check the session lands in the app, not Safari

## v1 invite model, 2026-11-24

Decision: v1 is invite-only. No sign-in in the UI; guests are the only identity. Accounts stay wired on the server so a later "keep your spaces on all devices" sign-up moves everything over (already tested above). The todo app hides sign-in unless `?accounts=on`.

- Invites have a kind: **personal** (one use, 7 days; the default) or **group** (50 uses, 24 h). Admins list the working ones and revoke them. Re-opening your own link is a no-op and uses nothing.
- Joining a dead link says why: `410` "already used" / "revoked" / "expired"; unknown token `403`.
- Only roles below your own can be handed out by link (so only the owner makes admins), matching role changes.
- **Display names per space**, chosen when you share or join (free text, not unique, max 40 characters, control and text-direction characters removed); rename yourself any time (`member.name`). Identity underneath stays the id. A guest who later signs up keeps their name in each space: the account's name is never shown to the others.
- Invite links open a "Your name / Join" screen instead of joining on load, so a link preview that runs scripts can't use up a single-use link.
- `Origin` check on all `/api/spaces/*` requests, sockets included (browsers don't apply CORS to WebSockets).
- Each space migrates its own tables on wake (`meta.schema`), first used for the new invite columns.
- e2e **39/39**, UI **22/22** (twice). After the fixes from the review of 2026-11-24: e2e **46/46**.

Known gap: a personal link opened in Safari and then the app installed to the Home Screen: the installed app has its own cookies, so it's a different guest and the link is used up. Needs the "move to another device" link, or join from inside the installed app.

## 1.0, 2026-11-26

The kit became a package, `spaces-kit` 1.0.0, and changed shape underneath. What was decided and measured:

- **No sessions.** A device makes a member id and a key per space; the space stores the key's hash. Better Auth, D1 and the rekey are gone. A 1.0 app is one Durable Object class and static files; the Worker has no secrets and no environment variables. The guest and account results in phases 1 and 2 above describe the spike, not 1.0.
- **The device makes ids and keys, not the space.** That way a create or join whose answer was lost can be sent again with the same offer, and a local-only space already has its owner's member id (needed to say "I paid" before sharing).
- **Several keys per member, one per device.** A transfer link is a set of one-hour device links, so no key is copied anywhere.
- **Nothing stored for made-up ids.** The constructor only reads `sqlite_master`. In production, after 75 requests (preview, socket, join) to 25 random ids and a dozen test runs that create and delete their spaces, the Durable Objects API listed 42 objects, 2 of them with stored data (`hasStoredData`): the create limiter and one list left behind by an interrupted test run. Objects that only ran are listed but hold nothing, and `deleteAll()` on delete brings an object back to that. The listing lags by a minute or two.
- **Workers Rate Limiting bindings** (`ratelimits` in `wrangler.jsonc`) deployed on this account without complaint and work in `vite dev`. But they are per location, approximate, with 10 or 60 s windows, and Cloudflare's docs advise against per-IP keys. Measured in production with a limit of 20 per minute: of 60 creates sent one after another from one IP in about 20 s, 42 went through; a parallel burst of 40 all went through. Good enough for preview/join, which store nothing (`SPACES_ANON_LIMIT`, optional), not for creating spaces.
- **Creating spaces is limited by a Durable Object instead**: one object of the app's own class, named `kit:create-limiter`, counts per IP per hour (60) and in total per day (2000) in its own table. Exact, no extra class or binding, one row written per new space. A new space writes about 20 rows (index entries count), so the worst case from creation is some 40 000 rows a day, against the free plan's 100 000.
- **Deleting a Durable Object class** can't happen in the deploy that moves its binding to a new class (error 10061). It took two deploys: bind the new class while still exporting the old one, then the delete migration.
- **Bundle sizes** (todo app): Worker 39 KB (12 KB gzip), down from 785 KB with Better Auth. Client 247 KB (78 KB gzip) in the starter.
- **Usage** for the whole 1.0 session against production (about ten runs of each suite, 2026-11-26): Worker 959 requests, 0 errors; Durable Objects 1527 requests, 18.8 s active time, 24 065 rows read, 14 284 rows written. One e2e run writes about 3000 rows, nearly all from the check that pushes 720 ops to hit the rate limit; keep that in mind against the free plan's 100 000 a day.
- **Tests**: e2e **127/127** (130 with the create-limit checks), UI **50/50**, locally and against production. The log-size caps (`maxOps`, `maxBytes`) are the one limit no suite reaches.
- **The package from outside**: `scripts/check-starter.sh` packs the tarball, installs it in a fresh copy of `templates/starter` in a temp dir, typechecks and builds. Also run once by hand: the starter served from the tarball, and from a `link:` to this checkout, shared and joined in two browsers.

## 1.0, other clients, 2026-11-26

- The kit's client runs in Node unchanged apart from `configure({ baseUrl, storage })`: `partysocket/ws` picks up Node's global `WebSocket`, including the subprotocols that carry the member key. Run on Node 24; Node 22 has the same globals but wasn't tried.
- e2e has a Node-client section: a transfer link made by a browser-style device is redeemed by the kit's client with file storage, which then is the same member, pushes and receives live, and finds its data again from the files. e2e **138/138**, UI **53/53**.
- The starter's CLI was run from the packed tarball against a local starter server, with tsx and with plain `node` (type stripping): `link`, `ls`, `add`, `show`, `join --name`, `watch`, a viewer's write refused. `scripts/check-starter.sh` typechecks the CLI and starts it.

## Phase 3: portability

- [ ] celld + MinIO in Docker, same build, both scripts. Easier now: no Better Auth and no D1. Watch: hibernating WebSockets, `transactionSync`, the rate limit bindings (optional)
- [ ] Second app on the kit unchanged (cost split), in its own repo from `templates/starter`
- [ ] Optional: E2EE op bodies with the key in the invite link's fragment
