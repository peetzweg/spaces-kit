# Wrapping up a space, later

Status: plan, not built. Written 2026-11-26.

## The problem

Most spaces have an end: the trip is settled, the list is done, the event is over. Today the only way out is `deleteSpace`. It is the owner's alone, instant, and has no undo. Members who were offline at that moment never get the last changes. Spaces nobody wraps up stay on the server forever.

## The idea

A space goes through three stages:

| Stage | What it means |
| --- | --- |
| **Open** | Normal use. |
| **Wrapped up** | Read-only for everyone. The owner can still reopen it. Every member sees "Wrapped up by Phil on 3 Jan, removed from the server on 2 Feb. Your copy stays on this device." View links still work. |
| **Removed** | `deleteAll()`: storage and any files (R2, once there are files) are freed. Each device keeps its local copy as a read-only archive, and can export it. |

The steps between them:

- **Wrapping up** is done by the owner (or admin+, configurable). The app decides when it is allowed, through a hook. For example, cost split allows it only when everyone is settled up, or asks "close anyway?".
- **The grace period** (default 30 days) gives offline members' devices time to sync the final state before the server copy goes. A Durable Object alarm removes the space when it ends.
- **Auto wrap-up for abandoned spaces.** After N months with no activity, set per app, the space is wrapped up on its own, with the same grace period. Opening it reopens it. Examples: a ride a few days after it ends; a holiday's photos some weeks after the holiday.
- **Export** is available to every member in the wrapped-up stage, not just admins. Apps can add their own format, e.g. a CSV of expenses, or a zip of the photos.
- **The removed id** keeps a one-row tombstone, so it can't be created again by someone who knew it. This closes the known gap in the README, and a single row is negligible.

## What it asks of 1.0 before tagging

**The alarm slot.** A Durable Object has exactly one alarm. This plan, and later end-time and expiry features, need the kit to own it. So:

- The kit should reserve `alarm()` now, instead of telling apps a subclass can use it, as the README did before this plan.
- Later, the kit offers apps something like `schedule(at, name)` with an `onAlarm(name)` hook, and multiplexes both onto the one alarm.

Everything else in this plan is additive: a stage column, a few system ops, an alarm, and a client flag. It can ship as 1.1 without breaking apps.

## Open

- Who may wrap up: the owner only, or admins too (configurable per app)?
- Is the grace period fixed by the kit or set per app? Should members be able to ask "keep it a bit longer"?
- Keep a removed space's archive in the device's IndexedDB forever, or let the app offer "remove from this device too"? (`forgetSpace` already exists.)
