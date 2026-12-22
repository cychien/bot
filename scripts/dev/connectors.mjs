import { resolve4 } from "node:dns/promises";
import { once } from "node:events";
import { createServer } from "node:http";
import { request } from "node:https";
import { BlockList, isIPv4 } from "node:net";
import { validHeader } from "../../services/gateway/src/connectors/credentials.ts";
import { randomBytes } from "node:crypto";

const reserved = new BlockList();
for (const cidr of [
  "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16",
  "172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "192.168.0.0/16",
  "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/3",
]) {
  const [base, bits] = cidr.split("/");
  reserved.addSubnet(base, Number(bits));
}

export async function publicTarget(destination, resolve = resolve4) {
  const url = new URL(destination);
  if (url.protocol !== "https:" || url.port || url.username || url.password || !/^[a-z0-9.-]+\.[a-z]+$/.test(url.hostname)) throw new Error("Invalid target");
  const ips = await resolve(url.hostname);
  if (!ips.length || ips.some((ip) => !isIPv4(ip) || reserved.check(ip))) throw new Error("Non-public address");
  return { hostname: ips[0], servername: url.hostname, path: url.pathname + url.search };
}

export async function startConnectors() {
  const token = randomBytes(32).toString("hex");
  const server = createServer(async (req, res) => {
    const fail = () => res.headersSent ? res.destroy() : res.writeHead(502, { "x-bucky-connector-transport": "unavailable" }).end();
    if (req.headers["x-dev-token"] !== token || !["GET", "POST", "PUT", "PATCH", "DELETE"].includes(req.method)) return res.writeHead(403).end();
    try {
      const target = await publicTarget(req.headers["x-dev-target"]);
      if (res.destroyed) return;
      const headers = { host: target.servername, accept: "application/json" };
      for (const name of Object.keys(req.headers)) {
        if (name !== "authorization" && name !== "content-type" && !validHeader(name)) continue;
        if (req.headers[name]) headers[name] = req.headers[name];
      }
      const upstream = request({ ...target, method: req.method, headers, agent: false, signal: AbortSignal.timeout(10000) }, (reply) => {
        if (reply.statusCode < 200 || reply.statusCode >= 300) {
          res.writeHead(reply.statusCode).end();
          reply.destroy();
          return;
        }
        res.writeHead(reply.statusCode, { "content-type": "application/json" });
        reply.on("error", fail).pipe(res);
      });
      res.on("close", () => upstream.destroy());
      req.on("error", () => upstream.destroy()).pipe(upstream.on("error", fail));
    } catch {
      fail();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { server, token, port: server.address().port };
}
