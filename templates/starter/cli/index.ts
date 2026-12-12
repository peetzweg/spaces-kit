// The same app from a terminal: the same spaces, the same ops module (`src/notes.ts`), the same
// server-side rules. Nothing here is special to a CLI; a bot or a script would look the same.
//
//   pnpm cli link '<transfer url>'              add your spaces from the app ("Use on another device or CLI")
//   pnpm cli join '<invite url>' --name Phil    accept an invite
//   pnpm cli ls
//   pnpm cli show <space>                       <space>: the start of its id, or its title
//   pnpm cli add <space> <text>
//   pnpm cli watch <space>
//
// Quote the links: they contain a #. Keys and data live in ~/.my-spaces-app (or $SPACES_DIR). The server
// is taken from the first link you paste, or from $SPACES_URL.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { acceptLink, acceptTransfer, configure, inspectLink, isOtherMember, openSpace, parseLink, store, type SpaceClient } from "spaces-kit/client";
import { fileStorage } from "spaces-kit/node";
import { notesReducer, type Note } from "../src/notes.ts";

const dir = process.env.SPACES_DIR ?? join(homedir(), ".my-spaces-app");
const serverFile = join(dir, "server.txt");
mkdirSync(dir, { recursive: true, mode: 0o700 });

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function savedServer() {
  try {
    return readFileSync(serverFile, "utf8").trim();
  } catch {
    return undefined;
  }
}

/** Point the kit at the server and at this directory. A pasted link says where the server is. */
function setUp(link?: string) {
  const baseUrl = process.env.SPACES_URL ?? savedServer() ?? (link ? parseLink(link)?.origin : undefined);
  if (!baseUrl) fail("No server yet. Start with: link '<transfer url>'  or  join '<invite url>' --name <you>");
  if (!savedServer()) writeFileSync(serverFile, baseUrl);
  configure({ baseUrl, storage: fileStorage(dir) });
}

/** A space on this device, by the start of its id or by its title. */
async function find(wanted = "") {
  const spaces = await store.spaces();
  const hits = spaces.filter((s) => s.id.startsWith(wanted) || s.title.toLowerCase() === wanted.toLowerCase());
  if (hits.length !== 1) fail(hits.length ? `"${wanted}" matches ${hits.length} spaces; use the id from ls` : `No space "${wanted}" on this device. Try: ls`);
  return hits[0]!;
}

/** Open a space and wait until it's in step with the server (or say that it isn't). */
async function open(wanted: string | undefined) {
  const space = await find(wanted);
  const client = openSpace(space.id, notesReducer);
  if (!(await client.whenSynced())) console.error(client.view.status === "denied" ? "(no access any more: showing this device's copy)" : "(offline: showing this device's copy)");
  return client;
}

const line = (client: SpaceClient<Note[]>, note: Note) => `- ${note.text}  (${client.view.members.find((m) => m.id === note.by)?.name ?? "?"})`;

const [command, ...args] = process.argv.slice(2);
const flag = (name: string) => (args.includes(`--${name}`) ? args.splice(args.indexOf(`--${name}`), 2)[1] : undefined);

switch (command) {
  case "link":
  case "join": {
    const name = flag("name");
    const url = args[0] ?? fail(`Usage: ${command} '<url>'${command === "join" ? " --name <you>" : ""}`);
    if (!parseLink(url)) fail("That isn't a link from the app. Quote it: the part after # matters.");
    setUp(url);
    // Ask first what the link is for: only joining as someone new needs a name.
    const { kind, link, preview } = await inspectLink(url);
    if (preview && preview.status !== "ok" && !preview.member) fail(`This link ${{ used: "was already used", revoked: "was revoked", expired: "has expired" }[preview.status]}.`);
    if (kind === "invite" && !preview?.member && !name) fail(`${preview?.invite?.invitedBy ?? "Someone"} invited you to "${preview?.space?.title}". Join with: join '<url>' --name <you>`);
    // A link for another member of a space this device is in already is refused, and nothing changes:
    // someone else's transfer link can't turn this device into them.
    const other = async (spaceId: string, name?: string) => {
      const space = await store.space(spaceId);
      const me = name ?? space?.members?.find((m) => m.id === space.me)?.name ?? space?.name;
      return `This link is for another member of "${space?.title ?? spaceId.slice(0, 8)}". You are already in it${me ? ` as ${me}` : ""}, and nothing was changed.`;
    };
    let added: string[];
    const refused: string[] = [];
    if (link.type === "transfer") {
      const result = await acceptTransfer(link.passes);
      added = result.spaces;
      refused.push(...result.otherMember);
    } else added = await acceptLink(url, name).catch(async (e: unknown) => (isOtherMember(e) ? fail(await other(e.spaceId, e.member.name)) : Promise.reject(e)));
    for (const id of added) console.log(`${kind === "view" ? "watching" : "joined"}  ${id.slice(0, 8)}  ${(await store.space(id))?.title}`);
    for (const id of refused) console.error(await other(id));
    if (!added.length && !refused.length) fail("Nothing was added: the link was already used, or is more than an hour old.");
    if (!added.length) process.exit(1);
    break;
  }
  case "ls": {
    setUp();
    for (const s of await store.spaces()) console.log(`${s.id.slice(0, 8)}  ${s.title}  (${s.denied ? "no access" : s.viewToken ? "watching" : (s.role ?? "local")})`);
    break;
  }
  case "show": {
    setUp();
    const client = await open(args[0]);
    console.log(client.view.space?.title);
    for (const note of client.view.state) console.log(line(client, note));
    client.close();
    break;
  }
  case "add": {
    setUp();
    const text = args.slice(1).join(" ").trim() || fail("Usage: add <space> <text>");
    const client = await open(args[0]);
    // Stored here first, like in the app; the server may still refuse it (a viewer can't write).
    const id = await client.dispatch("note.add", { text });
    const synced = await client.whenSynced();
    const refused = client.view.rejected.find((r) => r.id === id);
    if (refused) await client.dismissRejected(id);
    console.log(refused ? `refused: ${refused.reason}` : synced ? "added" : "saved on this device; it syncs the next time a command connects");
    client.close();
    if (refused) process.exit(1);
    break;
  }
  case "watch": {
    setUp();
    const client = await open(args[0]);
    const shown = new Set<string>();
    const print = () => {
      for (const note of client.view.state) if (!shown.has(note.id)) console.log(line(client, note));
      for (const note of client.view.state) shown.add(note.id);
    };
    print();
    client.subscribe(print); // until Ctrl-C
    break;
  }
  default:
    console.log("Commands: link '<url>' | join '<url>' --name <you> | ls | show <space> | add <space> <text> | watch <space>");
}
