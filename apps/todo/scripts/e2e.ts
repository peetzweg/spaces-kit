// End-to-end check of the protocol against a running server: several "devices" (each holding its own
// member ids and keys, like a browser's IndexedDB) talk to the real API and Durable Objects. Works
// against `vite dev` or a deployed Worker:
//   BASE=http://localhost:5174 pnpm e2e        (tsx: the last part imports the kit's TypeScript source)
// RATE_LIMIT_CHECK=1 adds last checks that use up an address's create limit for up to an hour (locally a made-up one).
import { createECDH, createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acceptTransfer, configure, inspectLink, joinSpace, openSpace, parseLink, store } from "spaces-kit/client";
import { fileStorage } from "spaces-kit/node";
import { todoReducer } from "../src/todo.ts";

const BASE = (process.env.BASE ?? "http://localhost:5173").replace(/\/$/, "");
const WS_BASE = BASE.replace(/^http/, "ws");
let requests = 0;
let failures = 0;
let checks = 0;

function check(name: string, ok: unknown, detail?: unknown) {
  checks++;
  console.log(`${ok ? "✅" : "❌"} ${name}${!ok && detail !== undefined ? `  → ${JSON.stringify(detail)}` : ""}`);
  if (!ok) failures++;
}

type Auth = { memberId: string; key: string };
const newAuth = (): Auth => ({ memberId: randomBytes(16).toString("base64url"), key: randomBytes(32).toString("base64url") });
const newSpaceId = () => randomUUID().replace(/-/g, "");

/** One browser: what it would keep in IndexedDB (an id and key per space), plus helpers. */
class Device {
  auth = new Map<string, Auth>();
  label: string;
  constructor(label: string) {
    this.label = label;
  }

  async req(method: string, path: string, body?: unknown, auth: Auth | undefined = this.auth.get(path.split("/")[3] ?? ""), headers: Record<string, string> = {}) {
    requests++;
    const res = await fetch(BASE + path, {
      method,
      headers: { ...(auth ? { authorization: `Bearer ${auth.memberId}.${auth.key}` } : {}), ...(body ? { "content-type": "application/json" } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data: Record<string, any> = {};
    try {
      data = JSON.parse(text);
    } catch {
      data = { text };
    }
    return { status: res.status, data };
  }

  /** Join the way the client does: offer an id and key, keep them if it works. */
  async join(spaceId: string, token: string, name?: string, offer = newAuth()) {
    const res = await this.req("POST", `/api/spaces/${spaceId}/join`, { token, name, ...offer });
    if (res.status === 200) this.auth.set(spaceId, { memberId: res.data.memberId, key: offer.key });
    return res;
  }

  socket(spaceId: string, protocols?: string[]) {
    const auth = this.auth.get(spaceId);
    return Socket.open(`${WS_BASE}/api/spaces/${spaceId}/ws`, protocols ?? ["spaces.v1", ...(auth ? [`key.${auth.memberId}.${auth.key}`] : [])], this.label);
  }

  /** Connected and caught up from seq 0. */
  async live(spaceId: string) {
    const s = await this.socket(spaceId);
    s.send({ t: "hello", since: 0 });
    await s.waitFor((m) => m.t === "welcome");
    return s;
  }
}

/** A sync connection that records everything the server says. */
class Socket {
  msgs: any[] = [];
  closed?: { code: number; reason: string };
  private waiters: (() => void)[] = [];

  private ws: WebSocket;
  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener("message", (e) => {
      this.msgs.push(JSON.parse(String(e.data)));
      this.waiters.splice(0).forEach((w) => w());
    });
    ws.addEventListener("close", (e) => {
      this.closed = { code: e.code, reason: e.reason };
      this.waiters.splice(0).forEach((w) => w());
    });
  }

  static open(url: string, protocols: string[], label: string) {
    requests++;
    const ws = new WebSocket(url, protocols);
    return new Promise<Socket>((resolve, reject) => {
      const s = new Socket(ws);
      ws.addEventListener("open", () => resolve(s), { once: true });
      ws.addEventListener("error", () => reject(new Error(`${label}: socket refused`)), { once: true });
    });
  }

  send(msg: unknown) {
    this.ws.send(JSON.stringify(msg));
  }

  push(...ops: unknown[]) {
    this.send({ t: "push", ops });
  }

  /** Waits for a message that matches. */
  async waitFor(pred: (m: any) => boolean, ms = 4000): Promise<any> {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      const hit = this.msgs.find(pred);
      if (hit) return hit;
      if (this.closed) return undefined;
      await new Promise<void>((r) => {
        this.waiters.push(r);
        setTimeout(r, deadline - Date.now());
      });
    }
    return this.msgs.find(pred);
  }

  acked = (id: string) => this.waitFor((m) => m.t === "ack" && m.ids.includes(id));
  rejected = (id: string) => this.waitFor((m) => m.t === "reject" && m.id === id);
  got = (id: string) => this.waitFor((m) => m.t === "ops" && m.ops.some((o: any) => o.id === id));
  /** The latest member list this socket was told. */
  members = (): any[] => this.msgs.filter((m) => m.t === "members" || m.t === "welcome").at(-1)?.members ?? [];
  membersWhere = (pred: (members: any[]) => boolean) => this.waitFor((m) => m.t === "members" && pred(m.members));

  async waitClosed(ms = 4000) {
    const deadline = Date.now() + ms;
    while (!this.closed && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
    return this.closed;
  }

  close() {
    this.ws.close();
  }
}

const refused = (p: Promise<Socket>) => p.then((s) => (s.close(), "opened"), () => "refused");
const op = (kind: string, body: unknown, extra: Record<string, unknown> = {}) => ({ id: randomUUID(), kind, body, at: Date.now(), ...extra });
const ops = (s: Socket) => s.msgs.filter((m) => m.t === "ops").flatMap((m) => m.ops);

// ------------------------------------------------------------------

const spaceId = newSpaceId();
const S = `/api/spaces/${spaceId}`;
const alice = new Device("alice");
const bob = new Device("bob");
const carol = new Device("carol");
const mallory = new Device("mallory");
const stranger = new Device("stranger"); // never joins anything

console.log(`Against ${BASE}, space ${spaceId}\n`);

// 1. Nothing exists, and nothing is stored, until someone creates a space --------------------------
check("an id nobody created previews as an invalid link (404)", (await stranger.req("POST", `${S}/preview`, { token: "x" })).status === 404);
check("…can't be joined (403)", (await stranger.join(spaceId, "x", "X")).status === 403);
check("…and has no socket, even with credentials", (await refused(stranger.socket(spaceId, ["spaces.v1", `key.${newAuth().memberId}.${newAuth().key}`]))) === "refused");
check("member routes without credentials are refused (401)", (await stranger.req("GET", `${S}/invites`)).status === 401);
check("a malformed space id is refused (400)", (await stranger.req("POST", "/api/spaces/short/preview", { token: "x" })).status === 400);

// 2. Create: the device makes its member id and key ----------------------------------------------
const aliceAuth = newAuth();
check("creating without a name is refused (400)", (await alice.req("PUT", S, { title: "Groceries", name: " ", ...aliceAuth })).status === 400);
check("creating with a too-short key is refused (400)", (await alice.req("PUT", S, { title: "Groceries", name: "Alice", memberId: aliceAuth.memberId, key: "short" })).status === 400);
const created = await alice.req("PUT", S, { title: "Groceries", name: "Alice", ...aliceAuth });
if (created.status === 429) {
  console.log(`⏳ this IP has used up the create limit (3 new spaces an hour); try again in ${Math.ceil((created.data.retryAfter ?? 3600) / 60)} minutes`);
  process.exit(2);
}
check("alice puts her list on the server and owns it, with no account or session", created.data.created === true, created);
alice.auth.set(spaceId, aliceAuth);
check("sending the create again (the answer got lost) is a no-op", (await alice.req("PUT", S, { title: "x", name: "Alice", ...aliceAuth })).data.created === false);
check("someone else can't take the id over (409)", (await mallory.req("PUT", S, { title: "x", name: "M", ...newAuth() })).status === 409);
check("the right member id with the wrong key gets no socket", (await refused(stranger.socket(spaceId, ["spaces.v1", `key.${aliceAuth.memberId}.${newAuth().key}`]))) === "refused");
check("…and no API access (403)", (await stranger.req("GET", `${S}/invites`, undefined, { memberId: aliceAuth.memberId, key: newAuth().key })).status === 403);

const a1 = await alice.socket(spaceId);
a1.send({ t: "hello", since: 0 });
const welcome = await a1.waitFor((m) => m.t === "welcome");
check("alice's socket is welcomed as owner, under the id her device made", welcome?.role === "owner" && welcome.me === aliceAuth.memberId, welcome);

// Ops made offline, pushed on reconnect, then pushed again (a retry).
const milk = op("todo.add", { text: "milk" });
const eggs = op("todo.add", { text: "eggs" });
a1.push(milk, eggs);
await a1.acked(eggs.id);
const stored = a1.msgs.find((m) => m.t === "ops");
check("accepted ops come back with a seq and `prev`, the seq before them", stored?.prev === 0 && stored.ops.map((o: any) => o.seq).join() === "1,2", stored);
check("…before the ack, so an acked op is always one the client already has", a1.msgs.findIndex((m) => m.t === "ops") < a1.msgs.findIndex((m) => m.t === "ack"));
a1.push(milk);
const reAck = await a1.waitFor((m) => m.t === "ack" && m.ids.includes(milk.id) && a1.msgs.filter((x) => x.t === "ack").length >= 2);
check("a retried op is acked but not stored twice (idempotent)", reAck && ops(a1).filter((o) => o.id === milk.id).length === 1, ops(a1));

// 3. Invites and joining -----------------------------------------------------------------------
const editorInvite = await alice.req("POST", `${S}/invites`, { role: "editor" });
const viewerInvite = await alice.req("POST", `${S}/invites`, { role: "viewer", kind: "group" });
check("owner makes a personal editor link and a group viewer link", editorInvite.data.invite?.kind === "personal" && editorInvite.data.invite?.usesLeft === 1 && viewerInvite.data.invite?.kind === "group", [editorInvite, viewerInvite]);
check("joining with a made-up token fails (403)", (await mallory.join(spaceId, "nope", "Mallory")).status === 403);
check("a non-member's socket is refused", (await refused(mallory.socket(spaceId))) === "refused");
check("joining without a name is refused (400)", (await bob.join(spaceId, editorInvite.data.token, "  ")).status === 400);
check("joining under an id that's taken is refused (409), and uses nothing", (await mallory.join(spaceId, editorInvite.data.token, "Mallory", { ...newAuth(), memberId: aliceAuth.memberId })).status === 409);
const bobOffer = newAuth();
const bobJoin = await bob.join(spaceId, editorInvite.data.token, "Bobby", bobOffer);
check("bob joins with the editor link, as the member id his device offered", bobJoin.data.role === "editor" && bobJoin.data.title === "Groceries" && bobJoin.data.memberId === bobOffer.memberId, bobJoin);
const bobId = bobOffer.memberId;
const bobRetry = await bob.join(spaceId, editorInvite.data.token, "Bobby", bobOffer);
check("bob sending the same join again (the answer got lost) gets the same answer", bobRetry.status === 200 && bobRetry.data.memberId === bobId, bobRetry);
check("bob opening another invite while already in changes nothing and uses nothing", (await bob.req("POST", `${S}/join`, { token: viewerInvite.data.token, name: "Bobby", ...newAuth() })).data.memberId === bobId);
const reused = await mallory.join(spaceId, editorInvite.data.token, "Mallory");
check("a personal link can't be used by a second person (410, 'already used')", reused.status === 410 && /already used/.test(reused.data.error), reused);
check("a made-up role like 'constructor' can't be put in an invite", (await alice.req("POST", `${S}/invites`, { role: "constructor" })).status === 403);
check("an editor can't make invites", (await bob.req("POST", `${S}/invites`, { role: "viewer" })).status === 403);
check("an editor can't list invites", (await bob.req("GET", `${S}/invites`)).status === 403);
const listed = await alice.req("GET", `${S}/invites`);
check("the owner's list has the group link (uses untouched) but not the used personal one", listed.data.invites?.length === 1 && listed.data.invites[0].id === viewerInvite.data.invite.id && listed.data.invites[0].usesLeft === 50, listed);
const doomed = await alice.req("POST", `${S}/invites`, { role: "editor", kind: "group" });
check("the owner revokes a group link", (await alice.req("DELETE", `${S}/invites/${doomed.data.invite?.id}`)).status === 200);
const afterRevoke = await mallory.join(spaceId, doomed.data.token, "Mallory");
check("…and it no longer works (410, 'revoked')", afterRevoke.status === 410 && /revoked/.test(afterRevoke.data.error), afterRevoke);

const b1 = await bob.live(spaceId);
await b1.got(eggs.id);
check("bob catches up on alice's earlier ops", ops(b1).some((o) => o.id === eggs.id));
const bread = op("todo.add", { text: "bread" });
b1.push(bread);
const breadSeen = await a1.got(bread.id);
check("bob's edit reaches alice live, authored by his member id", breadSeen?.ops.find((o: any) => o.id === bread.id)?.author === bobId, breadSeen);
check("alice was told bob joined", a1.members().length === 2 && a1.members().every((m) => m.status === "active"), a1.members());

// 4. Roles -----------------------------------------------------------------------------------
await carol.join(spaceId, viewerInvite.data.token, "  Carol‮ \n ");
const carolId = carol.auth.get(spaceId)!.memberId;
const c1 = await carol.live(spaceId);
check("names are cleaned: spaces trimmed, text-direction tricks removed", c1.members().some((m) => m.name === "Carol"), c1.members());
c1.push(op("member.name", { name: "Caro 🌻" }));
check("anyone, even a viewer, can rename themselves; the others see it", await a1.membersWhere((ms) => ms.some((x) => x.name === "Caro 🌻")));
const carolAdd = op("todo.add", { text: "chocolate" });
c1.push(carolAdd);
check("a viewer's write is rejected by the server", await c1.rejected(carolAdd.id));

const bobRemovesMilk = op("todo.remove", { id: milk.id });
b1.push(bobRemovesMilk);
check("an editor can't remove someone else's todo, and is told why", /only remove their own/.test((await b1.rejected(bobRemovesMilk.id))?.reason));
const bobRemovesBread = op("todo.remove", { id: bread.id });
b1.push(bobRemovesBread);
check("an editor can remove their own todo", await b1.acked(bobRemovesBread.id));
const bobPromotes = op("member.role", { memberId: carolId, role: "editor" });
b1.push(bobPromotes);
check("an editor can't change roles", await b1.rejected(bobPromotes.id));

a1.push(op("member.role", { memberId: carolId, role: "editor" }));
await c1.membersWhere((ms) => ms.some((x) => x.id === carolId && x.role === "editor"));
const carolAdd2 = op("todo.add", { text: "chocolate, again" });
c1.push(carolAdd2);
check("a role change applies at once, on the open socket", await c1.acked(carolAdd2.id));
const protoRole = op("member.role", { memberId: carolId, role: "__proto__" });
a1.push(protoRole);
check("…but not to a made-up role like '__proto__'", await a1.rejected(protoRole.id));
const demote = op("member.role", { memberId: carolId, role: "viewer" });
a1.push(demote);
await c1.got(demote.id);
const acksBefore = c1.msgs.filter((m) => m.t === "ack").length;
c1.push(carolAdd2); // the ack got lost; she retries after being demoted
check("a retry of an op already stored is acked, not rejected, even after a demotion", await c1.waitFor((m) => m.t === "ack" && m.ids.includes(carolAdd2.id) && c1.msgs.filter((x) => x.t === "ack").indexOf(m) >= acksBefore));

// 5. What the app's server code sees: versions, unknown kinds, its own table, the member list -------
const future = op("todo.add", { text: "from the future", colour: "red" }, { v: 2 });
a1.push(future);
check("an op version the app's rules don't know is rejected, with a reason", /unknown op version/.test((await a1.rejected(future.id))?.reason));
const alien = op("poll.create", { question: "?" });
a1.push(alien);
check("…and so is an op kind they don't know", /unknown op kind/.test((await a1.rejected(alien.id))?.reason));
const alienSystem = op("space.explode", {});
a1.push(alienSystem);
check("…and a kit op that doesn't exist", /unknown op kind/.test((await a1.rejected(alienSystem.id))?.reason));
const ghostToggle = op("todo.toggle", { id: randomUUID(), done: true });
a1.push(ghostToggle);
check("the app checks ops against its own table: ticking a todo that doesn't exist is rejected", /no such todo/.test((await a1.rejected(ghostToggle.id))?.reason));
const removedToggle = op("todo.toggle", { id: bread.id, done: true });
a1.push(removedToggle);
check("…and so is ticking one that was removed", /no such todo/.test((await a1.rejected(removedToggle.id))?.reason));
const toNobody = op("todo.assign", { id: milk.id, memberId: "nobody-with-this-id" });
a1.push(toNobody);
check("the app checks ops against the member list: a todo can't go to someone who isn't in the space", /isn't in this list/.test((await a1.rejected(toNobody.id))?.reason));
const toBob = op("todo.assign", { id: milk.id, memberId: bobId });
a1.push(toBob);
check("…but can go to a member", await a1.acked(toBob.id));
a1.push(op("todo.toggle", { id: milk.id, done: true }));
const stats = await bob.req("GET", `${S}/app/stats`);
check("the app's own route answers a member from the app's table", stats.status === 200 && stats.data.total === 3 && stats.data.done === 1, stats);
check("…and refuses a stranger (403)", (await stranger.req("GET", `${S}/app/stats`)).status === 403);
await bob.req("POST", `${S}/app/nudge`, {});
check("the app's server code can broadcast its own messages to whoever is connected", (await a1.waitFor((m) => m.t === "app"))?.data?.nudge === "Bobby", a1.msgs.at(-1));
check("…and 404s what it doesn't define", (await bob.req("GET", `${S}/app/nope`)).status === 404);

// 6. Placeholders and claim links ---------------------------------------------------------------
const anna = op("member.add", { name: "Anna" });
a1.push(anna);
check("an admin adds someone by name; the op's id is their member id", await a1.membersWhere((ms) => ms.some((m) => m.id === anna.id && m.status === "placeholder" && m.name === "Anna")), a1.members());
const bobAdds = op("member.add", { name: "Zed" });
b1.push(bobAdds);
check("an editor can't add people", await b1.rejected(bobAdds.id));
const toAnna = op("todo.assign", { id: eggs.id, memberId: anna.id });
b1.push(toAnna);
check("a todo can be given to someone who hasn't joined yet", await b1.acked(toAnna.id));
a1.push(op("member.name", { name: "Anna K.", memberId: anna.id }));
check("an admin can rename a placeholder", await a1.membersWhere((ms) => ms.some((m) => m.id === anna.id && m.name === "Anna K.")));
const bobRenamesAlice = op("member.name", { name: "Boss", memberId: aliceAuth.memberId });
b1.push(bobRenamesAlice);
check("…but nobody renames another person", await b1.rejected(bobRenamesAlice.id));
check("nobody can connect as a placeholder: it has no key", (await refused(stranger.socket(spaceId, ["spaces.v1", `key.${anna.id}.${newAuth().key}`]))) === "refused");
check("a claim link can't be a group link (400)", (await alice.req("POST", `${S}/invites`, { kind: "group", memberId: anna.id })).status === 400);
check("an editor can't make a claim link", (await bob.req("POST", `${S}/invites`, { memberId: anna.id })).status === 403);
const annaLink = await alice.req("POST", `${S}/invites`, { memberId: anna.id, note: "It's you!" });
check("an admin makes a claim link for the placeholder", annaLink.data.invite?.memberId === anna.id, annaLink);
const annaPreview = await stranger.req("POST", `${S}/preview`, { token: annaLink.data.token });
check("its preview says who you'll be", annaPreview.data.preview?.invite?.memberId === anna.id && annaPreview.data.preview.invite.forName === "Anna K.", annaPreview);
const annaPhone = new Device("anna");
const annaJoin = await annaPhone.join(spaceId, annaLink.data.token);
check("anna opens it and is that member, with no new id and no name needed", annaJoin.status === 200 && annaJoin.data.memberId === anna.id && annaJoin.data.role === "editor", annaJoin);
check("…now active, and the todo given to her before she joined is still hers", (await a1.membersWhere((ms) => ms.some((m) => m.id === anna.id && m.status === "active"))) && ops(a1).some((o) => o.id === toAnna.id && o.body.memberId === anna.id));
const n1 = await annaPhone.live(spaceId);
check("anna's device connects with its own key", n1.msgs.find((m) => m.t === "welcome")?.me === anna.id);
check("the claim link is used up (410)", (await mallory.join(spaceId, annaLink.data.token)).status === 410);

// Lost phone: "this is Anna again".
const annaAgain = await alice.req("POST", `${S}/invites`, { memberId: anna.id });
const annaNewPhone = new Device("anna-new");
const reclaimed = await annaNewPhone.join(spaceId, annaAgain.data.token);
check("after a lost phone, a new claim link makes a new device the same member", reclaimed.data.memberId === anna.id, reclaimed);
check("…and the lost phone's socket is closed (4003)", (await n1.waitClosed())?.code === 4003, n1.closed);
check("…and its key no longer works", (await refused(annaPhone.socket(spaceId))) === "refused");
check("an admin can't make a claim link for the owner", (await annaNewPhone.req("POST", `${S}/invites`, { memberId: aliceAuth.memberId })).status === 403);

// 7. Device links: another device of your own, with its own key --------------------------------
const deviceLink = await carol.req("POST", `${S}/invites`, { kind: "device" });
check("any member, even a viewer, makes a device link for themselves", deviceLink.data.invite?.kind === "device" && deviceLink.data.invite.memberId === carolId, deviceLink);
const carolLaptop = new Device("carol-laptop");
const added = await carolLaptop.join(spaceId, deviceLink.data.token);
check("a second device joins with it as the same member, keeping the role", added.data.memberId === carolId && added.data.role === "viewer", added);
const [c2, c1Again] = [await carolLaptop.live(spaceId), await refused(carol.socket(spaceId))];
check("both devices work, each with its own key", c2.msgs.find((m) => m.t === "welcome")?.me === carolId && c1Again === "opened" && carolLaptop.auth.get(spaceId)!.key !== carol.auth.get(spaceId)!.key);
check("a device link works once (410)", (await mallory.join(spaceId, deviceLink.data.token)).status === 410);
check("device links aren't in the admins' invite list", !(await alice.req("GET", `${S}/invites`)).data.invites.some((i: any) => i.kind === "device"));
// A device link is for whoever made it. Bob (an editor) opens one that carol (a viewer) sent him: with his own
// membership in the request, the space registers nothing under carol (security review 2026-12-10).
const sentToBob = await carol.req("POST", `${S}/invites`, { kind: "device", note: "open this!", forName: "Bob" });
const swap = await bob.req("POST", `${S}/join`, { token: sentToBob.data.token, ...newAuth() });
check("a device link opened by another member is refused, with a code the client can read (409 other-member)", swap.status === 409 && swap.data.code === "other-member" && swap.data.memberId === undefined, swap);
check("…also when it asks to switch members: a device link is never for that", (await bob.req("POST", `${S}/join`, { token: sentToBob.data.token, switchMember: true, ...newAuth() })).data.code === "other-member");
const sentPreview = (await stranger.req("POST", `${S}/preview`, { token: sentToBob.data.token })).data.preview;
check("…the link stays unused, carries no note or name of the sender's choosing, and bob is still bob", sentPreview?.status === "ok" && sentPreview.invite.note === undefined && sentPreview.invite.forName !== "Bob" && sentPreview.invite.forName === sentPreview.invite.invitedBy && (await bob.req("GET", `${S}/ws`)).status === 426, sentPreview);
// The owner can't switch to another member with a claim link either: the space would keep an owner nobody can be.
const forCarol = await alice.req("POST", `${S}/invites`, { memberId: carolId });
const ownerSwitch = await alice.req("POST", `${S}/join`, { token: forCarol.data.token, switchMember: true, ...newAuth() });
check("the owner switching to another member with a claim link is refused (403, 'hand the space over first')", ownerSwitch.status === 403 && /hand the space over first/.test(ownerSwitch.data.error) && ownerSwitch.data.code === undefined, ownerSwitch);
check("…nothing was used or registered: the link still works, and alice is still the owner", (await stranger.req("POST", `${S}/preview`, { token: forCarol.data.token })).data.preview?.status === "ok" && (await alice.req("GET", `${S}/ws`)).status === 426 && (await alice.req("DELETE", `${S}/invites/${forCarol.data.invite.id}`)).status === 200);
// A device link of your own, opened on a device that's in as you already: nothing to add, nothing used.
const ownLink = await carol.req("POST", `${S}/invites`, { kind: "device" });
const ownAgain = await carol.req("POST", `${S}/join`, { token: ownLink.data.token, ...newAuth() });
check("a member's own device link on a device that's in already changes nothing (already: true) and isn't used up", ownAgain.status === 200 && ownAgain.data.already === true && ownAgain.data.memberId === carolId && (await stranger.req("POST", `${S}/preview`, { token: ownLink.data.token })).data.preview?.status === "ok", ownAgain);
check("the kind of a link has to be a string: an array isn't read as the kind it holds (400)", (await alice.req("POST", `${S}/invites`, { kind: ["view"], role: "editor" })).status === 400);
check("no new member appeared", a1.members().length === 4, a1.members());
c2.close();

// 8. Invite preview, view links, space info ------------------------------------------------------
const forDan = await alice.req("POST", `${S}/invites`, { role: "editor", forName: "Dan", note: "Bring snacks!" });
const pv = await stranger.req("POST", `${S}/preview`, { token: forDan.data.token });
check(
  "an invite link shows what it's for before joining: title, who invited, role, who it's for, the note, how many are in",
  pv.status === 200 && pv.data.preview?.status === "ok" && pv.data.preview.space?.title === "Groceries" && pv.data.preview.invite?.invitedBy === "Alice" &&
    pv.data.preview.invite?.role === "editor" && pv.data.preview.invite?.forName === "Dan" && pv.data.preview.invite?.note === "Bring snacks!" && pv.data.preview.space?.members === 4,
  pv,
);
const pvBad = await stranger.req("POST", `${S}/preview`, { token: "nope" });
check("a made-up token previews as invalid (404), revealing nothing", pvBad.status === 404 && !pvBad.data.preview);
const pvUsed = await stranger.req("POST", `${S}/preview`, { token: editorInvite.data.token });
check("a used link says so, but not what space it was for", pvUsed.data.preview?.status === "used" && !pvUsed.data.preview.space, pvUsed);
const pvMine = await bob.req("POST", `${S}/preview`, { token: editorInvite.data.token });
check("…while the device that used it sees it's already in", pvMine.data.preview?.member?.name === "Bobby" && pvMine.data.preview.member.id === bobId, pvMine);

const infoOp = op("space.info", { info: { emoji: "🛒", shop: "Saturday market" } });
a1.push(infoOp);
await a1.acked(infoOp.id);
check("admins set app-defined space info, shown in the preview", (await stranger.req("POST", `${S}/preview`, { token: forDan.data.token })).data.preview?.space?.info?.shop === "Saturday market");
const bobInfo = op("space.info", { info: { emoji: "💀" } });
b1.push(bobInfo);
check("…but an editor can't", await b1.rejected(bobInfo.id));

const viewLink = await alice.req("POST", `${S}/invites`, { role: "viewer", kind: "view" });
check("the owner makes a view-only link", viewLink.data.invite?.kind === "view", viewLink);
const viewProtocols = ["spaces.v1", `view.${viewLink.data.token}`];
const watchers = await Promise.all([1, 2, 3].map(() => stranger.socket(spaceId, viewProtocols)));
watchers.forEach((w) => w.send({ t: "hello", since: 0 }));
const watchWelcome = await watchers[0].waitFor((m) => m.t === "welcome");
check("three strangers with nothing but the link watch through it", watchWelcome && (await watchers[2].waitFor((m) => m.t === "ops")));
check("…they get no member list", watchWelcome?.members.length === 0, watchWelcome);
check("…and don't count as members", (await stranger.req("POST", `${S}/preview`, { token: forDan.data.token })).data.preview?.space?.members === 4);
const live = op("todo.add", { text: "for the watchers" });
a1.push(live);
check("…they see edits live", await watchers[1].got(live.id));
const sneaky = op("todo.add", { text: "graffiti" });
watchers[0].push(sneaky);
check("…and can't write", await watchers[0].rejected(sneaky.id));
check("…don't get what the app broadcasts to members only", !watchers[0].msgs.some((m) => m.t === "app") && (await bob.req("POST", `${S}/app/nudge`, {})).status === 200 && (await a1.waitFor((m) => m.t === "app" && m !== a1.msgs.find((x) => x.t === "app"))) && !watchers[0].msgs.some((m) => m.t === "app"));
check("…but can use the app's read route", (await stranger.req("GET", `${S}/app/stats`, undefined, undefined, { authorization: `View ${viewLink.data.token}` })).data.total === 4);
check("a view link can't be used to join", (await mallory.join(spaceId, viewLink.data.token, "x")).status === 400);
check("a wrong view token gets no socket", (await refused(stranger.socket(spaceId, ["spaces.v1", "view.nope"]))) === "refused");
await alice.req("DELETE", `${S}/invites/${viewLink.data.invite.id}`);
const cut = await Promise.all(watchers.map((w) => w.waitClosed()));
check("revoking the view link disconnects every watcher (4003)", cut.every((c) => c?.code === 4003), cut);

// 9. Removal, tombstones, leaving, handing over ---------------------------------------------------
const c3 = await carol.live(spaceId);
const staleClaim = await alice.req("POST", `${S}/invites`, { memberId: carolId });
const removeCarol = op("member.remove", { memberId: carolId });
a1.push(removeCarol);
check("a removed member's sockets are closed with REMOVED (4003)", (await c1.waitClosed())?.code === 4003 && (await c3.waitClosed())?.code === 4003, [c1.closed, c3.closed]);
check("…and the HTTP probe tells their client why (403)", (await carol.req("GET", `${S}/ws`)).status === 403);
check("…on every device they had", (await carolLaptop.req("GET", `${S}/ws`)).status === 403);
await a1.acked(removeCarol.id);
const tomb = a1.members().find((m) => m.id === carolId);
check("the member stays as a tombstone, so their name still resolves in old ops", tomb?.status === "removed" && tomb.name === "Caro 🌻" && ops(a1).some((o) => o.author === carolId), tomb);
check("…but no longer counts as in the space", (await stranger.req("POST", `${S}/preview`, { token: forDan.data.token })).data.preview?.space?.members === 3);
const toCarol = op("todo.assign", { id: milk.id, memberId: carolId });
a1.push(toCarol);
check("…and can't be given new todos", await a1.rejected(toCarol.id));
const stale = await mallory.join(spaceId, staleClaim.data.token);
check("…and a claim link made for them before the removal is dead (410, 'revoked')", stale.status === 410 && /revoked/.test(stale.data.error), stale);
const rejoin = await carol.req("POST", `${S}/join`, { token: viewerInvite.data.token, name: "Carol", ...newAuth() });
check("a removed member's device doesn't get back in through a group link", rejoin.status === 403, rejoin);
const carolBack = await alice.req("POST", `${S}/invites`, { memberId: carolId });
const rejoined = await carol.join(spaceId, carolBack.data.token);
check("…but an admin's claim link brings them back as the same member", rejoined.data.memberId === carolId && rejoined.data.role === "viewer", rejoined);
await a1.membersWhere((ms) => ms.some((m) => m.id === carolId && m.status === "active"));

check("the owner can't leave without handing the space over (403)", (await alice.req("POST", `${S}/leave`)).status === 403);
check("a member leaves", (await carol.req("POST", `${S}/leave`)).status === 200);
const left = await a1.membersWhere((ms) => ms.some((m) => m.id === carolId && m.status === "left"));
check("…and stays as a tombstone marked 'left', with the leave in the log", left && ops(a1).some((o) => o.kind === "member.remove" && o.author === carolId && o.body.memberId === carolId), a1.members());
check("…and their key is gone", (await carol.req("GET", `${S}/ws`)).status === 403);

const bobTakes = op("space.owner", { memberId: bobId });
b1.push(bobTakes);
check("only the owner can hand the space over", await b1.rejected(bobTakes.id));
a1.push(op("space.owner", { memberId: bobId }));
const handed = await a1.membersWhere((ms) => ms.some((m) => m.id === bobId && m.role === "owner"));
check("the owner hands the space to bob and becomes an admin", handed?.members.find((m: any) => m.id === aliceAuth.memberId)?.role === "admin", handed);
b1.push(op("space.owner", { memberId: aliceAuth.memberId }));
check("…and bob hands it back", await a1.membersWhere((ms) => ms.some((m) => m.id === aliceAuth.memberId && m.role === "owner") && ms.some((m) => m.id === bobId && m.role === "admin")));
a1.push(op("member.role", { memberId: bobId, role: "editor" }));
await b1.membersWhere((ms) => ms.some((m) => m.id === bobId && m.role === "editor"));

// 10. Limits -------------------------------------------------------------------------------------
// 6000 "€" are 6000 UTF-16 units but 18 000 bytes: over the 16 KB limit only if bytes are counted.
const fat = op("todo.add", { text: "€".repeat(6000) });
a1.push(fat);
check("an op body is measured in bytes, not characters (18 KB of '€' is too large)", /too large/.test((await a1.rejected(fat.id))?.reason));

// A second space, so the first keeps a small log. One member pushes far more than the burst allows.
const bulkId = newSpaceId();
const bulk = new Device("bulk");
bulk.auth.set(bulkId, newAuth());
await bulk.req("PUT", `/api/spaces/${bulkId}`, { title: "Bulk", name: "Bulk", ...bulk.auth.get(bulkId)! });
const k1 = await bulk.live(bulkId);
const many = Array.from({ length: 720 }, (_, i) => op("todo.add", { text: `t${i}` }));
k1.push(...many.slice(0, 150));
const overflow = await k1.waitFor((m) => m.t === "busy");
check("a push holds 100 ops; the rest come back as 'busy', to be sent again", overflow?.ids.length === 50 && overflow.ids[0] === many[100].id && (await k1.acked(many[99].id)), overflow?.ids.length);
for (let i = 100; i < 720; i += 100) k1.push(...many.slice(i, i + 100));
const slowed = await k1.waitFor((m) => m.t === "busy" && m.ids.includes(many[719].id), 15000);
const storedCount = () => ops(k1).length;
check("a member pushing faster than the rate allows is told 'busy' with a wait, not rejected", slowed?.retryAfterMs > 0 && !k1.msgs.some((m) => m.t === "reject") && storedCount() >= 600 && storedCount() < 720, [slowed?.retryAfterMs, storedCount()]);
await new Promise((r) => setTimeout(r, slowed?.retryAfterMs + 100));
k1.push(many[719]);
check("…and after the wait the same op goes through", await k1.acked(many[719].id));

// Catching up on a long log comes in pages the client asks for.
const k2 = await bulk.socket(bulkId);
k2.send({ t: "hello", since: 0 });
const page1 = await k2.waitFor((m) => m.t === "ops");
check("catching up on a long log starts with one page and 'more'", page1?.ops.length === 500 && page1.more === true && page1.prev === 0, [page1?.ops.length, page1?.more]);
k2.send({ t: "more", since: page1.ops.at(-1).seq });
const page2 = await k2.waitFor((m) => m.t === "ops" && m !== page1);
check("…and the next page follows on from it, by `prev`", page2?.prev === 500 && page2.ops[0].seq === 501 && !page2.more && page2.ops.at(-1).seq === storedCount(), [page2?.prev, page2?.ops.length]);

// 11. Export and delete ------------------------------------------------------------------------
check("an editor can't export (403)", (await bob.req("GET", `${S}/export`)).status === 403);
const exported = await alice.req("GET", `${S}/export`);
const logLength = Math.max(...ops(a1).map((o) => o.seq));
check(
  "an admin exports everything as JSON: the space, members with tombstones, the whole log in order",
  exported.status === 200 && exported.data.format === "spaces-kit/export@1" && exported.data.space?.id === spaceId && exported.data.space.title === "Groceries" &&
    exported.data.members?.some((m: any) => m.status === "left") && exported.data.ops?.length === logLength && exported.data.ops.every((o: any, i: number) => o.seq === i + 1),
  [exported.status, exported.data.ops?.length, logLength],
);
const bulkExport = await bulk.req("GET", `/api/spaces/${bulkId}/export`);
check("a long log exports whole (streamed in pages)", bulkExport.data.ops?.length === storedCount() && bulkExport.data.ops.at(-1).id === many[719].id, bulkExport.data.ops?.length);

check("only the owner can delete a space (403)", (await bob.req("DELETE", S)).status === 403);
check("the owner deletes the bulk space", (await bulk.req("DELETE", `/api/spaces/${bulkId}`)).status === 200);
check("…its sockets are closed with DELETED (4004)", (await k1.waitClosed())?.code === 4004 && (await k2.waitClosed())?.code === 4004, [k1.closed, k2.closed]);
check("…and it's as if it never existed: the probe says 404", (await bulk.req("GET", `/api/spaces/${bulkId}/ws`)).status === 404);
check("the owner deletes the first space too", (await alice.req("DELETE", S)).status === 200);
check("…cutting off every member", (await b1.waitClosed())?.code === 4004 && (await a1.waitClosed())?.code === 4004);
check("…and killing its invite links", (await stranger.req("POST", `${S}/preview`, { token: forDan.data.token })).status === 404);

// 12. A client that isn't a browser: the kit's own client in this Node process, storing to files ------
{
  const dir = mkdtempSync(join(tmpdir(), "spaces-e2e-"));
  configure({ baseUrl: BASE, storage: fileStorage(dir) });

  // "phone" is a browser-style device with a list; the Node client is the same person's CLI.
  const phone = new Device("phone");
  const listId = newSpaceId();
  phone.auth.set(listId, newAuth());
  await phone.req("PUT", `/api/spaces/${listId}`, { title: "Phone list", name: "Phil", ...phone.auth.get(listId)! });
  const p1 = await phone.live(listId);
  const fromPhone = op("todo.add", { text: "from the phone" });
  p1.push(fromPhone);
  await p1.acked(fromPhone.id);
  const pass = await phone.req("POST", `/api/spaces/${listId}/invites`, { kind: "device" });
  const transferUrl = `${BASE}/transfer#${listId}.${pass.data.token}`;
  const parsed = parseLink(transferUrl);
  check("a pasted transfer link is recognised from its text alone", parsed?.type === "transfer" && parsed.passes[0]?.spaceId === listId && parsed.origin === new URL(BASE).origin, parsed);
  const redeemed = await acceptTransfer(transferUrl);
  const mine = await store.space(listId);
  check("the Node client redeems it and is the same member as the phone, with a key of its own", redeemed.added === 1 && mine?.me === phone.auth.get(listId)!.memberId && mine.key !== phone.auth.get(listId)!.key && mine.role === "owner", [redeemed, mine?.me]);

  const cli = openSpace(listId, todoReducer);
  check("it connects over the global WebSocket and catches up", (await cli.whenSynced()) && cli.view.state.todos.some((t) => t.text === "from the phone"), cli.view.status);
  const fromCli = await cli.dispatch("todo.add", { text: "from the cli" });
  const seenByPhone = await p1.got(fromCli);
  check("what it writes reaches the phone live, authored by the shared member id", seenByPhone?.ops.find((o: any) => o.id === fromCli)?.author === phone.auth.get(listId)!.memberId, seenByPhone);
  const reply = op("todo.add", { text: "phone again" });
  p1.push(reply);
  const arrived = await new Promise<boolean>((resolve) => {
    const has = () => cli.view.state.todos.some((t) => t.id === reply.id);
    const stop = cli.subscribe(() => has() && (stop(), resolve(true)));
    setTimeout(() => (stop(), resolve(has())), 4000);
  });
  check("…and what the phone writes reaches it live", arrived && (await cli.whenSynced()));
  const onDisk = await fileStorage(dir).ops(listId);
  check("its ops and key are in files: a fresh process finds them", onDisk.length === 3 && onDisk.every((o) => o.pending === 0 && o.seq) && (await fileStorage(dir).space(listId))?.key === mine?.key, onDisk.length);

  // Someone else's space, joined from the invite URL as text.
  const host = new Device("host");
  const partyId = newSpaceId();
  host.auth.set(partyId, newAuth());
  await host.req("PUT", `/api/spaces/${partyId}`, { title: "Party", name: "Host", ...host.auth.get(partyId)! });
  const h1 = await host.live(partyId);
  const invite = await host.req("POST", `/api/spaces/${partyId}/invites`, { role: "editor" });
  const inviteUrl = `${BASE}/join/${partyId}#${invite.data.token}`;
  const inspected = await inspectLink(inviteUrl);
  check("an invite URL can be inspected before joining: what it is, and what for", inspected.kind === "invite" && inspected.preview?.space?.title === "Party" && inspected.preview.invite?.invitedBy === "Host", inspected);
  await joinSpace(inviteUrl, "Nodey");
  check("the Node client joins from the URL string, under a name", (await store.space(partyId))?.role === "editor" && (await h1.membersWhere((ms) => ms.some((m) => m.name === "Nodey"))));
  const party = openSpace(partyId, todoReducer);
  const chips = await party.dispatch("todo.add", { text: "chips" });
  check("…and writes there too", (await h1.got(chips)) && (await party.whenSynced()));
  const guest = op("member.add", { name: "Late guest" });
  h1.push(guest);
  await h1.acked(guest.id);
  const claim = await host.req("POST", `/api/spaces/${partyId}/invites`, { memberId: guest.id });
  const view = await host.req("POST", `/api/spaces/${partyId}/invites`, { kind: "view", role: "viewer" });
  const kinds = await Promise.all([claim, view].map((r) => inspectLink(`${BASE}/join/${partyId}#${r.data.token}`).then((i) => i.kind)));
  check("claim and view links are told apart the same way", kinds.join() === "claim,view", kinds);
  check("something that isn't a link is refused without a request", parseLink("https://example.com/join") === undefined && (await joinSpace("nonsense").then(() => false, () => true)));

  cli.close();
  party.close();
  await phone.req("DELETE", `/api/spaces/${listId}`);
  await host.req("DELETE", `/api/spaces/${partyId}`);
  rmSync(dir, { recursive: true });
}

// 12b. One claim link per person, and joining as a name that's already on the list ---------------------
{
  const id = newSpaceId();
  const P = `/api/spaces/${id}`;
  const host = new Device("host");
  host.auth.set(id, newAuth());
  await host.req("PUT", P, { title: "Party", name: "Host", ...host.auth.get(id)! });
  const h = await host.live(id);
  const zoe = op("member.add", { name: "Zoe" });
  const yan = op("member.add", { name: "Yan", role: "viewer" });
  h.push(zoe, yan);
  await h.acked(yan.id);

  const first = await host.req("POST", `${P}/invites`, { memberId: zoe.id });
  const second = await host.req("POST", `${P}/invites`, { memberId: zoe.id });
  const firstNow = await stranger.req("POST", `${P}/preview`, { token: first.data.token });
  check("a new claim link for someone replaces the one before: the old one says it was revoked", second.status === 200 && firstNow.data.preview?.status === "revoked", firstNow.data);
  check("…and can't be joined with (410)", (await new Device("x").join(id, first.data.token)).status === 410);
  check("…while the new one still works", (await stranger.req("POST", `${P}/preview`, { token: second.data.token })).data.preview?.status === "ok");
  check("a claim link's preview offers no other names", (await stranger.req("POST", `${P}/preview`, { token: second.data.token })).data.preview?.placeholders === undefined);

  const chat = await host.req("POST", `${P}/invites`, { kind: "group", role: "editor" });
  const chatPreview = await stranger.req("POST", `${P}/preview`, { token: chat.data.token });
  const offered = (chatPreview.data.preview?.placeholders ?? []).map((m: any) => m.name).sort().join();
  check("a group link's preview lists the names nobody has joined as yet", offered === "Yan,Zoe", chatPreview.data.preview);
  const forViewers = await host.req("POST", `${P}/invites`, { kind: "group", role: "viewer" });
  const viewerPreview = await stranger.req("POST", `${P}/preview`, { token: forViewers.data.token });
  check("…only those its role covers: a viewer link doesn't offer an editor's place", (viewerPreview.data.preview?.placeholders ?? []).map((m: any) => m.name).join() === "Yan", viewerPreview.data.preview);
  const sneaky = new Device("sneaky");
  check("…and can't be used for it either (403)", (await sneaky.req("POST", `${P}/join`, { token: forViewers.data.token, as: zoe.id, ...newAuth() })).status === 403);
  check("a view link offers no names", (await stranger.req("POST", `${P}/preview`, { token: (await host.req("POST", `${P}/invites`, { kind: "view", role: "viewer" })).data.token })).data.preview?.placeholders === undefined);

  const zoePhone = new Device("zoe");
  const zoeOffer = newAuth();
  const asZoe = await zoePhone.req("POST", `${P}/join`, { token: chat.data.token, as: zoe.id, ...zoeOffer });
  if (asZoe.status === 200) zoePhone.auth.set(id, { memberId: asZoe.data.memberId, key: zoeOffer.key });
  check("someone joins through the group link as the name that was there for them: the same member, no new one", asZoe.status === 200 && asZoe.data.memberId === zoe.id && (await h.membersWhere((ms) => ms.length === 3 && ms.some((m) => m.id === zoe.id && m.status === "active" && m.name === "Zoe"))), [asZoe, h.members()]);
  check("…with a key of their own that works", (await zoePhone.req("GET", `${P}/ws`)).status === 426);
  check("…and the claim link made for them earlier no longer works: it would sign them out", (await stranger.req("POST", `${P}/preview`, { token: second.data.token })).data.preview?.status === "revoked");
  const z = await zoePhone.live(id);
  const thief = new Device("thief");
  const taken = await thief.req("POST", `${P}/join`, { token: chat.data.token, as: zoe.id, name: "Zoe", ...newAuth() });
  check("nobody joins as someone who has already joined (409)", taken.status === 409 && !z.closed, taken);
  check("…nor as the owner, nor as an id that isn't there", (await thief.req("POST", `${P}/join`, { token: chat.data.token, as: host.auth.get(id)!.memberId, ...newAuth() })).status === 409 && (await thief.req("POST", `${P}/join`, { token: chat.data.token, as: "nobody-with-this-id", ...newAuth() })).status === 409);
  check("…and the refused tries used none of the link's places", (await host.req("GET", `${P}/invites`)).data.invites?.find((i: any) => i.id === chat.data.invite.id)?.usesLeft === 49);
  const renamed = await new Device("yan").req("POST", `${P}/join`, { token: chat.data.token, as: yan.id, name: "Yannick", ...newAuth() });
  check("joining as a name can correct it, and keeps the role the name had", renamed.status === 200 && renamed.data.role === "viewer" && (await h.membersWhere((ms) => ms.some((m) => m.id === yan.id && m.name === "Yannick" && m.status === "active"))), renamed);
  check("with nobody left to be, the preview offers no names", (await stranger.req("POST", `${P}/preview`, { token: chat.data.token })).data.preview?.placeholders === undefined);
  check("a member who isn't an admin can't make a claim link for someone who has joined", (await zoePhone.req("POST", `${P}/invites`, { memberId: yan.id })).status === 403);
  h.close();
  z.close();
  await host.req("DELETE", P);
}

// 12b. Push notifications: the routes, without sending anything (a space with one member buzzes nobody) --
{
  const key = await stranger.req("GET", "/api/spaces/push");
  const id = newSpaceId();
  const owner = newAuth();
  await stranger.req("PUT", `/api/spaces/${id}`, { title: "Push", name: "Pia", ...owner });
  const p = new Device("pia");
  p.auth.set(id, owner);
  const P = `/api/spaces/${id}/push`;
  const sub = (extra: Record<string, unknown> = {}) => ({
    endpoint: `https://fcm.googleapis.com/fcm/send/${randomBytes(12).toString("base64url")}`,
    keys: { p256dh: createECDH("prime256v1").generateKeys().toString("base64url"), auth: randomBytes(16).toString("base64url") },
    vapid: key.data.publicKey,
    ...extra,
  });
  if (key.status === 501) {
    check("without VAPID secrets, the push key route says it isn't set up (501)", true);
    check("…and so does saving a subscription (501)", (await p.req("PUT", P, sub({ vapid: "x" }))).status === 501);
  } else {
    check("the push key route gives the key devices subscribe with", key.status === 200 && typeof key.data.publicKey === "string", key);
    const mine = sub();
    check("a member can't save a subscription without credentials (401)", (await stranger.req("PUT", P, mine, undefined)).status === 401);
    check("…nor with someone else's member id (403)", (await stranger.req("PUT", P, mine, { memberId: owner.memberId, key: newAuth().key })).status === 403);
    check("a subscription to a host that isn't a push service is refused (400)", (await p.req("PUT", P, sub({ endpoint: "https://example.com/x" }))).status === 400);
    check("…and so is one with a key that isn't a curve point (400)", (await p.req("PUT", P, sub({ keys: { p256dh: randomBytes(65).toString("base64url"), auth: randomBytes(16).toString("base64url") } }))).status === 400);
    const stale = await p.req("PUT", P, sub({ vapid: "BAAA" }));
    check("one made for another push key is refused, saying so (409 push-key)", stale.status === 409 && stale.data.code === "push-key", stale);
    check("a member saves this device's subscription", (await p.req("PUT", P, mine)).status === 200);
    const s = await p.live(id);
    const w = s.msgs.find((m) => m.t === "welcome");
    const hash = createHash("sha256").update(mine.endpoint).digest("hex").slice(0, 16);
    check("…and the welcome tells the device which one the space has (a hash, not the endpoint)", w?.push?.endpoint === hash && w.push.vapid === key.data.publicKey, w?.push);
    s.close();
    check("a device stops its pushes from a space", (await p.req("DELETE", P)).status === 200);
    const again = await p.live(id);
    check("…and the welcome says there's none", again.msgs.find((m) => m.t === "welcome")?.push?.endpoint === null);
    again.close();
  }
  await p.req("DELETE", `/api/spaces/${id}`);
}

// 13. The create limit, last: it locks an address out of creating spaces for up to an hour -----------
if (process.env.RATE_LIMIT_CHECK) {
  // A dev server on this machine isn't counted, so these say they come from a made-up address (a dev
  // server takes the header as given; behind Cloudflare it's the real one, this machine's).
  const from = { "cf-connecting-ip": `198.18.${Math.floor(Math.random() * 256)}.${Math.floor(Math.random() * 254) + 1}` };
  // The same create again and again: one space is stored, the repeats change nothing but are counted.
  const id = newSpaceId();
  const owner = newAuth();
  const answers: { status: number; data: { retryAfter?: number } }[] = [];
  for (let i = 0; i < 10 && answers.at(-1)?.status !== 429; i++) answers.push(await stranger.req("PUT", `/api/spaces/${id}`, { title: "x", name: "x", ...owner }, undefined, from));
  check("creating spaces is limited per IP: within 3 an hour the answer becomes 429", answers.at(-1)?.status === 429 && answers.length <= 4, answers.length);
  check("…saying how long to wait, at most an hour", (answers.at(-1)?.data.retryAfter ?? 0) > 0 && (answers.at(-1)?.data.retryAfter ?? 0) <= 3600, answers.at(-1)?.data);
  check("…and stays 429, also for other ids", (await stranger.req("PUT", `/api/spaces/${newSpaceId()}`, { title: "x", name: "x", ...newAuth() }, undefined, from)).status === 429);
  check("…while existing spaces work as before", (await stranger.req("DELETE", `/api/spaces/${id}`, undefined, owner)).status === 200);
}

console.log(`\n${failures ? `❌ ${failures} of ${checks} failed` : `✅ all ${checks} passed`} · ${requests} HTTP requests + socket opens`);
process.exit(failures ? 1 : 0);
