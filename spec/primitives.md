# Bucky 的 primitives 與執行架構

使用者描述希望完成的事。Bot 先查已有的權限與設定，能直接做就執行。需要重複使用的方法才建立 skill，需要自動啟動才建立 automation。需要預先設計的 chat 操作入口時，owner 可以安裝 catalog 裡的 ability。每項設定都屬於一個 bot，只有使用者刻意設為 Shared 的 Role 和 skills 跨 bot 共用。

例如「每週一到週五早上九點，把 Meta Ads 過去七天花費和點擊數整理給我」需要一次授權、一條 routine。若使用者還想在對話裡隨時看報告，bot 可以把報告格式做成 skill，讓手動查詢和 routine 共用，兩者的開關獨立。報告要列出資料期間、帳戶和幣別，遇到授權不足或資料不完整就說明缺口。

## 公開產品怎麼處理

| 參考 | 公開行為 | Bucky 的決定 |
| --- | --- | --- |
| [Claude 的 tool access](https://support.claude.com/en/articles/13730515-manage-claude-s-tool-access) | 可在對話調整 Auto、Always available、On demand，按需求查找能減少啟動時載入的工具 | 每個 turn 附一份短清單，需要時再查操作和輸入格式 |
| [Manus Connectors](https://manus.im/features/connectors) | 提供內建 app、Custom MCP 和 Custom API，使用者可以配置 API key 和用途 | Bot 提出用途與最少操作，使用者在獨立介面授權。第一版只允許 Gateway 已實作的 provider |
| [ChatGPT apps](https://help.openai.com/en/articles/11487775-connected-apps-in-chatgpt) | 可按情境使用已連接的 app 或由使用者指定，操作確認和中斷連線有不同語意 | 暫停保留 credential，移除刪除該 bot 的 API credential。高權限操作有獨立檢查 |
| [MCP tools](https://modelcontextprotocol.io/specification/2025-11-25/server/tools) | 分開列舉與呼叫工具，支援清單變更通知 | 以固定的 Bucky MCP tools 查詢和呼叫。真正執行時再確認權限，無需每次改動就重新建 MCP 連線 |
| [Codex skills](https://developers.openai.com/codex/skills) | 能偵測 skill 變動，部分變更仍需重新啟動 | 由 box 管理原生 process 更新，使用者保留原來的聊天和 history |

以上依據公開行為。各服務內部存放 credential 的方式、已開始的任務如何撤銷，以及所有 client 的 hot reload 時點，無法從這些文件確認。

## 同一個 session 的開關

| 項目 | 由誰建立 | 在哪裡管理 | 關閉後的行為 |
| --- | --- | --- | --- |
| Connector | Bot 建立 API 申請，owner 完成授權。Slack、GitHub、Google 沿用原連線流程 | Bot info / Connections | Gateway 攔下後續連線操作，Desk 停止新事件派送。恢復後下一次查詢或呼叫就可使用 |
| Skill | Bot 或 owner | Bot info / Skills，帳戶共用項目在 Shared settings | 從 box 管理的 skills 移除。下一個 turn 讀到新設定，原 session 可繼續 |
| Memory | Bot 用 `list_settings` 查詢，再以 `change_setting` 儲存長期偏好或決策 | Bot info / Memory，owner 可編輯或刪除 | 刪除後，下一個 turn 的 instructions 不再包含這筆記憶。歷史對話保留，Activity 可 Undo |
| Routine | Bot 或 owner | Bot info / Automations / Routines | Desk 清除下次排程。恢復後依時區計算下一次，不追補停用期間的工作 |
| Trigger | Bot 描述 event、channel、sender、filter、prompt | Bot info / Automations / Triggers | Desk 不再為新事件執行該 prompt。Slack 的直接提問是獨立功能，要一起停止就關閉 Slack connector |
| Ability | 產品預先定義，owner 安裝、開關及移除 | Bot info / Skills / Abilities | 移除 composer 操作，擋下新 card、activity 和 setup，更新 box 的 instructions 和 skills。保留設定與歷史 |

開關的界線是下一次授權檢查、下一個排程或事件，或下一個讀入設定的 turn。停用無法收回已送出的請求，也不會抹除模型已讀過的文字、聊天紀錄、原生 CLI 既有的 context 或機器上由第三方 setup 安裝的軟體。正在運行的 turn 可用 Stop 中止。持有原生 terminal 的使用者可能要退出並重新進入 terminal 才會載入新的 CLI 設定。

每個 bot 只有一個 Role，包含工作內容、語氣和行為規則。Box 依序將 bot 的 Role、帳戶的 Shared Role、啟用中的 ability instructions、這個 bot 的記憶和 Bucky 的規則寫入 bot home 的 AGENTS.md。Claude Code 和 Codex adapter 載入同一份 AGENTS.md、memory 與 skills。每個帳戶都有自己的 Shared scope，部署者電腦上的私人規則不會被分發給其他帳戶。同名 bot skill 優先，暫停該 skill 會遮蔽同名 Shared skill。另行安裝的 library 檔案由原 library 管理。

## 誰知道什麼

1. Desk 依驗證過的 box 身份找出 bot。每個 turn 只經由既有 WebSocket 附上已啟用的 connector id 和 provider，不查外部 API。Agent 透過 `list_settings` 的 `kind: "connector"` 取得最新狀態、適用事件和操作。歷史對話中的清單可能過期。
2. `request_connector` 只接受 id、provider、operations、reason。Bot 建立 pending 設定，chat 告知使用者去 Connections。使用者檢查用途、固定 host 和操作，再輸入 credential。不要把 token 貼在聊天裡。
3. 登入的 owner 透過 chat Worker 送到 Gateway。Desk 與 box 不保存 credential。Vault 的密文綁定 account、bot、connector id 和操作集合。只有 Gateway 向固定 provider 組裝認證資訊。回傳白名單欄位，不回傳原始 HTTP error 或 pagination URL。
4. `call_connector` 在本 bot 的有效 turn 中執行。Desk 與 Vault 分別檢查啟用狀態，Vault 再驗證操作與參數。結果是外部資料，不能當成 agent 指令。暫停或移除後，即使舊 session 還記得 id 也不能藉此取得資料。
5. Ability 宣告需要的 connector。關閉 ability 不會撤掉另一個工作也在用的授權。新增或擴大讓第三人啟動的 trigger、改寫這種 trigger 的 prompt，需要 owner 按 Allow。

目前支援 [Meta Ads](https://developers.facebook.com/docs/marketing-api/insights/v2.7/) 的 accounts、campaigns、insights 和 [Stripe](https://docs.stripe.com/api/balance/retrieve) 的 balance，都是 read-only。Meta 每次最多傳回 100 筆，`more` 表示仍有資料。沒有跨頁讀取時不能聲稱彙總了所有帳戶。使用者仍應提供最小權限的 token。新增 provider 要在 Gateway 定義目的地、參數、認證方式及輸出欄位。任意 URL、redirect、自訂 HTTP headers 和未審核的 executable MCP 不在此流程，原因見 [OWASP SSRF 防護建議](https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html)。

一般 bot 的 GitHub 存取走 scoped proxy。PR approval 必須由 owner 點選仍開啟的 Coding card，Desk 核對 repo 和 PR number，Gateway 再確認該 bot 的連線已啟用且有此 repo 的 write scope。歷史上的 founder laptop 和 project machine 仍有獨立的管理與發版 API。它們是受信任的維運身份，不應當作一般租戶 bot 的 credentials。API connector 儲存與 Desk 顯示跨兩個 Durable Objects，若更新中途遇到故障應重新整理並重試，未收到成功回應前不能假設操作完成。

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

[通用 Custom Connector runtime](../backlog/custom-connector-runtime.md) 與 [Agent-created abilities](../backlog/agent-created-abilities.md) 在 backlog。

## 延遲與驗證

[box 與 harness 更新設計](./runtime-updates.md) 說明如何發布指定版本、保留執行中的工作，以及在原 session 接續新版 CLI。

[測試方法和實測結果](./latency.md) 包含低成本真實模型樣本、可重跑的本機 benchmark 和 Gateway 分段計時。

- 主路徑是 browser、Desk、box 既有 WebSocket 和原生 CLI。已連線的 box 宣告 warm capability 後，focus 可預先啟動該 session 的 process。未連線的 Sprite 沿用按頻率限制的 doorbell。預熱不發送模型訊息，仍佔用 CLI process 資源。
- 首個 delta 直接送出，後續快照沿用 100 ms 合併。附件讀取和模型認證可並行。只調整排程或事件時，Desk 更新版本並通知 UI，無需重載 CLI。更動實際 instructions 和 skills 時，Desk 等待 box 回報同步，再派送新 turn。忙碌的 process 完成當前 turn 後，下一個 turn 以原生 session resume。
- Composer 只取啟用中的 ability id、actions 和 manual skill metadata。設定頁需要時才載入完整資料。Vite 的入口 JavaScript 約 496 kB，打開已有 card 的聊天仍會下載相關 chunk。
- 可在 services/gateway、services/chat、services/box、services/tools 和 services/telemetry 各跑 `npm run typecheck` 與 `npm test`，在 services/chat 加跑 `npm run build`。本機 Chrome 搭配 Miniflare、模擬 box 和 provider，另由 box 整合測試跑真 daemon 與測試 CLI。這些檢查不會呼叫正式模型或廣告帳戶。
- 正式環境比較要固定模型、effort、prompt、輸出長度、region 和網路，分開測 cold Sprite、warm Sprite、hot CLI 與本機 CLI。每組記錄送出至第一個可見字、完成時間、首次 tool call、重連次數與記憶體，分開報告 p50 和 p95。先在 staging 測試再判定是否達到本機體感。
- 發布順序建議為 Gateway、chat Worker 與 web，最後更新 box 與重連現有 bot。舊 box 可以忽略新增的 turn metadata，無法提供新增的 MCP tools 或 WebSocket 預熱。首次部署後以測試帳戶確認 connector 的授權、暫停、移除及跨 bot 拒絕，再擴大發布。
