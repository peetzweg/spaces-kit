// A web frontend on another origin: a page served from its own local server, not the Worker, uses the
// kit's client against the API (CORS) in headless Chrome. Two browsers create, invite, join and sync a
// list, live; the export's headers are readable; the app's own page stays closed to other origins.
// Against a running server, best the built Worker, which serves the app's files the way it does when
// deployed (vite dev adds CORS headers of its own to everything):
//   pnpm build && pnpm exec wrangler dev --port 5301 --ip 127.0.0.1
//   BASE=http://127.0.0.1:5301 pnpm e2e:cors
// The page is bundled from the kit's source (the workspace client) into a temp folder of its own.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Page } from "playwright-core";
import { build } from "vite";

const BASE = (process.env.BASE ?? "http://127.0.0.1:5301").replace(/\/$/, "");
let failures = 0;
let checks = 0;
const check = (name: string, ok: unknown, detail?: unknown) => {
  checks++;
  console.log(`${ok ? "✅" : "❌"} ${name}${!ok && detail !== undefined ? `  → ${JSON.stringify(detail)}` : ""}`);
  if (!ok) failures++;
};

// ---- the server's answers, as any client sees them ----

const ELSEWHERE = "http://frontend.example";
const preflight = await fetch(`${BASE}/api/spaces/${"a".repeat(32)}`, {
  method: "OPTIONS",
  headers: { origin: ELSEWHERE, "access-control-request-method": "PUT", "access-control-request-headers": "authorization,content-type" },
});
check("a preflight is answered: any origin, the API's methods and headers, a day", preflight.status === 204 && preflight.headers.get("access-control-allow-origin") === "*" && /PUT/.test(preflight.headers.get("access-control-allow-methods") ?? "") && /authorization/i.test(preflight.headers.get("access-control-allow-headers") ?? "") && preflight.headers.get("access-control-max-age") === "86400", Object.fromEntries(preflight.headers));
check("…and never with credentials", preflight.headers.get("access-control-allow-credentials") === null);
const refused = await fetch(`${BASE}/api/spaces/${"a".repeat(32)}/invites`, { headers: { origin: ELSEWHERE } });
check("an error answer carries the headers too, so a page can read why", refused.status === 401 && refused.headers.get("access-control-allow-origin") === "*", refused.status);
for (const path of ["/", "/join/abc", "/sw.js", "/manifest.webmanifest"]) {
  const res = await fetch(BASE + path, { headers: { origin: ELSEWHERE } });
  check(`the app's own ${path} has no CORS headers (${res.status})`, res.headers.get("access-control-allow-origin") === null, Object.fromEntries(res.headers));
}

// ---- a page on another origin ----

const here = dirname(fileURLToPath(import.meta.url));
const kit = resolve(here, "../../../packages/spaces/src/client/index.ts");
const todo = resolve(here, "../src/todo.ts");
const work = mkdtempSync(join(tmpdir(), "spaces-kit-cors-e2e-"));
writeFileSync(join(work, "index.html"), `<!doctype html><meta charset="utf-8"><title>Someone else's frontend</title><link rel="icon" href="data:,"><script type="module" src="./main.ts"></script>`);
writeFileSync(join(work, "main.ts"), `import * as kit from ${JSON.stringify(kit)};\nimport { todoReducer } from ${JSON.stringify(todo)};\nObject.assign(window, { kit, todoReducer, ready: true });\n`);
await build({ root: work, configFile: false, logLevel: "warn", build: { outDir: join(work, "dist"), emptyOutDir: true } });

const TYPES: Record<string, string> = { ".html": "text/html", ".js": "text/javascript" };
const server = createServer((req, res) => {
  const file = join(work, "dist", req.url === "/" ? "index.html" : (req.url ?? "").split("?")[0]!);
  if (!file.startsWith(join(work, "dist")) || !existsSync(file)) return res.writeHead(404).end();
  res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" }).end(readFileSync(file));
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const PAGE = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
check(`the page (${PAGE}) and the API (${BASE}) are different origins`, new URL(PAGE).origin !== new URL(BASE).origin);

const browser = await chromium.launch({ channel: "chrome", headless: true });
async function browserAt(name: string) {
  const page = await (await browser.newContext()).newPage();
  page.on("pageerror", (e) => console.log(`  [${name} page error] ${e.message}`));
  page.on("console", (m) => m.type() === "error" && console.log(`  [${name} console] ${m.text()}`));
  await page.goto(PAGE);
  await page.waitForFunction(() => (window as any).ready);
  await page.evaluate((base) => (window as any).kit.configure({ baseUrl: base }), BASE);
  return page;
}
/** Waits in the page until the list has a todo called `text`, live. */
const sees = (page: Page, id: string, text: string) =>
  page
    .waitForFunction(
      ([id, text]) => {
        const { kit, todoReducer } = window as any;
        const view = kit.openSpace(id, todoReducer).getView();
        return view.status === "live" && view.state.todos.some((t: { text: string }) => t.text === text);
      },
      [id, text] as const,
      { timeout: 10_000 },
    )
    .then(() => true, () => false);

try {
  const alice = await browserAt("alice");
  const bob = await browserAt("bob");

  const made = await alice.evaluate(async () => {
    const { kit, todoReducer } = window as any;
    const space = await kit.createLocalSpace("Made elsewhere", { name: "Alice" });
    const { url } = await kit.shareSpace(space.id, { name: "Alice" });
    const list = kit.openSpace(space.id, todoReducer);
    await list.dispatch("todo.add", { text: "from Alice's page" });
    return { id: space.id as string, url: url as string, synced: (await list.whenSynced()) as boolean, origin: location.origin };
  });
  check("Alice's page made a list on the server and synced a todo", made.synced, made);
  check("…and the invite link points at the app, not at the page", made.url.startsWith(`${BASE}/join/${made.id}#`), made.url);

  const joined = await bob.evaluate(async (url) => {
    const { kit, todoReducer } = window as any;
    await kit.joinSpace(url, "Bob");
    const id = kit.parseLink(url).spaceId;
    const list = kit.openSpace(id, todoReducer);
    return { id: id as string, synced: (await list.whenSynced()) as boolean };
  }, made.url);
  check("Bob's page joined with the link", joined.id === made.id && joined.synced, joined);
  check("Bob has Alice's todo", await sees(bob, made.id, "from Alice's page"));

  await bob.evaluate(async (id) => {
    const { kit, todoReducer } = window as any;
    await kit.openSpace(id, todoReducer).dispatch("todo.add", { text: "from Bob's page" });
  }, made.id);
  check("Alice gets Bob's todo live, over the socket", await sees(alice, made.id, "from Bob's page"));

  const exported = await alice.evaluate(
    async ([base, id]) => {
      const { kit } = window as any;
      const space = await kit.store.space(id);
      const res = await fetch(`${base}/api/spaces/${id}/export`, { headers: { authorization: `Bearer ${space.me}.${space.key}` } });
      const body = await res.json();
      return { status: res.status, disposition: res.headers.get("content-disposition"), members: body.members.length };
    },
    [BASE, made.id] as const,
  );
  check("the export is readable from the page, its file name too", exported.status === 200 && /space-/.test(exported.disposition ?? "") && exported.members === 2, exported);

  const closed = await alice.evaluate(async (base) => {
    try {
      await fetch(`${base}/`);
      return "read";
    } catch {
      return "blocked";
    }
  }, BASE);
  check("the app's own page can't be read from another origin", closed === "blocked", closed);
} finally {
  await browser.close();
  server.close();
  rmSync(work, { recursive: true, force: true });
}

console.log(`\n${checks - failures}/${checks} checks passed`);
process.exit(failures ? 1 : 0);
