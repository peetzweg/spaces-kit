#!/usr/bin/env node
// The docs pages under site/docs/ share their frame: the <head>, the header, the menu, "On this page" and the
// links to the next and previous page. This script writes those parts into each page, between marker comments,
// from the list below; the article in between is the page's own. Plain files stay plain: Pages uploads site/
// as it is, nothing is built there.
//
//   node scripts/docs.mjs          rewrite the frame of every page (and make a page that is listed but missing)
//   node scripts/docs.mjs --check  exit 1 if any page's frame is out of date (CI)

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "site", "docs");
const SITE = "https://peetzweg.github.io/spaces-kit/";
const REPO = "https://github.com/peetzweg/spaces-kit";

/** The menu, in reading order. `file` is relative to site/docs/; `href` marks a link that leaves the docs. */
const MENU = [
  ["Start", [
    { file: "index.html", title: "Why spaces-kit", description: "Why spaces-kit exists: the problem, the approach, what is in the kit, what it is not, and its status." },
    { file: "start.html", title: "Quick start", description: "Start a new app on spaces-kit from the starter, run it, deploy it, and work on the kit and an app side by side." },
  ]],
  ["Concepts", [
    { file: "concepts.html", title: "Spaces, ops and sync", description: "What a space is, what an op is, and how every device ends up with the same state, offline too." },
    { file: "members.html", title: "Members and roles", description: "Members, their status, the four roles, placeholders and claim links: who may do what in a space." },
    { file: "links.html", title: "Invite links", description: "Personal, group, view, claim and device links: who they are for, how long they work, how many people can use them, and the join flow." },
    { file: "devices.html", title: "Another device", description: "No account means a second device starts empty: transfer links, the installed app on iOS, and a lost phone." },
  ]],
  ["Build", [
    { file: "server.html", title: "The server", description: "SpaceDO and handleSpacesApi: canApply, the app's tables and routes, CORS, and the kit's own ops." },
    { file: "client.html", title: "Client and React", description: "Creating, opening, sharing and joining spaces from the browser: the client, its view, and the React hooks." },
    { file: "push.html", title: "Push notifications", description: "Telling members' devices what happened while the app is closed: VAPID keys, the notify hook, the service worker, the client, and what push services see." },
    { file: "other-clients.html", title: "CLI, bots, other apps", description: "The same spaces from a CLI, a bot, a web frontend on another origin or a client in another language." },
    { file: "testing.html", title: "Testing", description: "spaces-kit/testing runs your real Durable Object class and the client in one Node process, without Cloudflare." },
    { file: "changing-ops.html", title: "Changing ops later", description: "Ops are stored forever and replayed everywhere: versions, rejecting what the server doesn't know, and deploy order." },
  ]],
  ["Reference", [
    { file: "limits.html", title: "Limits", description: "Every limit a space has, what happens when it is hit, what a full space still takes, and what the limits don't bound." },
    { file: "protocol.html", title: "Wire protocol", description: "spaces.v1: identity, the HTTP endpoints, the socket, ops, conflicts and the limits a client meets. For a client in any language." },
    { file: "not-yet.html", title: "Not yet, and known gaps", description: "What spaces-kit doesn't do in 1.x, why not yet, how it would fit, and the gaps that are known." },
    { file: "faq.html", title: "FAQ", description: "Fair questions about spaces-kit: local-first with a server, conflicts, links, lost phones, removing people, encryption, Cloudflare." },
    { href: `${REPO}/blob/main/packages/spaces/CHANGELOG.md`, title: "Changelog" },
  ]],
];

const PAGES = MENU.flatMap(([, items]) => items.filter((p) => p.file));
const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const url = (p) => `${SITE}docs/${p.file === "index.html" ? "" : p.file}`;

const MARK = `<svg class="mark" viewBox="0 0 32 32" aria-hidden="true"><path d="M28 16A12 12 0 1 1 16 4" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"/><circle cx="13" cy="19" r="2.25" fill="currentColor"/><circle cx="26" cy="6" r="2.35" fill="none" stroke="currentColor" stroke-width="1.4"/></svg>`;
const WORDMARK = `<svg class="wordmark" viewBox="-2.1 -32.6 208.87 45.2" aria-hidden="true"><path d="M8.94 -18.08A5 5 0 1 0 5 -10A5 5 0 1 1 1.06 -1.92M18.8 -20V10.5M18.8 -10a10 10 0 1 1 20 0a10 10 0 1 1 -20 0M66.6 -10a10 10 0 1 1 -20 0a10 10 0 1 1 20 0M66.6 -20V0M92.87 -17.07A10 10 0 1 0 92.87 -2.93M99.67 -10H119.67A10 10 0 1 0 117.1 -3.31M136.81 -18.08A5 5 0 1 0 132.87 -10A5 5 0 1 1 128.93 -1.92M145.67 -10h7M161.47 -30.5V0M174.47 -20L161.47 -7.5M166.15 -12L175.67 0M184.47 -20V0M197.67 -28V0M192.67 -20h12" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/><circle cx="184.47" cy="-29.2" r="2.6" fill="currentColor"/></svg>`;
const ARROW = `<svg viewBox="0 0 28 28" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 14h18M15 6l8 8-8 8"/></svg>`;

function head(p) {
  const t = `${p.title} · spaces-kit docs`, d = esc(p.description), alt = "spaces-kit. Shared spaces for local-first PWAs. Nobody needs an account.";
  return `
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(t)}</title>
<meta name="description" content="${d}">
<meta name="color-scheme" content="light dark">
<link rel="canonical" href="${url(p)}">
<meta name="theme-color" content="#FAFAFA" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#050505" media="(prefers-color-scheme: dark)">
<meta property="og:type" content="article">
<meta property="og:site_name" content="spaces-kit">
<meta property="og:title" content="${esc(p.title)}">
<meta property="og:description" content="${d}">
<meta property="og:url" content="${url(p)}">
<meta property="og:image" content="${SITE}og.png">
<meta property="og:image:type" content="image/png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="${alt}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${esc(p.title)}">
<meta name="twitter:description" content="${d}">
<meta name="twitter:image" content="${SITE}og.png">
<meta name="twitter:image:alt" content="${alt}">
<link rel="icon" type="image/svg+xml" href="../favicon.svg">
<script>(function(){var t=new URLSearchParams(location.search).get("theme");if(t==="dark"||t==="light")document.documentElement.setAttribute("data-theme",t)})()</script>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=DM+Mono:wght@400&family=Inter+Tight:wght@400;500&display=swap" rel="stylesheet">
<link rel="stylesheet" href="docs.css">
`;
}

function header(p) {
  return `
<header class="nav wrap">
  <a class="brand" href="../" aria-label="spaces-kit">
    ${MARK}
    ${WORDMARK}
  </a>
  <nav aria-label="Main">
    <ul>
      <li><a href="./"${p.file !== "protocol.html" ? ' aria-current="page"' : ""}>Docs</a></li>
      <li class="wide"><a href="protocol.html"${p.file === "protocol.html" ? ' aria-current="page"' : ""}>Protocol</a></li>
      <li class="wide"><a href="https://www.npmjs.com/package/spaces-kit">npm</a></li>
      <li><a href="${REPO}">GitHub</a></li>
    </ul>
  </nav>
</header>
`;
}

function side(p) {
  const groups = MENU.map(([name, items]) => {
    const lis = items
      .map((i) =>
        i.file
          ? `        <li><a href="${i.file === "index.html" ? "./" : i.file}"${i.file === p.file ? ' aria-current="page"' : ""}>${esc(i.title)}</a></li>`
          : `        <li><a href="${i.href}">${esc(i.title)} <span class="ext" aria-hidden="true">↗</span></a></li>`,
      )
      .join("\n");
    return `      <h2>${name}</h2>\n      <ul>\n${lis}\n      </ul>`;
  }).join("\n");
  return `
  <details class="side" id="side" open>
    <summary><span class="label"><b>Docs</b> ${esc(p.title)}</span><span class="label">Menu</span></summary>
    <nav aria-label="Docs">
${groups}
    </nav>
  </details>
`;
}

/** "On this page": every <h2 id> in the article, with its text. */
function toc(html) {
  const article = html.slice(html.indexOf("<article"), html.indexOf("</article>"));
  const items = [...article.matchAll(/<h2 id="([^"]+)"[^>]*>([\s\S]*?)<\/h2>/g)].map(
    ([, id, inner]) => `      <li><a href="#${id}">${inner.replace(/<[^>]+>/g, "").trim()}</a></li>`,
  );
  if (!items.length) return "\n";
  return `
  <aside class="toc" aria-label="On this page">
    <p class="label">On this page</p>
    <ul>
${items.join("\n")}
    </ul>
  </aside>
`;
}

function next(p) {
  const i = PAGES.indexOf(p), n = PAGES[i + 1], b = PAGES[i - 1];
  const href = (x) => (x.file === "index.html" ? "./" : x.file);
  return `
    ${n ? `<a class="next" href="${href(n)}">
      <span><span class="label">Next</span><strong>${esc(n.title)}</strong></span>
      ${ARROW}
    </a>` : ""}
    ${b ? `<a class="prev" href="${href(b)}">← ${esc(b.title)}</a>` : ""}
    <div class="meta"><span class="label">MIT licensed</span><a class="label" href="${REPO}/blob/main/site/docs/${p.file}">Edit this page on GitHub</a></div>
    `;
}

const SKELETON = (p) => `<!doctype html>
<html lang="en">
<head><!-- docs:head --><!-- /docs:head --></head>
<body>
<!-- docs:header --><!-- /docs:header -->
<div class="docs wrap">
<!-- docs:side --><!-- /docs:side -->
  <article id="top">
    <p class="label"><b>Docs</b>&ensp;${esc(p.title)}</p>
    <h1>${esc(p.title)}</h1>
    <p class="lead">${esc(p.description)}</p>
    <!-- docs:next --><!-- /docs:next -->
  </article>
<!-- docs:toc --><!-- /docs:toc -->
</div>
<script src="docs.js"></script>
</body>
</html>
`;

function fill(html, name, body) {
  const re = new RegExp(`(<!-- docs:${name} -->)[\\s\\S]*?(<!-- /docs:${name} -->)`);
  if (!re.test(html)) throw new Error(`missing <!-- docs:${name} --> markers`);
  return html.replace(re, (_, a, b) => a + body + b);
}

const check = process.argv.includes("--check");
let stale = 0;
for (const p of PAGES) {
  const path = join(DIR, p.file);
  const before = existsSync(path) ? readFileSync(path, "utf8") : check ? null : SKELETON(p);
  if (before === null) { console.error(`missing: site/docs/${p.file}`); stale++; continue; }
  let after;
  try {
    after = before;
    after = fill(after, "head", head(p));
    after = fill(after, "header", header(p));
    after = fill(after, "side", side(p));
    after = fill(after, "next", next(p));
    after = fill(after, "toc", toc(after));
  } catch (e) {
    console.error(`site/docs/${p.file}: ${e.message}`); stale++; continue;
  }
  if (after === before && existsSync(path)) continue;
  if (check) { console.error(`out of date: site/docs/${p.file} (run node scripts/docs.mjs)`); stale++; continue; }
  writeFileSync(path, after);
  console.log(`wrote site/docs/${p.file}`);
}

// The sitemap lists the landing page and every docs page.
const sitemap = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>${SITE}</loc></url>
${PAGES.map((p) => `  <url><loc>${url(p)}</loc></url>`).join("\n")}
</urlset>
`;
const smPath = join(DIR, "..", "sitemap.xml");
if (readFileSync(smPath, "utf8") !== sitemap) {
  if (check) { console.error("out of date: site/sitemap.xml"); stale++; }
  else { writeFileSync(smPath, sitemap); console.log("wrote site/sitemap.xml"); }
}
if (stale) process.exit(1);
