/**
 * Web Push, on WebCrypto alone: the message encryption (RFC 8291, with the aes128gcm content coding of
 * RFC 8188), the VAPID signature that says which server sends it (RFC 8292), and the checks on what a
 * device hands in. Runs in a Worker, a Durable Object, Node and a browser; no dependency.
 *
 * Nothing here knows about spaces: `space.ts` decides who gets what, this only wraps and signs it.
 */

const enc = new TextEncoder();

// ---- base64url ----

export function toB64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Undefined when it isn't base64url. */
export function fromB64url(text: string): Uint8Array | undefined {
  if (typeof text !== "string" || !/^[A-Za-z0-9_-]*$/.test(text)) return undefined;
  try {
    const s = atob(text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (text.length % 4)) % 4));
    return Uint8Array.from(s, (c) => c.charCodeAt(0));
  } catch {
    return undefined;
  }
}

const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

/** WebCrypto wants an ArrayBuffer-backed view; a copy makes sure of it whatever the caller passed. */
const buf = (bytes: Uint8Array) => new Uint8Array(bytes).buffer as ArrayBuffer;

async function hmac(key: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey("raw", buf(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, buf(data)));
}

/** HKDF (RFC 5869) with one block of output, which is all Web Push needs: extract, then expand to `length` ≤ 32. */
export async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, length: number): Promise<Uint8Array> {
  const prk = await hmac(salt, ikm);
  return (await hmac(prk, concat(info, new Uint8Array([1])))).slice(0, length);
}

// ---- keys ----

/** A P-256 public key as Web Push writes it: the uncompressed point, 65 bytes starting 0x04. */
export const isPoint = (bytes: Uint8Array | undefined): bytes is Uint8Array => bytes?.length === 65 && bytes[0] === 4;

/**
 * A new VAPID key pair for an app's Worker: `SPACES_VAPID_PUBLIC_KEY` and `SPACES_VAPID_PRIVATE_KEY`.
 * Run once, keep the private one secret (`wrangler secret put`), never change it lightly: every device's
 * subscription is made for the public key, and a new one means each device subscribes again.
 */
export async function generateVapidKeys(): Promise<{ publicKey: string; privateKey: string }> {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const publicKey = new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const { d } = (await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey;
  return { publicKey: toB64url(publicKey), privateKey: d! };
}

export interface VapidKeys {
  publicKey: string;
  privateKey: string;
  subject: string;
}

/**
 * The VAPID keys from a Worker's environment, or undefined when push isn't set up or they're unusable: a
 * public key that isn't an uncompressed P-256 point in base64url, a private key that isn't 32 bytes, or
 * a subject that isn't `mailto:` or `https:` (Apple refuses those pushes). Checked here so a bad secret
 * turns push off (the routes answer 501) instead of every device being told it's subscribed.
 */
export function vapidFromEnv(env: { SPACES_VAPID_PUBLIC_KEY?: string; SPACES_VAPID_PRIVATE_KEY?: string; SPACES_VAPID_SUBJECT?: string }): VapidKeys | undefined {
  const { SPACES_VAPID_PUBLIC_KEY: publicKey, SPACES_VAPID_PRIVATE_KEY: privateKey, SPACES_VAPID_SUBJECT: subject } = env;
  if (!publicKey || !privateKey || !subject) return undefined;
  if (!/^[A-Za-z0-9_-]+$/.test(publicKey) || !isPoint(fromB64url(publicKey))) return undefined;
  if (!/^[A-Za-z0-9_-]+$/.test(privateKey) || fromB64url(privateKey)?.length !== 32) return undefined;
  if (!/^(mailto:\S+@\S+|https:\/\/\S+)$/.test(subject)) return undefined;
  return { publicKey, privateKey, subject };
}

/** The private key as WebCrypto takes it: a JWK, with x and y from the public point. */
export async function importVapidKey(keys: Pick<VapidKeys, "publicKey" | "privateKey">): Promise<CryptoKey> {
  const point = fromB64url(keys.publicKey);
  if (!isPoint(point)) throw new Error("SPACES_VAPID_PUBLIC_KEY isn't a P-256 public key (65 bytes, base64url)");
  const jwk: JsonWebKey = { kty: "EC", crv: "P-256", x: toB64url(point.slice(1, 33)), y: toB64url(point.slice(33)), d: keys.privateKey, ext: true };
  return crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
}

/**
 * The VAPID token for one push service (RFC 8292): an ES256 JWT for the endpoint's origin, `expiresAt`
 * in seconds (at most a day ahead; push services refuse more). Sent as `Authorization: vapid t=…, k=…`.
 */
export async function vapidToken(privateKey: CryptoKey, { audience, subject, expiresAt }: { audience: string; subject: string; expiresAt: number }): Promise<string> {
  const part = (o: object) => toB64url(enc.encode(JSON.stringify(o)));
  const unsigned = `${part({ typ: "JWT", alg: "ES256" })}.${part({ aud: audience, exp: expiresAt, sub: subject })}`;
  // WebCrypto's ECDSA signature is r ‖ s, 64 bytes: what JWS wants for ES256.
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, privateKey, enc.encode(unsigned)));
  return `${unsigned}.${toB64url(sig)}`;
}

// ---- the message ----

/** The record size written in every message's header. The body is smaller: see `PUSH_BODY_BYTES`. */
export const RECORD_SIZE = 4096;
/** salt (16) ‖ rs (4) ‖ idlen (1) ‖ keyid (the sender's public key, 65). */
export const HEADER_BYTES = 86;
/** AES-GCM's tag. */
const TAG_BYTES = 16;
/**
 * How big every message's body is, padded to it whatever it carries, so its length says nothing about
 * what's inside. Under the 4096 bytes push services take, with room to spare.
 */
export const PUSH_BODY_BYTES = 4000;
/** The most plaintext a message can carry: the body, less the header, the tag and the padding delimiter. */
export const MAX_PLAINTEXT_BYTES = PUSH_BODY_BYTES - HEADER_BYTES - TAG_BYTES - 1;

export interface Subscription {
  endpoint: string;
  /** base64url, the browser's P-256 public key. */
  p256dh: string;
  /** base64url, 16 bytes. */
  auth: string;
}

/**
 * The body of one push (RFC 8291): `plaintext` encrypted for this subscription in a single aes128gcm
 * record, padded so the whole body is `padTo` bytes. `salt` and `sender` are for tests that check a
 * known vector; otherwise both are fresh for every message, as they must be.
 */
export async function encryptPush(
  sub: Pick<Subscription, "p256dh" | "auth">,
  plaintext: Uint8Array,
  { padTo = PUSH_BODY_BYTES, salt = crypto.getRandomValues(new Uint8Array(16)), sender }: { padTo?: number; salt?: Uint8Array; sender?: CryptoKeyPair } = {},
): Promise<Uint8Array> {
  const uaPublic = fromB64url(sub.p256dh);
  const authSecret = fromB64url(sub.auth);
  if (!isPoint(uaPublic) || authSecret?.length !== 16) throw new Error("bad subscription keys");
  const room = padTo - HEADER_BYTES - TAG_BYTES - 1;
  if (plaintext.length > room) throw new Error(`push too large: ${plaintext.length} bytes, ${room} fit`);

  const pair = sender ?? ((await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair);
  const asPublic = new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const theirs = await crypto.subtle.importKey("raw", buf(uaPublic), { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: theirs }, pair.privateKey, 256));

  const { cek, nonce } = await contentKeys(shared, authSecret, uaPublic, asPublic, salt);
  // The only record, so the last: data ‖ 0x02 ‖ zeros.
  const record = new Uint8Array(padTo - HEADER_BYTES - TAG_BYTES);
  record.set(plaintext);
  record[plaintext.length] = 2;
  const key = await crypto.subtle.importKey("raw", buf(cek), "AES-GCM", false, ["encrypt"]);
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: buf(nonce) }, key, buf(record)));

  const header = new Uint8Array(HEADER_BYTES);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, RECORD_SIZE);
  header[20] = 65;
  header.set(asPublic, 21);
  return concat(header, sealed);
}

/** RFC 8291 §3.4 and RFC 8188 §2.2: from the ECDH secret to the content key and nonce. Both sides use it. */
export async function contentKeys(shared: Uint8Array, authSecret: Uint8Array, uaPublic: Uint8Array, asPublic: Uint8Array, salt: Uint8Array) {
  const ikm = await hkdf(authSecret, shared, concat(enc.encode("WebPush: info\0"), uaPublic, asPublic), 32);
  const [cek, nonce] = await Promise.all([hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16), hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12)]);
  return { cek, nonce };
}

/**
 * The `Topic` header for a space's tag, for one subscription: a newer push with the same topic replaces
 * one the push service hasn't delivered yet. Keyed with the subscription's own secret, so the push service
 * sees a different topic on every device and can't tell which devices are in a space together. The space
 * is in it because one browser has one subscription for every space: two spaces using the same tag must
 * not replace each other's waiting pushes.
 */
export async function topicFor(authSecret: string, spaceId: string, tag: string): Promise<string> {
  const secret = fromB64url(authSecret);
  if (!secret) throw new Error("bad auth secret");
  return toB64url(await hmac(secret, enc.encode(`${spaceId}\0${tag}`))).slice(0, 32);
}

// ---- what a device hands in ----

/**
 * The push services a subscription may point at, by host: an exact host, or `.example.com` for any
 * host under it. Only these are ever sent to, so the server never POSTs to an address a client made up.
 * Never `.googleapis.com`: it serves user content too.
 */
export const PUSH_HOSTS: readonly string[] = [
  "fcm.googleapis.com", // Chrome, Edge on Android, most Chromium browsers
  "android.googleapis.com", // older Chrome subscriptions
  "updates.push.services.mozilla.com", // Firefox
  ".push.apple.com", // Safari on macOS, iOS and iPadOS (web.push.apple.com)
  ".notify.windows.com", // Edge on Windows (WNS)
];

/** Longest endpoint taken. WNS's are long. */
export const MAX_ENDPOINT_BYTES = 2048;

/** Why this endpoint isn't one to send to, or undefined when it is. */
export function checkEndpoint(endpoint: unknown, hosts: readonly string[] = PUSH_HOSTS): string | undefined {
  if (typeof endpoint !== "string" || !endpoint || enc.encode(endpoint).length > MAX_ENDPOINT_BYTES) return "bad push endpoint";
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return "bad push endpoint";
  }
  if (url.protocol !== "https:" || url.port || url.username || url.password) return "bad push endpoint";
  const host = url.hostname.toLowerCase();
  const known = hosts.some((h) => (h.startsWith(".") ? host.endsWith(h) && host.length > h.length : host === h));
  return known ? undefined : "not a push service this server sends to";
}

/** Why these subscription keys won't do, or undefined. Checks the shape; `space.ts` also imports the point. */
export function checkKeys(keys: unknown): string | undefined {
  const k = keys as { p256dh?: unknown; auth?: unknown } | undefined;
  if (typeof k?.p256dh !== "string" || !isPoint(fromB64url(k.p256dh))) return "bad push key";
  if (typeof k.auth !== "string" || fromB64url(k.auth)?.length !== 16) return "bad push auth secret";
}

/** Whether `p256dh` is a point on the curve, not just 65 bytes that start right. */
export async function isCurvePoint(p256dh: string): Promise<boolean> {
  const point = fromB64url(p256dh);
  if (!isPoint(point)) return false;
  try {
    await crypto.subtle.importKey("raw", buf(point), { name: "ECDH", namedCurve: "P-256" }, false, []);
    return true;
  } catch {
    return false;
  }
}
