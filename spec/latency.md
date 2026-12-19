# Chat latency

2026-12-19 在同一台機器測試，Node v24.19.0。目標是找出平台能縮短的等待時間。CLI 啟動、模型與網路等待、tool 往返和串流送達各自量測，避免把模型的波動算成架構改善。

## 真實模型的小樣本

使用 Codex 0.178.0、本機登入、GPT-6 Luna、low effort，要求每次只回覆 `OK`。同一個隔離的測試 bot，透過 WebSocket、Miniflare Desk、box daemon 與真實 Codex app-server 執行。測試 thread 使用 read-only 和 ephemeral，沒有讀取實際專案或呼叫外部工具。下表以送出時間為起點，單位為 ms。

| 狀態 | 收到送達確認 | box 送出 turn/start | 收到第一段文字 | 收到完成訊息 |
| --- | ---: | ---: | ---: | ---: |
| 首次啟動 CLI | 17 | 221 | 2962 | 3082 |
| 原 session 第二次 | 11 | 11 | 1158 | 1300 |
| 原 session 第三次 | 9 | 9 | 934 | 1112 |

透過本機測試 adapter 對 app-server 訊息加時間戳。從送到 Codex 到它第一次輸出文字，三次各約為 2740、1141 和 922 ms，包含 CLI、網路和模型等待。這段時間會波動。已預熱的測試裡，平台在送入 Codex 前花了約 10 ms。冷啟動包含測試 adapter 的啟動時間。

另用相同 prompt、模型與 effort 直接跑一次本機 `codex exec`，從 process 啟動到完成約 2802 ms。兩種 client 的初始化、工具和歷史不同，這筆只作參考。這組沒有經過遠端 Sprite、Gateway model proxy 和 Fly relay，也沒有量到瀏覽器繪製。樣本太少，無法推論 production p95。

## 本機 dev 連遠端 Sprite

2026-12-19，在 Chrome 透過 Vite、本機 Desk、Cloudflare Tunnel 和同一台 dev Sprite 測試。Codex 使用 ChatGPT 登入，帳號沒有 Claude 登入。模型固定 GPT-6-Luna，effort 為 Low，每次只要求回覆 `OK`。每個數字都從該次送出起算，單位為 ms。

| 瀏覽器量測 | Desk 確認 | box 接受 | Codex 開始 | 第一段文字 | 完成 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 修改前，新 tab | 38 | 未量測 | 未量測 | 9273 | 9273 |
| 修改前，同一 tab | 41 | 未量測 | 未量測 | 1873 | 1891 |
| 修改後，新 tab 已預熱 | 40 | 218 | 267 | 3278 | 3339 |
| 修改後，同一 tab 第二次 | 41 | 205 | 227 | 1938 | 2050 |
| 修改後，同一 tab 第三次 | 39 | 209 | 234 | 1823 | 1940 |

另一個可前後比較的量測來自 Desk 的事件時間。修改前同一 tab 的第二次由 Desk 收到訊息到 `accepted` 為 497 ms，到 `started` 為 546 ms。修改後兩次分別為 202 / 217 ms 和 207 / 231 ms。這一段縮短了約 0.3 秒。整體完成時間受上游影響，這組 warm 樣本沒有顯示總時間縮短。

原本 Gateway 設定的快取只檢查 Claude 登入，每個 Codex turn 都會等一次 `/v1/machine/auth`。修正後按 harness 查快取，能直接使用現有 process 的文字 turn 省略這一步。實測修改前兩次都查，修改後三次都沒有查。修改後的新 tab 從 focus 到送出約 7 秒，Codex 的 responses WebSocket 在送出前就已完成握手。這一組不代表立即送出或從休眠喚醒的耗時。另一次 WebSocket 握手中斷的測試在排隊時取消，已在 Desk 和 box 各加一個回歸測試。

## 隔離模型變因的回歸測試

在安裝好 chat 與 box 依賴的 checkout 執行。兩組都使用本機真實 WebSocket、Desk、box daemon 與測試 CLI，不需要 provider credential。

```sh
cd services/chat
npm run latency -- --samples 30 --output /tmp/bucky-latency.json
npm run latency -- --series --samples 160 --output /tmp/bucky-series.json
```

- 第一組每個 harness 交替使用新 tab、提前 150 ms focus 的新 tab、該 tab 的後續訊息、該 tab 的 tool 模擬。冷啟動指 CLI process，box 已在線。預熱等待不計入送出後的時間。
- 第二組每個 harness 各有一個 session，捨去第一個冷啟動樣本。Claude fixture 透過實際的 box MCP server 和 Worker 回查 Desk。Codex fixture 在相同 session 多次串流短回覆。
- `ack` 是送達確認，`firstText` 是第一個非空的 delta，`firstTool` 是第一次 tool step 通知，`complete` 是 bot 訊息。以上均從 client 送出時計時。`mcp` 是 fixture 內部從送出 list_settings 到拿回並驗證結果。不含外部 provider。
- 比較修改 Desk 訊息路徑前後的本機 p50 / p95，單位為 ms。桌面背景負載、CLI 啟動及 process 回收均會造成波動。Codex 預熱首字中位數在本輪增加 0.3 ms，未觀察到改善。

| 量測項目 | 每組樣本 | 調整前 | 調整後 |
| --- | ---: | ---: | ---: |
| Claude 冷啟動首字 | 30 | 76.5 / 81.9 | 60.5 / 64.0 |
| Claude 預熱首字 | 30 | 27.8 / 31.4 | 26.9 / 28.5 |
| Claude 同 session 首字 | 30 | 26.7 / 31.3 | 21.8 / 25.2 |
| Claude 首次 tool 通知 | 30 | 34.2 / 38.2 | 30.8 / 33.9 |
| Codex 冷啟動首字 | 30 | 76.4 / 89.2 | 70.1 / 76.1 |
| Codex 預熱首字 | 30 | 34.2 / 40.0 | 34.5 / 39.4 |
| Codex 同 session 首字 | 30 | 28.9 / 38.9 | 27.9 / 30.1 |
| Codex 首次 tool 通知 | 30 | 30.0 / 37.2 | 29.9 / 31.9 |
| 長對話 MCP list_settings 往返 | 160 | 16.2 / 19.9 | 12.5 / 15.0 |
| 長對話 Claude 含 MCP 完成 | 160 | 39.7 / 45.1 | 30.0 / 34.9 |
| 長對話 Codex 首字 | 160 | 36.0 / 40.6 | 29.9 / 33.9 |
| 長對話 Codex 完成 | 160 | 40.0 / 44.7 | 33.9 / 37.9 |

## 在 dev 或 staging 追蹤

每個裝置只追蹤自己送出的 turn。在 Chrome DevTools 的 Performance 面板檢查 `bucky.turn.ack`、`bucky.turn.accepted`、`bucky.turn.started`、`bucky.turn.first_text`、`bucky.turn.first_tool` 和 `bucky.turn.complete`。這些是 WebSocket 收到訊息的時間，沒有串流時以完整回覆作為第一段文字。Performance entries 的名稱不含 prompt、account 或 bot id。連線中斷或網頁切到背景會清除尚未完成的計時，避免把 replay 或背景分頁節流當成前景等待。

`ack` 是 Desk 確認收件。`accepted` 是 box 以 journal 記下接受該 turn。`started` 是 harness 通知開始處理，包含沿用 process 的每一個 turn。前兩者的差距可能包含排隊、網路、喚醒或準備附件的時間。從 `started` 到第一段文字可能還有 CLI、Gateway、網路、模型與 tool 的等待。僅憑 `started` 無法判定 process 是否重新啟動。

Gateway 透過既有 `gateway.call` 的 attrs 記錄 `gateway_ms`、`upstream_headers_ms` 與 `credential_source`。前者包含身份驗證、取得授權與準備上游請求。後者包含可能經過的 relay，到上游回傳 headers 為止。若使用 WebSocket 升級，它量到的是握手時間。來源區分本次向 Vault 取得、共用進行中的查詢、快取命中。這些欄位只存在於更新後有收到上游回應的 model 請求。收到 headers 和收到模型首字是兩個不同時間點。

遠端比較需固定帳號、低成本模型、effort、prompt、輸出長度、region 和網路。分開測冷 Sprite、已連線但 CLI 尚未啟動、預熱及同 session。以 client 的送出和收到訊息計算端到端時間，跨機器的 timestamp 不直接相減。

## Production 量測與發布

正式 chat Worker 在回覆送出後，透過 service binding 讓 telemetry Worker 非同步寫入現有 D1 `events`。local dev 使用獨立的 dev telemetry。staging 沒有設定這個 binding 時仍可查看瀏覽器 Performance。量測失敗不會讓 turn 重送。

- `chat.turn` 是 Desk 的時間。每個已派送並收到結束通知的 client turn 送一筆。`sent_ms` 是收件到派送，`accepted_ms` 和 `started_ms` 是從收件到 Desk 收到對應事件。未派送就取消的訊息不計入。重新派送保留最初派送的時間並標記 `replayed`。
- `box_*` 從 box 收到 frame 起算。`intake` 包含準備附件、取得設定及讓 process 接手前的等待。`first_text` 是第一次非空 delta。沒有 delta 時此欄留空。`cold` 表示收到 turn 才開 process，`prewarmed` 表示提前開啟後的首個 turn，初始化可能還沒結束。`reused` 是再次使用同一 process。`unknown` 代表缺少有效的 box 量測。
- `chat.browser` 由原本發送的前景頁面在收到完成訊息後透過同一條 WebSocket 回報。Desk 只接受一次。這是輔助量測，切到背景、重新連線、Desk 休眠、超過 128 筆待核對紀錄或完成後超過 30 秒可能沒有這筆。第一段文字缺少 delta 時以完整訊息為準。瀏覽器端不記錄繪製時間。
- 兩筆資料可經隨機 `attrs.sample` 對照。沿用 account 和 bot 的資料隔離，包含模型選擇、effort、token 數及數值計時，不含對話、tool 參數、原始 turn id 或 credential。只在同一時間來源內計算差值。
- `gateway.call` 的 `attrs.relay_id` 可和 Fly 的 `egress.response` 對照。HTTP 記錄回應 headers，WebSocket 只記錄 upgrade 的第一批回應 bytes，均從 relay 開始轉送時計時。`connected_ms` 是連上上游所花的時間，HTTP 重用 socket 時可能留空。已升級的連線可承載多輪，這些指標無法量出每輪純模型時間。

在 `services/telemetry` 執行下列指令。預設只印 SQL，加入 `--remote` 才會透過 Wrangler 查詢 production，需指定已獲授權的 account 和 bot。工具只回傳 1 到 168 小時範圍內的分組統計，延遲單位為 ms。

```sh
npm run latency -- --account "$ACCOUNT" --bot "$BOT" --hours 24
npm run latency -- --account "$ACCOUNT" --bot "$BOT" --hours 24 --remote
```

報表分開顯示成功和失敗，並區分重送、附件、工具及 process 狀態。每個欄位附有效樣本數。p50 和 p95 採 nearest rank。小樣本的 p95 很容易等於最大值。先看 `chat.browser` 中成功且 `reused` 的 `started`、`first_text` 和 `total`，再核對 `chat.turn` 和 `box_*`。若只有舊版 box 的 `unknown`，先更新測試 bot。

### 驗收方式

1. Worker 隨 main 的 deploy workflow 發布。Fly Egress 從相同版本的 `services/egress` 獨立發布。box 是 Sprite 上的 daemon，必須另外更新。只先更新授權的測試 bot，確認無進行中的 turn 或 terminal，保留原 checkpoint 供回復。驗收通過後才推廣至其他 bot 和新模板。
2. 使用 GPT-6-Luna、Low effort、同帳號、同一段只要求回覆 OK 的 prompt、相同歷史長度和工具清單，交錯執行原生 Codex 與 Bucky。隔開冷啟動、預熱第一輪及同 process 後續請求。記錄區域、失敗率、重送、輸入量與快取命中。前景測試重新連線時另記一次失敗。
3. 每一組至少 100 對樣本再評估 p95。對每對的首字耗時先相減，再算差值的 p50 和 p95。目標為 warm 送出至開始的 p50 低於 150 ms，首字相對原生的額外延遲 p50 低於 200 ms、p95 低於 500 ms。這些是目標，尚未有 production 實測結論。
