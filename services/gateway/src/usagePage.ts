import { type AccountActivity, type ActivityReport, type DayOfUse, type RecentDay, type Stretch, WEEK, activeDays, messagesIn, weeksOf } from "./activity";
import { DAY_MS, HOUR_MS } from "./meter";
import { escapeHtml as e } from "./util";

const STYLE = `
:root { color-scheme: light; --bg: #fff; --ink: #191919; --ink2: #666; --grid: #e8e8e8; --off: #f5f5f5; --bar: #257de0; --part: #a9cbf3; --idle: #b5b5b5; }
@media (prefers-color-scheme: dark) { :root { color-scheme: dark; --bg: #191919; --ink: #efefef; --ink2: #9c9c9c; --grid: #333; --off: #242424; --bar: #338ced; --part: #24507f; --idle: #707070; } }
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--ink); font: 16px/1.65 system-ui, "PingFang TC", sans-serif; }
main { max-width: 960px; margin: 0 auto; padding: 40px 24px 72px; }
a { color: var(--ink2); }
h1 { font-size: 28px; line-height: 1.35; margin: 20px 0 8px; text-wrap: balance; overflow-wrap: anywhere; } h2 { font-size: 19px; margin: 48px 0 2px; } h3 { font-size: 15px; margin: 0; overflow-wrap: anywhere; }
p { margin: 0; max-width: 44em; } .sub { color: var(--ink2); font-size: 14px; }
.unread { margin-top: 16px; padding: 10px 14px; border: 1px solid var(--grid); border-radius: 8px; }
.charts { display: grid; grid-template-columns: repeat(auto-fill, minmax(270px, 1fr)); gap: 32px 28px; margin-top: 20px; } .charts section { display: grid; grid-template-rows: 1fr auto auto auto; min-width: 0; }
.plot { position: relative; display: flex; height: 145px; margin: 26px 0 0 28px; }
.grid { position: absolute; left: 0; right: 0; border-top: 1px solid var(--grid); } .grid span { position: absolute; right: 100%; top: -9px; padding-right: 6px; font-size: 12px; line-height: 18px; color: var(--ink2); }
.day { position: relative; flex: 1; min-width: 0; display: flex; align-items: flex-end; justify-content: center; outline: none; }
.bar { position: relative; width: 60%; max-width: 22px; min-height: 2px; border-radius: 4px 4px 0 0; background: var(--bar); } .partial .bar { background: var(--part); }
.value { position: absolute; bottom: 100%; left: 50%; transform: translateX(-50%); padding: 0 2px 2px; font-size: 12px; font-weight: 600; line-height: 16px; }
.bar .value { background: var(--bg); } .none { font-weight: 400; color: var(--ink2); bottom: 0; }
.names { display: flex; margin: 6px 0 0 28px; font-size: 12px; line-height: 16px; color: var(--ink2); text-align: center; } .names span { flex: 1; min-width: 0; }
.day:is(:hover, :focus-visible) .bar, .on:is(:hover, :focus-visible) { background-image: linear-gradient(#0003, #0003); }
[data-tip]:is(:hover, :focus-visible)::after { content: attr(data-tip); position: absolute; z-index: 2; bottom: calc(100% + 6px); left: 0; padding: 6px 10px; border-radius: 6px; background: var(--ink); color: var(--bg); font-size: 13px; line-height: 1.5; text-align: left; white-space: pre; pointer-events: none; }
.day[data-tip]:is(:hover, :focus-visible)::after { bottom: calc(100% + 16px); }
[data-tip].late:is(:hover, :focus-visible)::after { left: auto; right: 0; }
.key { display: flex; flex-wrap: wrap; gap: 6px 20px; margin-top: 14px; font-size: 13px; color: var(--ink2); } .key i { display: inline-block; width: 12px; height: 12px; margin-right: 6px; border-radius: 3px; vertical-align: -1px; }
.lanes { margin-top: 22px; } .lane { display: grid; grid-template-columns: 64px 1fr; align-items: center; height: 20px; font-size: 12px; color: var(--ink2); } .lanes h3 + .lane { margin-top: 8px; }
.track { position: relative; height: 15px; } .track::before { content: ""; position: absolute; inset: 0 auto 0 0; width: var(--passed, 100%); background: var(--off); }
.track b { position: absolute; top: -3px; bottom: -2px; border-left: 1px solid var(--grid); }
.on { position: absolute; top: 0; bottom: 0; min-width: 2px; background: var(--idle); outline: none; } .on.used { min-width: 3px; border-radius: 1.5px; background: var(--bar); } .on::before { content: ""; position: absolute; inset: -2px -3px; }
.on:focus-visible { outline: 1.5px solid var(--ink); }
.hours { position: relative; height: 18px; margin: 2px 0 0 64px; font-size: 12px; line-height: 18px; color: var(--ink2); } .hours span { position: absolute; transform: translateX(-50%); } .hours span:first-child { transform: none; } .hours span:last-child { transform: translateX(-100%); }
.scroll { overflow-x: auto; } table { border-collapse: collapse; margin-top: 12px; font-size: 14px; font-variant-numeric: tabular-nums; }
th, td { padding: 6px 24px 6px 0; border-bottom: 1px solid var(--grid); text-align: left; white-space: nowrap; vertical-align: top; } th { color: var(--ink2); font-weight: 500; }
td:first-child { min-width: 6rem; max-width: 14rem; white-space: normal; overflow-wrap: anywhere; } .numbers :is(th, td):nth-child(n+3) { text-align: right; }
ul { max-width: 44em; margin: 10px 0 0; padding-left: 1.2em; } li { margin: 6px 0; } details { margin-top: 40px; } summary { cursor: pointer; }
`;

const civil = (day: number) => new Date(day * DAY_MS).toISOString().slice(0, 10);
const monthDay = (day: number) => civil(day).slice(5);
const weekday = (day: number) => "日一二三四五六"[new Date(day * DAY_MS).getUTCDay()]!;
const percent = (part: number) => `${(part * 100).toFixed(2)}%`;

/** The first round number at or above `most` that halves into a whole one. */
function topOf(most: number): number {
  for (let ten = 1; ; ten *= 10) for (const step of [2, 4, 6, 10]) if (step * ten >= most) return step * ten;
}

/** An address goes by its part before the @, unless two accounts share it. */
function shortNames(names: string[]): Map<string, string> {
  const local = (name: string) => name.split("@")[0]!;
  return new Map(names.map((name) => [name, names.filter((other) => local(other) === local(name)).length === 1 ? local(name) : name]));
}

function finding({ accounts, today }: ActivityReport, short: Map<string, string>): string {
  if (!accounts.length) return "還沒有可以看的帳號";
  const between = ({ days }: AccountActivity, from: number, to: number) => messagesIn(days.filter(({ day }) => day >= from && day <= to));
  const using = accounts.filter((account) => between(account, today - WEEK + 1, today) > 0);
  const now = using.length === 0 ? "最近 7 天沒有帳號在用"
    : using.length === accounts.length ? `${accounts.length} 個帳號最近 7 天都有在用`
    : `最近 7 天，${accounts.length} 個帳號裡有 ${using.length} 個在用`;
  const fell = using.filter((account) => account.joined <= today - 2 * WEEK
    && between(account, today - WEEK, today - 1) * 2 < between(account, today - 2 * WEEK, today - WEEK - 1));
  if (!fell.length) return now;
  const who = fell.length > 2 ? `有 ${fell.length} 個` : fell.map(({ name }) => short.get(name)).join("、");
  return `${now}，但 ${who} 的訊息比前 7 天少了一半以上`;
}

function chart(account: AccountActivity, name: string, { since, today }: ActivityReport, top: number): string {
  const all = Array.from({ length: today - since + 1 }, (_, i) => since + i);
  const recent = new Map(account.recent.map((day) => [day.day, day]));
  const bars = all.map((day, i) => {
    const use = recent.get(day);
    if (!use) return `<span class="day"></span>`;
    const tip = `${use.messages} 則訊息\n${monthDay(day)}（${weekday(day)}）${day === today ? "，到目前為止" : day === account.joined ? "，加入當天" : ""}\n機器開著 ${hoursOn(use)} 小時`;
    const bar = use.messages ? `<span class="bar" style="height:${percent(use.messages / top)}"><span class="value">${use.messages}</span></span>` : `<span class="value none">0</span>`;
    const looks = ["day", (day === today || day === account.joined) && "partial", i >= all.length / 2 && "late"].filter(Boolean).join(" ");
    return `<span class="${looks}" tabindex="0" role="img" aria-label="${tip.replaceAll("\n", "，")}" data-tip="${tip}">${bar}</span>`;
  }).join("");
  const grid = [0, top / 2, top].map((value) => `<div class="grid" style="bottom:${percent(value / top)}"><span>${value}</span></div>`).join("");
  const names = all.map((day) => `<span>${monthDay(day).slice(3)}<br>${weekday(day)}</span>`).join("");
  return `<section><h3>${e(name)}</h3><p class="sub">${monthDay(account.joined)} 加入</p><div class="plot">${grid}${bars}</div><div class="names" aria-hidden="true">${names}</div></section>`;
}

const hoursOn = ({ stretches }: RecentDay) => (stretches.reduce((ms, { start, end }) => ms + end - start, 0) / HOUR_MS).toFixed(1);

function lanes(account: AccountActivity, name: string, { timezone, now }: ActivityReport): string {
  const clock = new Intl.DateTimeFormat("en-GB", { timeZone: timezone, hour: "2-digit", minute: "2-digit" });
  const rows = account.recent.map(({ day, start, end, stretches }) => {
    const at = (ms: number) => (ms - start) / (end - start);
    const mark = (s: Stretch) => {
      const tip = `${s.messages ? `${s.messages} 則訊息` : "沒有人發訊息"}\n${clock.format(s.start)} 開始，機器開著 ${Math.max(1, Math.round((s.end - s.start) / 60_000))} 分鐘`;
      const looks = ["on", s.messages && "used", at(s.start) > 0.5 && "late"].filter(Boolean).join(" ");
      return `<span class="${looks}" style="left:${percent(at(s.start))};width:${percent(at(s.end) - at(s.start))}" tabindex="0" role="img" aria-label="${tip.replace("\n", "，")}" data-tip="${tip}"></span>`;
    };
    const lines = [0, 1, 2, 3, 4].map((quarter) => `<b style="left:${quarter * 25}%"></b>`).join("");
    const marks = [...stretches.filter((s) => !s.messages), ...stretches.filter((s) => s.messages)].map(mark).join("");
    return `<div class="lane"><span>${monthDay(day)} ${weekday(day)}</span><div class="track" style="--passed:${percent(Math.min(1, at(now)))}">${lines}${marks}</div></div>`;
  }).join("");
  const hours = [0, 6, 12, 18, 24].map((hour) => `<span style="left:${percent(hour / 24)}">${hour}:00</span>`).join("");
  return `<section class="lanes"><h3>${e(name)}</h3>${rows}<div class="hours" aria-hidden="true">${hours}</div></section>`;
}

const table = (head: string[], rows: string[][], looks = "") =>
  `<div class="scroll"><table class="${looks}"><tr>${head.map((h) => `<th>${h}</th>`).join("")}</tr>${rows.map((row) => `<tr>${row.map((cell) => `<td>${cell}</td>`).join("")}</tr>`).join("")}</table></div>`;

function weeks(accounts: AccountActivity[], short: Map<string, string>): string {
  const byAccount = accounts.map((account) => ({ name: short.get(account.name)!, weeks: weeksOf(account) }));
  const numbers = Array.from({ length: Math.max(...byAccount.map((account) => account.weeks.length)) }, (_, i) => i);
  const cell = (days: DayOfUse[] | undefined) => days ? `${activeDays(days)} / ${days.length} 天<br><span class="sub">${messagesIn(days)} 則</span>` : "";
  return table(["帳號", ...numbers.map((i) => `第 ${i + 1} 週`)], byAccount.map((account) => [e(account.name), ...numbers.map((i) => cell(account.weeks[i]))]));
}

export function usagePage(report: ActivityReport): Response {
  const { accounts, unread, timezone, now, since, today } = report;
  const short = shortNames([...accounts.map(({ name }) => name), ...unread]);
  const top = topOf(Math.max(1, ...accounts.flatMap(({ recent }) => recent.map(({ messages }) => messages))));
  const time = new Intl.DateTimeFormat("en-GB", { timeZone: timezone, hour: "2-digit", minute: "2-digit" }).format(now);
  const each = (draw: (account: AccountActivity, name: string) => string) => accounts.map((account) => draw(account, short.get(account.name)!)).join("");
  const body = accounts.length ? `
<h2>每天發了幾則訊息</h2>
<p class="sub">只算真人發的，automation 自己跑的不算。每張圖用同一個刻度。</p>
<div class="charts">${each((account, name) => chart(account, name, report, top))}</div>
<div class="key"><span><i style="background:var(--bar)"></i>完整的一天</span><span><i style="background:var(--part)"></i>不完整：加入當天，或今天</span></div>
<h2>一天之中什麼時候在用</h2>
<p class="sub">每一列是一天，由左到右是 0 點到 24 點。</p>
${each((account, name) => lanes(account, name, report))}
<div class="key"><span><i style="background:var(--bar)"></i>有人發訊息，bot 在工作</span><span><i style="background:var(--idle)"></i>機器開著，但沒有人發訊息</span></div>
<h2>加入之後，每週有幾天在用</h2>
<p class="sub">有發訊息的天數，和那一週的訊息數。看第 2 週和第 4 週有沒有掉下來。</p>
${weeks(accounts, short)}
<h2>看這些數字時要注意</h2>
<ul>
<li>bot 正在工作時插進去的訊息不會計入，所以則數會略低，但幾乎不影響「哪天有用」。</li>
<li>灰色的時段可能是 automation 在跑，也可能只是有人打開對話看看。</li>
</ul>
<details><summary>每日數字</summary>${table(["帳號", "日期", "訊息", "機器開著（小時）"], accounts.flatMap((account) => account.recent.toReversed().map((day) => [e(short.get(account.name)!), civil(day.day), String(day.messages), hoursOn(day)])), "numbers")}</details>` : "";
  const html = `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Bucky 使用趨勢</title><style>${STYLE}</style></head><body><main>
<p class="sub"><a href="/admin">Bot gateway</a></p>
<h1>${e(finding(report, short))}</h1>
<p class="sub">${civil(since)} 到 ${monthDay(today)} ${time}，${e(timezone)} 時區。不含你自己的帳號。</p>
${unread.length ? `<p class="unread">現在讀不到 ${unread.map((name) => e(short.get(name)!)).join("、")} 的訊息，所以沒有列出來。</p>` : ""}${body}
</main></body></html>`;
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}
