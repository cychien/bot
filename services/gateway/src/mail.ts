// What the ways in for mail share: Gmail and a bot's own address.
const NAMED: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", ndash: "–", mdash: "-", hellip: "…", bull: "•", middot: "·",
  copy: "©", reg: "®", trade: "™", euro: "€", pound: "£", yen: "¥",
};

/** The characters that the entities in a mail's HTML stand for. */
export function entities(html: string): string {
  return html.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]{2,6}));/gi, (whole, decimal?: string, hex?: string, name?: string) => {
    if (name) return NAMED[name.toLowerCase()] ?? whole;
    const code = decimal ? Number(decimal) : parseInt(hex!, 16);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

/** Whether the domain in From says that this mail is its own, as `server`, which took the mail in, found out. It puts its
 * finding above all others, so give the first Authentication-Results: one further down came with the mail and proves
 * nothing. */
export function vouched(found: string | undefined, server: string): boolean {
  const [by, ...results] = (found ?? "").replace(/\([^()]*\)/g, "").toLowerCase().split(";").map((part) => part.trim());
  return by!.split(/\s/)[0] === server && results.some((result) => /^dmarc\s*=\s*pass\b/.test(result));
}
