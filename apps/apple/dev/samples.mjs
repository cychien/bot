// What the scripted bots hand over, made here so the repository holds no binary files.
import { deflateSync, crc32 } from "node:zlib";

function png(width, height, color) {
  const rows = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) rows.set(color(x, y), y * (width * 3 + 1) + 1 + x * 3);
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", head), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

const BARS = [0.35, 0.42, 0.4, 0.58, 0.71, 0.88];
const chart = png(1200, 750, (x, y) => {
  const [left, top, bottom] = [90, 80, 670];
  const slot = (1200 - 2 * left) / BARS.length;
  const bar = Math.floor((x - left) / slot);
  const isBar = x >= left && bar < BARS.length && (x - left) % slot > 40 && (x - left) % slot < slot - 40;
  if (isBar && y < bottom && y > bottom - (bottom - top) * BARS[bar]) return [28, 28, 28];
  if (x >= left && x <= 1200 - left && (bottom - y) % 118 === 0 && y >= top && y <= bottom) return [226, 226, 226];
  return [255, 255, 255];
});

/** Hills under an evening sun, in any shape. */
const view = (width, height) => png(width, height, (x, y) => {
  const [u, v] = [x / width, y / height];
  if (Math.hypot(x - width * 0.68, y - height * 0.36) < Math.min(width, height) * 0.09) return [255, 236, 190];
  for (const [at, rise, color] of [[0.82, 0.05, [28, 52, 58]], [0.68, 0.07, [52, 88, 92]], [0.55, 0.06, [112, 132, 140]]]) {
    if (v > at + rise * Math.sin(u * 7 + at * 20)) return color;
  }
  return [244 - 90 * (1 - v), 170 - 20 * v, 120 + 90 * (1 - v)].map(Math.round);
});

function pdf(lines) {
  const text = lines.map((line, i) => `BT /F1 ${i ? 14 : 28} Tf 72 ${700 - i * 34} Td (${line}) Tj ET`).join("\n");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${text.length} >>\nstream\n${text}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let body = "%PDF-1.4\n";
  const offsets = objects.map((object, i) => {
    const at = body.length;
    body += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return at;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((at) => `${String(at).padStart(10, "0")} 00000 n \n`).join("")}trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(body);
}

const markdown = `## What changed

The page is **faster**, and three things about it are *new*. **重點：**圖片改成延遲載入，\`npm run build\` 也變快了。

1. Images load late
2. The font is local
   - no request to another site
   - no jump when it arrives
3. One script is ~~smaller~~ gone

> A quote with [a link](https://example.com) in it.

| Page | Before | After |
|---|---:|---:|
| Home | 2.1 s | 0.8 s |
| Pricing | 1.7 s | 0.6 s |

\`\`\`ts
export function greet(name: string): string {
  return \`Hello, \${name}, and welcome back to the longest line of this sample.\`;
}
\`\`\`

- [x] Measure it
- [ ] Ship it

Tell me when to ship.`;

const story = `The traffic on Wednesday fell because one page was gone. The guide to pour-over coffee answered with an error from nine in the morning until late in the evening, and it brings a third of all visits.

我查了三個地方：伺服器的紀錄、上週的部署，還有搜尋引擎的報告。問題出在星期三早上的那次更新，它把舊的網址改掉了，卻沒有把人帶到新的網址。

Here is what I did:

1. Sent the old address to the new one, so every link works again.
2. Asked the search engine to read the page once more.
3. Added a check that opens the ten most read pages after each deploy.

The visits should be back within a few days. I look again on Friday and tell you **only if they are not**.`;

export const samples = {
  markdown,
  story,
  "chart.png": chart,
  "hills.png": view(1600, 1000),
  "tower.png": view(900, 1500),
  "report.pdf": pdf(["Six months of sales", "January to June 2026", "Every month but March grew."]),
  "sales.csv": Buffer.from(`month,orders,revenue\n${["January", "February", "March", "April", "May", "June"].map((m, i) => `${m},${Math.round(BARS[i] * 400)},${Math.round(BARS[i] * 91000)}`).join("\n")}\n`),
  "page.html": Buffer.from(`<!doctype html><meta name="viewport" content="width=device-width"><title>Draft</title><style>body{font:16px system-ui;margin:48px;color:#1c1c1c}button{background:#f4c539;border:0;border-radius:99px;padding:12px 24px;font:inherit}</style><h1>A new home page</h1><p>With one button.</p><button onclick="this.textContent='It works'">Try it</button>`),
  "notes.md": Buffer.from(markdown),
};
