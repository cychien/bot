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

- 第一組每個 harness 交替使用新 tab、提前 150 ms 開始輸入的新 tab、該 tab 的後續訊息、該 tab 的 tool 模擬。冷啟動指 CLI process，box 已在線。預熱等待不計入送出後的時間。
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

## 連線與預熱

2026-12-19 的 production 基線使用 GPT-6-Luna、Low effort。10 輪同 process 的瀏覽器首字中位數為 1,256 ms，每輪扣掉 box 內首字耗時後的差值中位數為 290 ms。另開 Chrome 連線，不呼叫模型，連續 10 次 WebSocket `ping` 到 `pong` 的中位數為 212 ms，`hello` 到 `ready` 為 213.5 ms。兩次測試的時間和路徑可能不同，不能把 290 減去 212 當作伺服器處理時間。

以下為本機 Miniflare 和測試 CLI 的對照，單位為 ms。各列的等待有重疊，不能相加推算正式站的首字。

| 情境 | 調整前 | 調整後 | 量測方式 |
| --- | ---: | ---: | --- |
| WebSocket 開啟到收到 snapshot | 216.2 | 0.3 | 在 open 後延遲 212 ms 送相容用的 hello，各 12 次取中位數 |
| 同頁閒置斷線後，送出到首字 | 363 | 39 | Chrome，模擬 300 ms 喚醒，輸入後等超過 600 ms 再送出。改前 1 次，改後連續 5 次取中位數 |
| 100 個連續 delta 從 box socket 轉送到 client | 9.3 | 4.8 | 每個約 1 KiB，各 13 批取中位數，測 Desk 吞吐量 |
| 同 process 的 Codex 首字 | 28.0 | 28.0 | `npm run latency -- --samples 20` 的 hot 組，nearest-rank p50 |

重連時，瀏覽器用 `?hello=info` 和可選的 `since` 提前要求同步。Desk 驗證 session 後立即回傳 snapshot 或缺漏事件，僅略過第一個相符的 hello。驗收時分別檢查空快取、有效游標、過期游標，以及舊 Desk 收到相容 hello 的情況，每次連線只應完成一次同步。

測試休眠時，讓 box 閒置到 WebSocket 中斷，保持聊天頁在前景。捲動和重新連線應不觸發喚醒。打開對話、開始輸入或選擇有效附件後，檢查 Gateway 收到 `intent` 且 doorbell 保留 session 的 harness。若立即送出，預熱可能尚未完成。另測設定同步期間切換 tab、關閉頁面或先送出，確認不會為失效的預熱請求開新 process。

### 工作時間與休眠

從 Desk 派送任務開始計時。最後一個任務、背景工作或 terminal 結束時停止。同一個 bot 同時跑多個任務，重疊時間只算一次。排隊、預熱、設定同步和閒置不計入額度。預設在工作結束且停止輸入都滿 10 秒後休眠，兩段等待可以重疊。回答完人的訊息後，只要還有裝置把這個 bot 的對話開在眼前，就等滿 60 秒才休眠，離開時立刻休眠。這段等待同樣不計入額度。休眠後立刻送出下一則訊息可能需要等候喚醒。

本機用 Miniflare、實際 box daemon、測試 CLI 和模擬 Sprite 重現。讓 CLI 延遲 10 秒回覆，調整前從喚醒、重連到休眠共計入 302 秒。調整後首次連線即可回報狀態，完成時累計 10 秒，約 10 秒後休眠，仍只計入 10 秒。另在 Chrome 驗證草稿不增加用量，連續四輪分別執行 3、2、3、2 秒，合計顯示 10 秒。這組數字未包含遠端 Sprite 的啟動和休眠延遲。

## 從休眠喚醒

Bot 閒置後，MachinePool 會 suspend 它的 Sprite。下一則訊息要先等 machine 恢復、box 連回 Desk，才輪到模型。2026-12-22 至 23 日以五台 Sprite 和本機 dev stack 量測，Codex 0.179.0、GPT-6.3-Astra、預設的 Medium effort，每次只送「Hi」。調整前後的 box 在不同 Sprite 上同時執行，睡 60 秒的各輪之間交換過 Sprite，各輪的調整後版本只差在模型連線的處理。量測時 dev 的 Desk 還是調整前的版本，所以新對話的待命 process 以睡前先開好的對話代替。下表從 client 送出起算到第一段文字，單位為 ms，取中位數。

| 情境 | 樣本，前／後 | 調整前 | 調整後 |
| --- | ---: | ---: | ---: |
| 同一個對話，睡 10 秒 | 8／7 | 6641 | 6413 |
| 同一個對話，睡 60 秒 | 13／22 | 8787 | 7014 |
| 同一個對話，睡 14.5 分鐘 | 2／3 | 60 秒內沒有首字 | 8199 |
| 新對話，睡 60 秒 | 15／16 | 11920 | 9086 |
| 按 Stop 後 4 秒再送出 | 6／9 | 6296 | 3121 |
| 本機測試 CLI，doorbell 晚 3 秒，machine 恢復後到首字 | 1／1 | 3030 | 30 |

調整前睡 60 秒的 13 次續談有 5 次超過 20 秒，其中 2 次 60 秒內沒有首字。另有 2 次是腳本先按過 Stop 才測的，process 已經重開，不屬於續談，首字 12.0 和 12.1 秒，沒有計入。有 trace 的 4 次都是請求送進了已失效的模型連線，harness 等 19 到 51 秒才重連。調整後的 22 次最慢為 13.9 秒。模型端的錯誤不在 Bucky 的控制內：調整後按 Stop 的 9 次有 1 次遇到 429，等了 19.8 秒；睡 10 秒的另外 1 次遇到過載，60 秒內沒有首字，沒有計入。

睡 10 秒的 16 次喚醒，各段中位數為送出到平台開始恢復 610 ms、恢復 2194 ms、恢復後到 Desk 派工 820 ms。其餘是 Codex 和模型的時間。dev 的 box 到 Desk 往返約 240 ms，production 約 68 ms，所以正式站的重連會短一些。這批樣本不足以推論 production p95。

帳號的工作時數從 Desk 派工算到這一輪完成，喚醒、閒置和待命的 process 都不計入。睡 60 秒後，這段時間的中位數在續談從 5.6 秒降到 3.4 秒，在新對話從 8.1 秒降到 5.4 秒。

機器成本由平台負擔。依 2026-12-18 至 22 日三台 dev bot 的逐小時用量，醒著閒置每小時約 US$0.053，近九成是記憶體，平均 2.12 GiB。一次喚醒加休眠約 US$0.0004，等於閒置約半分鐘。實驗機上從喚醒、回答到再睡著每次約 US$0.0008 到 0.0010，調整後沒有比調整前高。拉長閒置門檻只幫得到短時間內的續談：同期 38 則停頓後才送出的真人訊息，停頓在 60 秒內的有 10 則，5 分鐘內 15 則，超過 15 分鐘的有 20 則。

- **先連線，不等 doorbell** 18 次喚醒裡，doorbell 在恢復後 162 ms 到 3.3 秒才送達。Box 每 50 ms 看一次時鐘，發現睡過就連 Desk，並在 hello 標上 `resumed`。Preview 或 shell 也會喚醒 machine，所以 Desk 若沒有要這台 machine，會以 `sleeping` 關閉連線。
- **設定沒變就直接派工** Hello 帶著 box 目前的設定 revision。與 Desk 相同時省去一次 `sync` 往返。
- **身分在醒來時就換** 15 分鐘的 machine session 在睡眠中過期時，launcher 在恢復後 50 ms 內要求新的，不等 doorbell。
- **醒來先開好新的模型連線** 舊的 WebSocket 睡過之後常常看似開著，卻不再有資料，harness 會在上面等數分鐘。睡 14 秒以上的 17 次喚醒，沒有一條在 1 秒內回應 ping，所以睡超過 15 秒就直接關閉。睡 12 秒以內的 23 次有 14 次回應，沿用比重連快約 0.5 秒，所以短睡先 ping，1 秒內有回應才沿用。Box 一醒來就向上游開好新的連線，harness 重連時直接接上。
- **為下一則訊息留好 process** Machine 閒著時，Desk 請 box 為下一個新對話待命一個 process。按 Stop 或更新 skills 後，box 立刻重開 process。睡著的時間不計入閒置。
- **只留用得到的 process** 恢復時間隨記憶體增加，一般 host 約每 GB 1 秒，忙碌的 host 約 1.8 秒。Box 保留最近兩個對話和一個待命的 process，其他閒置 5 秒就結束。
- **連線由 pool 關閉** Pool 管理的 machine 只在休眠前由 Desk 關閉連線。Box 自己不再因閒置而離線，否則較長的休眠門檻省下了恢復時間，下一則訊息仍要等 doorbell 和重連。
- **恢復持續偏慢才冷重啟，不必定期做** 同一台 Sprite 的恢復時間可能連續一天以上停在 4 到 7 秒，原因不明。這不是累積出來的：2026-12-22 凌晨，三台已開機 20 小時到 3 天的 bot 在幾小時內一起變慢，連續睡醒 74 和 93 次的兩台實驗機則沒有。`sprite stop <sprite> --cold` 再 `sprite start <sprite>` 之後，三台實驗機的恢復中位數各少了 1.1 到 1.7 秒，同時段沒有重啟的兩台只少 0.1 和 0.35 秒。那三台 bot 則從 4.0 到 6.0 秒降到 1.1 到 1.3 秒，量測時 harness 還沒載入記憶體。這會結束 machine 上所有 process，對話和檔案都保留。
- **試過但沒有採用** Suspend 會丟掉大部分 page cache，但醒來時先把 harness 的執行檔整個讀回並沒有比較快。有讀和沒讀各 12 次，首字中位數為 6387 和 5932 ms，因為大量讀取會拖慢同時進行的模型連線。Codex 在新對話的第一則訊息前會先查詢建議的 plugin，dev 約需 0.8 秒，回應沒有可用的快取標頭，因此沒有代為快取。

量測時用 `ssh <org>@sprites.dev sprite suspend <sprite>` 立即休眠，再用 `ssh <org>@sprites.dev logs <sprite> --no-follow` 讀取 `VM resumed in` 的耗時。讀 log 不會喚醒 machine。Machine 的 wall clock 在剛恢復時不準，分段計時要用 monotonic clock，並分開測睡 10 秒、1 分鐘和超過 15 分鐘的情況。

### 提早喚醒，晚點休眠

恢復需要的時間省不掉，所以讓它在使用者送出之前就開始。2026-12-23 在三台實驗機上以同樣的模型和「Hi」量測，單位為 ms，取中位數。打開對話和開始輸入走同一條喚醒路徑，量測時以後者代替。

| 情境 | 樣本 | 送出到第一段文字 |
| --- | ---: | ---: |
| 睡著時直接送出 | 9 | 6647 |
| 打開對話 2 秒後送出 | 9 | 5002 |
| 打開對話 4 秒後送出 | 9 | 2814 |
| 答完 35 秒後追問，已經睡著 | 9 | 6534 |
| 答完 35 秒後追問，還醒著 | 9 | 2328 |

- **打開對話就喚醒** 切到一個對話、回到頁面或視窗都算打開。重新連線、捲動、停在 Inbox 或設定頁不算。同一個 bot 10 分鐘內只因打開而喚醒一次，期間有人輸入或送出就重新計算。額度用完、模型限額中或還在建立的 bot 不喚醒。
- **答完多等 60 秒** 只在回答人的訊息之後，而且對話還在眼前時。Routine 和 rule 的執行不等。別的 bot 需要名額時，正在等的 bot 先讓出來。
- **成本由平台負擔** 打開卻沒送出約 US$0.0006，多等一次最多約 US$0.0008。每天 20 則訊息加 20 次空開，一個月最多約 US$0.8。兩者都不計入帳號的工作時數。本機以真實的瀏覽器、Desk、MachinePool、Ledger 和 box，加上模擬的 Sprite 驗證：8 秒的任務答完後停在畫面上 25 秒，machine 醒著 33 秒，計入 8 秒。

## 跨 machine provider 的路徑

一般文字 turn 沿著兩條既有 WebSocket 從 browser 經 Desk 抵達 box，回覆原路送回。Desk 保有同帳號各 bot 的佇列、工作階段和多裝置同步。box 上的 CLI 另經 Gateway 連到模型服務，使用 ChatGPT 登入時還會經過 egress relay。這段耗時已包含在 box 首字時間裡。MachinePool 處理喚醒與容量，已連線時不用等它轉送每條訊息。

2026-12-19 從同一台電腦測試，app、gateway 與相應的 workers.dev 網址在 IPv4 和 IPv6 都回傳 SJC，首次 TCP 連線約 132 到 136 ms。兩個 Cloudflare 公開站點則回傳 TPE，約 8 到 11 ms。[Cf-Ray](https://developers.cloudflare.com/fundamentals/reference/http-headers/#cf-ray) 反映處理該 HTTP 請求的資料中心，無法據此判斷 Desk 的實際位置。已建立的 WebSocket 不會每輪重做 TCP 握手。

目前 Desk 的 `enam` 是帳號層級的初始偏好。[Cloudflare 只在第一次取得該 Durable Object 時考慮 locationHint](https://developers.cloudflare.com/durable-objects/reference/data-location/#provide-a-location-hint)。同一帳號可以有不同地點的 machine。先保留目前 placement，將來用隔離的新帳號交錯比較 browser 和 machine 近端、遠端及混用時的整體首字與工具往返。不要從 provider 名稱、cell 或單次登入位置推測距離。現行 Desk 的 hello 和喚醒仍依賴 Sprites 的 origin 格式，接新 provider 時需改用受信任的 machine 註冊資料。

### 減少重複查詢

在本機 workerd 以測試用 bot 身分呼叫實際 Worker 路由，對每次 Desk 或 Vault RPC 加入 40 ms 等待。每種各 7 次，表中為整條本機請求的中位數，單位為 ms。這些路徑分別使用，不能相加估算一輪的改善。

| 請求 | 調整前 | 調整後 | 省下的查詢 |
| --- | ---: | ---: | --- |
| box WebSocket upgrade | 91 | 43 | Desk 在接受連線時確認 bot 和 machine |
| 讀設定 | 86 | 44 | Desk 在讀取設定時確認 bot |
| 內建工具 list_settings | 89 | 43 | Desk 在執行工具時確認 bot |
| 附件權限檢查 | 89 | 44 | Desk 一次解析 bot 身分，未計入檔案傳輸 |
| ChatGPT 啟動設定 | 88 | 44 | Vault 一次回傳登入類型和帳號路由資訊 |

前四項針對一般帳號的 `bk1` token。Founder 的舊 token 原本就帶有 machine 對應，這四條路徑維持一次 Desk RPC。ChatGPT 的設定查詢適用兩者。登入授權、token 檢查及實際模型請求仍由 Gateway 處理。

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

### 解讀 chat.path

報表用既有的 `sample`、machine、時間和分組欄位配對同一輪成功且未重送的 `chat.browser` 與 `chat.turn`，逐輪相減再算分位數。缺少配對、重複記錄或負差值不計入相應欄位。

| 欄位 | 計算方式 | Production GPT-6-Luna Low，10 輪 reused 的 p50 |
| --- | --- | ---: |
| browser_desk_start | 瀏覽器收到 started 的耗時減去 Desk 收到 started 的耗時 | 250 ms |
| desk_box_start | Desk 從派送到收到 started 的耗時減去 box 啟動 turn 的耗時 | 68 ms |
| outside_box_first_text | 瀏覽器首字耗時減去 box 首字耗時 | 290 ms |

前兩項包含轉送和事件處理，無法直接換算成單向網路時間。首字和 started 是不同事件，兩者的分段耗時也可能不同。cold 時先檢查 `chat.turn` 的 `dispatch`，它包含等待 machine、可用執行名額和設定同步等派送前等待。

### 驗收方式

1. Worker 隨 main 的 deploy workflow 發布。Fly Egress 從相同版本的 `services/egress` 獨立發布。box 是 Sprite 上的 daemon，必須另外更新。只先更新授權的測試 bot，確認無進行中的 turn 或 terminal，保留原 checkpoint 供回復。驗收通過後才推廣至其他 bot 和新模板。
2. 使用 GPT-6-Luna、Low effort、同帳號、同一段只要求回覆 OK 的 prompt、相同歷史長度和工具清單，交錯執行原生 Codex 與 Bucky。隔開冷啟動、預熱第一輪及同 process 後續請求。記錄區域、失敗率、重送、輸入量與快取命中。前景測試重新連線時另記一次失敗。
3. 每一組至少 100 對樣本再評估 p95。對每對的首字耗時先相減，再算差值的 p50 和 p95。目標為 warm 送出至開始的 p50 低於 150 ms，首字相對原生的額外延遲 p50 低於 200 ms、p95 低於 500 ms。這些是目標，尚未有 production 實測結論。
