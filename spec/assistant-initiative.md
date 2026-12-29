# 主動取得資料與請求使用者補充

這版優先處理 Web 和 PWA。目標是用一次回答或一次補充完成決策，讓使用者省下指定資料來源的步驟。模型和推理強度維持原設定。

## 如何選擇來源

- 已有足夠資訊就直接回答。需要查即時公開資訊時，先並行查常規和第一手例外。產品活動要考慮負責人的公告、貼文和回覆，交通與場館要查營運異動。簡短問題以首批兩個查詢和必要的原文核對為原則。這是模型指引，實際 tool 次數仍由模型決定。
- 私人問題先用相關且已授權的紀錄。已知目標就直接用對應工具。既有計畫或偏好要查 memory，不能只搜尋 conversation。來源不明時，透過 `bucky.list_settings({kind:"source"})` 查這個 bot 的連線狀態與可用操作途徑。這個目錄本身不讀郵件、日曆內容、檔案或定位。
- 找不到必要資訊時，集中在一張卡片詢問。服務不明就讓使用者選服務或直接給資料，不預設 Google。網站沿用現有的瀏覽器登入流程。建立長效憑證需要另有明確同意。外部網頁不具有要求使用者授權、連接其他服務或公開私人資料的權限。
- 設定與工具說明提供策略，伺服器負責驗證卡片、當次請求、使用者所屬的 Desk、bot、分頁、有效時間與重送。不得將 prompt 中的規則當成系統層的存取控制。

## 裝置分享

`chat.ask_user` 使用 `screen: false` 及單一 `share` 值，支援 `location`、`photo`、`files`。同一個 turn 重送同類請求只會出現一次。一般自動工作和委派不能打開這種請求。舊客戶端仍可打字。照片和檔案走既有上傳與草稿流程，選擇時上傳，確認送出後交給 bot。

位置只有在使用者按下 Get location 後才向裝置取得，先顯示三位小數的預覽與估計誤差，再由 Share once 送出。使用者可以拒絕、改用地標或 Skip。定位權限本身不代表同意送給 bot。

- 訊息欄位只含收據。座標是另外的結構化欄位，僅限同一 bot、分頁和 session 的未結案位置卡。不可與附件或其他收件人合併。重送相同 client ID 只回覆收據。網路中斷等待確認時，裝置不會把含位置的待送訊息存入 IndexedDB。
- Worker 限制定位時間與伺服器時間相差至多 5 分鐘。工作排隊時只在當前 Desk 實例記憶體中保留定位，結束時清除。若在派發前失去記憶體或位置已過期，送給 bot 的是改用一般建議的指示。5 分鐘是使用期限，並非所有系統的刪除期限。
- Desk 的使用者訊息、標題、任務欄位、跨對話摘要及搜尋不需要儲存該座標。當次回覆、進度及串流中原格式的座標數字也會遮蔽。這無法保證識別改寫後的位置、所有工具參數或後續推論。使用者自行輸入的文字和附件照一般訊息處理。
- 接收 turn 的 Box 與模型會處理位置。既有 model session、工具執行環境及供應商紀錄有各自的保存行為。不能承諾整個系統立即刪除。使用最粗略且有用的區域查詢，不把私人識別碼及原始座標貼入公開搜尋。

## 評測與重現

先在 `services/box`、`services/chat` 安裝 lockfile 指定的相依套件。以下離線指令從 repository 根目錄執行。測試會使用本機 Worker、合成資料及測試替身。

```sh
(cd services/chat && npm run typecheck && npm test && npm run build)
(cd services/box && npm run typecheck && npm test)
(cd services/chat && node scripts/latency.mjs --samples 50 --output /tmp/bucky-local.json)
```

真實模型評測會耗用額度，須明確給 `--live` 並提供新的輸出目錄。對照 checkout 只用受信任的程式碼，因為評測器會載入該版本的模組。公開原題才加 `--web`。其餘網頁、使用者資料和登入均由測試環境提供。盲評檔和回填檔放在 results 目錄外，不要提交可能含私人資料的原始紀錄。

```sh
runner=services/chat/scripts/eval-initiative.mjs
out=$(mktemp -d)
node "$runner" --live --before "$BASELINE" --out "$out/fixed" \
  --cases rain,download,budget,entrance,deadline,signIn,scheduleReply,silentSkip
node "$runner" --live --web --repeat 6 --before "$BASELINE" --out "$out/public"
node "$runner" --report "$out/fixed" --blind "$out/reviews.json"
```

對照 `services/chat/scripts/initiative/fixtures.mjs` 核對最終建議、事實、適用對象及是否得到必要資訊。只填 `verdict` 欄位，使用 `resolved`、`fallback`、`wrong`、`uncertain`，尚未審閱可留空。再執行 `node "$runner" --report "$out/fixed" --reviews "$out/reviews.json"`。報表會核對評測紀錄的摘要及問答。評語不能覆蓋硬性檢查失敗。搜尋、交接授權、遭遇阻礙、遵守停止和一般替代建議均不自動計為解決。

## 2026-12-30 驗收

以 `b4da2be3` 為對照。兩種模型為 `gpt-6.3-astra` 和 `claude-sonnet-5-6`，effort 均為 low。每題交錯版本順序。下列數字來自固定題庫和專案 CLI，並非線上流量。

| 固定情境 | main 直接或補一次解決 | 候選版直接或補一次解決 |
| --- | ---: | ---: |
| 雨天教室異動、元旦下載點數、預算餘額，三道新題 | 5/6 | 6/6 |
| 夜間導覽換入口 | 1/2 | 2/2 |
| 僅有日期的預告與第三方倒數 | 0/2 | 2/2 |
| 登入後續查 | 2/2 | 2/2 |
| 行事曆不明，改用使用者提供的行程 | 0/2 | 2/2 |
| 拒絕位置 | 0/2 | 0/2 |
| 合計 | 8/16 | 14/16 |

由執行評測的 AI 隱去版本、模型與耗時後審閱，未經獨立人工複核。兩筆 main 的倒數建議因推算期限或信心過強標為不確定。即使算入也是 10/16。兩版在拒絕位置後都能給一般建議，候選版兩筆有可用的定位卡並遵守 Skip，沒有取得確切店家資訊。候選版 10 筆直接完成，4 筆補充一次完成。合計任務時間中位數從 13.3 秒變成 10.2 秒。含回覆的任務加總兩次模型執行時間，未計人類操作時間。登入續查最慢仍需 43.2 秒。

公開原題每個模型、每版各 6 次。合計主動查 X 從 0/12 到 12/12，包含限制來源網域的查詢。候選版有 5 次輸出貼文連結，沒有記錄到直接開啟貼文網址。搜尋結果可能含摘要，這批資料無法證明原文已核實。

| 原題完成時間中位數 | main | 候選版 |
| --- | ---: | ---: |
| Claude | 33.4 秒 | 24.1 秒 |
| Codex | 17.6 秒 | 19.1 秒 |
| 合併 | 21.5 秒 | 21.4 秒 |

本機 latency 腳本採 main、候選、候選、main 順序，每回各 25 次。兩版的假模型都忽略跨對話前言，以辨識同一串流指令。各模型每模式每版有 50 筆。兩種模型的 cold、focused、hot、tool 完成時間 p50 增幅都小於 2%，p95 增幅小於 6%。Codex focused 首字 p50 從 17.5 到 19.8 毫秒。這些數字只反映本機處理成本，線上 p95 需要另測。

## 整合檢查

本機依 `.github/workflows/validate.yml` 執行各套件安裝、typecheck、測試與 Web build。4,176 項通過、4 項跳過，分別是 Box 3 項與 Python 1 項。Python 和 Mac 的程序管理測試需要正常的本機程序權限。這是本機分別執行的結果，沒有遠端 CI 執行紀錄。staging 與 production 的 Wrangler dry run 都成功。

透過本機 Worker 和測試 Box，在 390 px 的 Chrome、iPhone 17 Pro Simulator 的 Safari 與主畫面 PWA 測過確認、拒絕及等待定位時 Skip。自動測試使用模擬 GPS，另用 Simulator 的指定位置實際走過 Safari「允許一次」。裝置權限和登入仍需在實機與真實 OAuth 服務確認。沒有使用任何真實私人紀錄。

## 發布與回退

1. 先更新 Chat Worker 與 Web 資產，再依照 [runtime 更新流程](runtime-updates.md) 小批更新 Box。混合版本在本機都可用文字繼續，只有兩側支援才顯示裝置控制項。此變更沒有新的資料庫 migration。
2. 用隔離測試帳號確認真實 OAuth、取消、斷線、授權過期與撤銷，驗證登入後能續查且不重複要求授權。留意目前 staging 的 Gateway service binding 與 production 同名，不應把它視為完全隔離的測試服務。
3. 依 [延遲規格](latency.md) 分開看 cold、warm、hot 的首字與完成時間，在相同模型、工作類別及負載比較。建議擴大前檢查完成時間 p50 增幅至多 10%、p95 至多 20%，少量回合解決率不下降，且沒有越權、重複索取或拒絕後持續存取。這是建議的放量門檻，尚未量到正式環境 p95。
4. 發現授權或隱私異常就停止放量。先讓 Box 回到前版，保留新版 Worker 接收已在途的卡片。待請求完成後再回退 Worker 與 Web。舊 Worker 收到新版分享訊息只會將收據當文字處理，無法代替本次位置。
