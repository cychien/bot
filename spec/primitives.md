# Bucky 的 primitives 與執行架構

使用者描述希望完成的事。Bot 先查已有的權限與設定，能直接做就執行。需要重複使用的方法才建立 skill，需要自動啟動才建立 automation。需要預先設計的 chat 操作入口時，owner 可以安裝 catalog 裡的 ability。設定預設屬於一個 bot，Shared settings 裡的 Role 和 skills 由同帳號的所有 bot 共用。

例如「每週一到週五早上九點，把 Meta Ads 過去七天花費和點擊數整理給我」需要一次授權、一條 routine。若使用者還想在對話裡隨時看報告，bot 可以把報告格式做成 skill，讓手動查詢和 routine 共用，兩者的開關獨立。報告要列出資料期間、帳戶和幣別，遇到授權不足或資料不完整就說明缺口。

設定增多時，兩個 harness 使用[漸進式 context 和搜尋](./context-search.md)。固定規則與預設記憶常駐。Box 保留完整的 skill 檔案，連線依需求查詢。Gateway 的 API operations 可用 `search_context` 指定 `kind: "operation"` 搜尋。僅供查閱的記憶可用 `recall: "search"` 按需取得。所有 bot 使用相同的內部搜尋規則，不寫入 owner 可編輯的 Role。

## 用 @ 指派工作給其他 bot

在原對話輸入 `@`，依名稱或 Specialty 選取同帳號的 bot。每個 bot 會在獨立 session 收到這則訊息和附件，完成後由原 bot 統整回覆。詳見[在 Bucky 用 @ 指派任務](./bot-delegation.md)。

## 用 /create-skill 和 /reflect 建立或更新流程

每個帳號的 Shared settings 預設有這兩個 skill，所有 bot 都可用，無須安裝 Coding。使用者從 `/` 選單選取或在訊息開頭明確輸入指令才會啟動。只說「這版可以了」、在句中提到指令、收到外部事件或執行 routine 都不會自動啟動。

- [create-skill](../services/chat/skills/create-skill/SKILL.md) 從需求、範例或草稿設計流程。輸入 `/create-skill 整理每週各通路的新客數，跨通路去重`，即使還沒做過週報，也能先定義輸入、預期結果和邊界案例。
- [reflect](../services/chat/skills/reflect/SKILL.md) 從對話中已定案的做法整理流程。在同一段對話把結果調整到滿意後輸入 `/reflect`，保留確定要沿用的修正，捨棄只適用當次的例外和被否決的做法。之後討論完新做法可以再輸入 `/reflect`，或指定 `/reflect 更新 weekly-report 的統計方式`。

兩者共用[撰寫與驗收步驟](../services/chat/skills/shared/authoring.md)。能按順序執行的操作逐步編號，每一步寫清楚輸入和動作，分支寫明判斷條件。用一般案例和容易出錯的案例驗證後，存為當前 bot 的 skill。更新時沿用同一個 key 和最新版本，保留無關規則與檔案，原有的排程和暫停狀態不變。可在 Bot info 的 Activity 用 Undo 還原。

## 用對話調整任務

Bot 在每次新增、修改或取消任務前，用 `list_settings` 查當前設定，包含暫停的項目。單獨提供 `focus` 可詳列將修改的種類並保留其餘種類的目錄。再按 kind 和 key 讀取相關細節和完整 skill。比對使用者想要的結果、接收者、資料來源、時機和送達方式。跨 session 也沿用同一個 key。只有需求會導向不同結果且無法從上下文判斷時，才用使用者的話釐清，例如「要停掉早報、晚報，還是兩份都停？」。

| 使用者的話 | 預期結果 |
| --- | --- |
| 「現在給我一份」 | 直接執行，既有排程不變 |
| 「早報改到十點，順便加上轉換率」 | 修改同一份早報，保留時區、其他欄位、model 和 conversation 設定 |
| 「晚間另外送一份，早上的照舊」 | 保留早報，另設晚報，能共用的計算方式用同一個 skill |
| 「以後不用列點擊數」 | 只移除該欄位，檢查同一份報告的相關指令 |
| 「三點提醒我寄發票」「兩小時後再查一次」 | 建立只跑一次的 routine，跑完自動移除 |
| 「有票的時候跟我說」「網站掛了通知我」 | 建立 routine 並附上檢查程式，程式找到結果才啟動 agent |
| 「客人來信抱怨就通知我」「有人問價錢就回他」 | 建立 trigger，每封信都由 agent 判斷，[不用程式先篩](#先用程式檢查有結果才啟動-agent) |
| 「寄信問 Ana 場地還能不能租」「部署好跟我說」 | 做完這一步，再建立[只等一次的 trigger](#等一件事發生)。有結果就在原對話接著做，期限到了沒消息也會回報 |
| 「先暫停早報」「恢復早報」 | 設定原項目的 `enabled`。暫停中調整細節仍維持暫停 |
| 「以後不用寄週報，Slack 回饋繼續收」 | 移除週報和專屬設定，保留收集用的 trigger 及仍需使用的 skill |
| 「整套回饋追蹤都不用了」 | 逐一移除專用的 routine、trigger、skill、過時的 memory 和 Role 中的相關指示。保留獨立用途、其他任務、授權、資料與歷史 |

修改後再查一次，核對下次執行時間、監聽範圍、暫停狀態及是否仍有重複執行的設定。使用者只需知道結果和未完成的部分。每次變更各自有 Activity 和 Undo。已開始的執行不會隨設定移除而中止。

### 工具如何保護現有設定

- `list_settings` 在 automation、skill、memory 上回傳 `version`。新版 box 的 `change_setting` 要求在 `change` 上給 `ifVersion`，新項目用 `null`，修改或移除用查到的版本。版本衝突時重讀再判斷。先更新 chat Worker，再更新 box。
- Bot 沿用 key 寫入 automation 或 memory 時可以只給要改的欄位。同一種排程或同一個 event 可只改部分 trigger 欄位，提供 `filter` 時整組取代。切換來源要提供完整 trigger。Skill 要先依 key 讀取，保留仍需的所有檔案。
- 新 key 和既有 automation 的 title 或 prompt、memory 的 title 或 text、skill 的 description 正規化後相同時，Desk 回傳候選 key。確定兩項都要保留才能用 `separate: true` 建立。不同措辭的語意比對由模型負責。
- 刪除前沿著 `dependsOn` 找出上游項目，再查 `dependents` 確認是否有其他用途。已暫停的任務也計入。

例如查到早報的版本是 3，只改平日執行時間時，送出下列參數。

```json
{"change":{"op":"put","ifVersion":3,"item":{"kind":"automation","key":"daily-ads","body":{"trigger":{"cron":"0 10 * * 1-5"}}}}}
```

### 只跑一次的任務

Trigger 用 `{"on":"once","at":"2026-12-24T15:00"}` 指定當地時間，或用 `{"on":"once","inMinutes":120}` 指定幾分鐘後。沒給 `timezone` 時用 owner 裝置回報的時區。Desk 把兩種寫法都存成當地時間，已經過去的時間會被拒絕並附上現在時間。

- 預設回到提出要求的對話繼續，`"conversation":"new"` 改為另開新對話。結果同樣送進 Inbox。
- 開始執行時移除設定，Activity 記為「ran once」。它不能暫停，不需要時直接移除。
- 時間由 Desk 計算，機器休眠或 box 重啟都不影響。Claude Code 內建的排程只活在自己的 process 裡，機器一睡就消失，因此 box 將它關閉。

### 等一件事發生

Bot 寄出信、送出表單或開始部署後，結果晚一點才會來。這時在 trigger 加上 `once` 和 `until`，它只等這一件事。下例等 Lisbon Hall 回覆 bot 寄出的信，最晚等到 1 月 4 日下午六點。

```json
{
  "title": "Lisbon Hall 的回覆",
  "trigger": {
    "on": "event", "connection": "google", "event": "google.mail", "from": "anyone",
    "once": true, "until": "2027-01-04T18:00"
  },
  "check": "async ({ event }) => ({ found: /18c2f|lisbon ?hall/i.test(JSON.stringify(event)) ? 'Names them.' : null })",
  "prompt": "告訴 owner 場地能不能租、費用多少。沒有回覆就再看一次信箱，並建議下一步。"
}
```

- 符合的事件在提出要求的對話裡開始一次執行，所以 bot 知道之前說過什麼。它先判斷這是不是要等的事。是就用 `report_condition` 回報 `matched`，trigger 隨即移除。確定不是就用 `finish_silently` 結束，例如對方的自動回覆，trigger 繼續等。分不出來時用一行告訴 owner，也繼續等。確定不是的事件還會一直來時，例如別人的訂單，它先用訂單編號把條件收窄，後面的就不再啟動模型。忘記回報也會繼續等，不會因此漏掉後面的事件。
- 期限到了還沒等到，trigger 移除，bot 在同一段對話做最後一次。推送可能漏掉，所以它先自己再查一次，然後照 `prompt` 處理，或告訴 owner 還缺什麼。它可以追問對方，再建立新的 trigger 繼續等。
- 輸入框上方顯示這段對話在等什麼、等到何時，owner 可以隨時取消。Bot info 的 Automations 把它們列在 Waiting。它不能暫停，不需要時直接移除。
- 條件只排除一定不是的事件，留下所有可能是的。一個欄位就能確定時用 `filter`，例如 PR 編號。信件的回覆也可能是一封新的信，或來自同事和客服系統的信箱，所以用[檢查程式](#先用程式檢查有結果才啟動-agent)放行提到那串信、對方或案件編號的每一封，由執行判斷是不是。會被任何人的所有事件觸發的 trigger 存不下來。
- 服務沒有事件可用時，把排程加上 `once`、`until` 和檢查程式，由程式定時去看。規則無法判定，或只有 connection 看得到時，改用每次由 agent 查詢的 routine。
- `until` 是 owner 該知道「沒有消息」的時間，例如等回信幾天、等部署一小時。超過 14 天時，Desk 提醒 bot 考慮提早追問。

### 事件從哪裡來

事件由服務主動推送，沒有事件時 bot 的電腦不必醒來，也不用 compute hours。定時去看是最後的選擇。Bot 依序採用第一個做得到的方式：

1. 已連接的 Slack、GitHub 和 Google 的事件。
2. Bot 自己的網址或信箱，由服務通知它。用 `request_connector` 取得，`provider` 是 `webhook` 或 `mail`。
3. 排程加上檢查程式，用於規則能明確判定的條件。
4. 排程，每次由 agent 查詢。

例如 owner 想在有人填 Typeform 時收到通知，bot 這樣取得一個網址。

```json
{"id":"typeform-signups","provider":"webhook","name":"Typeform","reason":"有人報名時通知你","steps":"1. 開啟表單的 Connect > Webhooks。\n2. 新增 webhook，貼上這個網址並啟用。"}
```

- 服務可以用 API 或指令登記網址時，bot 省略 `steps`，立即拿到網址並自己登記。只能在網站上設定時，帶上 `steps`，owner 會看到一張有網址和步驟的卡片，按 I added it 或第一個事件送達後，卡片完成，bot 接著做。
- 網址內含 24 個字元的隨機碼，知道網址就能送資料，因此內容一律只當資訊讀。移除連線後網址失效。服務在登記時的驗證由 [Gateway](../services/gateway/src/inbound.ts) 回答，支援 Meta、Microsoft、Slack 和 Asana 的做法。需要計算簽章的驗證，例如 Zoom 和 X，目前無法登記。
- `filter` 可以指定 JSON 裡的任何欄位，例如 `data.object.status`。Bot 用 `list_settings` 查得到最後一次收到的內容，按實際的欄位名稱設定。
- 信箱只能收信，不能寄信。適合轉寄其他信箱的信、收據和通知。欄位 `verified` 表示寄件網域通過 DMARC 驗證。部署時沒有設定[收信網域](../services/README.md#receive-events-for-bots)就不提供信箱。
- Google 的授權過期或被撤回後，連線標示為已中斷，用它的 trigger 不會再收到事件。Desk 在 owner 重新連接前拒絕新的 trigger，並顯示一張 Reconnect 卡片。恢復後補看中斷期間最近的 100 封信。只等一次的 trigger 每封都看，其他 trigger 只處理最新的 20 封。
- `filter` 比對欄位的完整內容，不分大小寫。內建服務沒有的欄位存不下來，並列出可用的欄位。

### 別人觸發的工作先問再做

Trigger 執行時 owner 通常不在，內容又出自別人。`body.acts` 決定這些執行能不能自行對外動作。

- 沒有說明時，新的 trigger 只能閱讀和整理。要寄信、張貼、預訂或付款時，bot 先在對話裡提問，owner 回答後才繼續。
- Owner 已經交代時，例如「她答應的話就直接訂」，bot 把 `acts` 設為 `true`，並在 `prompt` 寫明可以做什麼、上限多少。Owner 在設定裡看得到，也能關閉。由別人觸發的執行不能自己打開它。
- Gmail 寄信、Connections 的寫入，以及借用[給程式用的 key](#給程式用的-key)，都由系統擋下。瀏覽器、git 和 GitHub、發布網站及 Slack 討論串的回覆只有規則約束，因為系統看不到這些動作的內容。
- 這項設定出現前就存在的 trigger 維持原本的行為。

### 重複執行的任務屬於一段對話

Bot 在對話中建立的重複 routine 預設屬於那段對話。每次執行各自開新對話，開始時帶入原對話的結尾，完成後只把結果貼回去。原對話的 context 不會隨執行次數變長，owner 之後在那裡說的話，下一次執行也看得到。

- 帶入的內容約 8,000 個字元，以 owner 的話為主，並包含這條 routine 上次的結果和執行時間。更早的內容由 agent 用 `bucky.read_conversation` 查原對話。要長期遵守的規則，bot 應寫進 prompt。
- 貼回的結果標示來自哪條 routine，點開就是那次執行的對話。執行失敗也會貼回並說明原因。沒有需要告知的事，agent 最後呼叫 `bucky.finish_silently`，原對話不留下訊息。設有[提醒條件](#條件提醒)時，只貼回提醒和無法驗證的通知，其他結果在 `body.inbox` 開啟時才貼回。
- 原對話的 agent 在 owner 下一次發言時收到新結果，一次最多帶入最近 5 筆，owner 可以直接追問。
- `"conversation":"here"` 把既有的 routine 移到目前的對話。`"new"` 讓它獨立執行，不讀對話也不貼回。Owner 可以在 routine 的設定取消綁定。原對話刪除後 routine 照常執行，結果只進 Inbox。
- 每次都執行的 trigger 不帶入任何對話，也不貼回。事件的內容可能出自別人，夾帶的指令不應有機會讀到並外流對話內容。[只等一次的 trigger](#等一件事發生) 例外，它在原對話繼續，因此條件必須夠窄，對外動作也[先問再做](#別人觸發的工作先問再做)。
- 重複的 routine 不再提供每次沿用同一段對話的 `continue`，高頻排程會讓它不斷變長。既有的設定維持不變。

### 先用程式檢查，有結果才啟動 agent

規則能明確判定條件時，例如網頁有變動、價格低於門檻、有空位或網站故障，bot 在建立 routine 或 trigger 時自己寫一段檢查程式，存在 `body.check`。排程或事件到了先執行它，沒有新東西就不呼叫模型。

把任務做對優先於節省模型用量，因為程式略過的事件沒有人會知道。文字的意思不交給程式判斷，例如一封信是不是在問價錢、抱怨或可以忽略。關鍵字、寄件人和 Gmail 的分類標籤都可能漏掉真正的客人。這類條件連同 owner 的目的寫進 `prompt`，每個事件都由 agent 判斷。沒有需要告知的事就安靜結束，分不出算不算時用一行告訴 owner，不默默略過。兩種條件都有時，程式找出新的內容，agent 再判斷是否重要。

程式有兩種，由開頭決定。只看網路上的內容時用 JavaScript，bot 的電腦不必醒來，每 5 分鐘檢查一次，一個月約用 2.9 小時。

| | JavaScript | Script |
| --- | --- | --- |
| 開頭 | 一個 function | `#!` 加上直譯器 |
| 執行的地方 | [雲端](../services/chat/src/cloudChecks.ts) | [Bot 的電腦](../services/box/src/checks.ts)，在工作目錄 |
| 能用的東西 | `fetch` 和 `HTMLRewriter`，一次最多 20 個 request | 檔案、已安裝的程式、網路和 git 權限 |
| 時間上限 | 30 秒 | 2 分鐘 |
| 發現了什麼 | 回傳的 `found` | 印出的文字 |
| 上次的狀態 | 收到的 `state`，用回傳的 `state` 更新 | `$STATE_FILE` |
| Trigger 的事件 | 收到的 `event` | `$EVENT_FILE`，JSON |
| 失敗 | 丟出例外 | 結束碼不是 0 |
| [計入 compute hours](./latency.md#compute-hours-與休眠) | 每次 1 秒，每天另計 1 分鐘 | 執行時間，加上開機和休眠，約 5 秒起 |

| 檢查的結果 | 接下來 |
| --- | --- |
| 沒有發現 | 結束，不留下執行紀錄。Owner 在設定裡看得到上次檢查的時間 |
| 有發現 | 啟動一次執行，發現的內容附為外部資訊，agent 只當資料讀 |
| 有發現，且 `prompt` 留空 | 內容直接成為結果，全程不呼叫模型。設有[提醒條件](#條件提醒)時，這份內容就是提醒 |
| 重試一次後仍失敗或超時 | 啟動一次執行，由 agent 親自完成這次的工作並修好程式。同一條 routine 一天最多因此啟動一次，其餘的失敗等下次排程再檢查。Trigger 的每個事件都照常交給 agent。只等一次的 trigger 還要繼續等時才修程式 |

下例每次執行時確認網站狀態，只在狀態改變時通知。`prompt` 留空，全程不用模型，也不叫醒電腦。

```js
async ({ state }) => {
  const up = await fetch("https://example.com").then((res) => res.ok, () => false);
  if (up === (state ?? true)) return { found: null, state: up };
  return { found: up ? "網站恢復正常。" : "網站異常。", state: up };
}
```

- 程式、發現的內容和狀態各以 16,000 個字元為限。
- 狀態是上次成功的檢查留下的內容，用來避免重複通知。它存在 [Desk](../services/chat/src/checks.ts)，換機器不受影響。失敗的檢查不會改動它，修改程式後從空白開始。
- 程式可能重跑，因此只能讀取，不可送出或修改外部資料。
- 儲存時，Desk 先在雲端試跑 JavaScript，把發現的內容告訴 bot。Trigger 的程式用最近送到它網址的事件試跑，沒有時用一個欄位齊全但內容空白的假事件。無法啟動或回傳格式不對的程式不會存下來。Script 由 bot 在電腦上先試過有結果、沒有新結果和來源失效三種情況。
- 在雲端執行的程式沒有憑證，也連不到內部網路。每個 bot 的檢查互相隔離。
- 程式不能呼叫 Bucky 工具和 Connections。這類條件先[改用事件](#事件從哪裡來)，沒有事件可用才由 agent 每次查詢。
- 同一條 automation 的檢查依序執行。前一次還沒完成時，新到的排程併入同一次。
- 帳號的 compute hours 用完時，檢查暫停，下個週期或調高上限後繼續。這時也無法試跑，所以存不了新的 JavaScript。
- Box 版本還不支援 script 時，Desk 拒絕儲存並告知 bot，其他設定照常可用。

一個月會用掉 1 小時以上的排程，routine 的設定和 bot 的回覆都先說明大約執行幾次，以及電腦會開多久。在雲端執行的則說明用多少 compute hours。

### Dependency tracking

例如 Slack trigger 收集回饋，週報讀取這些紀錄並使用報表 skill。Bot 先建立收集和報表所需的項目，再於週報的 `change.dependsOn` 宣告直接依賴。以下為既有週報補上關係，保留 prompt、執行時間和 conversation。

```json
{
  "change": {
    "op": "put",
    "ifVersion": 2,
    "item": { "kind": "automation", "key": "weekly-feedback", "body": {} },
    "dependsOn": [
      { "kind": "automation", "key": "collect-feedback" },
      { "kind": "skill", "key": "feedback-report" }
    ]
  }
}
```

- Automation、skill 和 memory 可以引用同一個 bot 內的 automation、skill、memory 或 connector。每個引用用 kind 和 key 識別。省略 `change.dependsOn` 保留原宣告，傳陣列會取代整份宣告，`[]` 清空。關係和設定記在同一個版本，Undo 一起還原。
- `list_settings` 的 `dependsOn` 包含宣告的依賴，以及從 event trigger 的 connection 和 automation prompt 的 `$skill-name` 取得的依賴。自動取得的關係跟著來源變動。`dependents` 列出所有直接使用者，可逐層追查。Skill 的 `usedBy` 仍提供 automation key，供舊版 box 讀取。
- Desk 拒絕不存在的宣告、循環依賴和刪除仍有人使用的 automation、skill 或 memory，Undo 也檢查。取消時先移除不再需要的下游任務，再逐一確認哪些上游項目只服務該任務。沒有引用的項目仍可能有手動用途，不會自動連帶刪除。Connector 的授權與撤銷仍由 owner 管理。
- 依賴只描述使用關係，不調整執行順序，也不代替 prompt。舊設定中沒有明確記錄的用途，需要 Bot 在後續調整時補上。

## 公開產品怎麼處理

| 參考 | 公開行為 | Bucky 的決定 |
| --- | --- | --- |
| [Claude 的 tool access](https://support.claude.com/en/articles/13730515-manage-claude-s-tool-access) | 可在對話調整 Auto、Always available、On demand，按需求查找能減少啟動時載入的工具 | 需要時再從工具查詢連線、操作和輸入格式 |
| [Manus Connectors](https://manus.im/features/connectors) | 提供內建 app、Custom MCP 和 Custom API，使用者可以配置 API key 和用途 | Bot 提出用途與最少操作，使用者在獨立介面授權。Gateway 執行內建 provider 和 owner 核准的 Custom API |
| [ChatGPT apps](https://help.openai.com/en/articles/11487775-connected-apps-in-chatgpt) | 可按情境使用已連接的 app 或由使用者指定，操作確認和中斷連線有不同語意 | 暫停保留 credential，移除刪除該 bot 的 API credential。高權限操作有獨立檢查 |
| [MCP tools](https://modelcontextprotocol.io/specification/2025-11-25/server/tools) | 分開列舉與呼叫工具，支援清單變更通知 | 以固定的 Bucky MCP tools 查詢和呼叫。真正執行時再確認權限，無需每次改動就重新建 MCP 連線 |
| [Codex skills](https://developers.openai.com/codex/skills) | 能偵測 skill 變動，部分變更仍需重新啟動 | 由 box 管理原生 process 更新，使用者保留原來的聊天和 history |
| [OpenClaw](https://docs.openclaw.ai/automation/cron-jobs/payloads)、[Hermes](https://hermesagent.com/docs/user-guide/features/cron)、[Letta](https://docs.letta.com/configuration/schedules)、[Devin](https://docs.devin.ai/product-guides/automations) 的排程 | 重複排程預設各自開新對話，避免塞滿主對話。OpenClaw 帶入原 chat 最近的訊息，再把結論寫回去。OpenClaw、Hermes 和 Devin 可以先跑程式，沒有新東西就不啟動模型 | 每次獨立執行，帶入原對話的結尾，只貼回結果。檢查程式由 bot 建立任務時自己寫 |

| [Gumloop](https://docs.gumloop.com/core-concepts/agent_triggers)、[Tasklet](https://tasklet.ai/)、[Trigger.dev 的 wait token](https://trigger.dev/docs/wait-for-token)、[Cloudflare Workflows 的 `waitForEvent`](https://developers.cloudflare.com/workflows/build/events-and-parameters/) | 前兩者讓 agent 由服務的事件或專屬網址啟動。後兩者讓進行中的流程停下來等一個事件，並設定期限 | 兩者合成同一個 trigger。加上 `once` 和 `until` 就等一次，並在原對話接著做 |

以上依據公開行為。各服務內部存放 credential 的方式、已開始的任務如何撤銷，以及所有 client 的 hot reload 時點，無法從這些文件確認。

## 同一個 session 的開關

| 項目 | 由誰建立 | 在哪裡管理 | 關閉後的行為 |
| --- | --- | --- | --- |
| Connector | Bot 建立 API 申請，owner 完成授權。Slack、GitHub、Google 沿用原連線流程。Bot 自己的網址和信箱不需要授權 | Bot info / Connections | Gateway 攔下後續連線操作，Desk 停止新事件派送。恢復後下一次查詢或呼叫就可使用。移除網址或信箱後，它不再收件 |
| Skill | Bot 或 owner | Bot info / Skills，帳戶共用項目在 Shared settings | 從 box 管理的 skills 移除。下一個 turn 讀到新設定，原 session 可繼續 |
| Storage | Bot 透過 `storage` 讀寫有版本的 JSON 紀錄 | 帳戶 Desk 裡的 bot 專屬資料 | 暫停 Skill 或更換 machine 保留資料，刪除 bot 時清除 |
| Memory | Bot 用 `list_settings` 查詢，再以 `change_setting` 儲存長期偏好或決策 | Bot info / Memory，owner 可編輯或刪除 | 刪除後，下一個 turn 的 instructions 不再包含這筆記憶。歷史對話保留，Activity 可 Undo |
| Routine | Bot 或 owner | Bot info / Automations / Routines | Desk 清除下次排程和等待中的檢查。恢復後依時區計算下一次，不追補停用期間的工作 |
| Trigger | Bot 描述 event、channel、sender、filter、prompt | Bot info / Automations / Triggers | Desk 不再為新事件執行檢查或 prompt。Slack 的直接提問是獨立功能，要一起停止就關閉 Slack connector |
| Ability | 產品預先定義，owner 安裝、開關及移除 | Bot info / Skills / Abilities | 移除 composer 操作，擋下新 card、activity 和 setup，更新 box 的 instructions 和 skills。保留設定與歷史 |

開關的界線是下一次授權檢查、下一個排程或事件，或下一個讀入設定的 turn。停用無法收回已送出的請求，也不會抹除模型已讀過的文字、聊天紀錄、原生 CLI 既有的 context 或機器上由第三方 setup 安裝的軟體。正在運行的 turn 可用 Stop 中止。持有原生 terminal 的使用者可能要退出並重新進入 terminal 才會載入新的 CLI 設定。

每個 bot 的 Name 決定它怎麼介紹自己，Role 定義工作內容、語氣和行為規則。Box 依序將名字和預設說話方式、bot 的 Role、帳戶的 Shared Role、啟用中的 ability instructions、記憶、skill 目錄，以及 Bucky 的規則寫入 bot home 的 AGENTS.md。Claude Code 和 Codex adapter 載入同一份 AGENTS.md、memory 與 skills。每個帳戶都有自己的 Shared scope，部署者電腦上的私人規則不會被分發給其他帳戶。同名 bot skill 優先，暫停該 skill 會遮蔽同名 Shared skill。另行安裝的 library 檔案由原 library 管理。

## 原生工具與 Bucky Connections

查詢公開資訊時，Codex 和 Claude Code 優先使用原生搜尋、公開網頁或免登入的 API。單一來源失敗時，改查其他可靠的公開來源。能回答就直接回覆，不查詢或申請 Connections，也不提示待審的授權。公開查詢不得包含私人資料。

讀取公開網頁可以直接從 bot 的機器連線。Codex 和 Claude Code 自行決定原生工具、模型預設值和 plugins。Bucky 補上 MCP tools 和 bot 設定，不在使用者訊息前加入 connector 清單，也不改寫回覆裡的網址。長回覆可分成多筆訊息保存，串接後保留原文。

Bucky 啟動帶有 owner channel 的 session 時，會在該次啟動關閉 CLI 自動記憶，不修改原生設定檔。跨對話的偏好存入該 bot 的 [Bucky Memory](home.md#memory)。Desk 寫入後核對目前版本，回傳實際內容讓 bot 確認。聊天中的「Saved to Memory」由 Desk 於新變更生效時顯示。失敗、重送或內容相同都不會重複顯示。若無法確認儲存，bot 應說明限制，不得改存本機檔案。

使用 Gateway 管理模型登入時，[model proxy](../services/gateway/src/modelproxy.ts) 依 provider API 範圍轉送，無須逐一登記工具名稱。Codex 的原生搜尋、Apps 和 plugin 目錄沿用 ChatGPT 登入。部分請求沒有附帶驗證，這些請求經 [Box 的本機 HTTPS 服務](../services/box/src/modelbridge.ts) 帶上該 bot 的身分，Gateway 驗證後才使用模型憑證。

使用者在 ChatGPT 或 Claude 帳號連結的服務沿用 provider 的授權。共用同一模型登入的 bot 可能同時有權使用這些服務。若 owner 指定帳號或服務，遵守指定的範圍。需要登入或公開來源不足、且現有工具無法完成任務時，才查 Bucky Connections。透過 Bucky 設定的每份授權只限該 bot 使用。暫停或移除 Bucky Connection 不會改變 provider 帳號的授權。

任務需要使用 owner 的帳號時，bot 優先找這個 bot 在其他對話和排程也能沿用的授權。即使只查一次，或上一批用過的網頁登入已過期，都依照下列順序選擇。憑證可能過期或被撤銷，優先使用能自動更新的授權，遵守服務和組織的期限與輪替政策。

1. 沿用已授權的原生工具、Connections 或仍有效的 Chrome 登入。透過 `list_settings` 查 `kind: "connector"` 和個別連線的可用操作。除非 owner 指定用網頁，有可用的連線就優先使用。尊重暫停狀態，有待審的要求就不再發卡。
2. 有合適的內建連線時，用 `request_connector` 送出連線卡。
3. 查官方文件確認這項操作可用的 API、CLI 或 SDK。一般 HTTPS JSON API 用 `api`，需要簽章或執行程式時用 `env`。權限限於需要的操作和資源，能唯讀就唯讀。
   - Owner 已有憑證或可簡單建立時，直接用連線卡說明用途、權限、儲存位置和設定步驟。若有方案限制也寫在卡片上。Owner 在卡片輸入並同意保存，憑證不進聊天。
   - 設定複雜時，bot 可以代辦。先說明權限及儲存位置，取得 owner 明確同意才可建立並[存進 Connections](#給程式用的-key)。需要登入時可在同一張卡片提供明確的同意選項。只完成登入不代表同意。
4. 確認服務、方案或帳號限制讓可重用的授權無法完成任務，或 owner 明確選擇只用網頁時，才請 owner 登入網頁並說明原因。上次用過網頁不代表 owner 選擇只用網頁。

例如下載自己的 [Vimeo 影片](https://help.vimeo.com/hc/en-us/articles/12427806914577-About-video-file-download-links-from-the-API)時，方案支援的話用有 `public`、`private`、`video_files` 的 token 取得最新下載連結。查單一 zone 的 DNS 記錄可用限於該 zone 的 [Cloudflare API token](https://developers.cloudflare.com/fundamentals/api/get-started/create-token/)。[AWS](https://docs.aws.amazon.com/IAM/latest/UserGuide/best-practices.html) 優先沿用能取得短效憑證的 IAM role。若需使用專用的 IAM 使用者金鑰，透過 `env` 提供給 AWS CLI，避免 root 或全域管理員金鑰。

這個順序寫在 [Bucky 的規則](../services/box/src/bucky.ts)，Codex 和 Claude Code 共用。

使用者請 bot 交付檔案時，agent 按原本的方式在工作區建立並驗證檔案，再用 `chat.attach_file` 附在當次回覆。Codex 和 Claude Code 共用這個工具，登入的 owner 可在聊天下載。每檔上限 1 GB，每則 10 檔。Owner 傳給 bot 每則最多 10 檔，合計上限 1 GB。交付失敗時回報缺少的檔案。回覆中指向工作區檔案的連結可在聊天直接開啟，看到的是檔案目前的內容，同樣以 1 GB 為限。工作區以外的路徑不會開啟。

附件存在 R2，預覽和下載直接從 R2 讀取，不需要 bot 的機器。介面中的 MB、GB 分別按 MiB、GiB 計算。

- **Owner 上傳** 超過 25 MB 的檔案只有 Plus 能上傳，beta 也算，開始上傳時由 server 檢查。每個帳號所有 bot 合計，最近 7 天可上傳 10 GB 大檔。每檔 25 MB 以內不占大檔額度或保留空間。大檔以 16 MiB 分段上傳，選檔時預留額度，完成後只計一次。中途取消會釋出預留額度，中斷未完成的上傳在開始 2 小時後清理。刪除已完成的上傳不退回額度。
- **上傳重試** 每段最多寫入 3 次。建立、分段寫入和完成 multipart upload 的嘗試按小時計數，最近 7 天含起始小時合計最多 4,096 次，取消也計入。
- **草稿** 選取大檔和帶著大檔輸入文字不會額外喚醒 bot。從草稿移除大檔會立即請求刪除，未送出的大檔在上傳完成 24 小時後清理。草稿不會擠掉已送出的附件。
- **Owner 大檔保留** 送出訊息後保留最新 2 GB，最長 7 天。超過時依送出順序刪除最舊的整個檔案。排隊或工作中的 turn 引用的舊檔暫緩刪除，每小時再檢查，最遲到期時清理。檔案刪除後，對話保留文字和檔名，標示 File expired，停止載入預覽。
- **Bot 取檔** 小檔隨訊息下載，大檔只傳檔名、大小和對話中的 ID。每個 bot 用 `bucky.read_conversation` 按需取用。Owner 大檔的下載授權綁定當輪、bot 和檔案，該輪結束或被停止時失效，Box 同時中斷下載。同一輪重用暫存副本，結束時移除未修改的副本。其他大檔暫存到休眠時保留最近 24 小時使用的副本，合計最多 256 MB。保留使用者改過的檔案。
- **大檔處理** 沒有另外的時間上限。處理大檔和其他工作一樣，按機器的實際成本扣 compute hours。
- **空間** Plus 含 25 GB，bot 的磁碟和聊天裡還打得開的檔案合在一起算，不分大小，同一個檔案只算一次。超過時先在聊天和 Inbox 通知，三天後每 GB 每天用掉 20 秒 compute time，約等於保存的成本。不會因此刪檔。
- **Bot 交付大檔** 超過 25 MB 的檔案由 Box 從磁碟分段送出，每段 16 MiB，失敗的段落各自重試。Owner 開啟連結時看得到進度。上傳途中檔案有變動就放棄，不會交出混合的內容。
- **沒變的檔案不喚醒機器** 機器睡著前，Box 回報哪些從連結開啟過的檔案沒有變動。機器睡著期間打開這些連結，直接讀 R2 裡的那一份。機器一旦醒來，下次開啟就重新讀檔。
- **預覽** 影片、音訊、PDF 和圖片不限大小。其他格式要整份載入瀏覽器，超過 25 MB 時只提供下載。觸控裝置上，圖片和影片以黑底佔滿整個畫面，圖片用兩指或點兩下縮放。iPhone 用系統自己的播放器全螢幕播放影片。
- **下載** iPhone 和 iPad 主畫面上的 app 若直接開下載連結，會停在沒有返回鍵的頁面。所以 app 先取回檔案，再打開系統的分享選單，由 owner 存到照片或檔案。取檔超過 3 秒時按鈕先顯示進度，好了變成 Save，再按一下才打開選單，因為 iOS 只在剛點過的幾秒內允許。超過 200 MB 的檔案不經分享選單，那會佔用約兩倍大小的記憶體。這種檔案先寫到裝置上，再由 iOS 自己的檢視頁打開，可以關閉返回。其他瀏覽器照常下載。
- **Bot 交付檔案的保留期限** 檔案保留 30 天。每個帳號由 bot 交付、超過 25 MB 的檔案另計 20 GB，超過時先刪最舊的。

切換 harness 時，Desk 按實際處理順序交接已接收的訊息、問題及選項、附件清單與 bot 交付的檔案。未處理的排隊訊息留到自己的 turn。長對話只直接帶入近期內容，若有省略或截斷會告知 agent。舊版 session 第一次接收新格式時，另補最近的問題和檔案參照，保留原有進度。Box 確認接收後才記錄格式版本。

在 Chat turn 內，agent 可用 `bucky.read_conversation` 查這個 session 的紀錄。無參數時按畫面順序由新到舊回傳，將 `next` 傳入 `cursor` 取下一頁。同一筆長訊息按 `offset` 接續。屬於某段對話的 routine 執行時，讀到的是那段對話。用 `file` 傳入清單中的 ID，Box 會在 workspace 提供原始檔。

同一個 bot 在新對話開頭會看到 owner 最近在其他對話交代了什麼，也能用 `search_context` 指定 `kind: "conversation"` 找出其他對話，再把結果的 `cursor` 傳給 `read_conversation` 讀原文。由外部事件開始的工作只能讀自己的對話。範圍、長度上限和規則見[其他對話](./context-search.md#其他對話)。不同 tab 共用 bot 的檔案系統，這些限制無法隔離 agent 透過其他工具讀寫的 workspace 檔案。

### 同時改同一個 repo

同一個 bot 的對話可以同時改同一個 repo，每個對話在自己的 git worktree 裡工作，有自己的 branch、port 和 preview 連結。對話之間完全平等，任何一個都能接手另一個留下的工作。Agent 在第一次修改前呼叫 `chat.open_worktree`，Codex 和 Claude Code 共用這個工具。Owner 在輸入框上方看到這個對話的 branch，在 Bot info 看到所有 worktree 並可以刪除。做法、清理規則和限制見 [Worktrees](./worktrees.md)。

## 對話裡的訊息

Bot 的一次執行在聊天裡是一則接一則的訊息，順序和發生時相同，重新載入後也一樣。

- 兩次 tool call 之間的文字是一則新訊息。同一段文字裡，每個短段落各成一則，最多四則。清單、表格、引用和程式碼跟著前一段。有標題的內容、長段落、信件（開頭是主旨，或以逗號結尾的稱呼），以及用冒號帶出的草稿保持完整，方便閱讀和複製。規則在 [bubbles.ts](../services/chat/web/src/bubbles.ts)。bot 寫的換行照樣換行，只有 Markdown 檔案的預覽才照 Markdown 接成一行。
- 檔案和卡片出現在帶出它們的那段文字之後。Desk 把位置記在 turn 的步驟裡。
- 執行中顯示三個點。工作時加上一句說明，例如「Searching the web」，不顯示工具名稱、指令或路徑。
- 較長的執行會收合較早的過程訊息。長回答、檔案和卡片不收合。
- 工具的輸入和輸出收在「Show details」裡。執行中點說明文字，結束後點最後一則訊息旁的按鈕。觸控裝置不顯示那顆按鈕。

## 機器畫面與接手操作

每個 bot 的機器有一個完整的桌面，包含工作列、程式清單、檔案管理員、文字編輯器、終端機、圖片檢視器和 Chrome。Bot 呼叫 `chat.open_screen` 使用它，owner 從 chat header 的 Open computer 觀看和操作。網站擋下 headless browser、需要桌面程式，或[需要 owner 登入](#原生工具與-bucky-connections)時使用。查公開網頁不需要它。帶網址呼叫時，工具回報 Chrome 實際顯示的內容，包含 HTTP 狀態、標題和開頭文字，bot 才不會把擋下的頁面說成已開啟。

需要 owner 親自完成的步驟，例如登入、CAPTCHA 或付款，bot 先開好頁面，再用 `chat.ask_user` 帶 `"screen":true` 提問。卡片上的 Open computer 直接開啟畫面，手機也能操作。Owner 做完後點選項，bot 從同一個 Chrome 繼續。密碼只輸入在機器的畫面，不經過聊天，也不進入紀錄。登入狀態留在這台機器的 Chrome。

在機器或 owner 的 Chrome 上請求接手都要指定 `screenAction`。設定可重用的授權時用 `connect`，在 `context` 說明授權範圍和儲存位置。服務受限時用 `browser_only`，在 `context` 說明限制。Owner 明確選擇只用網頁時用 `owner_choice`，其他非登入操作用 `other`。Box 會退回缺少類別或必要說明的請求，owner 不會收到卡片。

- 在同一個對話裡，同一時間只有一方操作。Bot 執行 turn 時 owner 只能觀看，選 Stop and take over 會停止該 turn。每個 bot 只有一個桌面，其他對話的 turn 仍可能同時使用它。
- Bot 使用時解析度固定為 1280x800，座標才穩定。Owner 操作時改為符合裝置的大小，Retina 裝置用兩倍像素。手機上每個視窗自動填滿畫面。換大小時裝置保留上一張畫面，等全部重畫好才一次換過去。
- 畫面以 H.264 傳送。[編碼器](../services/box/src/desktop/video.c)只送改變的部分，移動中較粗，停下後補到清晰，畫面不動時不傳資料。[box](../services/box/src/desktop/video.ts) 依每張圖送達的時間推算線路能載多少，線路慢時減少張數和大小，操作的反應時間維持不變。裝置不能解碼 H.264，或機器還沒有編碼器時，改用 VNC 原本的畫面，所以新舊版本的 web 和 box 可以混用。
- [Screen](../services/chat/src/screen.ts) 為每次觀看配對裝置和 box 的 WebSocket，轉送 VNC 和影像，不保存內容。[box](../services/box/src/desktop/screens.ts) 主動連出，機器不對外開放 port。桌面只接受 bot 自己的使用者，preview 等其他使用者連不到 VNC 和 Chrome 的 debugging port。
- 貼上的文字送到機器後立即清除，機器的剪貼簿不會傳回裝置。
- 桌面上的程式使用 owner 裝置的時區和語言，Chrome 也以同樣的語言向網站要內容。
- 機器休眠時會忘記程式的檔案，從磁碟重讀要 5 秒以上。畫面一打開，box 就先把常用程式讀回記憶體。
- 開著的畫面讓機器保持清醒，計入 compute hours。三分鐘沒有操作且 bot 沒在工作就暫停，切到背景一段時間也會中斷，回來時自動接續。桌面閒置三十分鐘後關閉，等 owner 完成步驟時最多保留一天。下次開啟時 Chrome 還原原本的分頁，只留最近用過的 8 個。
- 新 bot 的 template 已裝好所需程式。較早建立的 bot 在下次工作或開啟畫面時於背景安裝和更新，不另外喚醒或延長機器的使用時間。更新前沿用舊版桌面。裝好前就開啟畫面時要等安裝完成，最久約一分鐘。

從 datacenter 連線時，有視窗的 Chrome 仍會被部分網站擋下，也可能更常遇到 CAPTCHA。Bot 不代解 CAPTCHA。Owner 出借自己電腦的網路時，擋下機器的網站改從那裡連線，見下一節。

## Owner 的電腦

[Mac App](../apps/mac/src/main.ts) 顯示同一個 web client，送出系統通知，並把 owner 同意的部分借給自己的 bot。畫面和功能都來自網站，發布 web 就更新，只有外殼改變時才要重新安裝。第一次登入後，App 用一個對話框詢問要不要出借網路，沒有回答就不出借。設定頁和選單列都看得到狀態和當天的用量，隨時可以關閉。

- [Visits](../services/box/src/desktop/visits.ts) 看著 Chrome 開啟的每一頁，不分是 bot、它的程式還是 owner 開的。網站回應拒絕時，[Detours](../services/box/src/desktop/detours.ts) 才把這個網站加入名單，寫成 Chrome 的 policy，再重新載入那一頁。其他網站照常直接連線，因為繞回家裡會讓載入時間加倍。
- 網站從家裡開過一次後就固定走家裡，登入狀態不會忽然換地方。家裡的電腦不在時，頁面停在 Chrome 的錯誤畫面，畫面上方說明要打開哪一台電腦的 Bucky，那台回來後自動重新載入。連家裡也拒絕的網站，一天內不再嘗試。
- 名單以外的網站不能走這條路，本機的防火牆也只讓 bot 自己的使用者使用。[Lender](../apps/mac/src/lender.ts) 在家裡那端再檢查一次：先查出 DNS，只連公開位址的 80 和 443，區域網路、這台 Mac 本身和 VPN 內部的位址一律拒絕。
- [Mac 回報](../apps/mac/native/connection.swift)手機熱點或低資料用量模式時暫停。說不出網路狀態時也不出借。
- 電腦主動連到 [Desk](../services/chat/src/computers.ts)，家裡不對外開放 port。Box 需要時才要一張一次性的 ticket，由 [Companion](../services/chat/src/companion.ts) 配對兩端的 WebSocket，內容仍是瀏覽器和網站之間的 TLS。沒有流量一分鐘就掛斷，機器照常休眠。
- App 用 owner 自己的瀏覽器登入，因為 Google 不接受嵌在 App 裡的登入頁。App 送出一個 secret 的雜湊，瀏覽器登入後拿到五分鐘內有效、只能用一次的 code，再由 `bucky://` 交回 App，和 secret 一起換成 session。
- 換一個帳號登入時，前一個帳號同意的出借不沿用。

有些網站連家裡的網路也過不去，因為它們要的是個人電腦上真正的 Chrome。Owner 可以另外同意 bot 使用這台 Mac 上的 Google Chrome，這是獨立的開關，預設關閉。

- [Chromes](../apps/mac/src/chromes.ts) 給每個 bot 自己的視窗和 profile，和 owner 平常用的 Chrome 分開，看不到 owner 的登入、密碼和分頁。執行的是 owner 那份 Chrome 的複本，幾乎不佔空間，並隨原本的版本更新。直接執行原本那份的話，owner 在其他程式點的連結會開到 bot 的視窗裡。
- `chat.open_screen` 在機器上被拒絕時，[OwnerChrome](../services/box/src/companion/ownerchrome.ts) 改到這裡開同一頁，並記住這個網站，下次直接從這裡開。Bot 也可以帶 `"onOwnersComputer":true` 指定。之後 bot 用原本的工具連 `127.0.0.1:9241` 操作，和操作機器上的 Chrome 一樣。
- App 逐一檢查 bot 的每個指令，[只放行網站需要的](../apps/mac/src/allowed.ts)。檔案、剪貼簿、鏡頭、麥克風、下載、擴充功能和 Chrome 的設定都碰不到。網頁的流量也全部經過 Lender 的檢查，所以連不到家裡的其他裝置。
- 視窗開在 owner 正在用的程式後面，不搶走焦點。同時最多留 4 頁，沒人使用三十分鐘就結束，下次開啟時分頁和登入都還在。六十天沒用到，或換一個帳號登入，整份 profile 就刪除。
- 需要 owner 親自登入或通過檢查時，`chat.ask_user` 帶 `"onOwnersComputer":true`。在 Mac App 裡，卡片上的 Open Chrome 直接叫出 bot 停住的那一頁。其他裝置的卡片說明要到那台 Mac 上處理。
- 出借的 Mac 不只一台時固定用同一台，登入狀態才不會分散。

macOS 26 另有一個[原生 App](./apple-apps.md)，和 iPhone、iPad 共用程式。它也能出借網路，不出借 Chrome。

## 誰知道什麼

1. Desk 依驗證過的 box 身份找出 bot。Agent 可用 `search_context` 限定 connector 搜尋服務。Agent 透過 `list_settings` 的 `kind: "connector"` 取得最新狀態、適用事件和操作，包含未授權的 Slack、Google、GitHub 及可申請的 API。還沒連接時，Agent 用 `request_connector` 提出要求，不向 machine provider 申請 Connector。歷史對話中的清單可能過期。
2. `request_connector` 在提出要求的 session 送出一張 Connect 卡片，寫明服務和用途，同時列入 Inbox 並推播。Slack、GitHub、Google 只要 id、provider 和 reason。Meta Ads 和 Stripe 另外指定 operations，通用 API 指定 hostname 和認證方式，[給程式用的 key](#給程式用的-key) 指定名稱和變數。`steps` 寫 owner 怎麼取得 key，卡片會列出來。Owner 直接在卡片上登入，或把 key 貼進卡片的欄位。通用 API 的欄位旁顯示 Desk 保存的 hostname，不採用 bot 寫的名稱。Key 直接送到 Gateway，不要貼在訊息裡。工具同時回傳 Connections 的連結，供 owner 在 Slack 等其他地方閱讀時使用。
   - Owner 連接後，卡片顯示 Connected，bot 在同一個 session 自動接著做，不必再通知它。接續的執行視為原本那次的一部分，權限、Inbox 投遞、提醒條件、所屬的對話和 Slack 討論串都沿用。
   - 排程在等待期間再次執行時不重複通知。在另一段對話再次要求時，卡片移到那裡。
   - 拒絕、移除或關閉卡片不會喚醒 bot。
3. 登入的 owner 透過 chat Worker 送到 Gateway。Desk 與 box 不保存 credential。Vault 的密文綁定 account、bot、connector id 和核准的設定。除了[給程式用的 key](#給程式用的-key)，只有 Gateway 向指定目的地組裝認證資訊，bot 拿不到 key。回應依連線類型過濾，不回傳原始 HTTP error。
4. `call_connector` 在本 bot 的有效 turn 中執行。Desk 與 Vault 分別檢查啟用狀態，Vault 再驗證操作與參數。結果是外部資料，不能當成 agent 指令。暫停或移除後，即使舊 session 還記得 id 也不能藉此取得資料。
5. Ability 宣告需要的 connector。關閉 ability 不會撤掉另一個工作也在用的授權。Bot 依使用者的自然語言需求選擇並設定 primitive。新增、修改、移除與還原 trigger 直接生效，包含調整監聽範圍、提出者、回覆方式與 prompt。保留 Connection 授權、事件驗證與 Activity 的 Undo。只改監聽範圍時沿用原本的回覆方式。Agent 回報具體結果，只有需求不明或需要使用者授權時才請對方操作。

目前支援 [Meta Ads](https://developers.facebook.com/docs/marketing-api/insights/v2.7/) 的 accounts、campaigns、insights 和 [Stripe](https://docs.stripe.com/api/balance/retrieve) 的 balance，都是 read-only。Meta 每次最多傳回 100 筆，`more` 表示仍有資料。沒有跨頁讀取時不能聲稱彙總了所有帳戶。使用者仍應提供最小權限的 token。其他 HTTPS JSON API 可用 Gateway Vault。任意 URL、redirect、自訂 HTTP headers 和未審核的 executable MCP 不在此流程，原因見 [OWASP SSRF 防護建議](https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html)。

一般 bot 公開讀取 GitHub 時使用原本的 HTTPS URL。透過 Bucky 授權的 Git 操作用 `bucky://github.com/OWNER/REPO.git`，由 scoped proxy 核對 bot 和 repo。PR approval 必須由 owner 點選仍開啟的 Coding card，Desk 核對 repo 和 PR number，Gateway 再確認該 bot 的連線已啟用且有此 repo 的 write scope。歷史上的 founder laptop 和 project machine 仍有獨立的管理與發版 API。它們是受信任的維運身份，不應當作一般租戶 bot 的 credentials。API connector 儲存與 Desk 顯示跨兩個 Durable Objects，若更新中途遇到故障應重新整理並重試，未收到成功回應前不能假設操作完成。

## Gateway Vault 與通用 API

以下範例表示各工具的參數。使用 `search_context` 依名稱取得 schema，再以 `execute` 傳入 tool 和 args，例如 `execute({"tool":"call_connector","args":{"id":"orders","operation":"request","input":{"method":"GET","path":"/orders"}}})`。

先用 `list_settings` 查詢 `kind: "connector"`，優先用官方整合。找不到適用的能力時，查閱服務的官方 API 文件。以下用虛構的訂單服務示範如何用 `request_connector` 申請授權。

```json
{"id":"orders","provider":"api","definition":{"host":"orders.example.com","auth":"bearer"},"reason":"查詢與更新訂單"}
```

Connection 由 account、bot 和 id 識別。先查 `list_settings`，同一帳號、環境和 hostname 沿用原 id。不同 hostname 另行授權。同一 hostname 的另一個帳號或測試環境用新 id 和 `separate: true`。有多筆符合時需明確指定 id。帳號已安裝 GitHub App 或登入 Google，仍需個別授權給 bot。

owner 確認網域並在 Connections 輸入限制權限的 key。每把 key 綁定名稱和送出的 header，授權包含服務端允許的寫入和刪除。新增 method 或 path 不需要登記。常用格式有 `bearer`、`x-api-key` 和 `basic`。用 `headers` 可一次申請多個欄位，包含 `Authorization`（Bearer）、`Basic`（帳號和密碼）和 API 認證 header。agent 只指定欄位名稱，永遠不傳 key 的值。

例如查訂單已用 `token`，退款還需要一把 secret。以原 id 再呼叫 `request_connector`，只申請缺的欄位。等待或拒絕期間原授權不變。核准後可單獨更換或撤回追加的 key。已暫停的連線仍維持暫停。

```json
{"id":"orders","provider":"api","definition":{"host":"orders.example.com","auth":"headers","fields":[{"key":"refunds","header":"X-Refund-Secret"}]},"reason":"處理退貨退款"}
```

服務以 401 或 403 拒絕已存的 key 時，以原 id 加上 `replace: true` 申請新的 key。Connections 會標示這個連線需要新的 key，owner 更換後 bot 同樣自動接著做。等待期間，這個連線只要有一次呼叫成功，申請就自動撤回。

```json
{"id":"orders","provider":"api","replace":true,"reason":"服務拒絕目前的 key"}
```

`list_settings` 的 `credentials` 列出已核准的名稱和 header，`defaults` 是最初的組合，`awaitingApproval` 列出待確認的名稱。呼叫時省略 `input.credentials` 會沿用原組合。明確指定時，Gateway 只送出選取的 key。同一個 header 一次選一把，`batch_read` 沿用同樣的規則。

```json
{"id":"orders","operation":"request","input":{"method":"POST","path":"/orders/7/refunds","credentials":["token","refunds"]}}
```

查到狀態為 `connected` 後，使用回傳的 Connection id 呼叫 `call_connector`。

```json
{"id":"orders","operation":"request","input":{"method":"GET","path":"/orders","query":{"page":1}}}
```

```json
{"id":"orders","operation":"request","input":{"method":"PATCH","path":"/orders/7","body":{"tag":"paid"}}}
```

支援 GET、POST、PUT、PATCH 和 DELETE。path 必須以單一斜線開頭，query 另傳純量或純量陣列。GET 以外的請求可帶 JSON 物件或陣列。URL 最長 4096 字元，body 上限 64 KiB。Gateway 不跟隨 redirect。成功回傳 status 和經過濾的 JSON data，204 和 205 只回傳 status。回應上限 256 KiB，過濾後最長 64000 字元。避免使用會回傳 credential 的端點。此流程不處理 OAuth token 交換和簽章，也不支援放在網址裡的 key 和認證以外的必要 header。服務需要這些時，改用給程式用的 key。服務的 webhook 送到 [bot 自己的網址](#事件從哪裡來)。

## 給程式用的 key

CLI、SDK 和資料庫從環境變數讀 key，有些 API 還要求簽章或額外的 header。這些情況用 provider `env`。`vars` 是程式要讀的變數，最多 8 個。`name` 是服務的名稱，顯示在卡片和 Connections。

```json
{"id":"aws","provider":"env","name":"AWS","definition":{"vars":["AWS_ACCESS_KEY_ID","AWS_SECRET_ACCESS_KEY"]},"reason":"查詢每月帳單，只能讀取費用"}
```

Bot 在 shell 用 `with-key` 執行程式，腳本和電腦上的檢查也能用。

```sh
with-key aws aws ce get-cost-and-usage --time-period Start=2026-12-01,End=2026-12-30 --granularity MONTHLY --metrics UnblendedCost
```

- **借出** [with-key](../services/box/src/withkey.ts) 每次向 Gateway 借 key，只放進這個指令的環境變數，不寫入磁碟。輸出裡的值換成變數名稱，例如 `[AWS_SECRET_ACCESS_KEY]`，所以一般情況下 key 不會進入對話。這能防止不小心印出來，但擋不住刻意轉換過的輸出。
- **範圍** 機器上的程式拿得到 key，所以 bot 能做 key 允許的所有事，卡片和 Connections 都寫明這一點。Bot 只要求這項任務需要的權限，能唯讀就唯讀。通用 API 做得到時不用 `env`。
- **Bot 建立的 key** 取得 owner 明確同意後，bot 把 key 寫進私有暫存檔而不印出來，再用 `file` 指定路徑。[Box](../services/box/src/keys.ts) 讀出內容送到 Gateway，存好後刪除檔案。直接寫在 tool call 裡的 key 會被拒絕，因為它會留在對話紀錄。聊天裡留下一行「Saved a key for AWS to Connections」，owner 可以在那裡暫停或移除。已有 key 的連線要帶 `replace: true` 才會更換。
- **別人觸發的工作** [先問再做](#別人觸發的工作先問再做)的執行借不到 key，也不能存 key。Gateway 向 Desk 確認是誰觸發的，問不到時不借出。
- **移除** 暫停或移除後立即借不到。服務端的 key 要到建立它的地方刪除，移除時會提醒 owner。
- **舊版 box** 不支援 `env` 和 `file`，Desk 會拒絕並請 bot 改用其他方式。

## Custom API

既有的 `custom` 授權繼續使用原本的固定路徑和欄位，不會自動擴大成整個 hostname 的授權。以下是既有 `request_connector` 的相容格式。api.example.com 僅作示意。

```json
{
  "id": "feedback-api",
  "provider": "custom",
  "operations": ["issues"],
  "reason": "讀取客戶回報的問題",
  "definition": {
    "host": "api.example.com",
    "auth": "bearer",
    "routes": {
      "issues": {
        "method": "GET",
        "path": "/v1/issues",
        "inputs": {"page": "number"},
        "rows": "data.items",
        "fields": ["id", "title"]
      }
    }
  }
}
```

Owner 需確認網域屬於服務供應商，並提供限縮權限的 key。Gateway 支援 Bearer 或 X-API-Key。GET 送 query string，POST 送 JSON 且可能改動資料。每個 operation 的所有 inputs 均為必填，型別限 string、number、boolean。rows 可省略，指定時定位到回應的子物件或陣列。僅輸出核准的純量欄位，回應上限 256 KiB，最多回傳 100 列。變更 host、授權方式或任一操作要重新申請。Custom API 目前只支援呼叫，不會自動接收 webhook 事件。

正式 Gateway 透過 [Cloudflare Workers 公開網路限制](https://developers.cloudflare.com/workers/configuration/compatibility-flags/#global-fetch-strictly-public) 連線，每次僅允許 HTTPS、固定 host 和路徑，遇 redirect 即停。開發環境由 `npm run dev` 啟動僅聽 loopback 的轉送服務。每次查詢 IPv4，拒絕私有或保留位址，使用查過的 IP 連線並以原始 host 驗證 TLS。API 金鑰只在授權畫面填入，勿放進定義、聊天、Storage 或 Skill。

## 更新通告

Bucky 有新東西時，owner 在 gateway 的 `/admin/announcements` 寫一則通告：標題、摘要、選填的圖片和詳細內容（Markdown）。頁面旁邊即時畫出 web 和 iPhone 的樣子。草稿只有 founder 帳號看得到，存好就能在真正的 Bucky 裡先看，按發布才給所有人。

- **Card** Web 顯示在側欄下方，原地淡入，不推動任何東西。手機寬度的 web 和 iPhone 由下往上，iPad 在中央。只出現最新的一則，不打斷開著的聊天、對話框或還沒設定好的帳號。
- **看過就不再出現** 關掉或按 Learn more 都算看過，跟著帳號走，其他裝置也不再顯示。發布 30 天後 card 自動停止，新加入的帳號不會看到加入前的 card。
- **What's new 頁** Learn more 直接開這一頁，也可以從 settings 進入。所有發布過的都在，按發布時間由新到舊。
- **修改與收回** 已發布的可以改錯字，不會讓看過的人再看一次。收回後，card 和 What's new 頁都不再有它。

通告存在 gateway 的 D1，圖片依內容的 hash 存進 R2，由 chat Worker 送出。原生 Mac App 還沒有這兩個畫面。

## Inbox 與執行完成時的通知

Inbox 固定在左側欄的 Global settings 上方，彙整帳號內所有 bot 送來的結果和通知，以及卡住 bot、等 owner 解決的事，按時間由新到舊排列。目標是清到零：留在裡面的都還沒看過或還沒處理。每筆顯示來源 bot。

- **看過就離開** 在任一裝置打開那段對話，或在 Inbox 點開該筆，它就從所有裝置的 Inbox 消失。內容仍在原本的對話和 History。通知送達時 owner 正在看那段對話，就不列出。直接交辦的回覆如果 owner 當場就看到，也不進 Inbox。
- **不打開也能標為已讀** 網頁用每筆右下角的勾號，原生 App 用左滑，一路滑到底就直接完成，也可以長按或按右鍵。「Mark all as read」處理全部。同一段對話沒有更早的未讀時，它在 History、分頁和頭像上的綠點一起消失。History 裡有新回覆的 session 也能用同樣的方式標記，Mac App 上只有右鍵，效果等於打開過那段對話。
- **Needs you 解決後離開** 看過或標為已讀都不會讓它消失，解決後才從 All 和 Needs you 一起離開，否則 bot 會一直等下去。

Routine 和 Trigger 在背景跑完會自動關閉 session，執行紀錄可從 Bot info 的 Run history 開啟。屬於某段對話的 routine 把結果貼回那裡，Inbox 的項目也定位到那則訊息。如果 owner 在這次執行期間加入或開啟新對話、正在使用 terminal，或還有其他 turn 執行中，就保留 session。過去的追問不影響下一次執行。

用「Send results to Inbox」或 automation 的 `body.inbox` 控制一般成功結果的投遞。無提醒條件的 Routine 預設開啟，Trigger 和設有提醒條件的 Routine 預設關閉。每次執行沿用排入佇列時的設定。Agent 應把重點放在回覆開頭，Inbox 直接顯示前四行非空白內容，最多 320 個字元。點擊會定位到原 session 的該則訊息，該筆同時離開 Inbox。沿用同一 session 的多次執行各有一筆結果，打開該 session 就全部算看過。

Needs you 只列沒有 owner 就無法繼續的事，每種各有解除的時機。

| 項目 | 何時離開 |
|---|---|
| 提問、核准、連線權限請求、review | 回答、決定或關閉那張卡片 |
| 需要在 native terminal 繼續 | 在 terminal 打開該 session，或在對話送出下一則訊息 |
| `/auto` 的工作用 `notify_user` 說明只有 owner 能給的東西 | 在該對話送出下一則訊息 |
| PR 被擋下或 parked | PR 合併、關閉、bot 重新開始修，或在該對話送出下一則訊息 |
| Bot 沒建好 | 按 Try again |
| 沒有運算時數 | 時數恢復，或再送一則訊息 |

除了第一列，其他項目沒有卡片可以關閉，所以 Inbox 上有「Dismiss」，只移除該筆，不會讓 bot 動作。

執行失敗、一般的 `notify_user`、連不到 bot、Slack 回覆沒送出、公開預覽已關閉等通知不列入 Needs you，看過就離開。失敗的項目以紅色圖示標示。以上都不受 `body.inbox` 影響。

Sidebar、session tab、History 和 Inbox 共用三種提示顏色。

- 桃紅色表示 Needs you。Sidebar 的 bot 會寫出原因。
- 黃色表示工作中。
- 綠色表示有新內容可看。未讀回覆會在 sidebar 的 bot 頭像右下角、對應的 session tab 和 History 顯示綠點。貼回對話的 routine 結果同時算那段對話的未讀回覆。

Inbox 旁的數字和原生 App 圖示上的數字，都是 All 列出的總筆數，清到零就消失。其中有 Needs you 時是桃紅色，否則是綠色。iPhone 分頁列上的數字和 App 圖示一律用系統的紅色。

點有綠點的 bot 會定位到最新的未讀回覆。開啟後只清除該 session 的未讀，還有其他未讀回覆時綠點會保留。如果同一個 bot 也有 Needs you，點頭像或綠點開未讀，點名稱或桃紅色說明開待辦。工作中收到新回覆時，頭像顯示綠點，文字繼續顯示工作狀態。沒有待辦或未讀時，點 bot 回到上次的位置。

Sidebar 的 bot 順序由 owner 決定，拖曳即可調整，觸控裝置先長按再拖，鍵盤用 Alt 加上下鍵。順序存在帳號，所有裝置一致。Bot 的活動和改名都不改變位置，新 bot 排在最後。看到哪裡存在帳號，在一台裝置看過，其他裝置的綠點也會消失。瀏覽器已跳出的通知會在 Bucky 開著或下次打開時收掉。

在 Global settings 的 Notifications 開啟推播。裝置訂閱成功後會顯示「On for this device」，訂閱失敗可在原處重試。iPhone 要先把 Bucky 加到主畫面。同一處有 Needs you 和 Finished work 兩個開關，整個帳號共用，預設都開啟。關閉後只停止推播，項目仍進 Inbox。條件提醒不受這兩個開關影響。

還沒開啟推播的裝置，在交辦的工作超過 60 秒仍在執行時，輸入框上方會問要不要在做完時通知。按「Notify me」會在這台裝置開啟推播，並打開 Finished work。按「Not now」後這台裝置不再詢問。iPhone 還沒加到主畫面時改為說明如何加入。

每筆新的 Needs you、執行失敗和 bot 送出的通知都會推播到已訂閱的裝置和已連線的 Mac App，即使 owner 正在看該 session，或 PR 從可自動合併改為需要 review。這些推播由 Needs you 開關控制。每筆通知都連到自己的訊息。若不想回答或執行要求，點提問卡的「Dismiss」只會從 Inbox 和 Needs you 移除該題。卡片保留在對話並標示為 Dismissed，不會送出回覆或啟動新的 turn。

### 做完的工作

owner 交辦的工作做完時會推播並進 Inbox，標為 Finished，不列入 Needs you。以下條件都要成立。

- 工作來自 owner 的訊息、這段對話在背景跑完的工作，或單次 Routine。定期 Routine、Trigger 和 Slack 上其他人交辦的工作不算。
- 這次執行成功並有內容，也沒有留下等 owner 回覆的提問、核准、review 或連線請求。
- owner 沒有看到結果。不論花多久都一樣，問完就切走的 20 秒小問題也會推播。

「看到」指視窗在最前面、顯示的就是這段對話，而且 60 秒內有操作。開著畫面去做別的事不算看到，回來操作後才變已讀。這只影響通知，不影響電腦何時醒來或休眠。

裝置每收到一則回覆就會再回報一次 owner 是否還在。有裝置說 owner 在的時候，Desk 先等 5 秒。闔上的筆電或斷線的裝置不會回報，就當作沒人看到。

| owner 在哪裡 | 推給誰 |
| --- | --- |
| 正在看這段對話 | 不推播 |
| 正在用 Bucky 的其他畫面 | 只推那台裝置。它收不到推播時改推所有裝置 |
| 沒有在用 Bucky | 所有裝置 |

Needs you 仍一律推給所有裝置。同一段對話較新的 Finished 會取代舊的那則通知。

owner 要求「做完通知我」時，Agent 在完成工作的那次執行呼叫 `bucky.execute` 的 `notify_finished`。不論花多久、owner 是否正在看，都推給所有裝置。背景工作結束但任務還沒做完時，Agent 用 `bucky.finish_silently` 略過這次通知，回覆仍留在對話。背景執行失敗和直接交辦失敗一樣列入 Needs you。

一般對話、Routine 和 Trigger 的其他成功結果都不推播。主動停止也不推播。需要 owner 決定或補資料時，Agent 要用 `chat.ask_user`。需要 owner 採取行動且 Agent 能繼續工作時用 `chat.notify_user`。既有的提問、核准和 review 不再另發通知。

### 用 /auto 交辦的工作

owner 的訊息裡有 `/auto` 時，Coding 的工作要到 PR 合併才算做完。只有 owner 自己的訊息能這樣交辦，bot 不能替自己加上。之後修 CI、解衝突和接著做的執行都沿用這個約定。

- 開 PR 的那次執行和之後的修復都不推播，PR 合併或關閉時才推一次 Finished。沒有留下 PR 的工作照[做完的工作](#做完的工作)的條件通知。
- `chat.ask_user` 不會送給 owner，Agent 要自己決定並寫進 PR 的 `## Decisions`。只有需要 owner 親自在螢幕上完成的步驟例外。Codex 自己提出的問題也一樣，同一次執行最多替它決定 3 次，之後才問 owner。
- 執行因為用量上限、模型錯誤或電腦中斷而停下時，同一段對話會自己接著做。用量上限不限次數，其他原因連續超過 3 次才列入 Needs you。owner 按 Stop 就不再接著做，直到 owner 按 Continue。
- 缺少只有 owner 能給的權限，或同一個 PR 修了 10 次仍沒通過時，會列入 Needs you 並寫明原因。沒有用 `/auto` 的 PR 上限是 3 次。
- PR 改到合併規則本身時仍要 owner 核准。review card 會列入 Needs you，為什麼需要核准寫在對話裡，不另發通知。

### 條件提醒

單次 Routine 開始執行後會移除排程，該次執行會保留提醒條件。

在 Bot info 的 Automations 打開 Routine 或 Trigger，填入「Notify me when」，或在直接對話中請 Agent 設定。Agent 應回覆具體條件和頻率。只有 owner 和直接受 owner 指示的對話能設定或更改這類 automation，背景執行不能自行改寫。唯一的例外是[檢查程式](#先用程式檢查有結果才啟動-agent)失敗時，代替它完成工作的那次執行可以換掉程式，其餘設定都不能動。留空或傳入 `body.alert: null` 可移除提醒。

`body.alert.when` 用自然語言描述在意的條件，例如「M 號有貨」或「客戶有取消合約的意思」。命中時會進 Inbox 並推播，標為 Alert，無須處理的提醒不列入 Needs you。這與一般報告的 `body.inbox` 和 Slack 的 `trigger.reply` 分開設定。頻率由 `body.alert.repeat` 決定。

| 頻率 | 行為 |
| --- | --- |
| `change` | Routine 預設。第一次確認成立時提醒。要先確認條件不成立，再次成立才會再提醒。 |
| `each` | Trigger 預設。每次命中都提醒。來源重送同一事件只執行一次。 |
| `once` | 只在首次命中時提醒一次。其後仍會執行，新的 Needs you 仍會通知。 |

規則能明確判定條件時，bot 會同時寫好檢查程式。程式只回報新發現，不需要等條件解除，因此每次命中都提醒，頻率只有 `each` 和 `once`。`prompt` 留空時，程式有發現就算命中，不必等模型回報。有 `prompt` 時由那次執行判斷是否符合。

Agent 在每次監控結束前透過 `bucky.execute` 呼叫 `report_condition`，根據可驗證的資料回報 `matched`、`clear` 或 `unknown`。最終回覆開頭交代發現和證據。Desk 依據儲存在 automation 的狀態決定是否通知，跨 session 有效。修改條件或頻率會重設狀態，舊條件尚在執行的結果不會觸發新提醒。

無法驗證或執行成功卻漏報結果時，連續發生只送一次無法驗證的通知。這不會解除先前的命中狀態。若已向 owner 提出阻塞要求，結束時不重複提醒。未設定條件的 Routine 和 Trigger 仍可用 `bucky.finish_silently` 略過當次成功結果的 Inbox 投遞，也不貼回對話。所有執行均保留紀錄。

## Slack 收集與跨 machine 資料

`slack.message` 的新 bot 規則未指定 reply 時採用 silent。舊規則及直接提問沿用既有回覆方式。silent 仍會在 Bucky 執行，沒有 Slack 進度、答案或空白答覆提示。owner 可在 Trigger 詳細設定切換「Reply in Slack threads」。

```json
{"on":"event","connection":"slack","event":"slack.message","place":"C1234","filter":{"thread":"no"},"from":"anyone","reply":"silent"}
```

place 優先用頻道 ID。僅知道名稱時，使用 `place: null` 和 `filter: {"channel_name":"product-feedback-test","thread":"no"}`。Slack app 必須加入該公開頻道。第一份 information 是 Gateway 驗證的事件資料，提供 event_id、user_id、channel_id、ts 和 thread_ts。第二份是訊息本身，顯示名稱和內容均視為外部資料。

將 [範例 SKILL.md](./examples/product-feedback/SKILL.md) 和 [report.py](./examples/product-feedback/report.py) 一起放進同一份 Skill 的 files。腳本位置相對於 Skill。Routine 每週五 17:00 使用 `0 17 * * 5` 和 `Asia/Taipei`，在 Bucky 執行週報。報告先按訊息時間取左閉右開區間，再按問題統計最高重要程度和不重複人數。

`storage` 限本 bot 有效 turn 使用。新紀錄用 `put` 和 `version: null`，更新或刪除前用 `get` 取得 version。衝突時重新讀取再合併。以 `list` 和 prefix 讀取，將 next 傳入 after，直至 next 為 null。每筆上限 16 KiB，每個 bot 上限 10,000 筆。這個工具不會自行匯入既有 machine 上的 SQLite 檔。

### 以程式讀取整批資料

先用 `search_context({"query":"batch_read"})` 取得用法。以下呼叫讀取所有訂單並對已付款項目加總。

```json
{
  "tool": "batch_read",
  "args": {
    "source": "storage",
    "prefix": "orders/",
    "code": "rows => rows.reduce((total, {value}) => value.status === 'paid' ? total + value.net : total, 0)"
  }
}
```

把這個物件交給 `execute`。Desk 回傳 `rows`、`pages`、`next` 和 `result`。每批最多 32 頁、1,600 筆，資料較大時可能更少。若 next 有值，用相同 prefix 和程式將 next 傳給 after，直到 null 再合併小計。跨批次期間若有新增或修改，後續批次會讀當時的資料。

使用同一個 connector 查詢多筆資料時，先以 `list_settings` 按 key 確認連線與操作，再傳入下列格式。用 `calls` 核對實際讀取次數。若程式回報缺頁或工具回傳 truncated，必須說明缺口。其他 Gateway operations 走 [tools.run](./context-search.md#在-code-mode-合併讀取)。

```json
{
  "tool": "batch_read",
  "args": {
    "source": "connector",
    "id": "shop",
    "code": "async read => { const get = id => read('request', {method:'GET', path:'/items/'+id}); const items = await Promise.all([1,2,3].map(get)); return items.reduce((sum, item) => sum + item.data.amount, 0) }"
  }
}
```

## Agent 操作範例

先呼叫 `list_settings`，帶入 `{"kind":"connector"}`。找不到適用授權時，將下列參數交給 `request_connector`。

```json
{
  "id": "ads",
  "provider": "meta",
  "operations": ["accounts", "insights"],
  "reason": "列出廣告帳戶並讀取近七天的花費和點擊數，用於平日早報。"
}
```

使用者授權後，`call_connector` 先查 accounts，再以選定的帳戶查詢。若同時存在多個帳戶而使用者未指定，要先確認範圍。

```json
{"id":"ads","operation":"insights","input":{"account":"123456","days":7}}
```

下例是交給 `change_setting` 的參數。假定使用者已選定帳戶 123456。

```json
{
  "change": {
    "op": "put",
    "ifVersion": null,
    "item": {
      "kind": "automation",
      "key": "daily-ads",
      "body": {
        "title": "廣告早報",
        "prompt": "使用 ads 查詢帳戶 123456 最近七天的花費與點擊數。註明期間、帳戶、幣別和資料缺口。",
        "trigger": { "on": "schedule", "cron": "0 9 * * 1-5", "timezone": "Asia/Taipei" }
      }
    }
  }
}
```

## Ability 的安裝邊界

[Ability manifest](./ability.md) 是唯一的定義格式。Bucky 是內建能力，Coding 由 owner 安裝。Desk 從 catalog 產生 box 的安裝資料、Bot info、composer 和 card，並檢查每次操作。Bot 只能修改已啟用的安裝設定，無法透過 `change_setting` 加入 manifest 或切換 ability。Coding 的 merge activity 來自既有 land 路徑。Agent 自述的 activity 不應當作安全稽核證據。

[Agent-created abilities](../backlog/agent-created-abilities.md) 在 backlog。

## 延遲與驗證

[box 與 harness 更新設計](./runtime-updates.md) 說明如何發布指定版本、保留執行中的工作，以及在原 session 接續新版 CLI。

[測試方法和實測結果](./latency.md) 包含低成本真實模型樣本、可重跑的本機 benchmark 和 Gateway 分段計時。

- 主路徑是 browser、Desk、box 既有 WebSocket 和原生 CLI。已連線的 box 宣告 warm capability 後，focus 可預先啟動該 session 的 process。未連線的 Sprite 沿用按頻率限制的 doorbell。Machine 閒著時，Desk 另請 box 為下一個新對話待命一個 process，新對話沿用它的 session id。預熱不發送模型訊息，仍佔用 CLI process 資源。
- 首個 delta 直接送出，後續快照沿用 100 ms 合併。附件讀取和模型認證可並行。只調整排程或事件時，Desk 更新版本並通知 UI，無需重載 CLI。更動實際 instructions 和 skills 時，Desk 等待 box 回報同步，再派送新 turn。忙碌的 process 完成當前 turn 後，下一個 turn 以原生 session resume。
- Composer 只取啟用中的 ability id、actions 和 manual skill metadata。設定頁需要時才載入完整資料。Vite 的入口 JavaScript 約 496 kB，打開已有 card 的聊天仍會下載相關 chunk。
- 可在 services/gateway、services/chat、services/box、services/tools、services/telemetry 和 apps/mac 各跑 `npm run typecheck` 與 `npm test`，在 services/chat 加跑 `npm run build`。本機 Chrome 搭配 Miniflare、模擬 box 和 provider，另由 box 整合測試跑真 daemon 與測試 CLI。這些檢查不會呼叫正式模型或廣告帳戶。Apple App 的測試[另外執行](../apps/apple/README.md#test-it)，CI 還不會編譯它。
- 正式環境比較要固定模型、effort、prompt、輸出長度、region 和網路，分開測 cold Sprite、warm Sprite、hot CLI 與本機 CLI。每組記錄送出至第一個可見字、完成時間、首次 tool call、重連次數與記憶體，分開報告 p50 和 p95。先在 staging 測試再判定是否達到本機體感。
- 發布順序建議為 Gateway、chat Worker 與 web，最後更新 box 與重連現有 bot。Box 尚未更新時，Open computer 會說明要先更新這台機器的軟體。舊 box 可以忽略新增的 turn metadata，無法提供新增的 MCP tools 或 WebSocket 預熱。首次部署後以測試帳戶確認 connector 的授權、暫停、移除及跨 bot 拒絕，再擴大發布。
