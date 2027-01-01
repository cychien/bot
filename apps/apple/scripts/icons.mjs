// Draws the web client's icons and stone marks into the app's assets: node scripts/icons.mjs
import { copyFile, mkdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";

const web = new URL("../../../services/chat/", import.meta.url);
const icons = createRequire(new URL("package.json", web))("@hugeicons/core-free-icons");
const assets = new URL("../Bucky/Assets.xcassets/", import.meta.url);

const GLYPHS = {
  activity: "ActivityIcon", add: "PlusIcon", approval: "SecurityCheckIcon", audio: "MusicNote01Icon", back: "ArrowLeft01Icon", bell: "Notification01Icon",
  billing: "CreditCardIcon", brain: "AiBrain01Icon", browser: "BrowserIcon", camera: "Camera01Icon", clock: "Clock01Icon", close: "Cancel01Icon", code: "SourceCodeIcon",
  computer: "CursorInWindowIcon", delete: "Delete02Icon", diagram: "WorkflowSquare01Icon", document: "Doc01Icon", down: "ArrowDown01Icon",
  download: "Download01Icon", edit: "PencilEdit02Icon", file: "File02Icon", folder: "Folder02Icon", forward: "ArrowRight01Icon", history: "HistoryIcon",
  image: "Image01Icon", inbox: "InboxIcon", info: "InformationCircleIcon", key: "Key01Icon", laptop: "LaptopIcon", link: "Link01Icon", logout: "Logout01Icon",
  mail: "Mail01Icon", merge: "GitMergeIcon", more: "MoreHorizontalIcon", pdf: "Pdf01Icon", person: "UserCircleIcon", play: "PlayCircleIcon", pullRequest: "GitPullRequestIcon",
  question: "BubbleChatQuestionIcon", readAll: "InboxCheckIcon", search: "Search01Icon", send: "ArrowUp02Icon", session: "Message01Icon", settings: "Settings01Icon", shuffle: "Refresh04Icon", sidebar: "SidebarLeftIcon",
  sliders: "SlidersHorizontalIcon", slides: "Ppt01Icon", table: "GridTableIcon", terminal: "ComputerTerminal01Icon", tick: "Tick02Icon", worktree: "GitBranchIcon",
};
const STONES = ["routine", "trigger", "skill", "worktree"];

const attribute = (name) => name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
const element = ([tag, { key, ...attributes }]) =>
  `<${tag} ${Object.entries(attributes).map(([name, value]) => `${attribute(name)}="${String(value).replace("currentColor", "#000")}"`).join(" ")}/>`;
const info = { author: "xcode", version: 1 };
const json = (value) => `${JSON.stringify(value, null, 2)}\n`;

async function group(name) {
  const folder = new URL(`${name}/`, assets);
  await rm(folder, { recursive: true, force: true });
  await mkdir(folder, { recursive: true });
  await writeFile(new URL("Contents.json", folder), json({ info, properties: { "provides-namespace": true } }));
  return async (image, properties, write) => {
    const set = new URL(`${image}.imageset/`, folder);
    await mkdir(set);
    await writeFile(new URL("Contents.json", set), json({ images: [{ filename: `${image}.svg`, idiom: "universal" }], info, properties: { "preserves-vector-representation": true, ...properties } }));
    await write(new URL(`${image}.svg`, set));
  };
}

const glyph = await group("Glyphs");
for (const [name, source] of Object.entries(GLYPHS)) {
  if (!icons[source]) throw new Error(`There is no ${source}.`);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none">${icons[source].map(element).join("")}</svg>\n`;
  await glyph(name, { "template-rendering-intent": "template" }, (file) => writeFile(file, svg));
}
const stone = await group("Stones");
for (const name of STONES) await stone(name, {}, (file) => copyFile(new URL(`web/src/assets/${name}.svg`, web), file));
const logo = await group("Logos");
await logo("fly", {}, (file) => copyFile(new URL("web/src/assets/fly-brandmark.svg", web), file));
