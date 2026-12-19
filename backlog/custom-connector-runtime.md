# 通用 Custom Connector runtime

狀態為 backlog。目前 Gateway 只呼叫已實作的 provider 和 operation，維持現有 Meta Ads、Stripe 申請與 GitHub、Slack、Google 整合。

## 使用情境

Bot 查不到適用的 connector 時，可以根據 API 文件提出一份可供檢閱的定義。Owner 在獨立畫面確認服務、用途和最小權限，完成授權後，原對話可繼續呼叫。使用者無需等待平台上架 marketplace。

## 驗收條件

- 宣告 destination、method、path、輸入輸出 schema 與 auth 類型。Gateway 驗證目的地與 credential 的關係，限制 redirect、DNS 變動、內網目的地、回應內容與大小。
- 設定、對話、錯誤、log、box 都不含 secret。Gateway 綁定 account、bot、connector 與核准範圍，執行前重查權限。變更目的地或擴權需重新核准。
- 延用 request_connector、list_settings、call_connector 及 Connections。測試同 session 的授權、暫停、恢復、移除和跨 bot 拒絕。
- 用未預先寫過的測試 provider 走完一次申請到讀取，再測未授權寫入、惡意回應及撤銷。
