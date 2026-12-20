# 通用 Custom Connector runtime

狀態為 backlog，暫緩擴充。先用 Gateway Vault 支援尚無官方 Connector 的服務。只有在實際需求超出通用 API request 的能力時，再評估 Custom Connector runtime。

Vault 方案由 owner 首次確認服務的 HTTPS hostname 並提供 key。Gateway 加密保存 secret，核對 account、bot、Connection 啟用狀態和完整 hostname 後才注入認證，Agent 不取得明文。不得跟隨 redirect 將認證送往其他目的地。更換 hostname 需重新授權。

同一 hostname 下新增 method 或 path 不逐項要求確認。首次授權時說明 Bot 可使用該 key 在服務端獲准的權限。既有 Connection 的授權範圍維持不變。

已實作固定 HTTPS JSON API，範圍與用法見 [Custom API](../spec/primitives.md#custom-api)。自訂 webhook、OAuth 及任意程式執行不在此版本。

## 使用情境

Bot 查不到適用的 connector 時，可以根據 API 文件提出一份可供檢閱的定義。Owner 在獨立畫面確認服務、用途和最小權限，完成授權後，原對話可繼續呼叫。使用者無需等待平台上架 marketplace。

## Custom Connector runtime 的原始驗收條件（暫緩）

- 宣告 destination、method、path、輸入輸出 schema 與 auth 類型。Gateway 驗證目的地與 credential 的關係，限制 redirect、DNS 變動、內網目的地、回應內容與大小。
- 設定、對話、錯誤、log、box 都不含 secret。Gateway 綁定 account、bot、connector 與核准範圍，執行前重查權限。變更目的地或擴權需重新核准。
- 延用 request_connector、list_settings、call_connector 及 Connections。測試同 session 的授權、暫停、恢復、移除和跨 bot 拒絕。
- 用未預先寫過的測試 provider 走完一次申請到讀取，再測未授權寫入、惡意回應及撤銷。
