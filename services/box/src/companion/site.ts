import { isIP } from "node:net";

/** Under a country's domain these are not sites, but hold some. */
const SHARED = new Set(["ac", "co", "com", "edu", "go", "gov", "idv", "ne", "net", "or", "org"]);
const AT_HOME = new Set(["local", "localhost", "internal", "lan", "home", "arpa"]);

/** `www.shop.com.tw` belongs to `shop.com.tw`. Null for what is not a site on the internet. */
export function siteOf(host: string): string | null {
  const labels = host.toLowerCase().replace(/\.$/, "").split(".");
  const [second, top] = labels.slice(-2);
  if (!second || !top || isIP(host) || AT_HOME.has(top)) return null;
  const site = labels.slice(top.length === 2 && SHARED.has(second) ? -3 : -2);
  return site.length === 2 && top.length === 2 && SHARED.has(second) ? null : site.join(".");
}
