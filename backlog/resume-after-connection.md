# Connection 授權成功後自動續做

狀態為 backlog。

## 使用情境

使用者請 bot 監聽 Slack 頻道。Agent 發現缺少 Slack Connection，提供設定連結。使用者完成授權後，原本的 Agent 自動回到同一個 session，確認權限、建立 Trigger 並回報結果。使用者不必再傳「接好了」。

## 驗收條件

- 只喚醒明確等待該 Connection 的工作。保留 account、bot、session、Agent 和未完成的需求，換 machine 後仍可續做。
- Gateway 確認授權成功且 Desk 已更新連線狀態後，再排入原 session。若 session 正在執行其他工作，依序處理。
- 續做前重查 Connection 的啟用狀態與授權範圍，並確認哪些步驟已完成。重複 callback 或使用者先手動續做都不會重複建立 Trigger 或 Routine。
- 取消、失敗、撤銷或不相干的授權不會觸發續做。若使用者已取消工作或刪除 bot，不再啟動。
- 在 dev 用模擬 Slack 驗證從授權到收到第一則頻道事件的流程，並涵蓋其他 provider、跨 bot 和多個 session 的隔離。
