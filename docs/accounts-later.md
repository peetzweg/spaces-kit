# Accounts, later: one home for all your invites

Status: plan, not built. Written 2026-11-25; updated 2026-11-26 for what 1.0 settled.

## The problem

Someone gets invited to five spaces and accepts all of them on their phone. Each space knows them only as that phone's key. On the desktop they're nobody, and the invites are used up. Most people never need more than one device, so 1.0 has no accounts. The kit must still allow adding them later without migrating every space.

## What 1.0 already does

- **Spaces don't know about accounts.** A member is a random per-space id. A device proves it's that member with a secret key; the space stores the key's hash (`kit_keys`). No sessions, no cookies, no D1: Better Auth and the guest-to-account rekey are gone from the kit, not just unused.
- **A member can have several keys**, one per device. Adding a device adds a key (a device link: one use, one hour, made by the member for themselves). No key is ever copied between devices.
- **The device-transfer link** is a bundle of device links, one per shared space, in a URL fragment.
- **Claim links** let an admin re-issue membership to a new device ("this is Anna again"); the member's old keys stop working.
- The list of "my spaces" is the device's IndexedDB. `space_index` in D1 is gone.

## The idea for accounts

- **Create an account later.** Sign in with GitHub, Google, email or a passkey. Signing up is never required to join. You make an account only when you want your spaces on another device, or a backup.
- **One Durable Object per account (`UserDO`)** is the account's keyring: the spaces the account is in, and a member key for each. Every signed-in device connects to it and gets the list live: a space joined on the phone appears on the desktop at once.
- **Hoisting.** When someone signs up, the device asks each of its spaces for a device link and redeems it with a new key that goes into the `UserDO`. The account is then one more "device" of that member, exactly like a transferred phone. A second device signs in and receives the keyring. Nothing changes inside the spaces, and there is nothing to rekey.

| Case | What happens |
| --- | --- |
| No account, one device (1.0) | The key lives in IndexedDB, next to the space |
| Move to another device (1.0) | A transfer link; the new device gets its own key per space |
| Account (later) | The `UserDO` holds a key per space and hands them to every signed-in device |

Lost device: sign in elsewhere; the account can ask each space to drop the lost device's key. Without an account, an admin sends a claim link.

Where auth lives: Better Auth (or anything else) would guard the `UserDO` only. It comes back as a separate, optional part (`spaces-kit/accounts` or its own package), with D1 only for apps that turn accounts on.

## Open, to decide when it's built

- **One account across all apps, or one per app.** The keyring works either way if keys are tagged with their app. One shared auth origin is needed for a single account across apps.
- **Do signed-in devices share the account's key, or each get their own from it?** Sharing is simpler (the keyring is the key). Own keys allow dropping one device. 1.0's limit of 10 keys per member is enough for either.
- **Keys at rest in `UserDO`.** Plain is fine while the server is trusted. If spaces get E2EE later, store the keyring encrypted with a key derived on the device.
- **The owner's lost device.** Nobody can make a claim link for the owner. Until accounts exist, the answer is a second device or handing the space over (`space.owner`). With accounts, the keyring is the backup.
