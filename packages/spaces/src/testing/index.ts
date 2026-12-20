/**
 * `spaces-kit/testing`: the kit's server and client in one Node process, for an app's own
 * tests. Serve the app's real `SpaceDO` subclass (`serve`), make devices with their own storage
 * (`device`), or talk to the server over plain HTTP and sockets (`req`, `Sock`, `space`, `join`).
 *
 * Node 22.13 or later (it uses `node:sqlite`). Load the module hook first, which stands in for the
 * runtime's `cloudflare:workers`:
 *
 *   node --import spaces-kit/testing/register --test        (or tsx, for tests in TypeScript)
 *
 * Only for tests: importing it replaces `globalThis.Response`, and `serve` replaces `fetch` and
 * `WebSocket` for the made-up origin `BASE`. Nothing else in the kit imports it.
 */
export * from "./harness.js";
export * from "./wire.js";
export * from "./push.js";
