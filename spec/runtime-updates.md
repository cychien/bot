# Bucky 的 box 與 harness 更新

**CI 通過 → 手動發布一次 → 所有 machine 自動更新。** 每次發布只有一個目標版本。每台 machine 各自下載，等工作安全結束後切換。忙碌、離線或休眠的 machine 都不會擋住其他機器。

## 如何發布

1. 等 `main` 上要發布的 commit 通過 [validate](../.github/workflows/validate.yml)。既有的 Worker deploy 與 skills 更新照常執行。Merge 不會發布 runtime。
2. 到 GitHub Actions 選 [Release runtime](../.github/workflows/release-runtime.yml) 的 **Run workflow**，選 `main`。第一次保留 **box** 勾選。要統一 Claude Code 或 Codex 版本，就填入該 CLI 的完整版本號，例如 `2.1.352` 或 `0.178.0`。這些數字只示範格式。
3. 以後要單獨升級某個 harness，取消勾選 **box**，只填該 CLI。空白欄位沿用上次發布的版本。從未指定過的 CLI 會保留 machine 原本的安裝。相同內容重發不會增加 revision。
4. 在 Gateway 的 [Runtime updates](https://gateway.hirebucky.com/admin#runtime) 查看目標版本、每台 machine 正在執行的 box commit、Claude Code 與 Codex 版本、狀態和最後回報時間。重新整理取得最新資料。

Workflow 透過 [GitHub Actions API](https://docs.github.com/en/rest/actions/workflow-runs#list-workflow-runs-for-a-workflow) 查驗這次選定 SHA 的 `main` push CI。只有成功才會進入 production job。[發布腳本](../scripts/release-runtime.mjs) 會打包 box、檢查 import、從官方 npm registry 解析 Linux x64 套件、驗證 digest，在隔離的 HOME 核對版本和 CLI 初始化協定。這些檢查不送 model prompt。

發布者用 Ed25519 簽署 revision 和三個元件的版本與 digest。先存 box 和簽過的歷史紀錄，最後才更新 R2 的 `runtime/current.json`。因此發布中途失敗時，machine 仍能取得原目標。發布工作在 GitHub Actions 串行執行。

## 首次啟用

- 在受控環境建立一組 Ed25519 金鑰。可用 `openssl genpkey -algorithm ED25519` 產生 PKCS#8 PEM，由 secret manager 保存私鑰。從私鑰檔匯出公鑰可用 `openssl pkey -in <私鑰檔> -pubout -outform DER | openssl base64 -A`。
- GitHub production environment 設定 `RUNTIME_SIGNING_KEY`，內容為 PEM。設定 `CLOUDFLARE_ACCOUNT_ID` 與具備目標 R2 bucket object 讀寫權限的 `CLOUDFLARE_API_TOKEN`。將 environment 的 deployment branch 限制在 `main`。
- Gateway 設定 `RUNTIME_PUBLIC_KEY` 為上面的 base64 公鑰，部署 [Gateway](../services/gateway/src/runtime.ts) 與 [Chat](../services/chat/src/desk.ts)。Gateway 的 `RUNTIME` binding 使用既有 `chat-files` bucket 中獨立的 `runtime/` 前綴。保留這個前綴，不套用附件的到期規則。
- 從核准的 commit 建立一次 [新 template](../services/sprites/README.md#the-bot-template)，將 Gateway 的 `BOT_TEMPLATE` 指到新 checkpoint。新 machine 從 template 的基準版本啟動，再向 Gateway 查詢目標。
- 舊 machine 沒有 launcher。從同一個 commit 執行 `python3 services/sprites/bootstrap.py bot-garden project-blog`，將範例名稱換成實際機器。它只在醒著的 machine 放入基準版本並備份與更新 wrapper。休眠時顯示 deferred，下次醒來再執行。既有工作繼續跑，等 service 下次啟動才接管。單純從 suspend 恢復舊 process 不會重新讀取 wrapper。之後每次發布都不需要 SSH 或重建 template。

## Machine 如何切換

[Launcher](../services/box/src/runtime/launcher.ts) 是固定的 service 入口。它持有 doorbell 和子程序，讓 Desk 在交接時仍可喚醒 machine。box、CLI 與 skit checkout 分開存放，更新 skills 不會改變執行中的 runtime。launcher 和 Node 本身的維護屬於基礎環境更新。

- 啟動、喚醒和重新連線時查詢 Gateway，短時間內重複事件會合併。持續運行時約每 10 到 11 分鐘查一次。發布不主動喚醒休眠 machine。
- Gateway 檢查 bot token、machine 歸屬和 release 簽章。machine 只可讀取目前目標、下載該版 box 並回報自己的狀態。CLI 直接向固定的官方 registry 下載，不轉送 bot token。
- [安裝程式](../services/box/src/runtime/artifacts.ts) 在暫存目錄串流下載、限制大小並驗證 box 的 SHA-256 或 CLI 的 SHA-512。解包與預檢通過才把內容移入版本目錄。切換前再次查詢目標，若已被其他發布取代就改抓最新版。
- box 等待 turn、背景工作與後續回覆、terminal、附件、setup、同步、land 和未確認的 journal 記錄完成。Desk 再檢查已派出的 turn 和 terminal，允許時關閉舊連線。舊 box 收到關閉通知後再次確認本機安全。交接時新到的訊息會排隊，重連後由既有 journal 和 turn ID 去重。
- 新 box 在取得 Desk 的 welcome 前不處理訊息。啟動成功才以原子 rename 記錄新版本並放行訊息。啟動退出或 20 秒內沒就緒，launcher 會改回上個版本，記住失敗的 revision，避免循環重試。只對尚未接手工作的試啟動程序設定此期限。已接手工作後的一般 crash 由原有 service 重啟與 journal 恢復機制處理。
- 單獨更新 CLI 時，只等待受影響的 harness 釋放 writer。既有 box 和另一個 harness 可以繼續服務。替換 adapter 後重新讀取 Claude Code 的 initialize 回覆或 Codex 的 [model/list](https://developers.openai.com/codex/app-server/) 分頁。下一次使用原本的 session 或 thread ID 接續。版本更新不會改變帳號的 model 權限。
- 若 artifact 驗證、import 或 CLI 啟動預檢失敗，舊版繼續服務。切換失敗時保留原版本和使用者資料。這套機制不會還原已寫入的使用者檔案。後續 box 版本須維持與先前 journal 格式及 launcher 協定相容。

| Admin 狀態 | 意義與處理 |
| --- | --- |
| Awaiting setup | 還沒有收到 launcher 回報，先確認它已接管 service |
| Pending | 已有更新的 release，等待 machine 下次查詢 |
| Downloading / Waiting for idle | 正在下載驗證或等待工作結束，無需手動重啟 |
| Starting | 舊版已安全退出，新版正在試啟動 |
| Up to date | 正在使用這次發布的版本 |
| Update failed | 檢查 Gateway、下載、磁碟空間與預檢 log，下次查詢會再試 |
| Rolled back | 已回到先前版本。修正後發布新 revision |

## 參考做法

- [GitHub Actions runner](https://github.com/actions/runner/blob/main/src/Runner.Listener/SelfUpdater.cs) 先準備更新，再等 job dispatcher 完成工作。Bucky 同樣把耗時的下載移到交接之前。
- [GitLab Runner](https://docs.gitlab.com/runner/commands/#signals) 提供等待現有 job 結束的 graceful shutdown。Bucky 透過 Desk 和本機共同確認可以交接。
- [Temporal Worker Versioning](https://docs.temporal.io/worker-versioning) 讓執行中的 workflow 留在原本版本。Bucky 將這個原則用在 turn、背景工作和 terminal。
- [Coder templates](https://coder.com/docs/templates/managing-templates) 將 workspace 的啟動與版本更新分開處理。Bucky 保留原本的磁碟與 session，讓休眠 machine 醒來再追上版本。
- [Claude Code](https://code.claude.com/docs/en/setup) 可以在背景取得新版，之後啟動時使用。受管的 box 固定使用核准的 CLI 路徑，讓同一個工作留在同一版本。
