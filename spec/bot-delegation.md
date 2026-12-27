# 在 Bucky 用 @ 指派任務

在 Brew 的對話中，從 `@` 選單選取 Scout 和 Piper，再送出「@Scout 查上週自然搜尋的訪客數，@Piper 查同期電子報的訪客數。Brew 幫我整理兩個來源的表現。」兩個 bot 各自在新的 session 工作。Brew 收到兩份結果後，回到這一段對話交付一份整理好的答案。

## 如何選人

建立 bot 或在 Bot info 的 About 選 More > Edit bot 時，用 Specialty 寫一句適合交給它的工作，例如「分析 Google Search Console 的搜尋流量與關鍵字」。上限 160 個字元。Role 留給這個 bot 自己的指示。既有 bot 可以先不填 Specialty，owner 仍可用 Role 第一行的關鍵字搜尋。

使用者也可以先問 Brew「誰適合查搜尋流量？」。在 owner 對話或受託任務進行中，bot 可呼叫 `list_settings`，指定 `kind: "bot"` 查同帳號其他已就緒的 bot。目錄只列 ID、名稱、Specialty 和已啟用的 ability ID。未填 Specialty 時不會把 Role 補進目錄。Bot 可以推薦人選，指派由使用者決定。

輸入 `@` 後可用名稱、ID 或專長篩選，點選或用方向鍵搭配 Enter 或 Tab 選取。選單、輸入框和送出的訊息都用頭像與名稱顯示選中的 bot，名稱沿用所在位置的文字顏色。每則訊息最多選五個不同的 bot。直接貼上的文字、email、程式碼和 bot 回覆中的名字都不會自行啟動任務。改掉已選取的名字後，要重新選一次。

bot 回覆中出現 `@Scout` 時，也會顯示 Scout 的頭像與名稱。優先使用這一輪選取的 bot，其餘名稱從同帳號的 bot 中辨識。無法分辨同名 bot 時保留原文。連結、email 和程式碼不加頭像。

## 研究與產品取捨

| 參考 | 產品做法 | Bucky 的決定 |
| --- | --- | --- |
| [Claude Code subagents](https://code.claude.com/docs/en/sub-agents) | 以描述協助挑選專家，可明確指定，專家使用獨立 context 並回傳結果。 | 把可分享的 Specialty 和私有 Role 分開，用新的 session 收斂每項工作的 context。 |
| [Slack agent design](https://docs.slack.dev/concepts/agent-design/) | 用明確的 mention 與結構化資料辨識對象，防止 agent 互相回覆形成迴圈。 | 只有使用者從選單選取的 ID 能觸發任務。Desk 會再核對 bot 身分、名字和訊息中的位置。 |
| [Linear issue delegation](https://linear.app/docs/assigning-issues) | 原 assignee 保有責任，agent 是執行工作的人選。 | 原對話保留送出和回報兩行，點選任一行可打開受託 session。 |
| [OpenAI Agents SDK orchestration](https://openai.github.io/openai-agents-js/guides/multi-agent/) | 在 agents as tools 模式，manager 保留對話控制權並整合專家輸出。 | 原 bot 負責最後回答。Desk 確保交付位置與順序，使用者不用轉貼。 |
| [A2A Agent Card](https://a2a-protocol.org/latest/specification/agent-card/) | 用結構化名片描述 agent 身分、能力與技能。 | 沿用帳號內已有的 profile 和 ability 設定，按需查詢。這個流程沒有開放跨帳號探索或外部 A2A endpoint。 |

## 分享與回報

- **範圍** 每個被選取的 bot 都會收到同一則完整訊息、這則訊息的全部附件，以及被選取的 bot 名單與專長。請在訊息中寫明每個人的分工和必要背景。若有一份檔案只適合其中一人，請分兩次指派。
- **權限** 每個 bot 沿用自己的電腦、設定和授權。原對話歷史、個別 Role 和其他未附加的檔案不會隨任務傳遞。受託 bot 會照常看到自己[其他對話](./context-search.md#其他對話)的近況，看不到原 bot 的對話。回傳檔案在原對話可見。跨 bot 讀取只允許接收方訊息中有引用的檔案。
- **進度** 原對話保留「Sent a message to Scout」，收到結果後在下方加上「Scout reported back」。兩行都會在名字旁顯示 Scout 的頭像。點選任一行可查看完整回報，有附件時可點選檔案數量展開。使用者可以離開網頁。需要補充資訊或授權時，透過 Inbox 或點選該行回到受託 session 處理。完整回答出現前，原 bot 會等待。離線機器沿用 Bucky 的喚醒、重連與重試流程。
- **中止與失敗** 原對話的 Stop 會取消等待並通知仍在工作的 bot 停止，已執行的外部操作不會回滾。單一 bot 失敗或其 session 被刪除時，原 bot 會收到失敗或停止狀態，仍可使用其他結果並說明缺口。

## 交付保證

Desk 以原訊息的 client ID 去重，將原 turn 設為 `waiting`，同時建立每個受託 bot 的 session 和對應的回報訊息。新任務沿用 box 原有的派送與資源限制。等待中的 turn 不能被重連或即時插話提前送出。

每個受託 session 只對應一個回報位置。第一次有效的結束事件寫入內容、附件與 outcome。當所有回報都有 outcome，Desk 才將原 turn 切為 `ready`，按選取順序把資料透過 `info` 傳給原 bot。這些資料與 owner 指示分開。長回報可用 `bucky.read_conversation` 依訊息 ID 分頁讀取。重複或取消後才送達的結果不會再次觸發統整。

可在 [Desk 整合測試](../services/chat/test/delegation.test.ts) 和 [選單與訊息測試](../services/chat/web/test/mentions.test.ts) 檢查這些行為。
