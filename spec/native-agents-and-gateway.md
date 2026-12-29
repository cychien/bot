# Bucky 如何保留 Codex、Claude Code 的原生能力並使用 Gateway

## 原生執行與 Chat 交接

Chat 使用 harness 提供的結構化介面。每個 harness 的 adapter 負責啟動、辨認 session、轉譯 Chat 能呈現的事件，以及匯回 transcript。Terminal 走通用 PTY，傳送輸入、畫面和視窗大小。Harness 直接讀取自己的設定並處理指令、選單、確認和互動。原生互動形式增加時，Terminal 不需增加對應的 Bucky primitive。

- 既有對話從 Chat 開啟時，Terminal 接管同一個 native session。Desk 以 writer epoch 約束並行寫入，Box 關閉 Chat 程序後才啟動 TUI。回 Chat 時，Box 在終止 TUI 後匯回該 session 可讀的訊息。
- Chat 遇到尚未支援的 host request 時會回覆協定錯誤，讓 agent 自行決定能否換方法。若 harness 完成並給出答覆，保留答覆和狀態，在 Chat 標示曾有互動無法處理。發生錯誤或中斷時也保留原始狀態。若 harness 回報完成卻沒有答覆，Chat 和 Inbox 會提供原生接續入口。Bucky 不代替使用者批准，也不自動重送可能已生效的操作。
- 使用者在執行中寫的訊息會交給執行中的回合，harness 在兩個步驟之間讀。Desk 把還沒讀的訊息全部提議給 Box（舊 Box 一次一則），Box 檢查目前 session 的能力後交給 harness。Harness 真的讀到了，Box 才會確認，Desk 才把該訊息記到那個回合，所以每則訊息只會跑一次。Harness 自己開始的回合也一樣，讀到訊息後就照使用者的權限做事。只有 routine 和事件的回合不讀，因為它們的回覆是給別人的。等超過 2 秒的訊息會在下方註明 bot 還沒讀，讀了就消失。
- 執行中換 model 或 effort，不影響插話。Desk 立刻以 `choice` 告訴 Box，每則插話也會附上目前的選擇。插話都照常在同一個回合讀。Claude Code 用 `set_model` 和 `apply_flag_settings`，從下一個步驟開始用新的選擇。Codex 從下一個回合開始用，因為它中途換設定的 `turn/settings/update` 還在開發，預設關閉（0.178 實測）。Claude Code 換 model 前會先試一次，失敗時 Box 記回原本的 model，下一則訊息再換。換到另一個 agent 仍要等回合結束，訊息下方會說明 bot 做完這則回覆才會讀，routine 和事件的回合也一樣。
- **Send now** 還沒讀的訊息可以按 Send now，或在輸入框按 Esc，不等目前的步驟做完。原則是先讀訊息，原本的工作要接著做：
  - Claude Code 會把執行中的指令移到背景，同一個回合馬上讀完所有未讀的訊息。指令要跑滿約 3 秒才能移，剛開始的指令就等到那時再移，不切斷它。
  - Codex 通常 2 秒內會自己讀到，所以剛送出的訊息先等這段時間，還沒讀才切斷。
  - 做不到時（例如 Claude Code 正在寫回覆），目前的回合就停在這裡，未讀的訊息一起成為下一個回合。Box 會同時告訴 agent，這不是要它停下，處理完訊息後要接著做完原本的工作，除非訊息另有要求。少了這段說明，模型常把切斷當成 Stop，只回答新訊息就結束。
  - 用哪一種由 Box 決定，Desk 只轉達。舊 Box 沒有這個能力，Desk 會改為停止目前的回合，讓訊息接著執行。
- 回覆以 owner 在原生 CLI 會看到的內容為準。Harness 結束回合時只交出最後一則訊息。若它在繼續工作前已給出完整回答，Box 會把那段回答一併放進回覆。
- 按 Stop 時，Box 先請 harness 自行中斷，2 秒內沒有回應就強制結束。中斷後程序一律換新，Box 立刻為同一個 session 開好下一個，owner 接著寫訊息時不用等它啟動。已寫出的內容留在回覆，也留在該 session 的原生紀錄，下一則訊息可以接著做。Bot 還沒讀的訊息不會執行，會回到按下 Stop 的那個頁面，連同附件排在正在打的字前面，和兩個 CLI 一樣。Bot 還沒開始做的時候也是如此。
- 停下後沒有任何東西會自己接著做。Owner 可以按 `Stopped.` 旁的 Continue，bot 先確認做完了哪些，再接著做這段對話最後的要求。Bot 還沒讀到就被停掉的訊息會連同附件照原樣再送一次。之後若有新的要求，舊的就不能再接。用手指按 Stop 要按兩下，第一下只問 `Stop?`，4 秒內沒再按就收回。
- Subagent 的工具操作列為過程，它說的話不算 bot 的回覆。Adapter 不認得的工作類型以 harness 自己的名稱顯示。這些規則寫在 [harness 合約](../services/box/src/harness/harness.ts)，每個 harness 都要通過 `services/box/test/harness-contract.test.ts`。
- 空白對話可直接開原生 TUI。既有對話也可從 Session actions 開一個 separate native session。它們使用相同 bot 的工作目錄與 harness。獨立 session 的檔案留在 workspace，對話由 harness 管理。目前原生啟動缺少跨 harness 的 session identity 回傳協定，因此不從多份 native transcript 猜測要接哪一條。
- 可自行配置的 Box 可在本機 `config.json` 設定 `modelAuth: { "kind": "native" }`。CLI 使用該執行環境的原生 provider 設定與憑證，Codex Chat 也沿用原生的 sandbox 與 approval 設定。此方式適用於已能註冊的隔離 Box。使用短效 machine session 的代管環境仍走 Gateway。

### 網路中斷時

斷線難免，owner 要隨時知道工作有沒有在繼續，網路一回來就接著做。訊息會經過三段連線，每一段各自偵測、恢復，並在回覆那一列說明。短暫的中斷不顯示。

- **Bot 到模型** 兩個 harness 的模型請求都經過 box 的 bridge，所以由 box 重試（[outage.ts](../services/box/src/outage.ts)），不為各個 harness 另寫一套。Harness 自己重試時間隔會越拉越長，遇到帶 `retry-after` 的錯誤頁還會整整等一分鐘，次數用完就結束回合。Box 每次最多隔 5 秒再試，harness 只覺得這次回答比較慢。連不到、502、504 和 Cloudflare 的 52x 算中斷。模型自己回的 429、500、503、529 原樣交給 harness。
- **等待有上限** 一個請求最多扣住 4 分鐘，比兩個 harness 願意等的時間短：Claude Code 304 秒，Codex 超過 5 分鐘。同一次中斷滿 15 分鐘後就把錯誤交給 harness，由它結束回合，因為 machine 醒著等也要花錢。這時對話裡寫的是模型太久連不到，請 owner 再傳訊息繼續，而不是 harness 的原始錯誤。
- **只替 Chat 的 session 重試** Box 給每個 session 的 process 自己的模型網址，才知道是誰的模型沒有回應。Terminal 裡的 CLI 會自己說明正在重試，錯誤照原樣交給它。
- **Bot 到 Desk** 還有回合沒交代完時，box 最多隔 5 秒重連。無聲斷掉的連線靠 ping 發現：box 每 10 秒一次，30 秒沒聽到回應就重連，Desk 則在 45 秒沒聽到 box 時放棄這條連線。進行中的回合若斷線超過 3 秒，畫面顯示 Reconnecting，敲不到 machine 才改成 Waiting for 和 Try again。
- **Owner 的裝置到 Desk** 睡過或換過網路的 socket 看起來仍是開著的。頁面在前景時每 15 秒 ping 一次，回到前景和送出訊息時也會，5 秒沒有回應就重連。剛連上時最多等 60 秒，因為第一個回應可能帶著所有對話，慢的網路要傳一陣子。離線時可以繼續寫，恢復後自動送出，中途關掉 app 再打開也一樣，Desk 以 client id 確保每則只收一次。
- **Stop 會記到回合結束** Box 連不上時先記著，連回後的第一件事就是停止那個回合。Box 還沒收到的訊息若已被 Stop，就不再送出。

新增 harness 時，先接通原生執行與明確的 session 生命週期，再增加結構化 UI。若新 harness 提供 [ACP](https://agentclientprotocol.com/protocol/v1/initialization)，可用協定的 capability negotiation 避免重做共通事件。協定未涵蓋的操作仍可走 Terminal。Bucky 目前支援接入 Codex 與 Claude Code。個人主機註冊、第三種 harness 的接入，以及獨立 native session 的可驗證匯入仍需整合。Gateway 的外送路徑與 provider 的帳號授權也會影響可用功能。

在 repo 根目錄啟動本機 dev stack 後，可對測試 bot 執行 `BUCKY_EVAL_EFFORT=medium node services/chat/scripts/eval-handoff.mjs test-3 codex=gpt-6.2-sol claude=sonnet`。替換 bot 與兩組 harness、model 即可重跑。這會建立三個對話、正常情況下使用八個真實模型回合，並在暫存目錄寫入結果。兩個方向都要保留同名附件順序、正確交付下載檔、切回後讀到檔內新產生的識別碼。第三題核對選項卡。各項分開評分，任一失敗時結束碼為 1。測試會套用所選模型的 bot 偏好，請使用專用測試 bot。

部署時先更新 Chat Worker，再更新 Box。Chat Worker 會等待 Box 回報支援原生啟動，並在瀏覽器與 Box 配對後啟用 Terminal 輸入。

## 代管 Gateway

2026-12-22 · 已完成本機原型和測試，尚未部署。以下先列本次實作與驗證範圍，後半保留原先的方案比較。

### 第一版實作

代管模式沿用同一套 Model Gateway、Vault、Box 與原版 CLI。每個 bot 執行在自己的 machine。預設模型登入屬於帳號，個別 bot 可改選登入。新增同帳號的 machine 時，Box 取得該 bot 的設定和臨時身分。供應商撤銷登入、要求重新驗證或不支援該登入方式時，仍需處理對應的登入流程。

| 動作 | 路徑與授權 |
| --- | --- |
| 原生 WebSearch、Apps、模型串流 | CLI 使用 Box 的 loopback HTTPS endpoint，Model Gateway 只向固定 provider 加入帳號憑證。ChatGPT 經既有 egress relay。Codex 預設使用 live search，workspace discovery 回傳的 chatgpt.com origin 映射回本機 endpoint。帳號 Connector 權限由 provider 管理 |
| 一般網頁、公開 API、公開 Git | CLI 或 shell 直接連線。失敗時先嘗試其他公開來源。登入或特定資料源有必要時才考慮 Connection |
| Bucky GitHub、其他 Connections | 使用 `bucky://github.com/OWNER/REPO.git` 或 Bucky tools。Gateway 在實際操作時檢查該 bot 的 grant、資源與權限。舊的私有 clone 可執行 `git remote set-url origin bucky://github.com/OWNER/REPO.git`。Coding 發 PR 會在這次操作指定授權的 remote |
| 代管身分 | 啟用 `MACHINE_SESSIONS=1` 的新 bot 僅保存簽名 locator。Gateway 以 MachinePool 內的歸屬和位置為準，透過已登記的私人 doorbell 交付 15 分鐘的 machine session。發起要求的 HTTP 回應沒有 token。launcher 比對一次性 challenge，以 IPC 更新 Box，Desk 再驗證同一個 bot。睡過期限的 machine 一醒來就換新，不等 doorbell |
| CLI 子程序 | 持有本機隨機身分。Box 在請求送出時加入最長 5 分鐘的 OpenAI、Anthropic、Git、MCP、OTLP 或 preview 憑證，期限不超過 machine session。接近到期時並行請求共用一次續期。模型回應照常串流。只有沒得到回應的推論才會重送，見[網路中斷時](#網路中斷時) |

**安全範圍** 仍須把整台 machine 視為同一信任邊界。惡意程式可讀 workspace、呼叫當前身分有權使用的工具、把讀到的資料送上網，也可能竊取同權限程序的短期身分。隔離 bot、縮短 token 壽命與將 provider secret 存在 Vault 能降低風險。它們無法保證已授權資料不會外洩。過期檢查針對新請求與重新驗證，既有串流不會在到期秒數被強制中斷。

**驗收與上線** 在 `services/box` 執行 `npm run test:native`。它用已安裝的 Codex app-server 和 Claude Code、獨立暫存 home、合成帳號、本機 HTTP 及 WebSocket 上游，檢查 live search 工具、原生 Apps 請求、SSE 與 WebSocket 回覆。模擬端不查真實天氣，也不驗證私人 Connector。Gateway 測試另驗證 `alpha/search`、scope、撤銷與其他 bot 拒絕。新工具只要使用既有 provider API 範圍即可轉送。新的頂層路徑可能需要擴充。監控 `gateway.model_route_blocked` 和 `model.<route>.blocked`，以 provider、method 和 namespace 摘要比對，避免記錄完整 URL、參數與內容。

先更新 Gateway、Tools、Telemetry、Chat，再更新 Box 和 Sprite template。詳見 [Sprite 部署說明](../services/sprites/README.md#managed-machine-sessions)。個人主機仍需另接隔離的 VM provider，實機效能與跨環境一致性待驗證。

## 前期架構評估

以下是實作前的設計選項和風險紀錄。現行代管路徑以上面的第一版為準。

## 長期投資建議 · 安全性、速度和費用複評

**建議先做每個 bot 一個隔離環境，長效憑證與授權判斷留在環境外。** 本機用專屬 VM 或經驗證的同級隔離，雲端沿用一個 Sprite。讓 CLI 和 workspace 靠近，公開查詢維持原生路徑。使用者面對同一套操作，無須自己選擇部署模式。下面的登入方式比較是實作選項。個人與雲端環境都應達到相同的隔離要求。

### 哪些投資能沿用

1. **先縮小憑證風險。** 將整個 bot 環境視為可能被攻陷。沿用外部 Vault、bot grants 和隔離磁碟。優先處理 [Sprite shell](../services/sprites/remote.py) 取得的 `BOT_TOKEN`。現行 [bot token](../services/gateway/src/tokens.ts) 有撤銷世代，沒有內建到期時間。把長效機器身分移到 bot 程序不可讀取的信任邊界，避免允許同一環境憑既有 token 任意換發。分別簽發綁定 bot、用途、工作階段、資源及期限的權限，高風險操作由外部服務確認。單純過濾環境變數保護不了同權限可讀的檔案或代用服務。
2. **保留原生 CLI 與工具，驗證登入能力。** 原版 CLI 在隔離環境裡自行執行，不把使用者整份 home、瀏覽器 profile、SSH agent 或主機管理 socket 掛進去。使用者的原生帳號授權仍由 provider 管理。若某項原生能力要求可重用的登入留在同一環境，該登入仍有被使用或讀取的風險。驗證外部認證方式前，無法同時保證完整帳號功能和憑證不可讀。保留現有模型代理作過渡，按 provider、登入方式分別驗證。
3. **高風險任務按需另開乾淨環境。** 陌生 repo、依賴安裝、不可信 hook 可在一次性環境跑，僅帶入必要檔案。沒有長效身分和未授權的內網存取。輸出仍視為不可信，避免把可執行設定直接同步回原環境。若工作需要讀私人資料，另行限制能外送到哪裡。只要程式能自由讀取和外送同一份資料，就無法保證資料不外洩。

### 為什麼暫緩全面拆分 CLI 與 shell

[Claude Code 的 sandbox 範圍](https://code.claude.com/docs/en/sandbox-reference)不涵蓋所有檔案工具、hooks、local MCP、LSP 或部分 Git 操作。將 CLI 留在擁有秘密的主機仍可能讓不可信程式接觸秘密。[Codex app-server](https://learn.chatgpt.com/docs/app-server) 有實驗性的環境查詢介面，[OpenAI 自管 sandbox](https://developers.openai.com/api/docs/guides/agents-api/environments/self-hosted) 則由 OpenAI 執行 harness。這些介面尚不足以證明 Bucky 能將兩套原版 CLI 的所有執行路徑透明轉送。自行維護兩套遠端執行協定還要處理檔案同步、取消、背景程序、重試與上游版本變動。

### 速度與成本

[開啟本機試算頁](runtime-economics.html)可調整 bot 數、費率、開機時間、第二台運行占比與串行往返。下列數字用途各異，不能直接相加。

| 來源 | 結果 | 可以推論的範圍 |
| --- | --- | --- |
| 本次本機測試，Node 24.19，`services/chat` 的 `npm run latency -- --series --samples 160`，兩次各 160 輪 | Claude fixture 的 MCP 往返 p50 為 12.6 至 12.7 ms，Codex fixture 的同 session 首字 p50 為 30.2 至 31.0 ms | 使用測試 CLI 和本機 Worker，僅為 Bucky 既有訊息路徑基準 |
| 本次 [model bridge](../services/box/src/modelbridge.ts) 本機 HTTPS 測試，直連和經代理交替，預熱後每個大小各 240 對 | 8 KiB、256 KiB 請求到首段回應的逐對差值 p50 分別為 +0.081、+0.250 ms，p95 為 +0.140、+0.521 ms | 使用重用連線與本機假上游。未包含遠端 Gateway、Vault、relay、模型或第二台 VM，不能推論移除代理的線上收益 |
| [既有 production 量測](latency.md)，10 輪重用 process | 瀏覽器首字 p50 為 1.256 秒 | 既有小樣本，未測新架構。歷史 HTTP 喚醒休眠 Sprite 常見 2.3 至 2.4 秒，個別更慢 |
| 假設新增 20 次相依的跨機往返 | 每次多 5、50、150 ms 分別增加 0.1、1、3 秒 | 只計新增且無法重疊的等待。檔案留在同一環境，遠端交付整個工作，可減少往返次數 |

Bucky 12 月 1 至 16 日的歷史帳單分析記錄一般主機每醒著一小時約 US$0.047 至 0.059，較重建置的 bot 平均 US$0.102，Box 閒置約 US$0.039。帳單與 usage API 的 CPU、RAM 量到 2026-12-15 仍有兩倍落差，12 月 19 和 20 日已經一致。此處直接用歷史帳單的單位成本，未再加倍。[Fly 公開費率](https://fly.io/pricing/)依 CPU、記憶體及儲存各自計算，不能將上述綜合數字當固定單價。

- 一台每月醒著 60 小時的一般主機，以 US$0.059 計約 US$3.54。另加閒置等級第二台，跟著醒 60 小時增加 US$2.34，只醒 12 小時增加約 US$0.47，整月 730 小時增加 US$28.47。未扣移走的原工作量，另有休眠儲存、流量及平台費用。第二台若要實際編譯，應改用對應費率。
- [現有 Plus 超額費率](../services/gateway/src/meter.ts)為每個工作小時 US$0.15。若重負載機加一台輕量常駐於工作期間的機器，每開機小時約 US$0.141。每個計費工作小時只要對應超過約 1.064 小時的雙機開機時間，估計主機費就高於超額收入。這只衡量超額時段，沒有推算整體毛利。
- 同一模型、登入與工具迴圈下，多開 VM 本身不要求多呼叫模型。改用 API 按量計費、增加第二個 agent、重送上下文、快取失效或重試都可能增加模型成本，應分開追蹤每個成功任務的實際用量。

### 何時值得升級成雙環境

先在兩種主機各以測試帳號跑同一組任務，加入合成憑證和模擬外部目的地測試。驗證一般搜尋沒有無關的 Connection 請求，私有操作遵守 bot grant，拒絕、到期和撤銷確實生效。測試要包含 CLI、子程序、hook、MCP、檔案工具與 terminal。執行敏感工作時確認資料外送規則。對未知或不支援的流程清楚揭露限制。

僅在多一層隔離確實消除現有風險且不損及核心任務時擴大。依[既有驗收規劃](latency.md)分開冷、暖啟動，至少 100 對相同條件的請求比較首字差值，暖機 p50 低於 200 ms、p95 低於 500 ms。另量含工具任務的成功率、完成時間、每次成功的費用與總開機時數。這些目標尚待實測。

## 原生功能與登入方式的選擇

讓原版 Codex、Claude Code 繼續決定如何完成任務。Bucky 接上聊天介面、工作環境與一組額外的 MCP tools。**使用 Bucky 管理的 Connection 時才走 Connections Gateway。** 是否代理模型請求，由登入來源與部署環境決定，和一個 bot 有沒有設定 Connections 分開。

```mermaid
flowchart LR
  chat["Bucky 聊天介面"] <-->|訊息、串流、提問與核准| cli["原版 Codex 或 Claude Code"]
  cli -->|原生登入| provider["模型服務與帳號功能"]
  cli -->|公開網頁、公開 Git| web["公開來源"]
  cli -->|Bucky MCP 或指定的私有 Git| gateway["Connections Gateway"]
  gateway -->|檢查 bot grant 並使用 Vault 憑證| service["指定的外部服務"]
  cli -.->|獲准的代管或企業模式| inference["可選的推論 Gateway"]
  inference -.-> provider
```

每個模型 session 選一條推論路徑。原生搜尋可能由 provider 在伺服器端完成，圖中的公開來源代表 CLI 自己發出的連線。兩個 Gateway 可以部署在同一個服務，各有獨立的授權與故障處理。

個人主機和雲端共用 Box、Bot Home、版本更新、授權規則和 Bucky Connections Gateway。登入路徑依供應商功能決定。不同環境都要驗證原生登入狀態是否會暴露給不受信任的工作。多人可觸發時，另外核對實際執行身分及其可用資料。

衡量標準是同一個人、同一個帳號、同一版 CLI、同一模型、同樣設定與執行環境下，直接使用能完成的事，經過 Bucky 也能完成。增加工具或上下文就有可能改變模型的選擇，不能承諾逐字相同。應保留可用工具、使用者選擇、完整輸出與授權流程，並實測任務成功率。

## 從「今天永和氣溫」看三條路徑

| 任務 | 誰處理 | 何時需要 Bucky |
| --- | --- | --- |
| 公開天氣、文件、一般網頁、公開 Git repo | 原生 WebSearch、WebFetch、瀏覽器、shell、Git，依環境可用性選擇 | 一般查詢不需要 Connection。即使搜尋由模型服務執行，仍只需原本的模型身分 |
| 用已登入 Claude 或 ChatGPT 帳號的個人服務 | 原生 CLI 與供應商處理帳號 Connector、工作區政策與同意 | 保留該帳號的權限，不額外建立每個 bot 的授權 |
| 使用 bot 專屬 GitHub、Google 或自訂 API | Bucky MCP 或指定的 Git 通道呼叫 Gateway，Gateway 依 bot grant 使用 Vault 中的憑證 | 對每次操作驗證 bot、Connection、資源與權限。未授權時走既有 Review / Decline |
| 模型請求、串流與續接 | 直接走原生登入，或依部署使用獲准的推論 Gateway | 只有後者經推論 Gateway。兩種路徑都可以用 Bucky MCP |

公開查詢先讓 agent 使用它已有的能力，不強迫固定的工具順序。若原生搜尋逾時，可以讀公開來源。資料仍不足、有理由需要特定服務，或使用者明確指定私人資料源，才考慮對應 Connection。搜尋工具出錯本身不足以建立 meteosource 授權請求。已授權也不代表每次都要優先使用。

例如使用者要求「用這個 bot 的工作信箱」時，不能因為 Bucky grant 被拒就改查個人 Gmail。兩個來源同時存在時顯示來源與身分，無法判斷就詢問。Bucky 的撤銷只影響 Bucky 授出的存取權，無法阻止帳號本身仍有權做的事。

## 其他產品怎麼做

| 產品與一手來源 | 實際做法 | Bucky 可以採用的部分與界線 |
| --- | --- | --- |
| [OpenClaw 的 Codex harness](https://docs.openclaw.ai/plugins/codex-harness)、[原生狀態](https://docs.openclaw.ai/plugins/codex-harness/native-features)、[額外工具](https://docs.openclaw.ai/plugins/codex-harness/dynamic-tools.md) | 用 Codex app-server 跑原生 agent 迴圈，包括續接、壓縮上下文與執行工具。可選沿用使用者的 Codex 環境，外加可搜尋、有獨立命名的工具 | 最接近 Bucky。讓 CLI 擁有 session 與原生工具。在可用時讓額外工具按需出現，避免重複註冊及佔滿上下文。共用使用者環境也會共用敏感狀態 |
| [Zed External Agents](https://zed.dev/docs/ai/external-agents) | 透過 ACP 接外部 agent，登入、費用和資料處理由各自的 provider 管理。支援時可把 Zed 的 MCP servers 傳給 agent | 聊天介面能增加工具，同時讓 agent 自行更新。ACP 或其他 adapter 仍需支援雙向互動，可依 CLI 各自選協定 |
| [OpenAI 的 Codex 企業 Gateway](https://learn.chatgpt.com/docs/enterprise/connect-to-a-gateway) | Codex 保留 ChatGPT 登入，另帶一份 Gateway 身分。Gateway 驗證自己的憑證後移除它，將使用者的 ChatGPT 憑證與帳號資訊傳到指定的 OpenAI Codex 上游 | 有企業稽核需求可代理推論。Gateway 能看到 ChatGPT token，不能任意換帳號、模型供應商或改成 API key。此文件沒有授予第三方 SaaS 代收訂閱的權利 |
| [Coder AI Gateway](https://coder.com/docs/ai-governance/ai-gateway/auth) | 分開識別 Coder 使用者和上游憑證，支援集中管理或 BYOK，BYOK 時不自動切換到其他上游 | 可把使用量與操作人關聯，保留付款來源，避免失敗時靜默改用另一人的額度 |
| [Docker Sandboxes](https://docs.docker.com/sandboxes/credentials/injection/)、[Vercel Sandbox](https://vercel.com/docs/sandbox/concepts/credentials)、[Cloudflare Sandbox](https://developers.cloudflare.com/sandbox/concepts/security/) | 在 sandbox 外依目的地與規則補入憑證，讓執行程式碼的環境不必持有真實金鑰 | 適合特定 API 與私有 Git。隱藏金鑰仍容許程式透過代理行使權限。這些平台的功能無法直接推論到 Sprites，也不保證還原帳號登入 |
| [Anthropic Managed Agents](https://www.anthropic.com/research/managed-agents)、[OpenAI Agents 的環境安全設計](https://developers.openai.com/api/docs/guides/agents-api/environments/security) | 將憑證和執行不受信任程式碼的環境分開。Anthropic 由 MCP proxy 使用 session 可用的 Vault 憑證，OpenAI 也說明以外部代理或應用端工具處理秘密 | 適合 Bucky Connections。操作時驗證授權，將回應交給 agent。這種設計可以獨立於模型流量 |

這些案例解決的問題不同。OpenClaw、Zed 著重如何嵌入原生 agent。OpenAI、Coder 處理需要集中治理的推論。Sandbox 和 Managed Agents 的案例處理程式能看到哪些秘密。可以各取需要的部分。

## 登入方式直接決定可用能力

### Claude Code

- [Anthropic 的 MCP 文件](https://code.claude.com/docs/en/mcp)明載，只有生效中的 claude.ai 訂閱登入會載入帳號 Connectors。使用 `claude setup-token` 的 `CLAUDE_CODE_OAUTH_TOKEN`、API key 或第三方模型供應商時不會載入。即使曾經執行 `/login` 也一樣。WebSearch 能用、一般 MCP 能初始化，都不足以證明帳號 Connector 可以使用。
- [Anthropic 的產品整合與憑證條款](https://code.claude.com/docs/en/legal-and-compliance)區分平台提供原版 Claude Code 與第三方代收訂閱憑證。除另有協議，平台需遵循 Commercial Terms、保留原版與內建登入方式、由終端使用者自行驗證並直接負擔用量。開發者不得代收、保存或中介 claude.ai 憑證與 session token。建議暫停新增 Bucky 代收 `setup-token` 的登入，在確認適用協議後遷移。
- 若以自家產品呼叫 Claude API，依適用合約選用 API 或支援的雲端供應商。可研究 [Anthropic Linked Billing 的每客戶憑證](https://platform.claude.com/docs/en/manage-claude/oauth-apps/linked-billing/credential-for-each-customer)。API 路徑不會帶回 claude.ai 的個人 Connectors。代管原版 CLI 的條件仍須獨立確認。
- [Claude Code Gateway 協定](https://code.claude.com/docs/en/llm-gateway-protocol)指出，僅設定自訂 base URL 就會改變細粒度工具串流的預設值。保留 headers、beta flags、事件與錯誤格式，並和直連做對照。

### Codex

- [官方能力表](https://learn.chatgpt.com/docs/pricing)列出 API key 模式支援 Web search、MCP、Skills 與 subagents。Plugins 有限制，帳號 Connectors 不提供。把所有人切到 API key 會改變產品能力。
- 有企業需求時才採用[官方雙重驗證模式](https://learn.chatgpt.com/docs/enterprise/connect-to-a-gateway)。例如 `requires_openai_auth = true` 搭配獨立 Gateway 身分。這條路徑仍有 CLI 自己的登入狀態，且 Gateway 需要妥善保護流經它的憑證。
- 第三方應用的 [Sign in with ChatGPT 開放範圍](https://developers.openai.com/siwc/token-sharing-open-source)與原版 CLI 登入、企業 Gateway 分屬不同情境。付費或遠端代管產品應先確認接入資格。依 [SIWC 條款第 3.1 節](https://openai.com/policies/sign-in-with-chatgpt-terms/)，使用 ChatGPT Plan scope 要求使用者控制 runtime、背景執行明確同意、他人活動不能觸發該使用者的訂閱用量，該功能亦不能要求付費升級。[Preview 文件](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations)也明列這條路徑不支援 hosted MCP 與 Connectors 等功能。
- Bucky 現有的 device flow、Vault、relay 未必適用 SIWC。上述條款不能直接套用到所有 Codex 登入，也無法證明現有流程已獲准。上線前應向 OpenAI 確認第三方代管、收費、token 保管、背景與多人觸發的適用方案。

以上為公開文件對設計的影響，沒有查閱 Bucky 與供應商的個別合約。

## 實作前的檢查與可能漏掉的能力

以下依目前工作區原始碼與本機 CLI 檢查，未以正式環境的私人帳號驗證。

| 觀察 | 影響與判斷 |
| --- | --- |
| [Box 的 model bridge](../services/box/src/modelbridge.ts) 改寫 base URL 並補上 bot 身分，[model proxy](../services/gateway/src/modelproxy.ts) 依 provider、method 與路徑群組決定是否轉送，部分請求還經過 [egress relay](../services/egress/src/relay.ts) | 永和天氣案例曾在 `/backend-api/codex/alpha/search` 收到代理 404，修改後該請求已能通過。即使整個 `codex/*` 可通，新頂層路徑、網域或協定仍可能失敗。一般 shell 對公開網站的連線不必沿這條路 |
| [Claude 登入 UI](../services/chat/web/src/ui/modelSignIn.tsx) 收取 `setup-token`，[Gateway](../services/gateway/src/modelauth.ts) 辨識並透過 [Vault](../services/gateway/src/vault.ts) 使用 | 一般原生工具、Bucky MCP 和帳號 Connector 需要分別驗證。之前測得的 Claude 工具可見性、Codex Apps 的初始化與工具清單均未證明能完成私人帳號操作 |
| [Codex adapter](../services/box/src/harness/codex.ts) 啟動 app-server。它處理 ChatGPT token refresh，其餘 server request 回 `-32601`。[Claude adapter](../services/box/src/claude.ts) 使用 `-p` 和 stream-json，未接入互動式權限詢問 | 本機 Codex 0.178.0 含實驗項目的 schema 有 10 類 server request，含舊版方法。部分工具需要提問、MCP elicitation 或取得核准。多數內建工具由 CLI 內部執行，不受此 handler 直接管控。即使網路全通，仍需把真的需要人回答的請求送到正確的人 |
| [登入設定](../services/box/src/config.ts) 以一個 `modelAuth.kind` 控制。兩個 adapter 都在 Gateway 模式一起套用 [Git 改寫](../services/gateway/src/modelproxy.ts)，將 `https://github.com/` 整段導向 [Git proxy](../services/gateway/src/gitproxy.ts) | 依原始碼推斷，公開 clone 也可能碰到 Connection 檢查，須 E2E 確認。把全域開關關掉也會一起拿掉代管 Git 設定。應讓私有 repo 可指定 Bucky 身分，公開 repo 保留 Git 原有行為 |
| [bot token 驗證](../services/gateway/src/tokens.ts) 與 [模型憑證租用](../services/gateway/src/modelauth.ts) 各有 60 秒相關快取。CLI 環境有 `BOT_TOKEN` | 集中管理有利撤銷，但不能保證即刻失效，兩個快取也不能直接相加當上限。長連線需另測。bot token 本身可行使權限，應限制用途、壽命與可用資源。現有代理的 timing 與 status 也無法單獨提供精確帳單 |
| [聊天權限](../services/chat/src/desk.ts) 與 [automations](../services/chat/src/automations.ts) 容許其他人或事件觸發工作 | 即使 bot 沒有 Bucky Gmail grant，共用的原生帳號仍可能讀取個人 Gmail。建立多人 bot 時應顯示執行身分與觸發來源，預設使用適合共享工作的獨立身分，避免共用個人 session、記憶與資料 |

目前的 A9 要求使用者秘密不落在 bot machine。若在能執行任意 shell 的同一個 Sprite、同一 OS 使用者下直接存原生登入，程式可能讀取或使用該身分。磁碟加密也無法解決執行中的同權限存取。要同時保留 A9 與原生登入，應把登入留在使用者控制的環境，或另行驗證能隔離原生 agent 與工具執行的架構。後者需確認檔案、終端、瀏覽器、外掛和 session 仍能協作。

## 方案取捨

| 選擇 | 保留原生能力 | 秘密與治理 | 代價與建議 |
| --- | --- | --- | --- |
| 使用者自己的原版 CLI 直連，外加 Bucky MCP | 最高，依該帳號、CLI 和 host 互動支援 | 登入留在使用者環境。Bucky 可獨立撤銷自己的 grants，無法統管帳號原生操作 | 適合作為功能基準。需處理憑證可見性、主機離線、重登入、遠端連線與版本差異。只靠本機觀測難以精確對帳 |
| 原生登入加官方推論 Gateway | 支援的企業功能保留度高，仍要驗證串流與旁路服務 | CLI 和代理都接觸模型身分，多一個可稽核與故障的位置 | 企業有合約、稽核或用量控管需求時選用。增加網路跳數與運維成本 |
| 代管 runtime 使用獲准 API 身分，受限代理注入 key | 保留該 API 模式的原生能力，缺部分帳號功能 | 真實 key 可留在 Vault，代理可按客戶與 bot 限制用途 | 共享、背景工作首選。按 API 計價，需支援協定更新。Claude Code 託管須另符合產品整合條件 |
| 目前自管訂閱 token 與路徑代理 | 已知功能可逐項修補，登入方式與新路徑仍會造成落差 | 保留集中管理，擴大憑證託管責任和事故範圍 | 暫不擴大。先解決供應商授權及登入差異。放寬至任意 URL 注入 token 會增加憑證外洩與越權風險 |
| 將長效金鑰或訂閱 token 下發給 Sprite | 少一層轉送，但 token 類型仍決定可用功能 | 同權限程式碼可使用或讀取金鑰，破壞 A9 | 不採用。短效憑證能縮短曝險時間，仍須限制受眾與操作 |
| 攔截全機 HTTPS 或統一翻譯成另一種模型 API | 需追蹤所有協定、憑證信任、WebSocket 與工具語意 | 代理可接觸更多原始內容，事件遺失和故障影響面大 | 不作通用預設。若有特定 API 需求，限於明確目的地和協定 |

預設採相同隔離要求。需要長效憑證落在執行環境的登入方式，應先釐清威脅與功能取捨，尤其要避免將個人主機既有的 credentials 自動暴露給 bot。沒有證據顯示只靠一個通用 proxy 就能同時滿足這些條件。

## 建議落地順序

1. **先確認身分與觸發者。** 依 provider 分開設定登入來源、執行主機、付款方與允許的觸發方式。確認供應商授權，區分個人、共享與排程。既有訂閱登入需通知、取得同意後重新登入與撤銷舊憑證。避免自動切換其他帳號、付款方式或資料來源。
2. **拆開 Gateway 職責。** 保留 Bucky 的 bot 管理、MCP、Vault 和私有 Git。將模型代理設為獨立選項。分開 model、MCP、Git 的短效憑證，綁定帳號、bot、session、用途與有效期。由可信服務推導身分，每次取用 Bucky Connection 時驗證 grant 與目標資源。限制憑證注入的上游及 redirect，公開請求不帶 Bucky 憑證。
3. **讓原生 agent 繼續主導。** 延用 [Codex app-server](https://learn.chatgpt.com/docs/app-server) 和 [Claude Code CLI](https://code.claude.com/docs/en/cli-reference)。保留模型選擇、原生設定、工具、外掛與上下文管理。Bucky 工具有自己的名稱和描述，按需載入，縮短常駐指令。不自行重寫 provider 的 tool loop，不以工具名稱白名單決定新原生工具是否存在。
4. **補齊雙向互動。** 將提問、批准、拒絕、登入與取消綁定原 session 與有權使用者。保留串流、引用、附件、工具結果及錯誤。遇到未知互動明確提示，能交回原生介面就交回。不得假裝已取得使用者同意或完成裝置驗證。第三方服務故障、未登入、帳號無此功能和 Bucky grant 被拒要分別呈現。
5. **讓版本更新有對照。** 納入[現有 runtime 更新流程](runtime-updates.md)，每次 CLI 更新都比對 schema 與行為，先小範圍發布。代理以[官方 Gateway 相容性測試](https://learn.chatgpt.com/docs/enterprise/gateway-compatibility)為起點，觀察新增路徑與未知事件，避免把 proxy 拒絕誤報為使用者沒連接服務。

## 上線前如何驗證

對同一版 CLI 和同一登入方式各跑一次原生基準和 Bucky 版本。Claude 帳號登入與 API key 各有各的基準。模型輸出有隨機性，使用重複任務、工具實際結果與權限事件比較。以下是驗收計畫，尚未全部執行。

| 測試 | 通過條件 |
| --- | --- |
| 不設定任何 Connection，查永和即時氣溫、抓公開網頁、clone 公開 GitHub repo | 能完成原生基準可做的工作。天氣包含地點、資料時間與可核對來源。零無關授權請求 |
| 原版訂閱登入與 API 登入各自列工具，實際讀取一筆已同意的測試帳號資料 | 對照原生可用範圍。不能只看 HTTP 200、工具名稱或初始化。不能把登入模式差異報為斷網 |
| 兩個 bot 使用不同 Bucky grants、共用同一個外部帳號 | A 的 Bucky grant 僅 A 可用。B 不能靠替換 bot、session 或資源 ID 行使 A 的 Bucky 權限。原生帳號授權另外標示 |
| 測試他人訊息、排程、撤銷、重新連線、進行中的串流 | 身分及付款來源可預期。記錄撤銷到失效的實測時間。排程與多人觸發符合該模式授權 |
| 測試 MCP 提問、允許與拒絕、取消、resume、subagent、外掛、長輸出與附件 | 對話不掛住，核准只送到有權的人，回應內容不被截掉。上游錯誤保持可辨識 |
| 單獨關閉 Connections 服務、推論代理或公開搜尋 | 個人直連的原生任務不依賴 Connections 啟動或健康檢查。Bucky 私有操作於授權失敗時停止。避免重複執行有副作用的工具 |

記錄任務成功率、不必要的 Connection 請求、工具呼叫失敗原因、首個可見 token 與任務完成時間的 p50 / p95、授權撤銷延遲。以相同地區、版本與工作負載測量，分開冷啟動與暖啟動。只收必要且去識別的診斷資料，避免記錄 token、私人內容或完整帶參數 URL。本次沒有足以量化延遲、成本或可用性差異的同條件比較數據。
