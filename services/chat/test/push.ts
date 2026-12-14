// A browser's side of Web Push for the specs: a subscription with its own keys, and the decryption its push service does.
import { b64url, ecdh } from "../src/webpush";

/** What the browser's push service does with an aes128gcm body, written from RFC 8291 section 3 apart from the sender. */
export async function decrypt(body: Uint8Array, ua: CryptoKeyPair, uaPublic: Uint8Array, auth: Uint8Array): Promise<string> {
  const salt = body.slice(0, 16);
  const idlen = body[20]!;
  const asPublic = body.slice(21, 21 + idlen);
  const sealed = body.slice(21 + idlen);
  const as = await crypto.subtle.importKey("raw", asPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = await crypto.subtle.deriveBits(ecdh(as), ua.privateKey, 256);
  const derive = async (salt: BufferSource, ikm: BufferSource, info: Uint8Array, bits: number) =>
    new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]), bits));
  const te = new TextEncoder();
  const ikm = await derive(auth, shared, new Uint8Array([...te.encode("WebPush: info\0"), ...uaPublic, ...asPublic]), 256);
  const cek = await derive(salt, ikm, te.encode("Content-Encoding: aes128gcm\0"), 128);
  const nonce = await derive(salt, ikm, te.encode("Content-Encoding: nonce\0"), 96);
  const plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce }, await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["decrypt"]), sealed));
  if (plain.at(-1) !== 2) throw new Error("not the last record");
  return new TextDecoder().decode(plain.slice(0, -1));
}

/** A fresh subscription at `endpoint` and a reader for what is pushed to it. */
export async function subscriber(endpoint: string) {
  const ua = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
  const uaPublic = new Uint8Array((await crypto.subtle.exportKey("raw", ua.publicKey)) as ArrayBuffer);
  const auth = crypto.getRandomValues(new Uint8Array(16));
  const sub = { endpoint, p256dh: b64url(uaPublic), auth: b64url(auth) };
  return { sub, read: (body: Uint8Array) => decrypt(body, ua, uaPublic, auth) };
}
