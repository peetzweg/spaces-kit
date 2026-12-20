// Web Push's crypto against the RFCs, and the checks on what a device hands in.
import assert from "node:assert/strict";
import { test } from "node:test";
import { checkEndpoint, checkKeys, encryptPush, fromB64url, generateVapidKeys, importVapidKey, isCurvePoint, MAX_PLAINTEXT_BYTES, PUSH_BODY_BYTES, toB64url, topicFor, vapidToken } from "../src/server/webpush.ts";
import { b64, decryptPush, pushDevice } from "../src/testing/push.ts";

const enc = new TextEncoder();

/** A private P-256 key from its scalar and public point, as WebCrypto takes it. */
async function ecdhPair(d: string, publicKey: string): Promise<CryptoKeyPair> {
  const point = b64(publicKey);
  const jwk = { kty: "EC", crv: "P-256", x: toB64url(point.slice(1, 33)), y: toB64url(point.slice(33)), ext: true };
  return {
    privateKey: await crypto.subtle.importKey("jwk", { ...jwk, d }, { name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]),
    publicKey: await crypto.subtle.importKey("jwk", jwk, { name: "ECDH", namedCurve: "P-256" }, true, []),
  };
}

// RFC 8291, Appendix A: every input fixed, the exact message out.
const V = {
  plaintext: "When I grow up, I want to be a watermelon",
  asPrivate: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
  asPublic: "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
  uaPrivate: "q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94",
  uaPublic: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
  salt: "DGv6ra1nlYgDCS1FRnbzlw",
  auth: "BTBZMqHH6r4Tts7J_aSIgg",
  message:
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
};

test("the RFC 8291 example comes out byte for byte (no padding, as in the RFC)", async () => {
  const sender = await ecdhPair(V.asPrivate, V.asPublic);
  const plaintext = enc.encode(V.plaintext);
  // The RFC's message has no padding: the record is the plaintext and its delimiter.
  const padTo = 86 + 16 + plaintext.length + 1;
  const body = await encryptPush({ p256dh: V.uaPublic, auth: V.auth }, plaintext, { padTo, salt: b64(V.salt), sender });
  assert.equal(toB64url(body), V.message);
});

test("…and the receiving side reads it back", async () => {
  const ua = await ecdhPair(V.uaPrivate, V.uaPublic);
  const out = await decryptPush(b64(V.message), { privateKey: ua.privateKey, publicKey: b64(V.uaPublic), auth: b64(V.auth) });
  assert.equal(new TextDecoder().decode(out), V.plaintext);
});

test("every body is the same size whatever it carries, and each is encrypted afresh", async () => {
  const device = await pushDevice();
  const sub = { p256dh: device.subscription.keys.p256dh, auth: device.subscription.keys.auth };
  const small = await encryptPush(sub, enc.encode(JSON.stringify({ a: 1 })));
  const again = await encryptPush(sub, enc.encode(JSON.stringify({ a: 1 })));
  const big = await encryptPush(sub, enc.encode(JSON.stringify({ a: "x".repeat(3000) })));
  assert.equal(small.length, PUSH_BODY_BYTES);
  assert.equal(big.length, PUSH_BODY_BYTES);
  assert.notDeepEqual(small, again, "a fresh salt and sender key each time");
  assert.deepEqual(await device.read(small), { a: 1 });
  assert.equal((await device.read(big)).a.length, 3000);
  const full = enc.encode("y".repeat(MAX_PLAINTEXT_BYTES));
  assert.equal((await encryptPush(sub, full)).length, PUSH_BODY_BYTES, "the most it takes");
  await assert.rejects(encryptPush(sub, enc.encode("y".repeat(MAX_PLAINTEXT_BYTES + 1))), /too large/);
});

test("a VAPID token verifies with the public key, for the push service's origin", async () => {
  const keys = await generateVapidKeys();
  assert.equal(fromB64url(keys.publicKey)?.length, 65);
  assert.equal(fromB64url(keys.privateKey)?.length, 32);
  const token = await vapidToken(await importVapidKey(keys), { audience: "https://fcm.googleapis.com", subject: "mailto:ops@example.com", expiresAt: 1_900_000_000 });
  const [head, claims, sig] = token.split(".") as [string, string, string];
  assert.deepEqual(JSON.parse(new TextDecoder().decode(b64(head))), { typ: "JWT", alg: "ES256" });
  assert.deepEqual(JSON.parse(new TextDecoder().decode(b64(claims))), { aud: "https://fcm.googleapis.com", exp: 1_900_000_000, sub: "mailto:ops@example.com" });
  const pub = await crypto.subtle.importKey("raw", b64(keys.publicKey), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  assert.ok(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, pub, b64(sig), enc.encode(`${head}.${claims}`)));
});

test("a topic is 32 characters, the same for a tag on one device, different on another", async () => {
  const a = await pushDevice();
  const b = await pushDevice();
  const t1 = await topicFor(a.subscription.keys.auth, "abc", "todos");
  assert.match(t1, /^[A-Za-z0-9_-]{32}$/);
  assert.equal(await topicFor(a.subscription.keys.auth, "abc", "todos"), t1);
  assert.notEqual(await topicFor(a.subscription.keys.auth, "xyz", "todos"), t1, "two spaces with one tag don't replace each other's pushes on one device");
  assert.notEqual(await topicFor(b.subscription.keys.auth, "abc", "todos"), t1, "the push service can't tell which devices share a space");
});

test("only push services' endpoints are taken", () => {
  for (const ok of [
    "https://fcm.googleapis.com/fcm/send/abc",
    "https://android.googleapis.com/gcm/send/abc",
    "https://updates.push.services.mozilla.com/wpush/v2/abc",
    "https://web.push.apple.com/QGx2",
    "https://wns2-par02p.notify.windows.com/w/?token=abc",
  ])
    assert.equal(checkEndpoint(ok), undefined, ok);
  for (const bad of [
    "http://fcm.googleapis.com/fcm/send/abc", // not https
    "https://fcm.googleapis.com:8443/fcm/send/abc", // a port
    "https://user:pw@fcm.googleapis.com/x", // userinfo
    "https://storage.googleapis.com/bucket/x", // googleapis hosts user content
    "https://evil-push.apple.com.example.com/x", // apple.com isn't the end
    "https://push.apple.com/x", // the bare suffix, not a host under it
    "https://notify.windows.com.evil/x",
    "https://169.254.169.254/latest",
    "https://localhost/x",
    "not a url",
    "",
    42,
    "https://fcm.googleapis.com/" + "a".repeat(2100),
  ])
    assert.ok(checkEndpoint(bad), String(bad).slice(0, 60));
});

test("subscription keys: a point and a 16-byte secret", async () => {
  const { subscription } = await pushDevice();
  assert.equal(checkKeys(subscription.keys), undefined);
  assert.ok(checkKeys({ ...subscription.keys, auth: toB64url(new Uint8Array(15)) }));
  assert.ok(checkKeys({ ...subscription.keys, p256dh: toB64url(new Uint8Array(65)) }), "doesn't start 0x04");
  assert.ok(checkKeys(undefined));
  assert.ok(await isCurvePoint(subscription.keys.p256dh));
  const offCurve = new Uint8Array(65);
  offCurve[0] = 4;
  assert.equal(await isCurvePoint(toB64url(offCurve)), false, "65 bytes starting 0x04, but not on the curve");
});
