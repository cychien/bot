// Web Push's crypto against RFC 8291's worked example, a decrypting push service, and a VAPID signature check.
import { describe, expect, it } from "vitest";
import { b64url, ecdh, encrypt, pushSubscription, unb64url, vapidAuthorization } from "../src/webpush";
import { decrypt, subscriber } from "./push";

const RFC = {
  plaintext: "When I grow up, I want to be a watermelon",
  asPrivate: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
  asPublic: "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
  uaPrivate: "q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94",
  uaPublic: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
  auth: "BTBZMqHH6r4Tts7J_aSIgg",
  salt: "DGv6ra1nlYgDCS1FRnbzlw",
  message:
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
};

async function pair(privateKey: string, publicKey: string, usages: ("deriveBits" | "sign")[], algorithm: "ECDH" | "ECDSA"): Promise<CryptoKeyPair> {
  const pub = unb64url(publicKey);
  const jwk = { kty: "EC", crv: "P-256", x: b64url(pub.slice(1, 33)), y: b64url(pub.slice(33, 65)), ext: true };
  return {
    privateKey: await crypto.subtle.importKey("jwk", { ...jwk, d: privateKey }, { name: algorithm, namedCurve: "P-256" }, true, usages),
    publicKey: await crypto.subtle.importKey("jwk", jwk, { name: algorithm, namedCurve: "P-256" }, true, algorithm === "ECDH" ? [] : ["verify"]),
  };
}

describe("web push", () => {
  it("encrypts RFC 8291's example to the very bytes the RFC shows", async () => {
    const as = await pair(RFC.asPrivate, RFC.asPublic, ["deriveBits"], "ECDH");
    const body = await encrypt(new TextEncoder().encode(RFC.plaintext), { p256dh: RFC.uaPublic, auth: RFC.auth }, as, unb64url(RFC.salt));
    expect(b64url(body)).toBe(RFC.message);
  });

  it("encrypts with a fresh key and salt each time, which the subscriber decrypts", async () => {
    const { sub, read } = await subscriber("https://push.example/x");
    const text = JSON.stringify({ bot: "garden", title: "Garden", body: "Done: the hero is blue now ✓" });
    const [one, two] = [await encrypt(new TextEncoder().encode(text), sub), await encrypt(new TextEncoder().encode(text), sub)];
    expect(b64url(one.slice(0, 16))).not.toBe(b64url(two.slice(0, 16)));
    expect(await read(one)).toBe(text);
    expect(await read(two)).toBe(text);
  });

  it("signs a VAPID token for the push service's origin that the public key verifies", async () => {
    const keys = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const publicKey = b64url(new Uint8Array((await crypto.subtle.exportKey("raw", keys.publicKey)) as ArrayBuffer));
    const privateKey = String(((await crypto.subtle.exportKey("jwk", keys.privateKey)) as JsonWebKey).d);
    const header = await vapidAuthorization("https://web.push.apple.com/QGuQ/abc", { publicKey, privateKey, subject: "https://app.example.com" }, Date.UTC(2026, 11, 14));
    const [, token, k] = /^vapid t=([^,]+), k=(.+)$/.exec(header)!;
    expect(k).toBe(publicKey);
    const [h, c, s] = token!.split(".");
    expect(JSON.parse(new TextDecoder().decode(unb64url(c!)))).toEqual({ aud: "https://web.push.apple.com", exp: Date.UTC(2026, 11, 14) / 1000 + 43200, sub: "https://app.example.com" });
    const ok = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, keys.publicKey, unb64url(s!), new TextEncoder().encode(`${h}.${c}`));
    expect(ok).toBe(true);
  });

  it("takes a browser's subscription only when its endpoint is https and its keys have the right shape", () => {
    const keys = { p256dh: RFC.uaPublic, auth: RFC.auth };
    expect(pushSubscription({ endpoint: "https://web.push.apple.com/QGuQ/abc", keys })).toEqual({ endpoint: "https://web.push.apple.com/QGuQ/abc", ...keys });
    expect(pushSubscription({ endpoint: "http://web.push.apple.com/x", keys })).toBeNull();
    expect(pushSubscription({ endpoint: "https://web.push.apple.com/x", keys: { ...keys, auth: "x" } })).toBeNull();
    expect(pushSubscription(null)).toBeNull();
  });
});
