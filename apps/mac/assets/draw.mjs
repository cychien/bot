// Draws icon.icns and the menu bar's images from bucky.png and menubar.svg: npm run icons
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrowserWindow, app } from "electron";

const here = import.meta.dirname;
const data = (name, type) => `data:${type};base64,${readFileSync(join(here, name)).toString("base64")}`;

/** Runs in the page. Apple's grid: a tile of 824 in 1024, with corners that bend as the system's own do. */
async function icon(mark, size) {
  const image = new Image();
  image.src = mark;
  await image.decode();
  const canvas = new OffscreenCanvas(size, size);
  const c = canvas.getContext("2d");
  c.scale(size / 1024, size / 1024);
  c.imageSmoothingQuality = "high";
  const [at, side, r] = [100, 824, 185.4];
  const bend = [[1.52866471, 0], [1.08849323, 0, 0.86840689, 0, 0.66993427, 0.065496], [0.63149399, 0.074911], [0.37282392, 0.16905899, 0.16906013, 0.37282401, 0.07491176, 0.63149399], [0, 0.86840701, 0, 1.08849299, 0, 1.52866483]];
  const tile = new Path2D();
  for (let corner = 0; corner < 4; corner++) {
    const turned = ([x, y]) => [[side - x * r, y * r], [side - y * r, side - x * r], [x * r, side - y * r], [y * r, x * r]][corner].map((v) => v + at);
    for (const step of bend) {
      const points = [];
      for (let i = 0; i < step.length; i += 2) points.push(...turned([step[i], step[i + 1]]));
      if (points.length === 6) tile.bezierCurveTo(...points);
      else tile.lineTo(...points);
    }
  }
  tile.closePath();
  c.save();
  c.shadowColor = "rgb(0 0 0 / 0.3)";
  c.shadowBlur = (28 * size) / 1024;
  c.shadowOffsetY = (12 * size) / 1024;
  c.fillStyle = "#fff";
  c.fill(tile);
  c.restore();
  const paper = c.createLinearGradient(0, at, 0, at + side);
  paper.addColorStop(0, "#ffffff");
  paper.addColorStop(1, "#f4f1ec");
  c.fillStyle = paper;
  c.fill(tile);
  const width = 580;
  const height = (width * image.height) / image.width;
  c.drawImage(image, 512 - width / 2, 508 - height / 2, width, height);
  return url(canvas);
}

async function drawing(svg, size) {
  const image = new Image(size, size);
  image.src = svg;
  await image.decode();
  const canvas = new OffscreenCanvas(size, size);
  canvas.getContext("2d").drawImage(image, 0, 0, size, size);
  return url(canvas);
}

async function url(canvas) {
  const bytes = new Uint8Array(await (await canvas.convertToBlob({ type: "image/png" })).arrayBuffer());
  return bytes.toBase64();
}

async function drawAll() {
  const page = new BrowserWindow({ show: false }).webContents;
  await page.loadURL("about:blank");
  const draw = async (how, from, size) => Buffer.from(await page.executeJavaScript(`${url}; (${how})(${JSON.stringify(from)}, ${size})`), "base64");

  const set = join(mkdtempSync(join(tmpdir(), "bucky-")), "icon.iconset");
  execFileSync("mkdir", [set]);
  for (const size of [16, 32, 128, 256, 512]) {
    for (const scale of [1, 2]) writeFileSync(join(set, `icon_${size}x${size}${scale === 2 ? "@2x" : ""}.png`), await draw(icon, data("bucky.png", "image/png"), size * scale));
  }
  execFileSync("iconutil", ["-c", "icns", set, "-o", join(here, "icon.icns")]);
  rmSync(join(set, ".."), { recursive: true });
  for (const scale of [1, 2]) writeFileSync(join(here, `menubarTemplate${scale === 2 ? "@2x" : ""}.png`), await draw(drawing, data("menubar.svg", "image/svg+xml"), 18 * scale));
}

// Electron is ready only after this file has run, so nothing may wait for that here.
app.whenReady().then(drawAll).then(() => app.exit(), (error) => {
  console.error(error);
  app.exit(1);
});
