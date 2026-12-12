/**
 * Carrying a device's spaces into the copy of the app that's installed from it.
 *
 * On iOS a web app added to the Home Screen starts with storage of its own: nothing of Safari's comes
 * along, not localStorage, IndexedDB, Cache Storage or cookies (measured on iOS 26.5 and 27.0). And
 * links tapped anywhere open in Safari, never in the installed app. So the member keys stay behind, and
 * the installed app opens empty. What does come along is the manifest's `start_url`, fragment and all:
 * Safari reads the manifest once, when the page loads, and the installed app opens that address.
 *
 * So, in a Safari tab on iOS:
 *  1. Before anything else runs, `handoffHeadScript` picks a secret (once, kept in localStorage) and
 *     points the page's manifest at a copy of itself whose `start_url` ends in `#handoff=<secret>`.
 *     It has to happen while the page parses: Safari doesn't read a manifest that changes later.
 *  2. Once the page is up, the client leaves a transfer link (one single-use, one-hour device pass per
 *     shared space) with the server, encrypted with a key made from the secret: `postHandoff`. The
 *     server keeps it for an hour and hands it out once; it never sees the secret or the passes.
 *  3. The installed app opens at `start_url`, reads the secret from its own address (`handoffSecret`),
 *     and takes the link: `takeHandoff`. Accepting it makes that app another device of the same member
 *     in every space, with a key of its own; Safari stays signed in.
 *
 * The secret never leaves the phone: it's after the `#`, which isn't sent with a request, and it lives
 * where the member keys live already. What it unlocks is single-use and short-lived.
 */

/** Where the secret is in the installed app's first address: `<start_url>#handoff=<secret>`. */
export const HANDOFF_PARAM = "handoff";

/** Where the secret is kept in the Safari tab (localStorage). */
export const HANDOFF_SECRET_KEY = "spaces.handoff";

/** How long the server keeps a handed-off link: the life of the passes in it. */
export const HANDOFF_TTL_MS = 60 * 60 * 1000;

/** The most the server keeps for one handoff (base64url of the encrypted link). */
export const HANDOFF_MAX_BLOB = 8192;

/** 32 random bytes, base64url. */
export const HANDOFF_SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** A handoff's id and proof as the server sees them: base64url SHA-256, 43 characters. */
export const HANDOFF_ID_PATTERN = /^[A-Za-z0-9_-]{43}$/;

const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromB64url = (text: string) => Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const digest = async (label: string, secret: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`spaces-kit handoff ${label}:${secret}`)));

/** A new secret: what the head script makes, and what a client without one can use. */
export const newHandoffSecret = () => b64url(crypto.getRandomValues(new Uint8Array(32)));

/**
 * What the server is told, made from the secret: `id` names the handoff, `proof` lets whoever holds
 * the secret replace what's there (the server keeps only its hash), and `key` encrypts the link.
 */
export async function handoffKeys(secret: string) {
  const [id, proof, raw] = await Promise.all([digest("id", secret), digest("proof", secret), digest("key", secret)]);
  const key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
  return { id: b64url(id), proof: b64url(proof), key };
}

/** The link, encrypted: base64url of a 12-byte IV and the AES-GCM ciphertext. */
export async function sealHandoff(key: CryptoKey, link: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(link)));
  const out = new Uint8Array(iv.length + sealed.length);
  out.set(iv);
  out.set(sealed, iv.length);
  return b64url(out);
}

/** The link back, or undefined if it wasn't sealed with this key. */
export async function openHandoff(key: CryptoKey, blob: string) {
  try {
    const bytes = fromB64url(blob);
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.slice(0, 12) }, key, bytes.slice(12));
    return new TextDecoder().decode(plain);
  } catch {
    return undefined;
  }
}

/** The secret in an address's fragment (`#handoff=<secret>`), if there is one. */
export function handoffSecret(hash: string): string | undefined {
  const value = new URLSearchParams(hash.replace(/^#/, "")).get(HANDOFF_PARAM) ?? "";
  return HANDOFF_SECRET_PATTERN.test(value) ? value : undefined;
}

/**
 * The few lines for the page's `<head>`, in place of its `<link rel="manifest">`: they add that link.
 * Safari takes the first manifest link it sees and reads it while the page loads; a link in the HTML
 * is fetched at once, and changing or replacing it from a script afterwards changes nothing (measured
 * on iOS 26.5 and 27.0). So the page has none of its own, and this script adds the only one: the
 * manifest at `href` (or the one named by `data-manifest` on `<html>`, set by an earlier script, e.g.
 * for an icon the person chose); and in a Safari tab on iOS (and iPadOS) a copy of it whose
 * `start_url` carries this device's handoff secret, made once and kept in localStorage. Everywhere
 * else the plain one: an installed app, a Mac (where `navigator.standalone` exists too, without
 * touch), Chrome and Android, which share their storage with the installed app anyway. Should anything
 * fail, the plain one.
 *
 * `manifests`: every manifest the page may link, by its `href`, as JSON objects. For an `href` not in
 * it, the plain link.
 */
export function handoffHeadScript({ manifests, href, key = HANDOFF_SECRET_KEY }: { manifests: Record<string, object>; href: string; key?: string }) {
  const handoff = [
    "var n=navigator;",
    // A Safari tab on an iPhone or iPad: not installed, not a Mac, not another browser.
    "if(!('standalone' in n)||n.standalone||!(n.maxTouchPoints>0)||matchMedia('(display-mode: standalone)').matches)return;",
    `var m=${JSON.stringify(manifests)}[h];if(!m)return;`,
    `var k=${JSON.stringify(key)},s=localStorage.getItem(k);`,
    `if(!s||!${HANDOFF_SECRET_PATTERN}.test(s)){var b=crypto.getRandomValues(new Uint8Array(32));s=btoa(String.fromCharCode.apply(null,b)).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'');localStorage.setItem(k,s)}`,
    // Absolute, because a blob: manifest has no address of its own to resolve against.
    `var u=new URL(m.start_url||'/',location.href);u.hash='${HANDOFF_PARAM}='+s;`,
    "var c={};for(var p in m)c[p]=m[p];c.start_url=u.href;",
    "['scope','id'].forEach(function(f){if(typeof m[f]==='string')c[f]=new URL(m[f],location.href).href});",
    "if(c.icons)c.icons=c.icons.map(function(i){var j={};for(var q in i)j[q]=i[q];j.src=new URL(i.src,location.href).href;return j});",
    "l.href=URL.createObjectURL(new Blob([JSON.stringify(c)],{type:'application/manifest+json'}));",
  ].join("");
  return [
    "(function(){var d=document,l=d.createElement('link');l.rel='manifest';",
    `var h=d.documentElement.getAttribute('data-manifest')||${JSON.stringify(href)};l.href=h;`,
    `try{(function(){${handoff}})()}catch(e){l.href=h}`,
    "d.head.appendChild(l)})()",
  ].join("");
}
