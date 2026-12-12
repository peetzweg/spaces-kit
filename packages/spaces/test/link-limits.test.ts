// Links are held to what a space may store (security review 2026-12-10, finding 2). Until then nothing
// counted them: any member could make device links without end, each kept 30 days past its hour, and
// they were taken past the size cap too. In a space where editors invite, with caps small enough to reach.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BASE, device, serve } from "../src/testing/harness.ts";
import { Sock, join, key, newAuth, req, space } from "../src/testing/wire.ts";
import { RANK, type Op } from "../src/protocol.ts";
import { SPACE_DEFAULTS, SpaceDO, type ApplyContext, type SpaceConfig } from "../src/server/index.ts";

/** What a test changes for a while; read each time the space looks at its config. */
const limits = { maxBytes: SPACE_DEFAULTS.maxBytes, opsBurst: SPACE_DEFAULTS.opsBurst };

class Small extends SpaceDO {
  protected override readonly config: SpaceConfig = {
    ...SPACE_DEFAULTS,
    inviteRole: "editor",
    maxLinksPerMember: 3,
    maxLinks: 5,
    get maxBytes() {
      return limits.maxBytes;
    },
    get opsBurst() {
      return limits.opsBurst;
    },
  };
  protected canApply(op: Op, ctx: ApplyContext) {
    return RANK[ctx.author.role] >= RANK.editor && op.kind.startsWith("note.");
  }
}
const ns = serve(Small);

type Auth = { memberId: string; key: string };
const invite = (id: string, by: Auth, body: Record<string, unknown> = {}) => req("POST", `/api/spaces/${id}/invites`, { kind: "personal", role: "editor", ...body }, by);
const rows = (id: string, where = "1") => (ns.db(id).prepare(`SELECT count(*) AS n FROM kit_invites WHERE ${where}`).get() as { n: number }).n;
const joinWith = (id: string, token: string, name = "Someone") => req("POST", `/api/spaces/${id}/join`, { token, name, ...newAuth() });

test("the defaults: 20 links that work per member, 200 per space", () => {
  assert.deepEqual([SPACE_DEFAULTS.maxLinksPerMember, SPACE_DEFAULTS.maxLinks], [20, 200]);
});

test("a member has so many links that work at a time; one used, revoked or run out makes room", async () => {
  const { id, owner } = await space();
  const eve = await join(id, owner, "Eve");
  const made = [await invite(id, eve), await invite(id, eve, { kind: "group" }), await invite(id, eve, { kind: "view", role: "viewer" })];
  assert.deepEqual(made.map((m) => m.status), [200, 200, 200]);
  const before = rows(id);

  const over = await invite(id, eve);
  assert.equal(over.status, 409, JSON.stringify(over));
  assert.match(over.data.error, /you have 3 links that still work/);
  assert.equal(over.data.code, undefined, "not a verdict on the device: nothing a client gives a space up for");
  assert.equal(rows(id), before, "a refusal stores nothing");
  assert.equal((await invite(id, owner)).status, 200, "someone else's count is their own");

  // Revoked.
  assert.equal((await req("DELETE", `/api/spaces/${id}/invites/${made[2]!.data.invite.id}`, undefined, eve)).status, 200);
  const again = await invite(id, eve);
  assert.equal(again.status, 200);
  assert.equal((await invite(id, eve)).status, 409);
  // Used.
  assert.equal((await joinWith(id, made[0]!.data.token)).status, 200);
  assert.equal((await invite(id, eve)).status, 200);
  assert.equal((await invite(id, eve)).status, 409);
  // Run out: a group link lasts a day.
  const now = Date.now;
  Date.now = () => now() + 25 * 60 * 60 * 1000;
  try {
    assert.equal((await invite(id, eve)).status, 200);
  } finally {
    Date.now = now;
  }
});

test("a space has so many links that work at a time, whoever made them", async () => {
  const { id, owner } = await space();
  const eve = await join(id, owner, "Eve");
  const dan = await join(id, owner, "Dan");
  for (const by of [owner, owner, owner, eve, eve]) assert.equal((await invite(id, by)).status, 200);
  const over = await invite(id, dan);
  assert.equal(over.status, 409);
  assert.match(over.data.error, /this space has 5 links that still work/);
  // The owner sees them all and can make room.
  const listed = await req("GET", `/api/spaces/${id}/invites`, undefined, owner);
  assert.equal(listed.data.invites.length, 5);
  assert.equal((await req("DELETE", `/api/spaces/${id}/invites/${listed.data.invites[0].id}`, undefined, owner)).status, 200);
  assert.equal((await invite(id, dan)).status, 200);
});

test("a claim link made again takes the place of the one before, at the cap too; refused, it leaves that one working", async () => {
  const { id, owner } = await space();
  const o = (await Sock.open(id, key(owner)))!;
  const names = [await o.push("member.add", { name: "Anna" }), await o.push("member.add", { name: "Ben" }), await o.push("member.add", { name: "Cleo" }), await o.push("member.add", { name: "Dora" })];
  const links = [];
  for (const n of names.slice(0, 3)) links.push(await invite(id, owner, { memberId: n.id }));
  assert.deepEqual(links.map((l) => l.status), [200, 200, 200]);
  // At the cap: Anna's again is fine (hers before is replaced), Dora's is one too many.
  const annaAgain = await invite(id, owner, { memberId: names[0]!.id });
  assert.equal(annaAgain.status, 200);
  assert.equal((await joinWith(id, links[0]!.data.token)).status, 410, "the first one for Anna is dead");
  assert.equal((await invite(id, owner, { memberId: names[3]!.id })).status, 409);
  assert.equal((await req("POST", `/api/spaces/${id}/preview`, { token: annaAgain.data.token })).data.preview.status, "ok");
  assert.equal((await req("POST", `/api/spaces/${id}/preview`, { token: links[1]!.data.token })).data.preview.status, "ok", "Ben's wasn't touched by the refusal");
});

test("device links: never refused and never in anyone's way, but only a member's newest few work", async () => {
  const { id, owner } = await space();
  const viewer = await join(id, owner, "Mallory", "viewer");
  const made = [];
  for (let i = 0; i < 10; i++) made.push(await req("POST", `/api/spaces/${id}/invites`, { kind: "device" }, viewer));
  assert.ok(made.every((m) => m.status === 200));
  assert.equal(rows(id, `kind = 'device' AND uses_left > 0`), 3, "config.maxLinksPerMember of them work");
  assert.equal((await joinWith(id, made[0]!.data.token)).status, 410, "an older one reads as revoked");
  assert.equal((await joinWith(id, made[9]!.data.token)).data.memberId, viewer.memberId, "the newest works");
  // What a viewer made counts against nobody's invites: not the space's, not an admin's.
  for (let i = 0; i < 3; i++) assert.equal((await invite(id, owner)).status, 200);
  // And the owner's own device links don't count against the owner's invites either.
  assert.equal((await req("POST", `/api/spaces/${id}/invites`, { kind: "device" }, owner)).status, 200);
  assert.equal((await invite(id, owner)).status, 409);
});

test("a device link stores no note and no name, and is forgotten a day after its hour", async () => {
  const { id, owner } = await space();
  const viewer = await join(id, owner, "Mallory", "viewer");
  const note = "€".repeat(280);
  const forName = "\u{1F6B2}".repeat(40);
  const pass = await req("POST", `/api/spaces/${id}/invites`, { kind: "device", note, forName }, viewer);
  assert.equal(pass.status, 200);
  assert.equal(pass.data.invite.forName, undefined);
  const row = ns.db(id).prepare("SELECT for_name, note FROM kit_invites WHERE kind = 'device'").get() as { for_name: string | null; note: string | null };
  assert.deepEqual([row.for_name, row.note], [null, null]);
  const preview = (await req("POST", `/api/spaces/${id}/preview`, { token: pass.data.token })).data.preview;
  assert.deepEqual([preview.invite.kind, preview.invite.note, preview.invite.forName], ["device", undefined, "Mallory"], "the name shown is the member's own");
  // An invite keeps both, as before.
  const personal = await invite(id, owner, { note: "see you there", forName: "Anna" });
  assert.equal((await req("POST", `/api/spaces/${id}/preview`, { token: personal.data.token })).data.preview.invite.note, "see you there");

  const now = Date.now;
  try {
    // Two hours on: run out, but still known, so a late click is told what happened.
    Date.now = () => now() + 2 * 60 * 60 * 1000;
    assert.equal((await joinWith(id, pass.data.token)).status, 410);
    // A day and two hours on, the next link anyone makes clears it away. The invite is remembered for 30 days.
    Date.now = () => now() + 26 * 60 * 60 * 1000;
    assert.equal((await req("POST", `/api/spaces/${id}/invites`, { kind: "device" }, owner)).status, 200);
    assert.equal(rows(id, `kind = 'device' AND created_by = '${viewer.memberId}'`), 0);
    assert.equal((await joinWith(id, pass.data.token)).status, 403, "now it's a link nobody knows");
    assert.equal(rows(id, `kind = 'personal'`), 2, "the viewer's own invite and this one");
    Date.now = () => now() + 38 * 24 * 60 * 60 * 1000;
    assert.equal((await req("POST", `/api/spaces/${id}/invites`, { kind: "device" }, owner)).status, 200);
    assert.equal(rows(id, `kind = 'personal'`), 0);
  } finally {
    Date.now = now;
  }
});

test("making and revoking links over and over leaves a bounded number of rows behind", async () => {
  const { id, owner } = await space();
  const eve = await join(id, owner, "Eve");
  const viewer = await join(id, owner, "Mallory", "viewer");
  let first: string | undefined;
  for (let i = 0; i < 130; i++) {
    const made = await invite(id, eve, { note: "€".repeat(280), forName: "\u{1F6B2}".repeat(40) });
    assert.equal(made.status, 200);
    first ??= made.data.token;
    assert.equal((await req("DELETE", `/api/spaces/${id}/invites/${made.data.invite.id}`, undefined, eve)).status, 200);
  }
  assert.ok(rows(id, `created_by = '${eve.memberId}'`) <= 101, `Eve's rows: ${rows(id, `created_by = '${eve.memberId}'`)}`);
  assert.equal((await joinWith(id, first!)).status, 403, "the oldest are forgotten: an unknown link now");
  // The same for a viewer's device links, which replace one another.
  for (let i = 0; i < 130; i++) assert.equal((await req("POST", `/api/spaces/${id}/invites`, { kind: "device" }, viewer)).status, 200);
  assert.ok(rows(id, `created_by = '${viewer.memberId}'`) <= 104, `the viewer's rows: ${rows(id, `created_by = '${viewer.memberId}'`)}`);
  // Nobody else's are touched: the invite the owner made for the viewer, long used, is still known.
  assert.equal(rows(id, `created_by = '${owner.memberId}'`), 2);
});

// The first round refused every kind at the size cap. Nothing is ever deleted from a space, so that was
// for good: no second device, no installed app, no way back in after a lost phone.
test("a full space takes no invite and no view link; a device link and a claim link it still makes, and they work", async () => {
  const { id, owner } = await space();
  const viewer = await join(id, owner, "Mallory", "viewer");
  const bob = await join(id, owner, "Bob");
  const o = (await Sock.open(id, key(owner)))!;
  const anna = await o.push("member.add", { name: "Anna" });
  const before = rows(id);
  limits.maxBytes = 1;
  try {
    for (const body of [{ kind: "personal" }, { kind: "group" }, { kind: "view", role: "viewer" }]) {
      const r = await invite(id, owner, body);
      assert.deepEqual([r.status, r.data.error], [403, "this space is full"], JSON.stringify(body));
    }
    assert.equal(rows(id), before);
    // Any member's other device, the lowest role's too.
    const pass = await req("POST", `/api/spaces/${id}/invites`, { kind: "device" }, viewer);
    assert.equal(pass.status, 200, JSON.stringify(pass.data));
    const second = newAuth();
    assert.equal((await req("POST", `/api/spaces/${id}/join`, { token: pass.data.token, ...second })).data.memberId, viewer.memberId);
    // A lost phone, and someone who was added by name.
    for (const memberId of [bob.memberId, anna.id]) {
      const claim = await invite(id, owner, { memberId });
      assert.equal(claim.status, 200, JSON.stringify(claim.data));
      assert.equal((await req("POST", `/api/spaces/${id}/join`, { token: claim.data.token, ...newAuth() })).data.memberId, memberId);
    }
    // Still counted: the caps on how many hold in a full space as in any.
    for (let i = 0; i < 3; i++) assert.equal((await invite(id, owner, { memberId: bob.memberId })).status, 200, "a new claim link replaces the one before");
    assert.equal(rows(id, `kind = 'personal' AND member_id = '${bob.memberId}' AND uses_left > 0`), 1);
  } finally {
    limits.maxBytes = SPACE_DEFAULTS.maxBytes;
  }
  assert.equal((await invite(id, owner)).status, 200);
});

test("links whose maker may no longer make them don't count: what's counted is what the list shows", async () => {
  const { id, owner } = await space();
  const o = (await Sock.open(id, key(owner)))!;
  const ada = await join(id, owner, "Ada", "admin");
  const bea = await join(id, owner, "Bea", "admin");
  const tokens: string[] = [];
  for (const by of [ada, ada, ada, bea, bea]) tokens.push((await invite(id, by, { kind: "view", role: "viewer" })).data.token);
  assert.match((await invite(id, owner)).data.error, /this space has 5 links that still work/);
  // Below the role that may invite here (editor): every link they made reads as revoked.
  for (const a of [ada, bea]) assert.ok((await o.push("member.role", { memberId: a.memberId, role: "viewer" })).ok);
  assert.equal((await req("POST", `/api/spaces/${id}/preview`, { token: tokens[0] })).data.preview.status, "revoked");
  assert.equal((await req("GET", `/api/spaces/${id}/invites`, undefined, owner)).data.invites.length, 0);
  // Was: 409 "this space has 5 links that still work … revoke one", with none to revoke.
  const made = [await invite(id, owner), await invite(id, owner), await invite(id, owner)];
  assert.deepEqual(made.map((m) => m.status), [200, 200, 200]);
  assert.match((await invite(id, owner)).data.error, /you have 3 links that still work/);
  assert.equal((await req("GET", `/api/spaces/${id}/invites`, undefined, owner)).data.invites.length, 3, "and the list shows the ones that count");
});

test("keys that were taken back are remembered 20 per member, not without end; the devices a claim signs out are still told why", async () => {
  const { id, owner } = await space();
  const viewer = await join(id, owner, "Mallory", "viewer");
  const gone = (where = "1") => (ns.db(id).prepare(`SELECT count(*) AS n FROM kit_gone_keys WHERE ${where}`).get() as { n: number }).n;
  // A viewer alone: a device link, used with a fresh key, over and over. Each one past ten keys pushes the oldest out.
  let me: Auth = viewer;
  const used: Auth[] = [viewer];
  for (let i = 0; i < 60; i++) {
    const made = await req("POST", `/api/spaces/${id}/invites`, { kind: "device" }, me);
    assert.equal(made.status, 200, JSON.stringify(made.data));
    const next = newAuth();
    assert.equal((await req("POST", `/api/spaces/${id}/join`, { token: made.data.token, ...next })).status, 200);
    me = { memberId: viewer.memberId, key: next.key };
    used.push(me);
  }
  assert.equal(gone(), 20, "was: 51 rows, and one more for every link");
  const asked = async (a: Auth) => (await req("GET", `/api/spaces/${id}/ws`, undefined, a)).data;
  assert.equal((await asked(used[50]!)).code, "replaced", "a recent one is told it was signed out");
  assert.deepEqual(await asked(used[0]!), { error: "no access" }, "the oldest are forgotten: no verdict, as for any unknown key");

  // A claim (a lost phone) signs out every device the member had, ten at most: each of them is still told.
  const before = used.slice(-10);
  for (const a of before) assert.equal((await req("GET", `/api/spaces/${id}/ws`, undefined, a)).status, 426);
  const claim = await invite(id, owner, { memberId: viewer.memberId });
  assert.equal((await req("POST", `/api/spaces/${id}/join`, { token: claim.data.token, ...newAuth() })).status, 200);
  for (const a of before) assert.equal((await asked(a)).code, "replaced");
  assert.equal(gone(), 20);
  // Removed: their keys say so, and when those are forgotten the member's own row still does.
  const o = (await Sock.open(id, key(owner)))!;
  assert.ok((await o.push("member.remove", { memberId: viewer.memberId })).ok);
  assert.equal((await asked(used[0]!)).code, "removed");
  assert.equal(gone(`member_id != '${viewer.memberId}'`), 0);
});

test("the kind of a link is a string: an array isn't read as the kind it holds", async () => {
  const { id, owner } = await space();
  const before = rows(id);
  for (const kind of [["view"], ["device"], { kind: "view" }, 5, true, ""]) {
    const r = await invite(id, owner, { kind, role: "editor" });
    assert.deepEqual([r.status, r.data.error], [400, "bad invite kind"], JSON.stringify(kind));
  }
  // The space checks for itself too, whatever the Worker let through.
  const direct = await ns.get(id).createInvite(owner, "editor", ["view"] as never);
  assert.deepEqual([direct.ok, direct.ok ? 0 : direct.status], [false, 400]);
  assert.equal(rows(id), before);
  assert.equal((await invite(id, owner, { kind: null })).data.invite.kind, "personal", "left out, it's a personal invite as before");
});

test("links can't be made faster than ops can be pushed, and the two are counted apart", async () => {
  const { id, owner } = await space();
  const eve = await join(id, owner, "Eve");
  limits.opsBurst = 2;
  try {
    const path = `${BASE}/api/spaces/${id}/invites`;
    const post = () => fetch(path, { method: "POST", headers: { authorization: `Bearer ${eve.memberId}.${eve.key}`, "content-type": "application/json" }, body: JSON.stringify({ kind: "device" }) });
    assert.deepEqual([(await post()).status, (await post()).status], [200, 200]);
    const third = await post();
    assert.equal(third.status, 429);
    assert.equal(third.headers.get("retry-after"), "1");
    assert.deepEqual(await third.json(), { error: "too many requests; try again shortly", retryAfter: 1 });
    // Ops have their own count.
    const e = (await Sock.open(id, key(eve)))!;
    assert.ok((await e.push("note.add", { text: "still fine" })).ok);
    // On the kit's client it's an error with the wait, and not the limit on new spaces. (The owner's
    // second device: the pass it came in with was the owner's first link of the two.)
    const d = await device();
    const pass = await req("POST", `/api/spaces/${id}/invites`, { kind: "device" }, owner);
    await d.joinSpace({ spaceId: id, token: pass.data.token });
    await d.api.invite(id, "viewer", "device");
    const error = await d.api.invite(id, "viewer", "device").then(
      () => undefined,
      (e: unknown) => e as { status?: number; retryAfter?: number },
    );
    assert.deepEqual([error?.status, error?.retryAfter, d.isCreateLimit(error)], [429, 1, undefined]);
  } finally {
    limits.opsBurst = SPACE_DEFAULTS.opsBurst;
  }
});
