import assert from "node:assert/strict";
import { test } from "node:test";
import { publicTarget, startConnectors } from "./connectors.mjs";

test("connects to the checked address with the original TLS name and rejects nonpublic DNS answers", async () => {
  const url = "https://api.example.com/issues?page=1";
  const ips = ["93.184.216.34"];
  const resolve = async (host) => {
    assert.equal(host, "api.example.com");
    return ips;
  };
  assert.deepEqual(await publicTarget(url, resolve), { hostname: ips[0], servername: "api.example.com", path: "/issues?page=1" });
  for (const ip of ["127.0.0.1", "10.0.0.1", "100.64.0.1", "169.254.169.254", "172.16.0.1", "192.168.0.1", "240.0.0.1", "::1"]) {
    ips[1] = ip;
    await assert.rejects(publicTarget(url, resolve), /Non-public/);
  }
  for (const destination of ["http://api.example.com", "https://127.0.0.1", "https://api.example.com:8443", "https://abc@api.example.com"]) {
    await assert.rejects(publicTarget(destination, resolve), /Invalid target/);
  }
});

test("the local connector service requires the dev session secret and rejects IP literals", async (t) => {
  const { server, token, port } = await startConnectors();
  t.after(() => server.close());
  const url = "http://127.0.0.1:" + port;
  assert.equal((await fetch(url)).status, 403);
  const unreachable = await fetch(url, { headers: { "x-dev-token": token, "x-dev-target": "https://127.0.0.1" } });
  assert.equal(unreachable.status, 502);
  assert.equal(unreachable.headers.get("x-bucky-connector-transport"), "unavailable");
});
