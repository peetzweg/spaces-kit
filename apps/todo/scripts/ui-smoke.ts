// Drives the real UI in headless Chrome, one browser context per device: a local-only list, sharing
// without an account, joining by link, live and offline edits, placeholders and claim links, view
// links, a transfer to another device, removal, leaving, export and delete.
//   BASE=http://localhost:5174 node scripts/ui-smoke.ts
import { readFile } from "node:fs/promises";
import { chromium, type Page } from "playwright-core";

const BASE = (process.env.BASE ?? "http://localhost:5173").replace(/\/$/, "");
let failures = 0;
let checks = 0;
const check = (name: string, ok: unknown) => {
  checks++;
  console.log(`${ok ? "✅" : "❌"} ${name}`);
  if (!ok) failures++;
};
const seen = (p: Promise<unknown>) => p.then(() => true, () => false);
const visible = (page: Page, text: string | RegExp, timeout = 6000) => seen(page.getByText(text, typeof text === "string" ? { exact: true } : undefined).first().waitFor({ timeout }));
const gone = (page: Page, text: string | RegExp, timeout = 6000) => seen(page.getByText(text).first().waitFor({ state: "detached", timeout }));
const row = (page: Page, list: "members" | "todos", text: string | RegExp) => page.locator(`.${list} li`, { hasText: text });
const has = (page: Page, list: "members" | "todos", text: string | RegExp, timeout = 6000) => seen(row(page, list, text).first().waitFor({ timeout }));

const browser = await chromium.launch({ channel: "chrome", headless: true });
async function device(name: string) {
  const page = await (await browser.newContext({ acceptDownloads: true })).newPage();
  page.on("pageerror", (e) => console.log(`  [${name} page error] ${e.message}`));
  page.on("dialog", (d) => void d.accept());
  return page;
}
const add = async (page: Page, text: string) => {
  await page.getByPlaceholder("Add a todo…").fill(text);
  await page.getByRole("button", { name: "Add", exact: true }).click();
};
/** Make a link with the Share card and read it once it has changed. */
async function makeLink(page: Page, previous = "") {
  await page.getByRole("button", { name: "Make invite link" }).click();
  await page.waitForFunction((prev) => ((document.querySelector(".invite-link") as HTMLInputElement | null)?.value ?? prev) !== prev, previous);
  return page.locator(".invite-link").inputValue();
}

const alice = await device("alice");
const bob = await device("bob");
const carol = await device("carol");

// 1. Local only: nothing on the server.
await alice.addInitScript(() => {
  // Count the requests for persistent storage (headless Chrome wouldn't grant it anyway).
  navigator.storage.persist = () => ((window as any).persistAsked = ((window as any).persistAsked ?? 0) + 1, Promise.resolve(true));
});
await alice.goto(BASE);
check("first launch needs no account: an empty list of lists", await visible(alice, /Nobody needs an account/));
await alice.getByPlaceholder("New list…").fill("Trip packing");
await alice.getByRole("button", { name: "Create" }).click();
await add(alice, "passport");
check("a todo is added to a local list", await visible(alice, "passport"));
check("the list is marked as on this device", await visible(alice, "on this device"));
await add(alice, "tickets");
check("the first write asks the browser to keep the storage, once", (await alice.evaluate(() => (window as any).persistAsked)) === 1);
await alice.getByPlaceholder("Add someone by name…").fill("Dana");
await alice.getByRole("button", { name: "Add person" }).click();
check("before sharing, alice adds Dana by name", await has(alice, "members", /Dana.*not joined yet/));
await row(alice, "todos", "tickets").locator(".assignee").selectOption({ label: "Dana (not joined yet)" });
await alice.reload();
check("it all survives a reload (IndexedDB)", (await visible(alice, "passport")) && (await has(alice, "members", "Dana")) && (await row(alice, "todos", "tickets").locator(".assignee").inputValue()) !== "");

// 2. Share: the list goes to the server under a name, an invite link appears. No account, no session.
await alice.getByPlaceholder("How the others will see you").fill("Alice");
const editorLink = await makeLink(alice);
check("sharing creates an invite link with the token after the #", /\/join\/[0-9a-f]{32}#[\w-]{20,}$/.test(editorLink));
check("the list is live", await visible(alice, "live"));
check("what was made locally is on the server now: nothing left to sync", (await gone(alice, /to sync/)) && (await has(alice, "members", /Dana.*not joined yet/)) && (await has(alice, "members", "Alice (you)")));
check("no cookie was set: the device holds a key instead", (await alice.context().cookies()).length === 0);

// 3. Bob opens the link.
let pushed = 0;
bob.on("websocket", (ws) => ws.on("framesent", (f) => {
  const msg = JSON.parse(String(f.payload));
  if (msg.t === "push") pushed += msg.ops.length;
}));
await bob.goto(editorLink);
check("the link says who invited you to what, and asks for a name (nothing joins by itself)", (await visible(bob, "Trip packing")) && (await bob.getByText(/Alice invited you to/).count()) > 0);
await bob.getByPlaceholder("e.g. Anna").fill("Bob");
await bob.getByRole("button", { name: "Join" }).click();
check("bob lands on the list and sees alice's todos", await visible(bob, "passport", 8000));
for (const t of ["sunscreen", "hat", "map"]) await add(bob, t);
check("bob's todos appear on alice's screen live", (await visible(alice, "sunscreen")) && (await visible(alice, "map")));
await gone(bob, /to sync/);
check("each op was sent once, not again with every later one", pushed === 3);
await alice.getByText("sunscreen").click(); // toggles the checkbox via its label
check("alice ticks one and bob sees it ticked", await seen(bob.locator("li.done", { hasText: "sunscreen" }).waitFor({ timeout: 5000 })));
check("todos say who added them", (await row(alice, "todos", "sunscreen").locator(".by", { hasText: "Bob" }).count()) === 1);

await carol.goto(editorLink);
check("the personal link doesn't work for a second person", await visible(carol, /already used/, 8000));

// 4. Offline on bob, with his clock stepping backwards in between, then reconnect.
await bob.context().setOffline(true);
await add(bob, "charger");
check("offline, bob still adds a todo locally", await visible(bob, "charger"));
await bob.evaluate(() => (Date.now = () => 1000));
await bob.getByText("charger").click();
check("…and ticks it, both waiting to sync", await visible(bob, /2 to sync/));
await bob.context().setOffline(false);
check("back online, alice gets the todo already ticked: pending ops go in the order they were made, not by the clock", await seen(alice.locator("li.done", { hasText: "charger" }).waitFor({ timeout: 15000 })));
check("…and the server refused nothing", (await gone(bob, /to sync/, 10000)) && (await bob.getByText(/The server refused/).count()) === 0);

// 5. A change the server refuses is kept and shown, also after a reload.
await bob.context().setOffline(true);
await visible(bob, "offline", 15000);
await add(bob, "contraband");
await row(alice, "members", "Bob").locator("select").selectOption("viewer");
// The server must have the demotion before bob is back. Right after the change, the pill can still read
// exactly "live" from before it was sent (seen once in CI): wait for the change to be waiting, which may
// be too quick to catch, and then for exactly "live" again, nothing waiting to sync.
await alice.locator(".pill", { hasText: "to sync" }).first().waitFor({ timeout: 2000 }).catch(() => {});
await visible(alice, "live");
await bob.context().setOffline(false);
check("bob's offline todo, made after he lost the right to edit, is refused and he's told", await visible(bob, /The server refused todo\.add/, 15000));
check("…the todo is gone from his list", (await bob.getByText("contraband").count()) === 0);
await bob.reload();
const stillTold = await visible(bob, /The server refused todo\.add/);
// Failed once in 13 runs against production and never again; if it does, this says what bob saw instead.
if (!stillTold) console.log("  [bob's page after the reload]", JSON.stringify(await bob.locator("body").innerText()));
check("…and he's still told after a reload", stillTold);
await bob.getByRole("button", { name: "dismiss" }).click();
await gone(bob, /The server refused/);
await bob.reload();
await visible(bob, "passport");
check("…until he dismisses it", (await bob.getByText(/The server refused/).count()) === 0);
await row(alice, "members", "Bob").locator("select").selectOption("editor");
await seen(bob.getByPlaceholder("Add a todo…").waitFor({ timeout: 6000 }));

// 6. A viewer joins: no editing controls.
await alice.locator(".share select").first().selectOption("viewer");
const viewerLink = await makeLink(alice, editorLink);
await carol.goto(viewerLink);
await carol.getByPlaceholder("e.g. Anna").fill("Carol");
await carol.getByRole("button", { name: "Join" }).click();
check("carol (viewer) sees the list", await visible(carol, "passport", 8000));
check("carol has no add field", (await carol.getByPlaceholder("Add a todo…").count()) === 0);
check("alice's people list shows four: three joined and Dana", (await has(alice, "members", "Carol")) && (await alice.locator(".members li").count()) === 4);

// 7. A view-only link: anyone watches, nobody joins.
await alice.locator(".share select").nth(1).selectOption("view");
const watchLink = await makeLink(alice, viewerLink);
const dave = await device("dave");
await dave.goto(watchLink);
check("a view link offers to open, with no name asked", (await visible(dave, "Open")) && (await dave.getByPlaceholder("e.g. Anna").count()) === 0);
await dave.getByRole("button", { name: "Open" }).click();
check("dave watches the list without joining", await visible(dave, "passport", 8000));
check("…with no add field and no people list", (await dave.getByPlaceholder("Add a todo…").count()) === 0 && (await dave.locator(".members").count()) === 0);
check("…and doesn't show up in alice's people", (await alice.locator(".members li").count()) === 4);

// 8. Dana, added by name before anyone shared, joins as herself through a claim link.
await row(alice, "members", "Dana").getByRole("button", { name: "invite link" }).click();
await alice.locator(".claim-link").waitFor({ timeout: 6000 });
const danaLink = await alice.locator(".claim-link").inputValue();
const dana = await device("dana");
let dropNextOps = false;
await dana.routeWebSocket(/\/api\/spaces\/.*\/ws$/, (ws) => {
  const server = ws.connectToServer();
  server.onMessage((message) => {
    if (dropNextOps && JSON.parse(String(message)).t === "ops") return void (dropNextOps = false);
    ws.send(message);
  });
});
// Bob, who is in the list already, opens it first (it landed in the wrong chat): he stays who he is.
await bob.goto(danaLink);
check("someone who's in already is told the link is for another member, and what switching would mean", (await visible(bob, "This link is for another member of this list, Dana. You are already in it as Bob.", 8000)) && (await visible(bob, /nobody can be Bob here again/)) && (await bob.getByRole("button", { name: "Join" }).count()) === 0);
await bob.getByRole("button", { name: "Stay Bob" }).click();
check("…and staying uses nothing: he's back in the list as Bob", await has(bob, "members", "Bob (you)", 8000));
await dana.goto(danaLink);
check("her link says she's already on the list as Dana", await visible(dana, /You're already on this list as Dana/, 8000));
await dana.getByRole("button", { name: "Join" }).click();
check("dana joins as that same person: the todo given to her earlier is hers", (await has(dana, "members", "Dana (you)", 8000)) && (await row(dana, "todos", "tickets").locator(".assignee").inputValue()) !== "");
check("alice sees Dana as joined, still four people", (await seen(row(alice, "members", /not joined yet/).waitFor({ state: "detached", timeout: 6000 }))) && (await alice.locator(".members li").count()) === 4);

// 9. A message that never arrives is noticed and fetched again.
dropNextOps = true;
await add(alice, "lost in transit");
await add(alice, "arrives fine");
check("dana misses one update, notices the gap at the next and catches up", (await visible(dana, "arrives fine")) && (await visible(dana, "lost in transit")) && !dropNextOps);

// 10. Alice moves to another device with a transfer link.
await alice.goto(BASE);
check("the home screen offers to use the lists on another device or CLI", await visible(alice, "Use on another device or CLI"));
await alice.getByRole("button", { name: "Make a link" }).click();
await alice.locator(".transfer-link").waitFor({ timeout: 6000 });
const transferLink = await alice.locator(".transfer-link").inputValue();
check("…with a link to copy, a QR code, and a word about the CLI", /\/transfer#[0-9a-f]{32}\.[\w-]+$/.test(transferLink) && (await alice.locator("img.qr").count()) === 1 && (await alice.getByText(/paste it into a CLI/).count()) === 1);
const alicePhone = await device("alice-phone");
await alicePhone.goto(transferLink);
check("the transfer link offers alice's shared list on a new device", await visible(alicePhone, /carries 1 shared list/));
await alicePhone.getByRole("button", { name: "Add them" }).click();
check("…and adds it", await visible(alicePhone, /Added 1 list/, 8000));
await alicePhone.getByRole("button", { name: "Show my lists" }).click();
await alicePhone.getByRole("link", { name: "Trip packing" }).click();
check("the new device is alice, as owner, with everything there", (await has(alicePhone, "members", "Alice (you)", 8000)) && (await visible(alicePhone, "passport")) && (await visible(alicePhone, "live")));
await add(alicePhone, "from the phone");
await alice.getByRole("link", { name: "Trip packing" }).click();
check("…and both of alice's devices work side by side", await visible(alice, "from the phone", 8000));
check("…as one person: still four people", (await alice.locator(".members li").count()) === 4);
await alice.locator(".device-link").getByRole("button", { name: "Make a link" }).click();
await alice.locator(".transfer-link").waitFor({ timeout: 6000 });
check("a list has its own link, for just that list", (await alice.locator(".transfer-link").inputValue()).split(",").length === 1 && (await visible(alice, /this list shows up there/)));
const again = await device("thief");
await again.goto(transferLink);
await again.getByRole("button", { name: "Add them" }).click();
check("the transfer link works once", await visible(again, /Added 0 lists/, 8000));
// A transfer link someone else made can't turn alice's device into theirs (security review 2026-12-10).
await bob.goto(BASE);
await bob.getByRole("button", { name: "Make a link" }).click();
await bob.locator(".transfer-link").waitFor({ timeout: 6000 });
const bobsLink = await bob.locator(".transfer-link").inputValue();
await bob.getByRole("link", { name: "Trip packing" }).click();
await alice.goto(bobsLink);
await alice.getByRole("button", { name: "Add them" }).click();
check("a transfer link bob made, opened by alice, adds nothing and says why", (await visible(alice, /Added 0 lists/, 8000)) && (await visible(alice, /This link is for another member of “Trip packing”, where you are Alice/)));
const [bobsSpace, bobsToken] = bobsLink.split("#")[1]!.split(".");
await alice.goto(`${BASE}/join/${bobsSpace}#${bobsToken}`);
check("…the same link as an invite is refused in plain words, with nothing to press but back", (await visible(alice, "This link is for another member of this list. You are already in it as Alice.", 8000)) && (await alice.getByRole("button", { name: "Join" }).count()) === 0);
await alice.getByRole("button", { name: "Open the list" }).click();
check("…and alice's device is still the owner's", (await has(alice, "members", "Alice (you)", 8000)) && (await alice.getByRole("button", { name: "Delete list" }).count()) === 1);

// 11. Removal and leaving leave names behind.
await row(alice, "members", "Carol").getByTitle("Remove").click();
check("carol is removed and her device says so", await visible(carol, /no longer have access/, 8000));
check("alice still sees her name, marked removed", await has(alice, "members", /Carol.*removed/));
await bob.getByRole("button", { name: "Leave list" }).click();
check("bob leaves and the list is gone from his device", await visible(bob, /No lists yet/, 8000));
check("alice sees he left, and his todos still carry his name", (await has(alice, "members", /Bob.*left/)) && (await row(alice, "todos", "sunscreen").locator(".by", { hasText: "Bob (left)" }).count()) === 1);

// 12. Export, then delete for everyone.
const [download] = await Promise.all([alice.waitForEvent("download"), alice.getByRole("button", { name: "Export as JSON" }).click()]);
const exported = JSON.parse(await readFile(await download.path(), "utf8"));
check(
  "alice exports the list as JSON: members with those who left, and every op",
  exported.format === "spaces-kit/export@1" && exported.space.title === "Trip packing" && exported.members.length === 4 && exported.ops.some((o: any) => o.kind === "todo.add" && o.body.text === "passport"),
);

if (process.env.SCREENSHOT) {
  await alice.setViewportSize({ width: 390, height: 844 });
  await alice.screenshot({ path: process.env.SCREENSHOT, fullPage: true });
}

// A claim link, opened by someone who's in already and says they are that person: the one way to switch.
await alice.getByPlaceholder("Add someone by name…").fill("Eli");
await alice.getByRole("button", { name: "Add person" }).click();
await row(alice, "members", "Eli").getByRole("button", { name: "invite link" }).click();
await alice.waitForFunction((prev) => ((document.querySelector(".claim-link") as HTMLInputElement | null)?.value ?? prev) !== prev, danaLink);
const eliLink = await alice.locator(".claim-link").inputValue();
// The owner isn't offered it: the list would be left with an owner nobody can be (and the space refuses it).
await alicePhone.goto(eliLink);
check(
  "the owner, opening a claim link for someone else, is told an owner can't go on as another member, with no button to try",
  (await visible(alicePhone, /You are this list's owner, and its owner can't go on as someone else/, 8000)) && (await alicePhone.getByRole("button", { name: /Go on as/ }).count()) === 0,
);
await alicePhone.getByRole("button", { name: "Open the list" }).click();
check("…and is still the owner", await has(alicePhone, "members", "Alice (you)", 8000));
await dana.goto(eliLink);
await dana.getByRole("button", { name: "Go on as Eli instead" }).click();
check("with a claim link, someone who's in can go on as the member it's for, after being told what that means", (await has(dana, "members", "Eli (you)", 8000)) && (await has(alice, "members", /^Eli/)) && (await seen(row(alice, "members", /Eli.*not joined yet/).waitFor({ state: "detached", timeout: 6000 }))));

await alice.getByRole("button", { name: "Delete list" }).click();
check("alice deletes the list and it's gone from her device", await visible(alice, /No lists yet/, 8000));
check("dana, still looking at it, is told the owner deleted it", await visible(dana, /deleted by its owner/, 8000));
check("…and so is alice's other device", await visible(alicePhone, /deleted by its owner/, 8000));

await browser.close();
console.log(failures ? `\n❌ ${failures} of ${checks} failed` : `\n✅ all ${checks} passed`);
process.exit(failures ? 1 : 0);
