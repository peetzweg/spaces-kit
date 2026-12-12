# Durable Objects for shared, local-first PWAs

Research notes, 2–9 November 2026. The question: can friends share data in my PWAs (cost splitting, todo lists, and more to come) without me running a server, cheaply, privately, and with a way to self-host later?

These notes are from before 1.0 and are kept as they were. The "Auth" section describes the spike: 1.0 dropped Better Auth, D1 and accounts for member keys (see the README).

## Why Durable Objects fit

A Durable Object (DO) is a single-instance stateful object addressed by name, with its own SQLite (up to 10 GB), single-threaded execution, WebSockets with hibernation, and alarms.

| | VM + one database | One DO per space |
| --- | --- | --- |
| Isolation | `WHERE group_id = ?` everywhere; one miss leaks data | Separate SQLite per space; can't query another space |
| Concurrency | Transactions, locks | One request at a time per space; no races |
| Real-time | Add Redis pub/sub or a socket server | Sockets live next to the data |
| Idle cost | VM 24/7 | Hibernating spaces cost ~nothing |
| Ops | Patching, backups, scaling | None on Cloudflare |
| Delete / export | Cascades | One space = one object |

Where a regular server wins: queries across all spaces, familiar tooling, one-time schema migrations (DOs migrate on wake), a single very hot space (~1,000 req/s soft limit per object), and lock-in (see self-hosting below).

## Free tier (Cloudflare docs, read 2026-11-02)

Source: [pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/), [limits](https://developers.cloudflare.com/durable-objects/platform/limits/).

| Free plan, per day (resets 00:00 UTC) | |
| --- | --- |
| DO requests | 100,000 |
| Worker requests | 100,000 |
| Duration | 13,000 GB-s |
| SQLite rows read / written | 5M / 100,000 |
| Storage | 5 GB total per account |
| Objects | unlimited |

- Incoming WebSocket messages bill at 20:1; outgoing messages are free; hibernation-eligible idle objects aren't billed for duration.
- Over a limit, that operation type fails until reset. The PWA queues offline, so this degrades to "syncs later".
- Limits are **per account**, shared by every app on it.
- Paid: $5/month minimum; 1M DO requests and 5 GB-month included, then $0.15/M requests and $0.20/GB-month.
- Static assets are served without running the Worker (`run_worker_first: ["/api/*"]`).

Estimate: a 4-person space opened 3×/day per person ≈ 15 requests/day, so **~5,000–7,000 spaces active per day** on the free plan. To be measured in phase 2.

## Auth

Chosen: **Better Auth** (open source, runs inside the Worker, data in D1).

- 1.7.x talks to D1 directly: pass the binding as `database` (its Kysely adapter detects `batch`/`exec`/`prepare`). No Drizzle needed, despite older guides saying so.
- **Anonymous plugin** for "use it without signing in": a guest user with a placeholder email, no personal data.
- **Pitfall:** when a guest signs in or up, Better Auth creates/uses a *different* user and **deletes the guest by default**. It calls `onLinkAccount({ anonymousUser, newUser })` first (for `/sign-in/*`, `/sign-up/*`, OAuth `/callback/*`, magic link, email OTP, passkey). The kit uses that hook to rekey every membership before the guest is deleted. Tested.
- Login methods, cheapest first: email+password (no third party; a stand-in), GitHub OAuth (free), Google OAuth (free, more setup), passkeys and TOTP 2FA (free plugins). Email magic links/OTP need a sender: Cloudflare's Email Sending is Workers Paid only ([pricing](https://developers.cloudflare.com/email-service/platform/pricing/)); otherwise a third-party free tier.
- Session cookie cache (5 min) keeps most session checks off D1.

Considered and not chosen: invite-link-only auth with the group key in the URL fragment (most private, but no multi-device or recovery without extra work; still possible as the E2EE layer on top, see below); hosted auth (Clerk, Auth0): costs at scale and hands user identity to a third party; Better Auth's organization plugin for roles: it would split membership between D1 and the DO, while the DO can check roles atomically with each write.

## Roles

Owner / admin / editor / viewer, stored in each space's DO. Checked on every message (not cached on the socket), so a role change applies instantly. Ops carry their author in plaintext and the body is opaque to the kit, so roles keep working if bodies are later end-to-end encrypted. Reading is all-or-nothing with E2EE: removing someone properly then means rotating the key.

## End-to-end encryption (later)

Group key generated on the device, shared in the invite link's `#fragment` (never sent to the server), op bodies AES-GCM encrypted. The server enforces who may write via authenticated identity; it can't read content. Not in the spike; the protocol leaves room for it.

## Frameworks (what exists, November 2026)

| Layer | Option | Notes |
| --- | --- | --- |
| Thin DO helpers | PartyServer + partysocket | Rooms, routing, hibernation, reconnecting client. We use only `partysocket` on the client |
| | Cloudflare Agents SDK | `Agent` extends PartyServer's `Server` extends `DurableObject`; `setState` broadcasts + `useAgent()`. AI branding, general use |
| Sync engines on DOs | LiveStore | Event-sourced, SQLite in the browser, a DO per store. No roles or invites |
| | TinyBase | Official DO integration; light |
| | Yjs via y-partyserver | For collaborative text |
| Different stack, same features | Jazz | Groups, roles, invites, E2EE built in; self-host or Jazz Cloud; not DO-based |
| Portable runtimes | celld | See below |
| | Rivet Actors | Own API, runs anywhere; no DO-style WebSocket hibernation yet (per Rivet) |

Decision: plain DOs + our own small kit. The hard parts (accounts, guests, roles, invites, op log) are the same for all my apps and none of the sync engines include roles/invites. Plain DO APIs are also what celld supports best.

## Self-hosting: celld

[celld](https://github.com/denoland/celld) (Ryan Dahl, Apache 2.0, 0.1.0 in August 2026, ~0.6 beta now): self-hosted Workers + Durable Objects. Each DO is a "cell" with its own SQLite, replicated as LTX segments to an S3-compatible bucket before a write is acknowledged; the bucket also coordinates ownership (conditional writes), so there's no separate control plane. Failover by lease expiry.

- Supports module Workers, SQLite DOs, alarms, hibernatable WebSockets, service bindings/RPC, static assets, D1, KV, R2 (check current docs for Queues/Cron).
- Reads `wrangler.json`/`wrangler.jsonc`, **not `wrangler.toml`**; rejects unknown config keys.
- You bring: TLS reverse proxy, a private network between nodes (peer traffic is HTTP + HMAC), the bucket. No edge network or DDoS protection. Cache API always misses. "Part of" Web Crypto and Node APIs, so Better Auth needs testing there.
- Cost claim (disputed by Cloudflare): 100 always-active cells ≈ $415/month on Cloudflare vs ≈ $49 on a droplet + bucket; Cloudflare says ≈ $20.65 if mostly dormant.

Sources: [flaviocopes](https://flaviocopes.com/celld/), [DevClass](https://devclass.com/devops/2026/08/13/nodejs-creator-liberates-durable-objects-from-cloudflare-with-celld/5287580).

## How my apps map

| App | Space | Notes |
| --- | --- | --- |
| Todo (spike) | a list | |
| Cost split | a group | members, expenses, splits; balances folded on the client |
| An app with live positions | a trip | live positions broadcast only, never stored; an alarm closes it |
| An app that is mostly local | a shared item (and a per-user space for encrypted backup) | server only for sharing and backup |
