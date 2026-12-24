import { createHash, sign, verify, createPrivateKey } from "node:crypto";
import { readFileSync, readdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { CLIS, release } from "../services/box/src/runtime/release.ts";
import { install, REGISTRY, packageName, packageVersion, tarball } from "../services/box/src/runtime/artifacts.ts";

const root = fileURLToPath(new URL("../", import.meta.url));

export function packBox(version) {
  const src = "services/box/src/";
  const files = readdirSync(join(root, src), { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && /\.(ts|py|sh)$/.test(e.name))
    .map((e) => join(e.parentPath, e.name).slice(root.length));
  files.push("services/box/package.json", "services/chat/src/wire.ts");
  const contents = paths => Object.fromEntries(paths.sort().map(p => [p, readFileSync(join(root, p), "utf8")]));
  const runtime = contents(files);
  const assets = readdirSync(join(root, "abilities"), { recursive: true, withFileTypes: true })
    .filter(e => e.isFile())
    .map(e => join(e.parentPath, e.name).slice(root.length))
    .filter(p => /^abilities\/[a-z0-9-]+\/(?:ability\.json|package\.json|[\w-]+\.(?:py|ts)|scripts\/[\w-]+\.(?:py|ts)|skills\/[a-z0-9-]+\/SKILL\.md)$/.test(p));
  assets.push("services/sprites/remote.py");
  // Existing launchers accept only Box source modules and the wire protocol.
  runtime["services/box/src/runtime/abilityFiles.ts"] = `export const abilityFiles = ${JSON.stringify(contents(assets))};\n`;
  runtime[src + "desktop/videoSource.ts"] = `export const videoSource = ${JSON.stringify(readFileSync(join(root, src, "desktop/video.c"), "utf8"))};\n`;
  const bytes = gzipSync(JSON.stringify(runtime));
  return { pin: { version, digest: createHash("sha256").update(bytes).digest("hex") }, bytes };
}

export async function pinCli(id, version) {
  if (!/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(version)) throw new Error("Expected an exact version for " + id);
  const res = await fetch(REGISTRY + packageName(id) + "/" + packageVersion(id, version), { redirect: "error" });
  if (!res.ok) throw new Error("No Linux x64 package for " + id + " " + version);
  const { dist } = await res.json();
  if (dist.tarball !== tarball(id, version) || !dist.integrity.startsWith("sha512-")) throw new Error("Unexpected npm artifact");
  return { version, digest: Buffer.from(dist.integrity.slice(7), "base64").toString("hex") };
}

export async function publish(env, objects) {
  const key = createPrivateKey(env.RUNTIME_SIGNING_KEY);
  if (key.asymmetricKeyType !== "ed25519") throw new Error("Expected an Ed25519 release key");
  const signed = await objects.current();
  const previous = signed ? release(signed.target) : null;
  if (previous && !verify(null, Buffer.from(JSON.stringify(previous)), key, Buffer.from(signed.signature, "base64"))) {
    throw new Error("Cannot verify previous release");
  }
  const revision = (previous?.revision ?? 0) + 1;
  const packed = env.INCLUDE_BOX === "true" ? packBox(env.GITHUB_SHA) : null;
  if (!packed && !previous) throw new Error("The first release must include box");
  const pins = { claude: previous?.claude ?? null, codex: previous?.codex ?? null };
  for (const id of CLIS) {
    const version = env[id.toUpperCase() + "_VERSION"]?.trim();
    if (version) pins[id] = await pinCli(id, version);
  }
  const target = release({ revision, box: packed?.pin ?? previous.box, ...pins });
  if (previous && JSON.stringify({ ...previous, revision }) === JSON.stringify(target)) {
    console.log("Already published");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "runtime-release-"));
  try {
    if (packed) await install(dir, "box", packed.pin, () => new Response(packed.bytes));
    for (const id of CLIS) {
      if (target[id]) await install(dir, id, target[id], () => fetch(tarball(id, target[id].version), { redirect: "error" }));
    }
    if (packed) await objects.put("box/" + packed.pin.digest, packed.bytes);
    const signature = sign(null, Buffer.from(JSON.stringify(target)), key).toString("base64");
    const record = JSON.stringify({ target, signature });
    await objects.put("releases/" + revision + ".json", record);
    await objects.put("current.json", record);
    console.log("Published", JSON.stringify(target));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function object(path, body) {
  const { CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID } = process.env;
  if (!CLOUDFLARE_API_TOKEN || !CLOUDFLARE_ACCOUNT_ID) throw new Error("Missing Cloudflare deployment credentials");
  const url = "https://api.cloudflare.com/client/v4/accounts/" + CLOUDFLARE_ACCOUNT_ID + "/r2/buckets/chat-files/objects/runtime/" + path;
  const res = await fetch(url, { method: body ? "PUT" : "GET", headers: { authorization: "Bearer " + CLOUDFLARE_API_TOKEN, "content-type": "application/octet-stream" }, body, redirect: "error" });
  if (!body && res.status === 404) return null;
  if (!res.ok) throw new Error("R2 " + path + " returned " + res.status);
  return body ? undefined : res.json();
}

if (import.meta.main) await publish(process.env, { current: () => object("current.json"), put: object });
