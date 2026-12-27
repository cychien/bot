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

### Compute hours 與休眠

Bot 的電腦從叫醒到睡著，整段都計入帳號的 compute hours，包含開機、連線、工作、等待下一則訊息和睡著的過程。同一個 bot 同時做的事只算一次。電腦開著就有成本，不論它在做什麼，所以由使用它的帳號負擔。

時數照這段時間的實際成本計算。電腦用掉的 CPU、記憶體和硬碟依[平台費率](../services/gateway/src/machines/sprites.ts)換算，每 US$0.12 算 1 小時。做一般的事，電腦開一小時約用 1 到 2 小時。輕的事用得更少，大量編譯或轉影片最多約 6 小時。

| 情況 | 何時開機 | 何時休眠 | 計入 |
| --- | --- | --- | --- |
| 有人在場 | 打開對話、開始輸入、送出訊息，或打開 terminal、螢幕、檔案 | 工作和輸入都停止滿 10 秒。回答還在眼前時等滿 60 秒，離開就立刻休眠 | 整段時間 |
| Routine 或 trigger 叫醒，沒有人在場 | 時間到或事件發生 | 工作一結束 | 整段時間 |
| 訪客打開 bot 分享的公開 preview | 打開網址 | 最後一個請求結束 30 秒後，由平台執行 | 整段時間 |
| [在雲端執行的程式](./primitives.md#先用程式檢查有結果才啟動-agent) | 不開機 | 不需要 | 每次 1 秒，每個程式每天另計 1 分鐘 |

- 捲動、重新連線、停在 Inbox 或設定頁都不開機，也不計入。
- 執行途中有人傳訊息、輸入、打開對話、螢幕或 terminal，這一次就改用「有人在場」的規則。
- 訪客叫醒電腦時不經過 pool。Box 醒來連上 Desk，Desk 沒有要這台電腦，就請 pool 去看平台的清單。何時開機、何時睡著都以清單為準，晚一點看也不會算錯。
- 每次分享後，訪客讓電腦開著的時間累計滿 1 小時，或帳號的額度用完時，pool 就關閉這個 bot 的公開網址，並在對話和 Inbox 說明。請 bot 再分享一次就重新開放，時間也重新計算。沒有這個上限，停在即時連線頁面的一個分頁就能讓電腦整天開著，owner 看不到，也停不下來。
- Preview 拒絕 Vite 的 live reload 連線，因為頁面是快照，不會更新。
- 雲端程式包含檢查、`batch_read` 和 `tools.run`。Cloudflare 對每個不同的程式每天收 US$0.002，正好是 1 分鐘時數代表的成本。同一個程式當天再執行不會重收，一個 bot 的檢查合起來算一個。電腦開著時已經在計時，所以不另計那 1 秒。
- 付費的 Plus 可以打開額外時數：方案的時數用完後 bot 繼續工作，每小時 US$0.20，隨下一期帳單付。預設關閉。Owner 自己選每月上限，第一個月最多 US$20，續訂成功後最多 US$100，到上限就停。用到方案時數的 80% 和開始收費時，各在對話和 Inbox 說一次。
- 額度用完時，bot 停在原地，雲端程式也不執行。平台的用量約 4 分鐘後才大致準確，pool 在電腦開著時每 3 分鐘讀一次。還沒讀到的時間先照這個 bot 最近 10 分鐘以上的用量估，所以帳號最多只會超出幾分鐘。
- 沒有人在時，一次用滿 5 小時的 bot 會停在原地，在對話和 Inbox 問 owner 要不要繼續。從電腦醒來或有人最後一次跟它互動起算。Owner 可以替每個 bot 改長、改短或不設限，不計時數的帳號預設不設限。這能擋下沒有人看見的無限迴圈。
- 電腦連續 5 分鐘每小時用掉 3 小時以上時，bot 在對話裡說一次，每天最多一次。
- 叫醒後 3 分鐘仍沒有回應的機器會直接休眠。通知 owner 後，間隔從 1 小時逐次加倍，最後每天試一次。
- 每小時的成本在 3 小時後定案，之後不再變動。Gateway 的 `/admin/costs` 按月列出定案的部分。

下列時間不計入，因為起因在平台：

- 開機超過 10 秒的部分，以及該睡了卻過 10 秒還沒睡著的部分。
- 為了裝新版軟體而多留的時間，最多 2 分鐘，每次發布一次。
- 搬離慢的 host，以及 pool 發現自己開著、帳號沒有叫醒的機器。帳號開始使用後就照常計入。
- 斷線後連不到 box 的時間。

休眠會凍住整台機器。Node 內建的 `fetch` 讓請求共用連線，凍結時若有回應還在路上，那條連線醒來後好幾分鐘都沒有聲音，後面的請求全部跟著等，有一次 routine 因此多等了 137 秒。睡超過約 400 秒時，閒置的連線也已經被對方關掉，醒來後的第一個請求會失敗。因此 box 的每個請求[各用一條連線](../services/box/src/freshfetch.ts)。Launcher 不隨發布更新，所以睡前由 box [等它的請求結束，再關掉它留下的連線](../services/box/src/rest.ts)。Box 在 hello 標上 `freeze` 後，pool 才會在工作一結束就讓它休眠。更新前的 box 仍多等 10 秒。

2026-12-25 用一台 dev bot 實測每次叫醒，成本依平台回報的用量和[公開費率](https://fly.io/pricing/)計算。當時的時數還照時鐘計入：

| 情況 | 樣本 | 計入 | 平台成本，US$ | 每計入一小時的成本，US$ |
| --- | ---: | ---: | ---: | ---: |
| 只打開對話，5 秒後離開 | 2 | 17 秒 | 0.00074 | 0.16 |
| 開始輸入，沒有送出 | 2 | 26 秒 | 0.00070 | 0.10 |
| 送出「Hi」，看完就離開 | 2 | 19 秒 | 0.00085 | 0.16 |
| 送出「Hi」，看完還留著 | 2 | 71 秒 | 0.0026 | 0.13 |
| 電腦上的檢查，沒有發現 | 8 | 5.0 秒 | 0.00017 | 0.12 |
| Routine 只回 OK，Codex | 4 | 8.4 秒 | 0.00032 | 0.14 |
| Routine 只回 OK，Claude Code | 2 | 10 秒 | 0.00046 | 0.16 |
| 每天整理待辦的 routine，工作 46 秒 | 1 | 68 秒 | 0.0021 | 0.11 |
| 雲端檢查，沒有發現 | 1 | 1 秒，當天第一次另加 60 秒 | 約 0.00002，每天另加 0.002 | 約 0.1 |

當天 32 次叫醒合計計入 954 秒，平台計費 1025 秒，少 7%：平台從恢復記憶體時就開始算，其中兩次還多花 10 秒才睡著。工作越吃 CPU，每小時的成本越高。每 5 分鐘一次的檢查放在電腦上，每月計入約 12 小時，平台成本約 US$1.5。同樣的檢查放在雲端，每月計入約 2.9 小時，平台成本約 US$0.2，這項依公開費率估算。

本機用 Miniflare、實際 box daemon、測試 CLI 和模擬 Sprite 重現。讓 CLI 延遲 10 秒回覆，調整前 box 要等 5 分鐘才回報閒置，從喚醒、重連到休眠共計入 302 秒。調整後首次連線即可回報狀態，完成後約 10 秒休眠。這組數字未包含遠端 Sprite 的啟動和休眠延遲。

## 從休眠喚醒

Bot 閒置後，MachinePool 會 suspend 它的 Sprite。下一則訊息要先等 machine 恢復、box 連回 Desk，才輪到模型。2026-12-23 以五台 Sprite 和本機 dev stack 量測，Codex 0.179.0、GPT-6.3-Astra、預設的 Medium effort，每次只送「Hi」。下表從 client 送出起算到第一段文字，單位為秒，括號內是最慢的一次。調整前是 main `6c6fe92`，36 則裡 20 則睡 5 秒、16 則睡 60 秒。調整後都睡 60 秒以上。「先打開」是打開對話 4 秒後才送出。

| 情境 | 樣本，前／後 | 調整前 | 調整後 |
| --- | ---: | ---: | ---: |
| 新對話，直接送出 | 9／21 | 11.0（22.9） | 5.9（7.7） |
| 舊對話，直接送出 | 9／21 | 7.9（10.6） | 6.0（8.1） |
| 新對話，先打開 | 9／21 | 6.0（8.7） | 2.9（4.3） |
| 舊對話，先打開 | 9／21 | 6.0（7.7） | 2.7（3.8） |

| 其他情況，調整後 | 樣本 | 送出到第一段文字 |
| --- | ---: | ---: |
| 睡 12 到 16 分鐘，直接送出 | 4 | 7.4（8.0） |
| 第三個以後的舊對話，process 已經結束 | 8 | 7.1（7.9） |
| Box 更新後的第一則 | 5 | 8.3（8.6） |
| 送出時正在休眠 | 20 | 7.9（10.0） |
| Claude Code，直接送出 | 4 | 5.3（5.8） |
| Claude Code，先打開 | 4 | 2.1（3.6） |

直接送出的 42 則，各段中位數為：等平台開始恢復 0.5 秒、恢復 2.1 秒、連回 Desk 並派工 0.9 秒、模型 2.5 秒。睡 12 到 16 分鐘時，恢復多 0.3 秒，重連多 0.5 秒，因為 machine session 過期要換新。模型的時間隨時段變動：同樣的「Hi」按小時分，box 開始到首字的中位數從 2.2 到 4.5 秒，超過 5 秒的占 0 到 31%。前後比較要在同一時段交錯量測。Dev 的每條連線都繞經開發者的電腦，production 不會，所以連線的部分會短一些。這批樣本不足以推論 production p95。

依 2026-12-18 至 22 日三台 dev bot 的逐小時用量，醒著閒置每小時約 US$0.053，近九成是記憶體，平均 2.12 GiB。平台算的是 machine 保留的記憶體，不是正在用的：2026-12-25 有一台 dev bot 只用 0.6 GiB，卻保留 5.7 GiB，閒置每小時約 US$0.13。休眠前的準備中位數 2.8 秒，最長 4.4 秒，每次約 US$0.00004。回覆早一點結束，抵掉了這段時間：一則「Hi」讓 machine 醒著的時間，中位數從 25.0 秒變成 22.1 秒，現在[整段計入](#compute-hours-與休眠)。拉長閒置門檻只幫得到短時間內的續談：同期 38 則停頓後才送出的真人訊息，停頓在 60 秒內的有 10 則，5 分鐘內 15 則，超過 15 分鐘的有 20 則。

### 偶爾特別慢的原因

都先在實際的慢回覆裡找到，再用對照實驗確認。

- **磁碟在網路上，一小塊一小塊讀很慢** 檔案不在記憶體時，每讀 4 KB 要 2 到 14 ms。Codex 每次啟動都把自己的資料庫檢查一遍，五台 machine 各花 2.4 到 12.7 秒，先一次讀完只要 0.07 到 0.16 秒。最慢的一則等了 20.7 秒，就是在等這個。它開第一條連線前還會逐一讀 225 個系統憑證，共 4.4 秒。
- **休眠會丟掉程式還在用的東西** Suspend 是 Linux hibernation，要有和已用記憶體一樣多的空閒空間，不夠時 kernel 會丟掉程式碼的分頁。醒來後再從磁碟一頁一頁讀回，一則回覆多等 2 到 5 秒。
- **模型連線睡過就斷** Harness 重連要握手，還要把整段對話重送一次。
- **Relay 沒有關閉被拒絕的升級** ChatGPT 拒絕一次 WebSocket 升級後，那條連線留著，兩個 bot 接下來的請求在上面 13 秒沒有人讀，其中一則等了 17.7 秒。Production 也有這個問題。
- **Pool 先問平台哪些 machine 在跑，才敲 doorbell** Pool 不在記憶體時才會這樣，但用的人少時幾乎每次都是。Dev 約多 0.9 秒。
- **Host 有快有慢，而且醒來總在同一個** 每 MB 從 1.4 到 3.5 ms 都有。743 次恢復全部回到原本的 host，所以慢的 bot 會一直慢。同一個 host 也會忽快忽慢：有一台 machine 連續 43 次喚醒，要讀回的記憶體一直是 820 到 831 MB，讀取卻在 20 分鐘內從每 MB 1.6 ms 升到 3.9 ms，之後又回到 1.9 ms。
- **睡得越久，平台恢復越慢** 三台 dev bot 的 250 次恢復，睡不到 1 小時的 209 次中位數 2.4 秒，1 到 3 小時的 24 次 3.0 秒，3 到 8 小時的 7 次 5.5 秒，超過 8 小時的 10 次 3.3 秒，其中最慢 9.8 秒。這段在平台內，只能靠減少要讀回的記憶體，以及打開對話時就先喚醒。
- **Doorbell 沒送達，之後也沒有再敲** 2026-12-24 dev 的網路中斷約三分鐘。Desk 把沒送達和還在排隊的都算進三次上限，pool 補敲的那次也沒送達，之後就沒有人再敲。那則訊息等了 4 分 57 秒，box 在同一個 bot 的排程開始後才連回。
- **平台偶爾要 10 到 30 秒才睡好** 這時送出的訊息要等它睡完。只在距離上一次休眠 20 到 40 秒時出現過，占 3.8%，隔 60 秒以上的 129 次都沒有。Doorbell 還沒得到回應時，Pool 不把 machine 當成閒置，否則超過 10 秒的喚醒會被 Pool 自己打斷，再等一輪。

### 做法

- **睡前先準備** Pool 要讓 bot 睡時，Desk 先請 box 準備（[rest.ts](../services/box/src/rest.ts)），連線還開著，這時來的訊息照常處理。Box 等啟動到一半的 harness 就緒，丟掉沒有程式在用的記憶體，把下一則會讀的小檔案讀回來，再向平台借到足夠的空閒空間，時間幾乎都花在等平台借出。有人在等名額時也照做，等的人多等約 3 秒，被請去睡的 bot 下一則少等 5 秒以上。
- **只丟確定沒人用的** 執行檔只丟沒有 process 對應到的分頁，其他檔案超過 128 MB 才清。曾改用記憶體壓力讓 kernel 自己挑，它把執行中的程式碼也丟了，回覆變成 9 到 13 秒。
- **要讀的檔案先一次讀完** Harness 以 `reads()` 說明自己會一小塊一小塊讀哪些檔案，box 在 harness 啟動時和 machine 醒來時先讀進記憶體（[readahead.ts](../services/box/src/readahead.ts)）。
- **模型連線寄放在 relay** 睡前 box 以 close code 4100 把上游那一半留給 egress relay，relay 代為回應 ping，醒來時憑 ticket 接回（[lines.ts](../services/egress/src/lines.ts)）。Harness 的 socket 從頭到尾沒斷，下一輪只送新增的內容。從請求送出到首字，接回的 25 次中位數 2.8 秒，重開的 5 次 3.5 秒，重開還要另加握手。連線最多用到開啟後 55 分鐘，ChatGPT 滿 60 分鐘會關閉。每則訊息能單獨解壓的連線才能寄放。Relay 或 box 有一邊是舊版時，和以前一樣重開。
- **接不回就先開好新的** 只為還有 process 的對話開。Harness 重連時直接接上。睡不到 15 秒的連線先 ping，1 秒內有回應就沿用。
- **先連線，不等 doorbell** 18 次喚醒裡，doorbell 在恢復後 162 ms 到 3.3 秒才送達。Box 每 50 ms 看一次時鐘，發現睡過就連 Desk，並在 hello 標上 `resumed`。Preview 或 shell 也會喚醒 machine，所以 Desk 若沒有要這台 machine，會以 `sleeping` 關閉連線。
- **確定有名額就先敲 doorbell** Pool 記得這個 bot 睡著而且還有空的名額時，邊敲邊讀平台的清單。記錯了平台會拒絕，再照樣排隊。
- **敲不到就繼續敲，敲到了沒連回就停** 敲不到多半是 machine 還沒醒，所以只要還有工作在等，Desk 就每 15 秒敲一次，第四次以後改成每分鐘。敲到了但 box 沒有連回時最多敲三次，因為醒著的 machine 仍有成本，之後等使用者按 Try again 或再送一則。回覆途中斷線時，先給 box 15 秒自己連回。一分鐘左右還連不到，Desk 在等待的那個對話說明，box 連回後收回 Inbox 的提醒（[model.ts](../services/chat/src/model.ts) 的 `nextRing`）。
- **設定沒變就直接派工** Hello 帶著 box 目前的設定 revision。與 Desk 相同時省去一次 `sync` 往返。
- **身分在醒來時就換** 15 分鐘的 machine session 在睡眠中過期時，launcher 在恢復後 50 ms 內要求新的，不等 doorbell。
- **為下一則訊息留好 process** Machine 閒著時，Desk 請 box 為下一個新對話待命一個 process。按 Stop 或更新 skills 後，box 立刻重開 process。Box 重新啟動後，Desk 請它先開好最近的對話。睡著的時間不計入閒置。
- **只留用得到的 process** 恢復時間隨記憶體增加，快的 host 每 GB 約 1.4 到 1.9 秒，慢的到 3.5 秒。Box 保留最近兩個對話和一個待命的 process，其他閒置 5 秒就結束。
- **連線由 pool 關閉** Pool 管理的 machine 只在休眠前由 Desk 關閉連線。Box 自己不再因閒置而離線，否則較長的休眠門檻省下了恢復時間，下一則訊息仍要等 doorbell 和重連。
- **搬離慢的 host** Pool 記下每個 bot 最近 5 次喚醒的時間。中位數超過 3.5 秒、已經睡了 30 分鐘、machine 上除了 box 和 harness 沒有別的東西在跑時，pool 用 cold stop 結束它，馬上再開機，然後讓它準備好再睡。平台會挑有空位的 host：9 次有 6 次換到快的、2 次中等、1 次慢的。對話和檔案都保留。實測從停下到開好 8 秒，連同再睡著約半分鐘、US$0.0004。每次只搬一台，7 天內同一個 bot 最多 3 次，之後仍然慢就在 admin 頁提醒。門檻也在 admin 頁，填 0 就不搬。剛睡著 30 秒內的喚醒和其實醒著的都不算進記錄，因為那不是 host 的速度。
- **平台自己讓它睡的沒有準備** Preview 的訪客或 SSH 喚醒的 machine，由平台在最後一個請求結束 30 秒後 suspend，因為 pool 看不到這些請求。原本是 5 分鐘，當時 dev 上 250 次休眠有 26 次是這樣。下一則約多等 0.5 到 2.5 秒，沒有另外處理。
- **試過但沒有採用** 降低 `vm.swappiness`、縮小 hibernation image、`memory.reclaim`、鎖住記憶體，都沒有讓喚醒變快或會丟掉用得到的東西。醒來後才把執行檔整個讀回也沒有比較快，因為大量讀取會拖慢同時進行的模型連線。

重現時不要密集地送。一個 ChatGPT 帳號在 35 秒內收到約 35 則就會回 429，Codex 不出聲地等到下一分鐘，首字變成 34 到 38 秒。用 `ssh <org>@sprites.dev logs <sprite> --no-follow` 讀取 `VM resumed in` 的耗時，讀 log 不會喚醒 machine，用 SSH 登入則會喚醒，離開後還會多醒一段時間。Machine 的 wall clock 在剛恢復時不準，分段計時要用 monotonic clock。分開測睡 1 分鐘、超過 15 分鐘和超過 1 小時的情況。

### 提早喚醒，晚點休眠

恢復需要的時間省不掉，所以讓它在使用者送出之前就開始。2026-12-23 在三台實驗機上以同樣的模型和「Hi」量測，單位為 ms，取中位數。打開對話和開始輸入走同一條喚醒路徑，量測時以後者代替。

| 情境 | 樣本 | 送出到第一段文字 |
| --- | ---: | ---: |
| 睡著時直接送出 | 9 | 6647 |
| 打開對話 2 秒後送出 | 9 | 5002 |
| 打開對話 4 秒後送出 | 9 | 2814 |
| 答完 35 秒後追問，已經睡著 | 9 | 6534 |
| 答完 35 秒後追問，還醒著 | 9 | 2328 |

2026-12-25 在同一台 dev bot、同一個小時內比較，兩項都拿掉和都保留各跑五輪，每輪從睡著開始。打開 4 秒後送出，第一段文字從 4.8 秒變成 1.7 秒。答完 35 秒後追問，從 4.4 秒變成 1.6 秒。保留的那組有一輪遇到 dev stack 重新載入，沒有算進中位數。

- **打開對話就喚醒** 切到一個對話、回到頁面或視窗都算打開。機器正為背景工作醒著時打開，也算有人來。重新連線、捲動、停在 Inbox 或設定頁不算。同一個 bot 10 分鐘內只因打開而喚醒一次，期間有人輸入或送出就重新計算。額度用完、模型限額中或還在建立的 bot 不喚醒。
- **答完多等 60 秒** 只在回答人的訊息之後，而且對話還在眼前時。Routine 和 rule 的執行不等。別的 bot 需要名額時，正在等的 bot 先讓出來。
- **等待也計入 compute hours** 電腦開著就有成本，所以這兩段等待和工作一樣計入帳號的時數。打開卻沒送出約 17 秒，多等一次最多 50 秒，平台成本各約 US$0.001 和 0.002。打字太快，來不及藏住喚醒：2026-12-18 至 25 日兩台 dev bot 上的 94 則真人追問，有 20 則在答完 10 到 60 秒之間送出，其中 15 則不超過 15 個字。2026-12-23 至 25 日的 38 小時裡，一台常聊天的 dev bot 工作 74 分鐘，這兩段等待約 60 分鐘。另一台多半執行長任務，工作 276 分鐘，等待約 7 分鐘。60 秒可在 gateway 的管理頁調整，不必重新部署。

## 機器畫面

2026-12-24 以本機 dev 連維吉尼亞的 Sprite，RTT 約 210 ms，畫面 2246x1720。

| 量測 | 結果 |
| --- | ---: |
| 按下滑鼠到畫面反應，30 次的 p50 / p95 | 314 / 391 ms |
| 捲動維基百科 | 34 FPS，3.9 Mbit/s |
| 靜止的畫面 | 不傳資料 |
| 換大小到畫面完全正確 | 1.1 到 1.2 秒 |
| Machine 醒著時打開畫面 | 2 到 4 秒 |
| Machine 睡著時打開畫面 | 5 到 7 秒 |
| Machine 正要睡時打開畫面 | 12 到 22 秒，要等平台睡完再喚醒 |

直接用 VNC 傳同樣大小的畫面時，捲動只有 4.4 FPS，卻要 13.4 Mbit/s。編碼器在模擬的 4 和 10 Mbit/s 線路上約 17 FPS，捲動停下後 0.8 到 1.3 秒內全部清晰。捲動時編碼佔 1.9 核，靜止時不用。反應時間的下限是到維吉尼亞的來回，只有把 machine 放到近處才能再縮短。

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
- `gateway.call` 的 `attrs.relay_id` 可和 Fly 的 `egress.response` 對照。HTTP 記錄回應 headers，WebSocket 只記錄 upgrade 的第一批回應 bytes，均從 relay 開始轉送時計時。`connected_ms` 是連上上游所花的時間，HTTP 重用 socket 時可能留空。已升級的連線可承載多輪，這些指標無法量出每輪純模型時間。`asks` 是為這次請求向上游開口的次數，0 代表接回寄放的連線。
- `egress.left` 記錄一條寄放的連線過了多久（`ms`）、最後如何：`taken up` 是 machine 接回，`closed` 是上游關閉，`too old` 是滿 55 分鐘，`too many` 是超過數量上限。
- Gateway 的 log 裡，`pool.woke` 是一次喚醒從 doorbell 到回應的耗時，`pool.moved` 是一次搬離慢的 host，附上搬移前的喚醒時間，`pool.move_failed` 是平台沒有讓它停下。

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
