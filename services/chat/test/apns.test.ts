// Apple's push service: the provider token against its public key, one request per device, and what a device may say of itself.
import { afterEach, expect, it, vi } from "vitest";
import { appleDevice, providerToken, sendApple } from "../src/apns";
import { b64url, unb64url } from "../src/webpush";

const DEVICE = { endpoint: `https://api.push.apple.com/3/device/${"ab".repeat(32)}`, topic: "com.hirebucky.app" };
const NOW = Date.UTC(2093, 0, 2, 3, 4, 5);

async function teamKey(id: string) {
  const keys = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const der = new Uint8Array((await crypto.subtle.exportKey("pkcs8", keys.privateKey)) as ArrayBuffer);
  const lines = btoa(String.fromCharCode(...der)).match(/.{1,64}/g)!;
  return { publicKey: keys.publicKey, key: { pem: ["-----BEGIN PRIVATE KEY-----", ...lines, "-----END PRIVATE KEY-----", ""].join("\n"), id, team: "TEAM123456" } };
}

const read = (part: string) => JSON.parse(new TextDecoder().decode(unb64url(part)));

afterEach(() => vi.restoreAllMocks());

it("signs in as the team with its key, and keeps that sign-in as long as Apple wants it kept", async () => {
  const { key, publicKey } = await teamKey("KEY1");
  const token = await providerToken(key, NOW);
  const [head, claims, signature] = token.split(".") as [string, string, string];
  expect([read(head), read(claims)]).toEqual([{ alg: "ES256", kid: "KEY1" }, { iss: "TEAM123456", iat: NOW / 1000 }]);
  expect(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, publicKey, unb64url(signature), new TextEncoder().encode(`${head}.${claims}`))).toBe(true);
  expect(await providerToken(key, NOW + 39 * 60_000)).toBe(token);
  expect(read((await providerToken(key, NOW + 41 * 60_000)).split(".")[1]!).iat).toBe(NOW / 1000 + 41 * 60);
  const oneLine = { ...key, id: "KEY2", pem: key.pem.replaceAll("\n", "\\n") };
  expect(read((await providerToken(oneLine, NOW)).split(".")[0]!).kid).toBe("KEY2");
});

it("sends a notice, and says whether the app is still there", async () => {
  const { key } = await teamKey("KEY3");
  const answers = [new Response(null, { status: 200 }), Response.json({ reason: "BadDeviceToken" }, { status: 400 }), Response.json({ reason: "TooManyRequests" }, { status: 429 }), new Response("busy", { status: 503 })];
  const asked = vi.spyOn(globalThis, "fetch").mockImplementation(async () => answers.shift()!);
  expect(await sendApple(DEVICE, { aps: { badge: 1 } }, key, "/bots/a/tabs/b")).toBeNull();
  const [url, request] = asked.mock.calls[0]!;
  const headers = new Headers(request!.headers);
  expect([url, request!.method, request!.body]).toEqual([DEVICE.endpoint, "POST", '{"aps":{"badge":1}}']);
  expect(["apns-topic", "apns-push-type", "apns-priority"].map((name) => headers.get(name))).toEqual(["com.hirebucky.app", "alert", "10"]);
  expect(headers.get("authorization")).toBe(`bearer ${await providerToken(key)}`);
  expect(headers.get("apns-collapse-id")).toBe(b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("/bots/a/tabs/b")))));
  expect(await sendApple(DEVICE, {}, key)).toEqual({ status: 400, reason: "BadDeviceToken", gone: true });
  expect(new Headers(asked.mock.calls[1]![1]!.headers).has("apns-collapse-id")).toBe(false);
  expect(await sendApple(DEVICE, {}, key)).toEqual({ status: 429, reason: "TooManyRequests", gone: false });
  expect(await sendApple(DEVICE, {}, key)).toEqual({ status: 503, reason: "", gone: false });
});

it("takes an app's own word on its device only in the right shape", () => {
  const token = "0f".repeat(32);
  expect(appleDevice({ token, topic: "com.hirebucky.app" })).toEqual({ endpoint: `https://api.push.apple.com/3/device/${token}`, topic: "com.hirebucky.app" });
  expect(appleDevice({ token, topic: "com.hirebucky.app", sandbox: true })?.endpoint).toBe(`https://api.sandbox.push.apple.com/3/device/${token}`);
  for (const wrong of [null, {}, { token }, { token: "../../x", topic: "a" }, { token: token.toUpperCase(), topic: "a" }, { token, topic: "a b" }]) expect(appleDevice(wrong)).toBeNull();
});
