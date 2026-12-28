import { applyD1Migrations, env, reset } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Arrival, Received } from "../src/connector";
import worker from "../src/index";

const TOKEN = "abcdefghijklmnopqrstuvw2";
const TO = `owner-${TOKEN}@example.com`;
const PASSED = "Authentication-Results: mx.cloudflare.net; spf=pass smtp.mailfrom=shop.example; dkim=pass (good key) header.d=shop.example; dmarc=pass header.from=shop.example";
const HEAD = ["From: Ana Diaz <Ana@Shop.example>", `To: ${TO}`, "Subject: Which day?", "Message-ID: <one@shop.example>"];

let told: { account: string; kind: string; address: string; arrival: Arrival | null }[] = [];
let answer: Received | Error = "taken";

beforeEach(async () => {
  await applyD1Migrations(env.DIRECTORY, env.TEST_MIGRATIONS);
  told = [];
  answer = "taken";
  (env as { NOTICES?: unknown }).NOTICES = {
    received: async (account: string, kind: string, address: string, arrival: Arrival | null) => {
      told.push({ account, kind, address, arrival });
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
});

afterEach(async () => {
  vi.restoreAllMocks();
  await reset();
});

/** The reason why the mail was refused for good, or null. */
async function send(lines: string[], to = TO): Promise<string | null> {
  const raw = new TextEncoder().encode(lines.join("\r\n"));
  let refused: string | null = null;
  const message = { from: "bounces@shop.example", to, headers: new Headers(), raw: new Response(raw).body!, rawSize: raw.byteLength, canBeForwarded: true, setReject: (why: string) => { refused = why; } };
  await worker.email(message as unknown as ForwardableEmailMessage, env);
  return refused;
}
const last = () => told.at(-1)!.arrival!;

describe("mail to a bot's own address", () => {
  it("is handed over with its words, its sender, and whether the sender's domain vouches for it", async () => {
    expect(await send([PASSED, ...HEAD, "In-Reply-To: <asked@bot.example>", "", "Friday at 10 works.", "", "", "", "Ana  ", ""])).toBeNull();
    expect(told).toEqual([{
      account: "owner", kind: "mail", address: TOKEN,
      arrival: {
        id: expect.stringMatching(/^m-[0-9a-f]{32}$/), from: { id: "ana@shop.example", name: "Ana Diaz" }, at: expect.any(Number), text: "Friday at 10 works.\n\nAna",
        fields: {
          from: "ana@shop.example", from_name: "Ana Diaz", to: TO, subject: "Which day?", message_id: "<one@shop.example>", in_reply_to: "<asked@bot.example>", verified: "yes",
        },
      },
    }]);
  });

  it.each([
    ["nothing was found out", []],
    ["the domain does not vouch for it", ["Authentication-Results: mx.cloudflare.net; spf=pass; dkim=none; dmarc=fail"]],
    ["the sender wrote its own finding below", ["Authentication-Results: mx.cloudflare.net; dmarc=none", PASSED]],
    ["another server's finding stands first", ["Authentication-Results: mx.evil.example; dmarc=pass", PASSED]],
    ["a comment says so", ["Authentication-Results: mx.cloudflare.net; dmarc=fail (dmarc=pass)"]],
  ])("is not verified when %s", async (_, found) => {
    await send([...found, ...HEAD, "", "Hi"]);
    expect(last().fields.verified).toBe("no");
  });

  it("reads HTML without its markup, and keeps where links go", async () => {
    await send([...HEAD, "Content-Type: text/html; charset=utf-8", "", "<html><head><title>x</title><style>p { color: red }</style></head><body>",
      "<p>Hello&nbsp;Ana &amp; Ben,</p>", "<p>Please <a href=\"https://shop.example/confirm?a=1&amp;b=2\">confirm</a>\r\n   your address &#8364;5.<br>Bye</p><script>evil()</script></body></html>"]);
    expect(last().text).toBe("Hello Ana & Ben,\nPlease confirm (https://shop.example/confirm?a=1&b=2) your address €5.\nBye");
  });

  it("prefers the plain words, and names the attachments", async () => {
    await send([...HEAD, 'Content-Type: multipart/mixed; boundary="b"', "", "--b", 'Content-Type: multipart/alternative; boundary="c"', "", "--c", "Content-Type: text/plain", "", "Plain", "--c", "Content-Type: text/html", "", "<b>Rich</b>", "--c--",
      "--b", 'Content-Type: application/pdf; name="invoice.pdf"', 'Content-Disposition: attachment; filename="invoice.pdf"', "Content-Transfer-Encoding: base64", "", "JVBERi0=", "--b--", ""]);
    expect(last()).toMatchObject({ text: "Plain", fields: { attachments: "invoice.pdf" } });
  });

  it("reads the words of a mail with a huge attachment", async () => {
    await send([...HEAD, 'Content-Type: multipart/mixed; boundary="b"', "", "--b", "Content-Type: text/plain", "", "See the film.", "--b",
      'Content-Disposition: attachment; filename="film.mp4"', "Content-Transfer-Encoding: base64", "", "A".repeat(3_000_000), "--b--", ""]);
    expect(last()).toMatchObject({ text: "See the film.", fields: { attachments: "film.mp4" } });
  });

  it("is the same one when the sending server sends it again", async () => {
    await send([...HEAD, "", "Hi"]);
    await send([...HEAD, "", "Hi"]);
    await send([...HEAD.slice(0, 3), "", "Hi"]);
    const ids = told.map((t) => t.arrival!.id);
    expect(ids[0]).toBe(ids[1]);
    expect(ids[2]).not.toBe(ids[0]);
  });

  it("finds the address behind the mailbox that takes the mail for all bots, in any case", async () => {
    await send([...HEAD, "", "Hi"], `Bot+OWNER-${TOKEN.toUpperCase()}@in.example.com`);
    expect(told[0]).toMatchObject({ account: "owner", address: TOKEN });
  });

  it("is refused for good at an address that no bot has, and sent again after a failure", async () => {
    expect(await send([...HEAD, "", "Hi"], "justin@example.com")).toBe("No such address");
    expect(await send([...HEAD, "", "Hi"], `aaaaaaaaaaaaaaaa-${TOKEN}@example.com`)).toBe("No such address");
    expect(told).toEqual([]);
    answer = "unknown";
    expect(await send([...HEAD, "", "Hi"])).toBe("No such address");
    answer = "busy";
    await expect(send([...HEAD, "", "Hi"])).rejects.toThrow("not taken: busy");
    answer = new Error("down");
    await expect(send([...HEAD, "", "Hi"])).rejects.toThrow("not taken: no answer");
  });

  it("gives up nothing on hostile markup", async () => {
    const started = Date.now();
    await send([...HEAD, "Content-Type: text/html", "", "<p>Hi</p>" + '<a href="https://x.example/'.repeat(30_000) + "<".repeat(200_000) + "&#x110000;"]);
    expect(last().text).toBe("Hi");
    await send([...HEAD, "", `${" ".repeat(500_000)}x`]);
    expect(told).toHaveLength(2);
    expect(Date.now() - started).toBeLessThan(5000);
  });
});
