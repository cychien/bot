import { type Announcement, BODY_LIMIT, DETAILS_LIMIT, SHOWN_MS, TITLE_LIMIT } from "./announcements";
import { SURFACES } from "./announcementView";
import { escapeHtml as e } from "./util";

const STYLE = `
:root { color-scheme: light; --bg: #fff; --ink: #1c1c1c; --ink2: #6d6d6d; --line: #e4e4e4; --off: #f4f4f4; --bad: #c4313a; --good: #15803d; }
@media (prefers-color-scheme: dark) { :root { color-scheme: dark; --bg: #191919; --ink: #efefef; --ink2: #9c9c9c; --line: #3a3a3a; --off: #242424; --bad: #ff7a70; --good: #3fcb72; } }
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--ink); font: 16px/1.6 system-ui, "PingFang TC", sans-serif; }
main { max-width: 1040px; margin: 0 auto; padding: 40px 24px 72px; }
a { color: var(--ink2); } p { margin: 0; } .sub { color: var(--ink2); font-size: 14px; }
h1 { font-size: 28px; line-height: 1.35; margin: 20px 0 4px; } h2 { font-size: 19px; margin: 56px 0 8px; }
.compose { display: grid; grid-template-columns: minmax(0, 1fr) 256px 300px; gap: 40px; margin-top: 32px; align-items: start; }
form.write { display: grid; gap: 20px; }
label, .label { display: grid; gap: 6px; font-size: 14px; font-weight: 500; }
.label > span, label > span { display: flex; justify-content: space-between; } .count { color: var(--ink2); font-weight: 400; font-variant-numeric: tabular-nums; }
input, textarea, select, button { font: inherit; color: inherit; }
input:not([type=file]), textarea, select { width: 100%; padding: 9px 12px; border: 1px solid var(--line); border-radius: 8px; background: transparent; font-weight: 400; font-size: 15px; }
textarea { resize: vertical; min-height: 88px; } textarea.long { min-height: 176px; } :is(input, textarea, select, button):focus-visible { outline: 2px solid var(--ink); outline-offset: 1px; }
.picture { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; } .picture input { position: absolute; opacity: 0; pointer-events: none; width: 1px; }
button, .button { padding: 8px 14px; border: 1px solid var(--line); border-radius: 8px; background: transparent; font-size: 14px; font-weight: 500; cursor: pointer; white-space: nowrap; }
button.main { background: var(--ink); border-color: var(--ink); color: var(--bg); } button.bad { color: var(--bad); } button:disabled { opacity: 0.5; cursor: default; } .picture input:focus-visible + .button { outline: 2px solid var(--ink); }
.acts { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; } #status { color: var(--bad); font-size: 14px; } #status:empty { display: none; }
[hidden] { display: none !important; }
.preview { color-scheme: light; color: #1c1c1c; } .preview > p { margin-bottom: 8px; color: var(--ink2); font-size: 13px; }
.side { height: 420px; padding: 8px; display: flex; flex-direction: column; justify-content: flex-end; border: 1px solid var(--line); border-radius: 12px; background: #f4f4f4; overflow: hidden; }
.foot { padding: 12px 8px 4px; font-size: 13px; color: #525252; line-height: 32px; }
.card { position: relative; padding: 6px; border-radius: 10px; background: #fff; box-shadow: 0 0 0 1px rgb(28 28 28 / 0.09); }
.card img { display: block; width: 100%; aspect-ratio: 16 / 9; object-fit: cover; border-radius: 6px; } .card .words { padding: 8px 6px 4px; }
.card b { display: block; padding-right: 20px; font-size: 13px; font-weight: 600; line-height: 1.4; } .card img:not([hidden]) ~ .words b { padding-right: 0; }
.card .text, .sheet .text { white-space: pre-line; overflow-wrap: anywhere; } .card .text { margin-top: 2px; font-size: 12px; line-height: 1.5; color: #525252; }
.card .act { display: inline-block; margin-top: 8px; padding: 4px 11px; border-radius: 6px; box-shadow: inset 0 0 0 1px rgb(28 28 28 / 0.1), 0 1px 2px rgb(28 28 28 / 0.05); text-align: center; font-size: 13px; font-weight: 500; }
.x { position: absolute; top: 10px; right: 10px; width: 20px; height: 20px; border-radius: 50%; background: #fff; display: grid; place-items: center; font-size: 15px; line-height: 1; color: #6d6d6d; }
.phone { height: 560px; padding: 8px; display: flex; flex-direction: column; justify-content: flex-end; border: 1px solid var(--line); border-radius: 44px; background: #c9c9c9; overflow: hidden; }
.sheet { position: relative; padding: 10px 10px 12px; border-radius: 34px; background: #fff; text-align: center; }
.sheet img:not(.mark) { display: block; width: 100%; aspect-ratio: 16 / 9; object-fit: cover; border-radius: 24px; } .sheet .mark { display: block; height: 104px; margin: 30px auto 0; }
.sheet .words { padding: 18px 12px 20px; } .sheet b { display: block; font-size: 18px; line-height: 1.3; } .sheet .text { margin-top: 6px; font-size: 14px; line-height: 1.45; color: #525252; }
.sheet .act { padding: 12px; border-radius: 99px; background: #1c1c1c; color: #fff; font-size: 14px; font-weight: 600; } .sheet .x { top: 18px; right: 18px; width: 26px; height: 26px; }
.sent { list-style: none; margin: 0; padding: 0; } .sent li { display: grid; grid-template-columns: 96px minmax(0, 1fr) auto; gap: 16px; padding: 16px 0; border-top: 1px solid var(--line); align-items: center; }
.sent .thumb { width: 96px; aspect-ratio: 16 / 9; border-radius: 6px; object-fit: cover; background: var(--off); } .sent strong { font-weight: 600; } .live { color: var(--good); } .sent form { display: inline; }
@media (max-width: 1000px) { .compose { grid-template-columns: 256px 300px; } form.write { grid-column: 1 / -1; } }
@media (max-width: 640px) { .compose { grid-template-columns: minmax(0, 1fr); } .sent li { grid-template-columns: 1fr; } .sent .thumb { display: none; } .side { height: auto; } .phone { height: auto; } }
`;

const SCRIPT = `
const form = document.querySelector("form.write"), status = document.getElementById("status"), file = form.elements.image, none = form.elements.noImage;
const each = (name, act) => document.querySelectorAll("[data-show=" + name + "]").forEach(act);
function draw() {
  const value = (name) => form.elements[name].value.trim();
  each("title", (el) => { el.textContent = value("title") || "標題"; });
  each("body", (el) => { el.textContent = value("body") || "內文"; });
  for (const count of document.querySelectorAll(".count")) count.textContent = form.elements[count.dataset.of].value.length + " / " + form.elements[count.dataset.of].maxLength;
  const on = form.elements.shownOn.value;
  document.getElementById("web").hidden = on === "ios"; document.getElementById("ios").hidden = on === "web";
}
function picture(url) {
  each("image", (el) => { el.hidden = !url; if (url) el.src = url; });
  document.querySelector(".mark").hidden = !!url; document.getElementById("remove").hidden = !url;
}
async function smaller(source) {
  const drawn = await createImageBitmap(source), scale = Math.min(1, 1280 / drawn.width), canvas = document.createElement("canvas");
  canvas.width = Math.round(drawn.width * scale); canvas.height = Math.round(drawn.height * scale);
  canvas.getContext("2d").drawImage(drawn, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise((done) => canvas.toBlob(done, "image/webp", 0.9));
  return blob && blob.size < source.size ? new File([blob], "picture", { type: blob.type }) : source;
}
form.addEventListener("input", draw);
file.addEventListener("change", async () => {
  if (!file.files[0]) return;
  try {
    const held = new DataTransfer(); held.items.add(await smaller(file.files[0])); file.files = held.files;
    none.value = ""; status.textContent = ""; picture(URL.createObjectURL(file.files[0]));
  } catch { file.value = ""; status.textContent = "這個檔案不是可以用的圖片。"; }
});
document.getElementById("remove").addEventListener("click", () => { file.value = ""; none.value = "1"; picture(""); });
form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const publishes = event.submitter && event.submitter.value === "publish";
  if (publishes && !confirm("發布給所有人？他們下次打開 Bucky 就會看到。")) return;
  const buttons = form.querySelectorAll("button"); buttons.forEach((b) => { b.disabled = true; }); status.textContent = "";
  try {
    const answer = await fetch("/admin/announcements", { method: "POST", body: new FormData(form) }), data = await answer.json();
    if (!answer.ok) throw new Error(data.message);
    if (!publishes) return location.assign(data.next);
    const sent = await fetch("/admin/announcements/" + new URL(data.next, location).searchParams.get("edit") + "/publish", { method: "POST" });
    if (!sent.ok) throw new Error("已存成草稿，但沒有發布成功。再試一次。");
    location.assign("/admin/announcements");
  } catch (error) { status.textContent = error.message || "存不起來，再試一次。"; buttons.forEach((b) => { b.disabled = false; }); }
});
for (const ask of document.querySelectorAll("form[data-ask]")) ask.addEventListener("submit", (event) => { if (!confirm(ask.dataset.ask)) event.preventDefault(); });
draw();
`;

const PLACES = { all: "Web 和 iPhone", web: "只在 Web", ios: "只在 iPhone 和 iPad" };
const picture = (image: string | null) => (image ? `/admin/announcements/images/${e(image)}` : "");

function composer(editing: Announcement | null, mark: string): string {
  const { id = "", title = "", body = "", details = "", shownOn = "all", image = null, publishedAt = null } = editing ?? {};
  const src = picture(image);
  const shown = `data-show="image" alt=""${src ? ` src="${src}"` : " hidden"}`;
  return `<div class="compose">
<form class="write">
<input type="hidden" name="id" value="${id}"><input type="hidden" name="noImage" value="">
<label><span>標題<span class="count" data-of="title"></span></span><input name="title" maxlength="${TITLE_LIMIT}" value="${e(title)}" required placeholder="Reply from a notification"></label>
<label><span>摘要，寫在 card 上<span class="count" data-of="body"></span></span><textarea name="body" maxlength="${BODY_LIMIT}" required placeholder="這次更新能做什麼，一到三句就好。">${e(body)}</textarea></label>
<div class="label"><span>圖片（選填，16:9 最剛好）</span><div class="picture"><input type="file" id="image" name="image" accept="image/png,image/jpeg,image/webp"><label class="button" for="image">選擇圖片</label><button type="button" id="remove"${src ? "" : " hidden"}>移除</button></div></div>
<label><span>詳細內容（選填，支援 Markdown）<span class="count" data-of="details"></span></span><textarea class="long" name="details" maxlength="${DETAILS_LIMIT}" placeholder="按下 Learn more 之後，在 What’s new 頁接在摘要下面。步驟、列表和連結都放這裡。">${e(details ?? "")}</textarea></label>
<label>顯示在<select name="shownOn">${Object.entries(PLACES).map(([value, name]) => `<option value="${value}"${value === shownOn ? " selected" : ""}>${name}</option>`).join("")}</select></label>
<div class="acts">${publishedAt ? `<button class="main">儲存修改</button>` : `<button>儲存草稿</button><button class="main" value="publish">發布給所有人</button>`}${editing ? `<a class="sub" href="/admin/announcements">寫新的</a>` : ""}</div>
<p id="status" role="alert"></p>
<p class="sub">${publishedAt ? "已經發布。修改會直接更新，關掉過的人不會再看到一次。" : "草稿只有你的帳號看得到：存好之後打開 Bucky，就能先看到真正的樣子。"}</p>
</form>
<div class="preview" id="web"><p>Web，sidebar 下方</p><div class="side"><div class="card"><img ${shown}><span class="x">×</span><div class="words"><b data-show="title"></b><div class="text" data-show="body"></div><span class="act">Learn more</span></div></div><div class="foot">Inbox<br>Global settings</div></div></div>
<div class="preview" id="ios"><p>iPhone，由下往上</p><div class="phone"><div class="sheet"><img ${shown}><img class="mark" src="${e(mark)}" alt=""${src ? " hidden" : ""}><span class="x">×</span><div class="words"><b data-show="title"></b><div class="text" data-show="body"></div></div><div class="act">Learn more</div></div></div></div>
</div>`;
}

export function announcementsPage(all: Announcement[], editing: Announcement | null, timezone: string, now: number, appOrigin: string): Response {
  const day = new Intl.DateTimeFormat("sv-SE", { timeZone: timezone, dateStyle: "short", timeStyle: "short" });
  const ends = (publishedAt: number) => publishedAt + SHOWN_MS;
  const newest = new Set(SURFACES.map((on) => all.find(({ shownOn, publishedAt, withdrawnAt }) => publishedAt !== null && withdrawnAt === null && (shownOn === "all" || shownOn === on))));
  const status = (one: Announcement) => {
    const { publishedAt, withdrawnAt, seen, audience } = one;
    if (publishedAt === null) return "草稿，只有你看得到";
    const sent = `${day.format(publishedAt)} 發布`;
    const read = `${seen} / ${audience} 個帳號看過`;
    if (withdrawnAt !== null) return `已收回，${sent}，${day.format(withdrawnAt)} 收回。${read}`;
    return newest.has(one) && ends(publishedAt) > now ? `<span class="live">顯示中</span>，${sent}，card 到 ${day.format(ends(publishedAt))} 為止。${read}` : `只在 What’s new 頁，${sent}。${read}`;
  };
  const act = ({ id, publishedAt, withdrawnAt }: Announcement) => {
    if (publishedAt === null) return `<form method="post" action="/admin/announcements/${id}/drop" data-ask="刪除這則草稿？"><button class="bad">刪除</button></form>`;
    return withdrawnAt === null ? `<form method="post" action="/admin/announcements/${id}/withdraw" data-ask="收回這則通告？Card 和 What’s new 頁都不會再有它。"><button class="bad">收回</button></form>` : "";
  };
  const rows = all.map((one) => `<li>${one.image ? `<img class="thumb" src="${picture(one.image)}" alt="">` : `<span class="thumb"></span>`}<div><strong>${e(one.title)}</strong><p class="sub">${status(one)}</p><p class="sub">${PLACES[one.shownOn]}</p></div><div class="acts"><a class="sub" href="/admin/announcements?edit=${one.id}">編輯</a>${act(one)}</div></li>`);
  const html = `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Bucky 更新通告</title><style>${STYLE}</style></head><body><main>
<p class="sub"><a href="/admin">Bot gateway</a></p>
<h1>更新通告</h1>
<p class="sub">Card 只顯示最新的一則，在一台裝置關掉，其他裝置也不會再出現；${SHOWN_MS / 86_400_000} 天後不再顯示，新加入的帳號不會看到以前的。所有發布過的都留在 What’s new 頁，新的在上面。</p>
${composer(editing, `${appOrigin}/bucky-news.webp`)}
<h2>寫過的通告</h2>
${rows.length ? `<ul class="sent">${rows.join("")}</ul>` : `<p class="sub">還沒有通告。</p>`}
</main><script>${SCRIPT}</script></body></html>`;
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}
