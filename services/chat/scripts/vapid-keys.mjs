// A fresh VAPID key pair for Web Push, printed as the two chat secrets it sets: the public key as the browser takes it
// (an uncompressed P-256 point, base64url) and the private scalar.
const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const publicKey = Buffer.from(await crypto.subtle.exportKey("raw", keys.publicKey)).toString("base64url");
const { d } = await crypto.subtle.exportKey("jwk", keys.privateKey);
console.log(`VAPID_PUBLIC_KEY=${publicKey}`);
console.log(`VAPID_PRIVATE_KEY=${d}`);
