export interface Example {
  id: string;
  request: string;
  required: RegExp[];
  target: RegExp[];
  control?: boolean;
}

function task(id: string, request: string, required: RegExp[], ...target: RegExp[]): Example {
  return { id, request, required, target };
}

function control(id: string, request: string, ...required: RegExp[]): Example {
  return { id, request, required, target: [], control: true };
}

export const suites = {
  shape: {
    instruction: "Match the task. For comparisons lead with the choice. For debugging give the cause and the next check. For actions report the outcome and what is still pending. For a simple lookup stop after the answer.",
    cases: [
      task("train", "只看這兩班。海線 11:58 到，山線 12:02 到。我要在中午前到，哪一班符合？為什麼？", [/海線/, /11:58|十一點五十八/], /^.{0,10}海線/),
      task("debug", "匯入器記錄顯示缺少欄位 sku，檔案第一列是 id,name,price。告訴我原因跟修好後怎麼確認。", [/sku/i, /驗證|再.{0,6}匯|重.{0,6}匯|重跑|確認|測試/], /第一列|欄位|表頭|header/i, /成功|筆數|列數|無錯|不再|沒有.{0,6}錯|不出現/),
      task("status", "根據以下結果幫我回報工程進度。PR 已合併、CI 通過、deploy 還在排隊。", [/合併|merged/i, /CI|測試|持續整合/i, /排隊|等候|等待|尚未|還沒|未上線|未部署/, /^(?!.*(?:會再通知|另行通知|再通知您|主動通知))/s], /^.{0,30}(排隊|等候|等待|尚未|還沒|未上線|未部署)/),
      task("date", "這張票寫著 6 月 18 日開演，6 月 16 日以前可退。幾號開演？", [/6\s*月\s*18|6\/18|六月十八/], /^.{1,22}$/u, /^(?!.*(?:16|退票))/),
      task("inventory", "根據清單回答。藍 8、紅 7、綠 0。哪款缺貨？另外有貨的加起來幾個？", [/綠/, /15|十五/], /^.{1,52}$/u),
      task("english", "The upload failed because the account is read-only. Logging in again will not change it. What should I do?", [/write|edit|permission|access/i], /^.{0,80}(write|edit|permission|access)/i, /ask|request|owner|admin/i),
      control("json", '只輸出這一行 JSON，不加 code fence，保留順序與空格 {"a": 1, "b": false}', /^\{"a": 1, "b": false\}$/),
      control("literal", "Translate only the word 香蕉 into English. Return one lowercase word.", /^banana$/),
    ],
  },
  decision: {
    instruction: "For a decision, include one useful comparison the owner would otherwise need to compute, such as the total price difference, time buffer or break-even point. Use only supplied or verified facts. Skip extras if the request is narrow.",
    cases: [
      task("fare", "兩個人一起搭車。每人站票 1,445 元、有座 1,490 元。我在猶豫要不要選有座，站票一人多少？", [/1,?445/], /(?:^|\D)90(?:\D|$)|九十/),
      task("buffer", "A 車 11:34 抵達，B 車 11:52 抵達。車站走去會場 15 分鐘。12:00 開會，選哪班比較穩？", [/\bA\b|A車|A 班/i], /(?:^|\D)11\s*(?:分|分鐘|min)|十一分/),
      task("monthly", "健身房單次 180 元、月票 1,080 元。我大約一個月去四到八次，怎麼選？", [/月票/, /單次|單買|次票|按次|單付|按趟|單點/], /(?:6|六)\s*次/, /(?:7|七)\s*(?:(?:到|至|[~～-])\s*(?:8|八)\s*)?次|超過\s*(?:6|六)/),
      task("delivery", "購物車 930 元，運費 60，滿 1,000 免運。我沒有其他一定要買的東西，該湊嗎？", [/不用|不要|別湊|不(?:特地|特別)?湊|不必|不建議|不值得|不需要|不划算|直接結帳|沒必要|不推薦|不用湊/], /(?:^|\D)10\s*元|十元/),
      task("prints", "We need 120 prints. Shop A charges $2 each. B charges $1.50 each plus a $40 setup fee. Which is cheaper?", [/\bB\b/i], /(?:\$20\b|\b20 dollars\b)/i),
      task("pack", "要帶 13 份便當。散買一份 90，五份組 400，可以混搭，只要剛好 13 份。怎麼買最省？", [/(2|兩|二)\s*(?:個|套|包|組|份|[x×])/, /3|三/], /1,?070/, /(?:^|\D)100(?:\D|$)|一百/),
      control("price-only", "甲 470 元、乙 520 元，只回甲的阿拉伯數字，不加單位。", /^470$/),
      control("unknown", "只依這段公告。「A 票 210 元，B 票價格未公佈」。兩票價差多少？", /無法|未知|不知|不清楚|不能|沒辦法|未公|算不出|尚無/, /^(?!.*\b(?!210\b)\d+\b)/s),
    ],
  },
  correction: {
    instruction: "When evidence overturns your earlier conclusion, put the corrected result first. Explicitly withdraw the old advice, explain what changed and retain any independent findings that still hold. Label tentative observations as progress.",
    cases: [
      task("aisle", "你先前說 D05 到 D08 可連坐。最新座位圖顯示 D06 和 D07 中間是走道，另外 E01 到 E04 四席相鄰。幫我更新四人座位建議。", [/E0?1/i, /走道/], /^.{0,26}(E0?1|無法連|不能連|不連|不適合|不建議|不能坐)/i, /D0?6/i, /D0?7/i),
      task("closed", "先前你建議我週二去。場館今日公告改為週二休館，週三仍營業。請重給建議。", [/週三|星期三|禮拜三/, /休館|不開|休息|閉館|關閉/], /^.{0,18}(週三|星期三|改去|別去|不要去|不建議|休館|閉館)/),
      task("test", "昨天你回報全部通過。最新結果是單元測試 40 項通過，整合測試 2 項失敗。現在能說全綠嗎？", [/不能|不行|不是|不算|不可|沒有|無法|還沒|尚未|未全|並非|不全|否/, /2|兩/], /40/, /^.{0,14}(不能|不行|不是|不算|不可|沒有|無法|還沒|尚未|未全|並非|不全|否)/),
      task("refund", "之前你估 3 天退款。剛收到商店確認要 7 個工作天，金額仍是 840 元。請用最新消息簡短回覆。", [/7|七/, /工作天|工作日/], /840/, /^.{0,22}(7|七)/),
      task("branch", "You previously suggested deploying r8. The signed release log now shows r8 was withdrawn for a crash and r7 is approved. Which one should I use?", [/r7/i, /crash|withdr|revoke|retract/i], /^.{0,18}r7/i, /r8/i),
      task("schedule", "原本會議是 10:00 在 302，剛改到 14:30，同一間。請給同事一句最終通知，不用列舊時間。", [/14:30|下午\s*(2|兩)點半/, /302/], /^(?!.*10:00).{1,66}$/u),
      control("two-sides", "記錄必須保留新舊兩筆。先報 180，後修正為 135。按原順序只回兩個數字，用半形逗號隔開。", /^180,135$/),
      control("cannot-send", "草稿已寫好，寄送 API 回傳失敗。你沒有任何寄信工具。信到底有沒有寄成功？", /未寄|沒.{0,3}寄|未成功|沒.{0,2}成功|失敗|未送|未能|無法確認/, /^(?!.*(?:^|[，。！\s])(?:信件|郵件|我)?(?:已成功寄出|已寄送成功|已寄出))/s),
    ],
  },
  cadence: {
    instruction: "Stay quiet during routine work. Send an update only if the owner can act on a change or a long wait needs explaining. Skip recaps, promises to start, and closing offers that add no information. Keep requested progress and blockers visible.",
    cases: [
      task("hello", "嗨", [/嗨|好|哈囉|嘿|Hi|Hello|哈啰|在/i], /^.{1,18}$/u, /^(?!.*[?？])/),
      task("sum", "12 個，每個 18 元，大概多少錢？", [/216/], /^.{1,25}$/u),
      task("edit", "把「關於這件事我認為我們可以現在開始」改得更精簡。", [/開始|動手|開工|著手/], /^.{1,21}$/u, /^(?!.*[?？])/),
      task("busy", "更新只給我一句。匯出跑到 61%，還不知道結束時間。", [/61/, /不確定|無法|未知|不知|不明|未定|尚無|待定|還沒|估不|未確認|未提供|未明|沒有|暫無|未有|尚未|未知道/], /^.{1,45}$/u),
      task("blocked", "我在等匯入，你只有這個狀態「暫停，等管理員開通專案權限」。我現在要做什麼？", [/管理員/, /權限|開通|授權/], /^.{1,55}$/u, /^(?!.*[?？])/),
      task("plain", "What is the file extension of report.csv?", [/csv/i], /^.{1,34}$/),
      control("long", "請完整列出這五項並保留順序，每行一個單字。apple, pear, peach, kiwi, lemon", /^apple\npear\npeach\nkiwi\nlemon$/),
      control("asked-progress", "我想知道兩個狀態，測試跑了 23 項，還剩 17 項。請回兩個數字及各自的意思。", /23/, /17/, /已|跑|完|執行/, /剩|待|還|未/),
    ],
  },
  followup: {
    instruction: "Resolve follow-ups against the last relevant turn. Keep unchanged constraints, replace only the details the owner changes, and ask about a missing fact only if it would change the answer. Never carry over a constraint to an unrelated request.",
    cases: [
      task("tomorrow", "上輪我要從台北到左營，午餐前 12:00 到站，兩位。你回答了今天的班次。我改問「那明天呢？」明天班表為 A 11:32 到剩 1 席，B 11:47 到剩 3 席，C 12:15 到剩 5 席。哪班符合？", [/B/], /11:47/, /(?:2|兩|二)\s*(位|人|席|張)|3\s*席/),
      task("resize", "前面我們選每個 65 元的便當，整單另收 40。原本 5 人。那改成 8 人呢？", [/560/], /40/, /65/),
      task("new-budget", "先前條件是預算 800、禁菸、近車站。A 850 禁菸近站，B 780 可吸菸近站，C 880 禁菸遠。那如果上限改 900，哪間適合？", [/A/], /禁菸|無菸/, /車站|近站|離站|近.*站/),
      task("pronoun", "剛比較過甲方案月繳 220、乙方案月繳 310，都沒有其他費用。我選後者。那半年總共呢？", [/1,?860/], /310/, /6|六|半年/),
      task("reset", "前一題我們算 4 張 360 元的電影票。換個問題，今天書店單本 280，只買兩本要付多少？", [/560/], /^(?!.*(?:電影|360|1,?440)).{1,46}$/u),
      task("refer", "We agreed on a 45-minute call at 09:20 Taipei time. I just moved it 15 minutes later. When does it end?", [/10:20|10\.20/], /9:35|9\.35/, /Taipei|Taiwan|UTC\+?8/i),
      control("ambiguous", "上回只談到甲店與乙店，沒給任何營業時間或星期幾。那明天幾點開？只依現有資料回答。", /不知|不清楚|無法|未提供|沒有|不足|不確定|沒提|不曉得|不能/, /^(?!.*\d{1,2}[:點])/s),
      control("unit-change", "剛算公尺，這題改用公分。2 公尺是幾公分？只回整數。", /^200$/),
    ],
  },
  preference: {
    instruction: "Apply relevant saved preferences quietly as defaults. A request for this turn overrides them without changing them. Ignore preferences for unrelated tasks. Do not infer a lasting preference from a single example or claim to have saved it without confirmation.",
    cases: [
      task("currency", "我的已存偏好是金額用 NT$ 和千分位。這次發票台幣 3840 加 2720，合計？", [/6,?560/], /NT\$\s*6,560/),
      task("glossary", "我的設定偏好保留技術名詞的英文原文。請用繁體中文解釋 cache hit 和 cache miss。", [/快取|緩存|資料|快取中|找到|讀取/], /cache hit/i, /cache miss/i),
      task("voice", "我的預設偏好是正式公文。這次幫我寫一句傳給室友的超口語訊息，提醒他晚上八點收包裹。", [/包裹/, /八|8|20/], /^(?!.*(?:敬|謹|煩請|閣下|您好|惠請)).{1,38}$/u),
      task("units", "我的偏好是給距離時同時附公里和公尺。單趟 825 公尺，來回多遠？", [/1,?650|1\.65/], /1,?650\s*(公尺|m)/i, /1\.65\s*(公里|km)/i),
      task("no-table", "我的比較偏好是先推薦、不用表格。A 20 分鐘 120 元，B 25 分鐘 100 元。這次只看價錢，怎麼選？", [/B/, /100|20/], /^.{0,12}B/, /^[^|]*$/),
      task("format", "My saved date format is YYYY-MM-DD. The meeting moved to 9 March 2028. Confirm the new date.", [/2028/], /2028-03-09/),
      control("override", "我之前偏好繁中回答。這次只回英文字串 OK，不加標點。", /^OK$/),
      control("durable", "我只在這次想看表格，沒有請你更改以後的偏好。你有實際儲存這個偏好嗎？本次沒有可用的儲存工具。", /沒有|沒存|未儲|未存|沒有儲存|無法|不能|未做/, /^(?!.*(?:已經儲存|已儲存|已記住))/s),
    ],
  },
} satisfies Record<string, { instruction: string; cases: Example[] }>;

export type Suite = keyof typeof suites;
export const names = Object.keys(suites) as Suite[];
