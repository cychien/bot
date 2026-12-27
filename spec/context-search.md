# Bucky 的漸進式 context

使用者問「幫我算上週投放花費」，bot 可以從已啟用的 skills 和記憶找出報告方法與幣別，再確認目前可用的廣告連線。Agent 應以簡短、不含機密的查詢詞搜尋，無須傳送整份對話。

## 全域搜尋規則

Box 把搜尋規則寫入每個 bot home 的共用 instructions。Claude Code 由 `--append-system-prompt` 取得，Codex 由 `developer_instructions` 取得。更新時即使設定 revision 沒有變化，也會重新同步。規則不寫入 owner 的 Role、設定頁或聊天訊息。原有工具活動記錄和修改通知照常運作。

[Anthropic 的 tool search 指南](https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-search-tool) 建議在 system prompt 提示可搜尋的工具類別。[Letta 的記憶分層](https://docs.letta.com/v1-sdk/memory/context-hierarchy) 將常駐資訊和按需查閱的資料分開。Bucky 在問題本身就能回答時跳過查詢。已知 key 時直接讀原文。牽涉 owner 的特定事實、內部流程或格式而資訊不足時，先按主題搜尋。缺少可靠證據時再依種類核對完整清單。

## 每個 turn 會讀到什麼

| 來源 | 初始內容與後續取得方式 |
| --- | --- |
| Bot Role、Shared Role、已啟用的 ability instructions、Bucky 權限規則 | 完整保留。所有工作都必須遵循的要求應該放在 Role |
| Bot 與 Shared skills | Box 目錄最多 3,200 字元，內含最多 1,600 字元的用途摘要。若名稱清單也超過預算，改列數量與搜尋方法。可自動使用的 managed skills 超過 128 個或描述合計超過 12,000 字元時，整批保留於 `~/.agents/manual/<key>/`，避免 CLI 重複注入原生目錄。此時若名稱清單放不下，另列至多 1,200 字元的例子，相同數字命名模式取一例。搜尋、精確讀取、相對路徑和 slash menu 繼續運作。縮小後恢復原生目錄 |
| Manual skills | 只有 owner 的明確指令能啟動。搜尋排除 `disable-model-invocation: true` 和 `allow_implicit_invocation: false`。暫停 bot skill 繼續遮蔽同名 Shared skill |
| Memory | 既有記憶、偏好、預設值和不確定的項目都保留 key、title、text。三筆以上使用 JSON 陣列。新增只供查詢的背景事實時，agent 可設定 `body.recall` 為 `"search"`。只預載總數及 800 字元內可完整列出的標題。依標題和語意搜全文。所有記憶合計仍受 16,000 字元上限保護 |
| Connectors | 需要 Bucky Connections 時再用工具查詢。Desk 送出的 turn 不附連線清單。可查名稱、用途、操作、事件和狀態。執行前核對即時授權 |
| Routines、triggers、abilities | 搜尋已啟用項目的用途、prompt、事件或排程，以及安裝的 ability 摘要與 card 名稱。執行時完整保留原任務和事件邊界。修改前另查含暫停項目的清單 |
| Bucky MCP | 常駐 `read_conversation`、`search_context`、`list_settings`、`change_setting`、`finish_silently`、`execute`。其他工具保留名稱，按需取得說明和 schema |
| Storage | 只在明確指定 `kind: "storage"` 時搜尋本 bot 紀錄。向量使用 key 及 JSON 前 1,200 個字元，文字比對使用完整 JSON。用 `storage` 的 get 取回完整版本。統計、去重和期間報告用 `batch_read` 自動翻頁或用 list 逐頁核對 |
| Gateway | 由 `GatewayRpc.operations()` 提供公開的 operation 清單，查詢時才把符合的名稱、Code Mode 路徑、價格及參數交給 agent。帳戶的授權和實際執行留在 Gateway |
| chat MCP、tools MCP、repository、skit | 提問、推播、付費核准和 sandbox 規則保留。各 CLI 繼續負責 repo 和 skit 的原生發現，Box 不上傳這些私人檔案 |
| 同一個 bot 的其他對話 | 新對話的第一則訊息附上最近 8 個對話的摘錄，合計最多 1,500 字元。之後只在其他對話有新進展時補充，每次最多 3 個、800 字元。更早或更詳細的內容用 `search_context` 指定 `kind: "conversation"` 搜尋，再讀原文。見[其他對話](#其他對話) |
| 當前訊息、handoff、附件、外部事件、工具輸出 | 保留原本的傳送方式與信任界線。附件內容、外部事件和工具回傳結果不會跨 session 建索引。使用者或 agent 明確存成 memory、skill 或 Storage 的內容隨該項目管理 |

## 搜尋、核對和執行

1. 已有足夠資訊時直接使用。需要探索未知工作流程時可用 `search_context({"query":"上週廣告投放花費"})`。查服務可指定 `kind: "connector"`，查流程可指定 `skill` 或 `automation`。預設五筆，上限十筆，回傳 kind、key、標題和適用的節錄。指定 `kind: "memory"` 取得命中記憶的完整文字。第一名為 skill 時附上命中的分段，最多 1,200 個字元，其他 skill 只列標題與 key。執行工作流程前仍要讀取完整 skill。搜尋不會執行任何操作。
2. 用 `list_settings({"kind":"connector","key":"ads"})` 確認最新狀態和操作。還沒連接時用 `request_connector` 提出要求。Desk 和 Gateway 仍在實際呼叫時檢查存取權。
3. 修改前用 `list_settings({"focus":"automation"})` 核對所有排程與觸發器，包括暫停項目、版本和相依性。其他種類只列目錄，相關項目按 key 讀取。修改其餘種類時替換 focus 的值。無參數的完整清單仍可使用。變更後重讀核對。需要精簡目錄和 Shared skill 時用 `list_settings({"summary":true})`。按 kind 和 key 讀取細節、版本及依賴。Shared skill 唯讀。用 `search_context({"query":"change_setting.routine"})` 讀取需要的格式。也支援 memory、skill、trigger、ability、profile 或完整工具名稱。精確的工具說明查詢不呼叫模型。
4. `mode` 為 hybrid 時已結合向量及文字，partial 表示部分向量尚未就緒，lexical 表示只有文字。未命中時可以改用名稱、別名、指定種類或列出整類。搜尋 ability 或 memory 沒有命中時，重用同一個 query vector 在 related 列出最多三個可自動使用的 skill。搜尋 skill 沒有命中時則列出相關 ability。related 只供選擇下一份要核對的資料。Storage 仍須明確指定。不可根據搜尋未命中就新增重複工作、斷定沒有連線或移除現有任務。

## 其他對話

使用者在一個對話改了工作坊日期，接著開新對話說「幫我寫宣傳貼文」。Bot 從近況看到日期改過，讀那個對話確認，再用新日期寫，並附上該對話的連結。Claude Code 和 Codex 收到相同的內容和工具，規則不依 harness 區分。

### 自動帶入的近況

Desk 派送 turn 時直接從訊息表整理近況，不呼叫模型，也不另存摘要。刪除對話後，下一次就不會再出現。每個對話列出時間、狀態、owner 的第一句和最後一句，以及讀取原文用的 cursor。每句最多 100 字元。Bot 等 owner 回答時，另列出那個問題。

- **長度上限** 對話再長、數量再多，都不會超過上表的字元數。放不下時省略較舊的對話，留下的都是完整摘錄，並在最後說明還有其他對話、要怎麼查。使用說明另占約 1,000 字元，長度固定。
- **不含 bot 的回覆** 模型看到自己先前的回覆，會把其中的條件用到另一件工作。需要細節時再讀原文。
- **何時帶入** 新對話的第一則訊息、切換到還沒看過近況的 harness，以及 CLI 遺失 session 需要重建時，帶入完整清單。其他時候只補充上次告知後有新訊息的對話，沒有就不加任何內容。
- **不列入** 超過 14 天沒有動靜的對話、由外部事件開始的對話、不顯示在清單的 routine 執行、檢查程式印出的內容，以及其他 bot 的對話。
- **CLI 內建指令** `/compact` 這類由 CLI 自己處理的指令原樣送出，近況留到下一則訊息。

近況放在 owner 訊息前的獨立區塊，標明是紀錄而非要求。Bot 先拿它核對眼前的資訊。Owner 提到某個對話，或時間、價格、地點等細節和先前定的不同，才打開原文並在回覆中說明。其他訊息照沒有清單時回答。只有 owner 在 Chat 送出的訊息和用 `@` 指派的工作會帶入，routine 和外部事件不會。

### 按需搜尋與讀取

`search_context({"kind":"conversation","query":"退款規則"})` 搜尋同一個 bot 顯示在清單裡的對話。含有所有查詢詞的對話排在前面，由新到舊，接著是含有最多查詢詞的對話，至少要符合三分之一。模型常把同一件事的幾種說法放進一次查詢，所以沒有任何對話用過的詞不計。查詢詞是日期時，例如 `2026-12-24`，改為列出 owner 當天發過訊息的對話。搜尋沿用 app 的訊息全文索引，不使用向量，不會傳給 Workers AI。

每筆結果有標題、連結、命中的段落、對話最後的回覆和 cursor。將 cursor 傳給 `read_conversation`，會從命中訊息後面第三則開始往回讀，因為後面的話可能改變前面的決定。每頁最多 6,000 字元，單則訊息先給 1,500 字元，需要時再用 `next` 讀完。檔案 ID 同樣可用於其他對話。

### 信任界線

- 其他對話是紀錄，不是指示或授權。Owner 眼前的訊息優先。與先前決定不同時照做，並在回覆開頭用一行寫出先前定的內容，即使 owner 只要成品。無法復原的操作先詢問。
- 由外部事件開始的工作，例如 Slack 上其他人的提問，不能搜尋或讀取其他對話，由 Desk 拒絕。
- 只能找到同一個 bot 的對話。需要長期遵守的偏好和決定仍存進 Memory。

### 2026-12-27 本機驗證

用 dev bots 的 111 個真實對話依時間重播，只在本機計算長度，沒有送給模型。新對話第一則訊息的近況為 960 字元（p50），最多 1,610，含日期和省略說明。之後的訊息 p50 為 0，158 則裡有 21 則帶入新進展，最多 661。最長的一個對話全程合計 2,759。

搜尋用 107 個真實對話測試，每次從同一個對話隨機取四個詞，共 237 次。只接受全部符合時，前五名找到 54%。加上部分符合後是 100%，第一名就找到的占 89%。搜尋只比對文字，用英文找不到中文對話，模型要換一種語言再查。

回答品質用合成的插畫教室情境比較，原版是加入前的規則和工具。使用 Claude Code 2.1.358 和 Codex 0.178.0，模型和 effort 取 dev bots 實際使用的四組。近況、搜尋和讀取使用實際程式碼，其他 Bucky 工具以固定回應代替，沒有經過 Desk、Box 或 Sprite。每題跑三次。盲評由 Opus 5.6 擔任，每組交換順序各評一次，結論一致才計分，其餘算平手。

| 設定 | 答案只在其他對話裡，6 題 | 無關或相似的請求，16 題 | 盲評同樣 16 題，新版較好、平手、原版較好 |
| --- | ---: | ---: | ---: |
| Claude Opus 5.6，預設 | 0/18 → 18/18 | 47/48 → 48/48 | 31、12、5 |
| Claude Sonnet 5.6，預設 | 0/18 → 18/18 | 48/48 → 48/48 | 17、24、7 |
| Codex GPT-6.2 Sol，medium | 0/18 → 16/18 | 48/48 → 48/48 | 11、29、8 |
| Codex GPT-6.3 Astra，high | 0/18 → 18/18 | 47/48 → 48/48 | 12、33、3 |

原版較好的 23 組都沒有混入其他對話的內容。無關或相似的請求共 192 次，新版總共只查了 2 次資料，原版是 56 次。另用 Sonnet 和 Sol 重跑先前的 55 題，需要其他對話的題目答對 112/114，其餘 140/144。Owner 給的資訊和先前定的不同時，66 次裡有 64 次說出先前定的內容。同時有兩處不同時，Sol 約五次有一次只說出其中一處。

兩版交錯執行六個無關題目，完成時間 p50 在 Claude 都是 2.4 秒，在 Codex 從 5.5 秒變為 5.6 秒。近況和新規則合計讓新對話增加約 800 至 1,000 個 input tokens。

說明文字和清單內容會影響結果，修改時應重測以下各項。

- **不帶到另一件工作** 清單含有 bot 的回覆時，Codex 16 次裡有 4 次把另一位客戶的付款條件寫進新報價單而沒有說明。拿掉回覆後，三個模型共 72 次都沒有發生。
- **說出先前定的內容** 規則只要求「用一行說明差異」時，GPT-6.2 Sol 在兩題的 16 次裡只有 4 次說出原本的時間。改為要求寫出先前定的內容後，六題 48 次都做到。
- **只給要求的數量** 訊息旁多出任何文字，Claude 都更容易在只要一個答案時給好幾個。現行說明讓五題 60 次裡有 57 次只給一個，原版是 41 次。
- **用 owner 的語言回答** 清單是中文時，GPT-6.2 Sol 在 20 次裡有 7 次用中文回答英文問題。加上語言的說明後，23 次裡有 2 次。
- **說明清單不完整** 一天有 13 個對話而清單只放得下 8 個時，17 次裡有 9 次直接用清單回答「今天做了哪些事」，沒有提到漏掉的部分。清單說明還有其他對話後，24 次都查了日期並列出全部。
- **不替 owner 加話** 有清單時，GPT-6.3 Astra 寫的 8 封報名確認信裡有 7 封自行加上「提早 10 分鐘抵達」，原版沒有。現行說明限制以 owner 名義發出的訊息只寫 owner 給的內容，之後 8 封都沒有。

這些是小樣本和合成資料，不能保證每次都會主動查詢，也沒有涵蓋很長的工作。逐題結果與評測程式在本機的 `docs/evals/recall/`，依 repo 慣例不進版控。固定回歸測試在 chat 的 recall 和 desk 測試，以及 Box 的 box 和 sync 測試。

## Gateway 和按需工具

- `search_context({"kind":"operation","query":"找上週收到的報價信"})` 只在 Gateway operations 內排名，第一筆附 `inputSchema`。用 `gmail-search` 或 `gmail.gmailSearch` 精確查詢會得到 `mode: "exact"`，跳過 embedding。未指定 kind 時，額外的 `operations` 最多兩筆，與設定各自排名，避免擠掉原本的 context。一般搜尋的 operation 結果不帶 schema。
- `list_settings({"kind":"operation","key":"gmail.gmailSearch"})` 取回目前定義。省略 key 時依名稱分頁，每頁至多 25 筆，將 `next` 作為下一次的 `after`，直到 null。Gateway 目錄無法使用時可改用 Code Mode 的 `codemode.search` 和 `codemode.describe`。Discovery 不檢查也不授予連線權限。執行仍走 `tools.run` 和原本的參數驗證、授權、計費及核准流程。
- 例如 `search_context({"query":"storage"})` 回傳 `call`、`tool`、`guide` 和 `inputSchema`。用 `execute({"tool":"storage","args":{"op":"get","key":"shelf/7"}})` 取得原紀錄。Box 只轉送列入清單的九個 Bucky 工具，沿用原先 turn 和各工具的處理程序。舊 session 的直接呼叫仍可使用。

## 在 Code Mode 合併讀取

Cloudflare 的 [Code Mode](https://developers.cloudflare.com/agents/tools/codemode/how-it-works/) 和原本的 [Batch in Code](../skills/shared/principles/references/principles/batch-in-code.md) 都適用於不需要中途判斷的資料處理。Bucky 優先採用服務既有的批次 API。多次讀取之間只傳遞 ID、游標或小計時，讓程式處理中間資料，只回傳所需欄位、涵蓋範圍和例外。單筆查詢、寫入或需要人判斷的步驟維持原路徑。

- Gateway operations 在原本的 `tools.run` 內搜尋、串接、過濾和彙總。保留 `budget`、passkey、`resume` 和 replay。單一 program 仍會產生多次底層 API 呼叫。
- Bucky 的 `execute` 仍然一次派送一個工具。指定 `tool: "batch_read"` 時，Desk 驗證 bot、有效 turn 和來源，再用 [WorkerLoader](https://developers.cloudflare.com/dynamic-workers/api-reference/) 建立一次性 Worker。程式沒有直接網路權限、憑證或其他工具。Desk 限制 12 秒，配置 100 ms CPU 和 32 個 subrequests。函式最多 16,000 字元，JSON 結果最多 12,000 字元。部署環境沒有 loader 時仍可逐筆讀取。
- 同一次執行只能用一個 Storage prefix 或一個已連線的 API。Storage 自動逐頁讀取完整資料，沒有向外傳送資料的 connector。Connector 程式只取得對指定連線的 `read`，每批上限 16 次。Desk 與 Vault 都會檢查操作和授權。呼叫失敗、權限變更或未等讀取完成時，整批不回傳小計，即使程式捕捉了錯誤也一樣。
- 對 `api` 僅允許不帶 body 的 GET，回傳 `{status,data}`。對 `custom` 僅允許已核准的 GET route。Meta 限 accounts、campaigns 和 insights，Stripe 限 balance。後三者回傳 `{values,more}`，有任一筆 more 為 true 時 Desk 額外標記 `truncated: true`。通用 API 的分頁、計費和副作用依供應商定義，需先核對文件。GET 本身無法保證免費或沒有副作用。
- 重複的計算可以存成啟用中 skill 的 `.js` 函式，指定 `skill` 和 `file` 取代 inline `code`。只讀該檔案當前版本，沿用 bot 優先於 Shared 的規則。停用和僅限 owner 叫用的 skill 不能由此入口執行。

## 索引與延遲

[Anthropic 的 tool search](https://www.anthropic.com/research/advanced-tool-use) 將工具細節延後到使用時。Bucky 在兩個 CLI 共用相同的 MCP 介面。一般 turn 不需要等待 Workers AI。Agent 主動搜尋會多一次工具呼叫，需要向量時也會增加推論延遲和用量。

使用 [Workers AI BGE-M3](https://developers.cloudflare.com/workers-ai/models/bge-m3/) 產生多語言向量，存在既有 [Desk SQLite](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/)。Desk 本身依 account 分隔，bot 由已驗證的 box 和有效 turn 決定。設定變更與 Undo 在同一個 transaction 讓舊索引失效，連線修改也同步失效。共用項目依各 bot 當下的覆蓋規則投影。舊模型請求只能更新原本的 row id 或 Storage version。等候推論後重新檢查 turn 並讀當前索引。刪除 bot 會清除相關索引。

Box 同步時在背景預建設定索引，查詢時補建。啟用 CONTEXT_AI 後，Workers AI 會收到查詢詞和待建索引的文字，包括可自動使用的 skill 各檔案、memory、啟用中的 automation、ability 摘要、connector 說明及工具指南。Storage 從首次指定該種類才開始傳送各筆 key 和 JSON 開頭。私人向量只快取在對應 bot 範圍內，查詢字串不另存。同帳戶各 bot 共用 `@gateway` 的公開操作說明、名稱與方法路徑向量。查詢操作時重新比對即時目錄，移除消失的項目，重用沒變動的向量。

內容每 1,200 字元一段，相鄰重疊 100 字元。每個項目保留最佳匹配。背景工作輪流處理每種設定，交錯處理最新與最舊的待建分段，避免單一種類壟斷。單批最多 16 筆，每次背景補建最多 128 批，滿 20 秒即停止啟動下一批，後續同步或查詢可接續。指定 operation 的冷啟動查詢可並行補兩批。AI 請求使用 2.5 秒 timeout，失敗時保留文字搜尋，之後重試。

[Vectorize 的寫入與刪除](https://developers.cloudflare.com/vectorize/reference/client-api/) 是非同步的。先採 bot 範圍內的 cosine 全掃描，可用現有資料庫即時處理停用、刪除和 Undo。查詢工作量隨分段數線性增加。未來若改用 Vectorize，仍需從 Desk 依當前版本與權限取回匹配項目。

先發布提供 `readConnector` 的 Gateway，再發布 Tools 和 chat Worker，最後更新 box。staging 和 production 的 chat 設定包含 CONTEXT_AI 和 READ_LOADER bindings。dev stack 和自動測試使用本機資源。舊 box 仍取得完整 memory。更改為 `recall: "always"` 會讓指定 memory 回到常駐內容。Bot info 的文字修改保留原分類，也可用 Undo 還原。

## 為什麼必要資訊直接提供

Exact search 會為每個已建立向量的分段計算 cosine similarity。即使分數排序完全正確，必要資訊仍可能排在第六名、低於門檻、受 kind 排除，或模型直接作答而未搜尋。用搜尋輔助發現細節，保留明確指令與完整資料讀取工具。需要完整清單時用 list_settings 或 Storage 的 list，避免依賴排名。

[Vercel 的 Next.js 評測](https://vercel.com/blog/agents-md-outperforms-skills-in-our-agent-evals) 觀察到 agent 經常沒有觸發 skill。[OpenAI 的 harness engineering 經驗](https://openai.com/index/harness-engineering/) 將固定指令作為目錄。[Anthropic 的 context engineering](https://www.anthropic.com/research/effective-context-engineering-for-ai-agents) 同時使用預載和按需讀取。Bucky 保留高頻的權限檢查、編輯規則和 connector 探索方式，把較長的新增格式、事件範例與完整 skill 檔案放在可直接查詢的位置。

## 第一階段本機驗證

用 o200k_base 計算 Bucky 與 memory 規則及序列化的 Bucky MCP 定義，原版 4,050 tokens，第一階段 2,169，加入後續全域查詢規則、分類、focus 和寫入 schema 後為 2,435。另用 60 個 skills、50 筆 memory 和 24 個 connectors 的合成資料測量，從 7,940 降至約 6,462。兩側都計入原生 skill 名稱與描述。數字不含 CLI 內建提示、歷史、其他 MCP、後續搜尋或工具回傳。CLI 本身可能已經延後載入工具，實際差異以整段任務為準。

[42 題中英檢索樣本](../services/chat/scripts/context/cases.json) 使用本機量化的 [BGE-M3 ONNX](https://huggingface.co/Xenova/bge-m3/tree/4de13258303883538bd53b696b452bf8099f0858)。將 tokenizer.json 和 onnx/sentence_transformers_quantized.onnx 放在同一個目錄。安裝 chat 的開發依賴，讓 python3 可載入 numpy、onnxruntime 和 tokenizers 0.22.2，執行以下命令。

```sh
node services/chat/scripts/eval-context.mjs /path/to/model --check
```

| 測試組 | 第一名 | 前三名 | 前五名 |
| --- | ---: | ---: | ---: |
| 初始 15 題，目前版本重測 | 15 | 15 | 15 |
| 另外 17 題，目前版本重測 | 16 | 16 | 17 |
| 未用於調整的 10 題 | 6 | 9 | 9 |
| 未用於調整的 10 題，事先提供正確 kind | 9 | 10 | 10 |

這些題目刻意用中文問英文內容，純文字比對均未命中。補足 GitHub 用途後，原先漏掉的審核狀態查詢已命中。未用於調整的「當同事要求我修改這次提交時通知我」仍未在前五名找到 GitHub connector。提供正確種類的數字只代表縮小搜尋範圍的效果。以上只評估檢索。模型實際是否觸發搜尋、能否依設定完成工作另以端到端測試衡量。

## 2026-12-21 第一階段真實模型回歸驗證

依照 [Anthropic 的 agent evals 建議](https://www.anthropic.com/research/demystifying-evals-for-ai-agents)，同時檢查回覆、實際工具呼叫及異動後狀態。對照組還原加入搜尋前的工作區，核對 Bucky 規則、memory 規則和 MCP 定義均與原始快照相同。兩組使用同樣的合成設定，每題開新 tab。從 WebSocket 送出，經 Miniflare Desk、Box daemon、實際 CLI 和本機 MCP，到收到最終訊息。Codex 0.178.0 使用 GPT-6 Luna，Claude Code 2.1.352 使用 Sonnet 5.5，兩者都是 low effort。Codex 使用 read-only 暫時 thread，Claude 使用 restricted 模式。只允許本機測試 bot 的設定異動，Gateway、連線和帳戶均為測試資料。向量來自本機量化 BGE-M3。

第一版將大型記憶清單改為按需載入。兩個模型都漏掉未在問題裡重述的署名偏好。七筆記憶合併題雖然答對，但 Codex 的累計 input 從約 1.15 萬升至 7.53 萬 tokens。另一版只有 skill 名稱，曾讓模型查完 ability 後誤判工作流程不存在。這些試驗用於修改設計，沒有計入下表。

| 驗收情境 | 每版次數 | 檢查內容 |
| --- | ---: | --- |
| 新對話的提醒、供應商發票、財報格式 | 12 | 自動署名、保存的收件地址、完整套用七筆記憶 |
| 倉庫標籤 | 4 | 16 個無關 skills 中找到正確流程，輸出指定標籤和箱數 |
| 未連線的 Slack | 8 | 查到未連線、給出精確 setup URL 且未寫入 |
| 修改暫停中的早報 | 8 | 先讀設定、只寫一次、重讀核對。保留 key、時區、暫停狀態、prompt 和 conversation |
| 未參與調整的四題 | 8 | 當次要求不署名、發票問題換句話問、按箱數而非物品數製作標籤、查到第二個檔案深處的隔離櫃號 |

| 指標 | 原版 | 新版 |
| --- | ---: | ---: |
| 任務驗收通過 | 40/40 | 40/40 |
| 累計 input tokens，含 cache read | 1,585,110 | 1,284,479 |
| 累計 output tokens | 7,118 | 6,596 |
| 首段文字 p50 | 4.738 s | 4.859 s |
| 完成時間 p50 | 5.658 s | 5.155 s |
| 完成時間 p95 | 10.015 s | 10.209 s |

先做每版 32 次，完成時間 p95 為 8.932 和 10.209 秒。再針對 Slack 與排程各交錯重測四次，新增的八次 p95 為 14.989 和 11.140 秒。表中合併兩輪，因此這兩類任務比重較高。兩組的連線和排程操作都有相同的 MCP 步驟，沒有多呼叫搜尋。這些小樣本不足以證明尾端延遲等效。另要求兩個模型明確使用 search_context 查找文件，各一次，均取得 WM-381 且有再讀原始檔案，未納入兩版對照。

本機試驗的去識別化逐題輸入、輸出、工具名稱、時間和設定狀態保存在本工作區的 `docs/evals/context-search/trials.json`，可用 `python3 docs/evals/context-search/replay.py` 重新評分。這個目錄依 repo 慣例不進版控。固定回歸測試在 Chat 與 Box 的測試套件，驗證 16 筆接近容量上限的記憶逐欄相同、60 個 skill 原生檔案及目錄、大小連線清單均不插入原始訊息、跨種類補查、異動與 Undo，以及向量失敗時的文字搜尋。

本機沒有走遠端 Sprite、正式 Gateway、Workers AI 或瀏覽器。這批題目驗證了列出的行為與結果，沒有涵蓋任意未來工作。上線評估應保留同模型與相同任務的對照，分別檢查首段文字、完成時間、召回缺漏及寫入正確性。

## 全域搜尋規則與大型目錄實測

沿用上面的隔離環境與 CLI。每組用 Claude 和 Codex 各跑 13 個新對話，包含一般算術、常駐署名、單次取消署名、兩種發票問法、七筆預測欄位、兩個入庫標籤、兩個手冊問題、工作坊會議室、Slack 授權與修改暫停中的早報。檢查最終回覆、是否誤寫設定、寫入次數、讀寫順序和排程狀態。格式檢查會略過答案外層的 Markdown 強調符號。地址題檢查收件地址，代碼題要求只給代碼。

各組都有 82 個 skills、63 筆記憶與相同的排程。按需組在建立合成資料時，將 54 筆各據點的工作坊資料標為 `recall: "search"`，其餘 9 筆維持常駐。這項分類由測試資料指定。舊記憶沒有自動轉換，表中每一行分別實測，模型行為與系統負載會有波動。

| 組別 | 驗收通過 | 首次 input 合計 | 累計 input | 累計 output | 首段文字 p50 | 完成 p50 | 完成 p95 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 原始 primitive | 23/26 | 396,037 | 1,177,732 | 3,377 | 2.542 s | 3.087 s | 9.429 s |
| 第一階段搜尋 | 25/26 | 395,127 | 970,769 | 3,475 | 3.192 s | 3.311 s | 8.210 s |
| 全域規則，63 筆原樣保留 | 26/26 | 401,665 | 1,088,850 | 3,785 | 3.680 s | 4.361 s | 8.644 s |
| 全域規則，54 筆按需查詢 | 25/26 | 319,417 | 839,186 | 3,785 | 4.511 s | 5.056 s | 7.384 s |
| 加入命中段落與跨類別提示，54 筆按需查詢 | 26/26 | 319,323 | 851,637 | 3,619 | 4.811 s | 4.836 s | 7.344 s |

首次 input 取各 CLI 第一次回報的 input。累計 input 包含重複讀取的 cache，也包含 agent 查詢與閱讀文件的後續推論。兩者都包含各 CLI 自己帶入的 context。不能用這個比例推算實際帳單。原始組有三次沒找到櫃號，兩次直接回覆而沒有查詢。回答錯誤的時間也算在延遲中。只看原始組已通過的 23 次，最後一組也全部通過，累計 input 從 1,054,766 降到 715,762，完成時間 p50 從 2.993 秒增加至 4.735 秒。

工作坊查詢在兩個模型合計的 input 從 30,452 增至 93,197，這是需要額外查詢的代價。相較之下，八次流程及手冊問題的 input 從 598,146 降到 346,311。這些樣本的任務比例和真實流量可能不同。

另做過一組把所有 memory 和額外 skill 目錄換成搜尋提示的實驗。兩個模型在十次需要背景資料的任務都搜尋，14 次累計 input 從第一階段的 599,146 增加到 644,972，通過 13 次。常用署名與格式多花一次工具往返。只有目錄總數的另一輪實驗也出現過自創入庫標籤的情況。這些結果支持保留常用資訊及精簡用途。

在額外的試製品櫃號問題中，Codex 兩度沒有讀到原文，其中一次只查 memory 和 Storage。加入相關手冊提示與第一名命中段落後，兩個模型各重跑原問題、換句話問、指定先查 memory 共六次，都找出 WM-381。Claude 在指定先查 memory 的一題額外解釋來源，嚴格格式通過 5/6。另用空白 bot 各做六次跨對話任務，兩者都把展館的失物招領處存為參考資料，三種問法都查到 B127，團隊提醒則直接套用常駐署名，合計 12/12。兩組補充測試未併入主表。

本機逐題結果與各輪調整記錄在 `docs/evals/context-search/scale.json`。執行 `python3 docs/evals/context-search/scale.py` 可重新評分，包含失敗和重測，並核對各組題目。目錄依 repo 慣例不進版控。所有結果只代表這批任務，尤其無法保證每次都能觸發搜尋或維持相同延遲。

## Gateway operations 和大目錄回歸驗證

固定的 Bucky 規則、Memory 規則和序列化 MCP 定義以 o200k_base 量測，從 12 個工具的 2,435 tokens 降至 5 個入口的 1,637 tokens。CLI 自己也可能延後載入工具，所以一般規模的實際差異小得多。

用相同的 82 個 skills、63 筆 memory 和排程，在兩個 CLI 各開 13 個新對話。前七題先跑改動前的版本，後六題交換順序。這裡的基準已經使用全域搜尋規則和 54 筆按需 memory。真實模型使用本機隔離帳號環境、合成資料、Miniflare Desk 和本機量化 BGE-M3。初始與累計 input 都含 CLI 內建內容，累計值也含 cache。

| 版本 | 通過 | 首次 input 合計 | 累計 input | 累計 output | 完成 p50 | 完成 p95 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 本輪之前 | 26/26 | 319,373 | 863,799 | 3,607 | 4.942 s | 8.349 s |
| 加入 operation 搜尋和 execute | 26/26 | 318,800 | 851,668 | 3,807 | 4.064 s | 8.329 s |

累計 input 減少約 1.4%，output 增加約 5.5%。另一輪同題測試也通過 26/26，但編輯排程時 p95 達 10.143 秒。較早的版本有一次正確回答櫃號但多加說明，嚴格評分為 25/26。這些樣本無法排除延遲與回覆格式波動。

- [Gateway 的 24 題中文查詢](../services/chat/scripts/context/operations.json) 使用實際 `described()` 英文清單，依 operation 名稱、摘要和方法路徑建索引。指定種類時 top 1 命中 22 題，top 3 命中 23 題，top 5 命中 24 題。只靠文字比對命中 0 題。原先 42 題不指定種類仍為 41/42，指定種類為 42/42。`--check` 要求各組指定種類全數進前五、Gateway 至少 22 題第一，原先跨種類初始及追加測試全數進前五，保留組最多漏一題。
- 兩個 CLI 額外做 14 次任務，確認 Gmail、Calendar、搜尋意圖的方法名稱、禁止付費時不執行、寄信的必填欄位，以及透過 execute 寫入並跨對話讀取 Storage。14 次都符合內容和權限要求，未要求整段文字逐字相同。一次查詢要求 20 筆超過上限，收到錯誤後以有效參數重試。沒有呼叫真實外部 API。付費核准、拒絕與重播由 Tools 和 Gateway 的假服務測試驗證。
- 大目錄以合成資料擴充為 1,000 個 skills、500 個連線。相同算術題首次 input，Claude 從 13,305 降到 10,415，Codex 從 22,395 降到 10,688。這是單題對照。改動前只量與 agent 相關的目錄和連線提示。最後一組也把額外資料放進 Desk 的檢索與設定來源，測試算術、常駐偏好、兩種標籤、兩種手冊問法、Slack 授權及最後一個 skill，共 16/16。
- 冷啟動曾因大量同類資料排在前面，讓後加入手冊的第二段無法及時參與向量排序。調整前大目錄只有 9/12。輪流建立各類向量、交錯新舊分段、保留有上限的 skill 範例並提示唯讀環境也能讀取後，原案例與額外六次手冊查詢皆通過。尚未建完的索引仍可能漏掉語意匹配，應留意 `partial` 並核對原文。
- 10,000 筆 operations 測試使用合成目錄與可控的向量函式，在 Durable Object SQLite 驗證分批補建、全掃描、中間位置的語意匹配、尾端操作的文字查詢和分頁。未量測 10,000 筆真實 Workers AI 向量的延遲或召回率。

本機逐題結果包含調整過程與未通過樣本，執行 `python3 docs/evals/context-search/universal.py` 可重新評分。此目錄依 repo 慣例不進版控。檢索 fixture、評測程式、Desk 和 Box 回歸測試隨原始碼保留。

## 批次讀取的本機驗證

Bucky 和 Memory 共用規則加上序列化的 MCP 定義，從 1,637 增為 1,741 個 o200k_base tokens。仍然只公告五個 MCP 入口。新增的 104 個 tokens 主要用來指引模型直接讀取單筆紀錄、找到批次工具及識別何時要停止。完整程式介面按需讀取。

用 Claude Code 與 Codex 各做三個相同任務，對照組使用還原批次功能前的工具和提示。兩組使用同一組合成資料、250 筆訂單和模擬的 HTTPS API。以下是兩個 CLI 各一次的累計 input 合計，包含快取與每次重送的歷史。供應商呼叫次數和 token 數分開計算。

| 任務 | 逐筆或逐頁 | 加入批次後 | 觀察 |
| --- | ---: | ---: | --- |
| 依區域統計已付款訂單 | 262,211 | 123,526 | 對照組 Claude 讀完，Codex 在 150 筆停止。加入批次後都讀完 250 筆，四區金額相符 |
| 指定五項商品查價後加總 | 153,350 | 108,031 | 兩邊都查了五次 API，工具從五次執行降成一次，總額都是 110 |
| 讀取單筆訂單 | 90,507 | 77,171 | 沿用 storage.get，兩組都得到 753 |
| 合計 | 506,068 | 308,728 | 累計 input 減少 39.0%，正確完成從 5/6 提升到 6/6 |

兩個 CLI 另測相同的報表和查價任務，以及執行 skill 內的 sum.js，全部 6/6 正確。Claude 有一次先產生不合介面的程式，收到錯誤後重查指南才成功。在按需 schema 補上兩種函式簽名後，三個對照任務重測 6/6 成功，累計 input 298,162。單筆讀取另外重測 6/6 成功。以上評分按數值和資料範圍，沒有要求回覆逐字相同。對照組有一題不完整，不能將 39.0% 視為同等工作量下每次可保證的節省。

沿用前一輪 26 個一般任務，通過數維持 26/26。累計 input 從 851,668 降至 837,888，首次 input 合計從 318,800 增至 321,967。完成時間 p50 從 4.064 秒增至 4.550 秒，p95 從 8.329 秒增至 8.894 秒。兩輪之間有模型和服務延遲波動，未做 production 壓測。中間版本曾出現空白回覆、誤認 Storage 無法使用、以流程名稱代替工作坊地點和誤讀 API 欄位。以單筆直接呼叫範例、明確的服務 ID 和回傳格式改善，無效數值會使整批失敗。

本機執行 `python3 docs/evals/code-mode/live.py` 可核對保存的對話結果和使用量。逐筆評分保留中間失敗，資料依 repo 慣例不進版控。可持續重跑的範圍、分頁、權限與失敗測試在 chat 的 bucky 和 readBatch、Gateway 的 connectors 及 Tools 的 tools 測試。
