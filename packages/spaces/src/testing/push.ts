// A push service and devices that receive from it, in-process: what a test needs to see what a space sends.
import { contentKeys, fromB64url, toB64url, HEADER_BYTES } from "../server/webpush.js";

const buf = (bytes: Uint8Array) => new Uint8Array(bytes).buffer as ArrayBuffer;

/** Decrypts a push body (RFC 8291, one aes128gcm record) with the receiving side's keys; returns the plaintext without its padding. */
export async function decryptPush(body: Uint8Array, ua: { privateKey: CryptoKey; publicKey: Uint8Array; auth: Uint8Array }): Promise<Uint8Array> {
  const salt = body.slice(0, 16);
  const idlen = body[20]!;
  const asPublic = body.slice(21, 21 + idlen);
  const sealed = body.slice(21 + idlen);
  if (21 + idlen !== HEADER_BYTES) throw new Error("unexpected key id length");
  const sender = await crypto.subtle.importKey("raw", buf(asPublic), { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: sender }, ua.privateKey, 256));
  const { cek, nonce } = await contentKeys(shared, ua.auth, ua.publicKey, asPublic, salt);
  const key = await crypto.subtle.importKey("raw", buf(cek), "AES-GCM", false, ["decrypt"]);
  const record = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: buf(nonce) }, key, buf(sealed)));
  let end = record.length - 1;
  while (end >= 0 && record[end] === 0) end--;
  if (record[end] !== 2) throw new Error("not the last record: no 0x02 delimiter");
  return record.slice(0, end);
}

/** One push as the push service got it. */
export interface ReceivedPush {
  endpoint: string;
  headers: Record<string, string>;
  body: Uint8Array;
}

/**
 * A browser's push subscription, made here so a test can read what's sent to it: `subscription` is what
 * the browser hands the page (and the page the space); `read` decrypts a body sent to it.
 */
export async function pushDevice(host = "fcm.googleapis.com") {
  const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
  const publicKey = new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const auth = crypto.getRandomValues(new Uint8Array(16));
  const endpoint = `https://${host}/fcm/send/${toB64url(crypto.getRandomValues(new Uint8Array(24)))}`;
  return {
    subscription: { endpoint, keys: { p256dh: toB64url(publicKey), auth: toB64url(auth) } },
    /** The message a body carries, as JSON. */
    async read(body: Uint8Array): Promise<any> {
      return JSON.parse(new TextDecoder().decode(await decryptPush(body, { privateKey: pair.privateKey, publicKey, auth })));
    },
  };
}
export type PushDevice = Awaited<ReturnType<typeof pushDevice>>;

/** Decodes base64url, throwing on anything else: for tests. */
export const b64 = (text: string) => {
  const bytes = fromB64url(text);
  if (!bytes) throw new Error("not base64url");
  return new Uint8Array(bytes);
};
