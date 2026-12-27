# Worktrees

2026-12-25

**目標**　同一個 bot 的幾個對話可以同時改同一個 repo。每個對話改自己的檔案、跑自己的 dev server、給自己的 preview 連結，互不影響。Claude Code 和 Codex 行為一致。

**前提**　對話之間完全平等。沒有主對話，也沒有負責分派工作的一層。任何對話都能自己開 worktree，也能接手另一個對話留下的工作。

**做法**　對話第一次要改某個 repo 時，用 `chat.open_worktree` 向 Box 要一個自己的 git worktree。之後的修改、測試、preview 和 PR 都在那裡進行。`~/work/<repo>` 是大家共用的參考，只讀。

**狀態**　已完成，並用真實模型在 Test 2 [實測](#實測)。公開的 preview 連結還沒開成功過，因為 Fly 目前不讓這個帳號把頁面設為公開。

## 原本的問題

所有對話都在 `~/work` 執行。在 Test 2 讓 Claude Code 和 Codex 同時改同一個 repo 的同一行，結果是：

- Claude Code 直接在共用資料夾切 branch、commit，之後打開這個資料夾的對話看到的都是它的 branch。
- Codex 注意到有別人未 commit 的修改，自己建了一個 worktree。但裡面沒有 `.env`，app 缺設定。它還註冊了一個永久的 Sprite service 當 preview，要登入 Sprites 才打得開。

隔離與否取決於 agent 有沒有注意到，做法也每次不同。

| 共用的東西 | 不隔離的結果 |
| --- | --- |
| 檔案和目前的 branch | 一邊切 branch，另一邊的檔案跟著換掉 |
| Port | Vite 發現 5173 被占用會自動換到下一個。agent 仍開 5173 的話，測到的是另一個對話的 app |
| `localhost` 的 cookie | Cookie 不分 port。在 Test 2 的 Chrome 先後登入兩個 app，第一個 app 讀到的是第二個的 session |
| `git stash` | 所有 worktree 共用一份，在 B 執行 `git stash pop` 會拿到 A 的修改 |

## Orca、Claude Code 和 Codex 的做法

| | Orca | Claude Code | Codex app |
| --- | --- | --- | --- |
| 單位 | 一個 task 一個 worktree，由主 bot 交給 worker | 一個 session 一個。先在原資料夾讀，第一次編輯前才移進 worktree | 一個 chat 一個 |
| 位置 | repo 外的 workspace 資料夾 | `<repo>/.claude/worktrees/` | `$CODEX_HOME/worktrees` |
| 起點 | 可選，通常是 `origin/main` | 遠端的預設 branch | 選定的 branch，detached HEAD |
| `.env` 等檔案 | `.worktreeinclude`，另可用連結共用 `node_modules` | `.worktreeinclude` | `.worktreeinclude` |
| Port | 不分配。提供 `<名稱>.orca.localhost` 網址 | 桌面版會換到空的 port | 文件未提 |
| 清理 | 手動，或自訂規則 | 過期才清，有未存的修改就保留 | 保留最近 15 個 |

**採用**　Claude Code 的「讀取共用，編輯前才隔離」、三家都支援的 `.worktreeinclude`、Orca 的 repo 外位置和 `*.localhost` 網址，以及「有未存的東西就不刪」。

**不採用**　Orca 的主 bot 與 worker 分工，因為 Bucky 的對話要維持平等。用連結共用 `node_modules`，因為一邊安裝套件會改到另一邊。harness 內建的 worktree，因為兩家的位置和規則不同，而且同一段對話可以在 Bucky 裡換 harness。

## 設計

主要程式在 [services/box/src/worktrees](../services/box/src/worktrees/worktrees.ts)，畫面在 [Worktrees.tsx](../services/chat/web/src/Worktrees.tsx)。

### 取得 worktree

Box 的 `chat` MCP server 有一個工具，和 `open_screen`、`attach_file` 一樣由 Box 自己回答。網址裡有 session id，所以 Box 知道是哪個對話要的。

```
open_worktree({ repo: "brew-site", name: "fix-login" })                    新工作，從最新的預設 branch 開始
open_worktree({ repo: "brew-site", name: "fix-login-2", from: "fix-login" }) 新工作，從另一個 branch 開始
open_worktree({ repo: "brew-site", continue: "fix-login" | "#123" })       接續既有的 branch 或 PR
```

回答寫明資料夾、branch、起點 commit、port、網址、複製了哪些檔案，以及這個 repo 其他的 worktree。

- 位置是 `~/work/.worktrees/<repo>/<name>-<4 碼>`。放在 `~/work` 底下，`chat.attach_file` 才讀得到。放在 repo 外，套件才不會不小心用到共用資料夾的 `node_modules`。`.worktrees` 裡有一個內容為 `*` 的 `.gitignore`，所以 `~/work` 本身是 repo 時也不會看到它。
- 結尾的 4 碼讓移除後的資料夾名稱不會再出現。對話會記得自己用過的路徑，名稱重複的話，它會在同一個路徑改到別人的工作。
- 同一個對話用同一個 `name` 再叫一次，拿回同一個 worktree。一個對話要同時做幾件事，就用不同的 `name`。
- `name` 已經是別人的 worktree 或既有的 branch 時會拒絕，並說明要改用 `continue` 還是換名字。這樣不會不小心接到舊的工作。
- 新工作的起點是剛 fetch 的遠端預設 branch。fetch 失敗就用本機已有的版本，並在回答裡說明。
- `continue` 找的是目前在那個 branch 上的資料夾，不是同名的資料夾，因為 agent 可能在裡面換過 branch。資料夾被手動刪掉時，會從 branch 重新建一個。
- 要一個既有的 worktree 時，它的 branch 會更新到 GitHub 上最新的 commit，例如 Gateway 合進 PR 的 main。有自己的新 commit 或未存的修改擋著時不動它，回答會說差幾個 commit。
- 工作資料夾仍是 `~/work`，agent 用回傳的路徑工作。resume、transcript 和跨 repo 的對話都不用改。
- 沒有 remote 的 repo 也能用，起點是共用資料夾目前的 branch，回答附上做完後合併回去的指令。非 git 資料夾沒有 worktree，直接在裡面工作。
- 其他工具建立的 worktree 不會被接管。Branch 在那種 worktree 裡時，回答會說在哪個資料夾。

### 紀錄

每個 worktree 的紀錄是它自己 git 目錄裡的 `bucky.json`：id、要過它的對話、port、複製過去的檔案的 hash、最後使用時間，還有幾項只存在這裡的修改。只有 Box 寫這個檔案。branch 改名後紀錄還在，worktree 移除後紀錄一起消失，所以不需要另外維護清單。

### 平等的對話

Worktree 由最後一個要它的對話使用。其他對話可以用 `continue` 接手，只有使用中的對話正在工作時不行。

- 正在工作指執行 turn、有排隊的訊息、背景工作還在動，或 owner 開著它的 terminal。這時接手會被拒絕，回答會建議從它的 branch 另開一個。
- Git 不允許同一個 branch 出現在兩個 worktree。PR 的後續修復可能在另一個對話進行，所以一定要能接手。
- 被接手的對話在下一個 turn 開始前會收到一句提醒，寫明哪個資料夾已經由別的對話接手，以及要怎麼要回來。沒有這一句，它會憑記憶裡的路徑直接改下去。
- 對話換 harness 時，新的 harness 只拿到聊天紀錄，Box 會告訴它這個對話的 worktree 和 port。

### 執行環境

- **環境檔**　依 `.worktreeinclude` 複製。沒有這個檔案時，複製被 git 忽略的 `.env`、`.env.*` 和 `.dev.vars`，monorepo 子資料夾裡的也算，被整個忽略的資料夾（例如 `node_modules`）不看。共用資料夾沒有的檔案，從最近用過的 worktree 複製。只複製新 worktree 也會忽略的檔案，這樣 `git add -A` 才不會把 key commit 進去。
- **套件**　由 agent 照 repo 的方式安裝。在 Test 2 上，51 MB 的 Vite 專案有 npm 快取時 `npm ci` 花 1.1 秒，`git worktree add` 花 9 ms。
- **Port**　每個 worktree 保留 10 個，範圍 10000 到 19999。Preview 繼續用 4100 到 4998。
- **網址**　在瀏覽器用 `http://<name>-<4 碼>.localhost:<port>`，每個 worktree 的 cookie 才會分開。Vite 和 Next.js 預設都接受。這種網址只有 Chrome 和 curl 能解析，Node 和 Python 會 `ENOTFOUND`，所以回答裡同時寫明程式要用 `localhost:<port>`。

### Preview

| 用途 | 方式 | 能否同時多個 |
| --- | --- | --- |
| Agent 自己檢查 | 自己的 port 上的 dev server | 可以 |
| 在 bot 的螢幕上看 | 同一個網址，即時更新 | 分頁可以有很多個，但螢幕只有一個 |
| 給人開的連結 | `/preview` 的快照，每個 worktree 一個固定網址 | 可以 |
| PR review | `<repo>-pr-<n>`，維持現狀 | 可以 |

連結依 app 的資料夾決定，所以同一個 worktree 每次分享都是同一個網址，branch 改名也不變。Monorepo 裡每個 app 各有一個。移除 worktree 時一起關閉。

### 共用資料夾

- [Bucky 的規則](../services/box/src/bucky.ts)說明它只讀，修改前先呼叫 `open_worktree`。`git pull` 可以，因為讀到的 code 才會是新的。
- Coding 的 `pull.ts` 拒絕從共用資料夾發布，並告訴 agent 該怎麼做。這是最後一關，漏掉前面規則的 agent 會在這裡改正。
- 升級前的 repo 常停在某個工作 branch 上。`continue` 這個 branch 時，共用資料夾沒有未 commit 的檔案就把它切回預設 branch，把工作 branch 移到 worktree。有的話就請 agent 先 commit。Harness 自己放在 repo 裡的 worktree（例如 `.claude/worktrees`）不算。

### 清理

Box 在 turn 結束後檢查，最多每 10 分鐘一次，不會為了清理喚醒機器。

| 狀況 | 處理 |
| --- | --- |
| PR 在對話要了 worktree 之後合併或關閉，而且目前的 commit 都在 PR 裡 | 移除 |
| 沒有預設 branch 以外的 commit，1 天沒有使用 | 移除 |
| 其他，14 天沒有使用 | 移除 |
| 有未 commit 的檔案、改過而且和共用資料夾不同的環境檔，或裡面的 submodule 有沒推出去的 commit | 保留，由 owner 在 Bot info 決定 |
| 使用它的對話正在工作、有 Sprite service 用到這個資料夾，或被 `git worktree lock` 鎖住 | 保留 |

- 「使用」包括對話要它、git 在裡面有動作，以及使用它的對話結束一個 turn。只在裡面跑 server 的 turn，git 是看不出來的。
- 移除時不會丟掉 commit。Branch 只在預設 branch、GitHub 或已結束的 PR 有它全部的 commit 時才刪除。不在任何 branch 上的 commit 會先得到一個 branch。
- 共用資料夾沒有的環境檔會搬過去，下一個 worktree 才有得複製。已有的不會被覆蓋。共用資料夾不忽略的檔案不能搬，worktree 就留著。
- 裡面殘留的 dev server 和它的 preview 會一起結束。Agent 常把 dev server 留著，保留它們會讓清理永遠不發生。從這裡啟動但也在別處執行程式的 daemon 不會被結束，例如所有對話共用的 tmux server。

Owner 也可以在 Bot info 刪除。這時未存的修改和用到資料夾的 service 也會一起刪除，確認視窗會寫明有幾項，branch 上的 commit 一樣保留。使用它的對話正在工作時不能刪。機器沒在跑時，它會先從畫面消失，等機器下次醒來才真的刪除。只有 preview 還開著時會為此喚醒機器。

### 介面

- 輸入框上方顯示這個對話的 branch，preview 開著時附上連結。
- Bot info 的 Worktrees 列出每個 worktree 的 branch、狀態（`Working`、`3 uncommitted` 或 `Used 2h ago`）、repo、preview 連結和刪除按鈕。點一列會打開使用它的對話。

Box 在 worktree 有變化和連線時把清單告訴 Desk，由 Desk 存著，所以機器沒在跑時也看得到。因為訪客用滿一小時而關閉的 preview 會從畫面消失，直到 bot 重新分享。

## 實測

2026-12-25 在 Test 2 上，用真的 Claude Code 2.1.358 和 Codex 0.180.0 從聊天下指令。

| 情境 | 結果 |
| --- | --- |
| Claude Code（opus）和 Codex（gpt-6.2-sol）同時改同一行 | 各自的 worktree、branch、port 和 `.env`。兩個 app 同時回應各自的標題，共用資料夾留在 `main` 而且沒有變動 |
| 要求修改的訊息，包含 haiku、低 effort 和一個字的小修改 | 15 次都先呼叫 `open_worktree`。只問問題的 3 次都沒有 |
| 用 `/auto` 改一個 GitHub repo，同時另外兩個對話在改別的 repo | 從自己的 worktree 發出真的 PR，檢查通過後自動合併 |
| 那個 PR 合併後的下一輪 | Box 自己移除那個 worktree 和 branch，另外 10 個 worktree 和共用資料夾沒有變動 |
| 對話自己的 worktree 已經被移除，再要求修改 | 先呼叫 `open_worktree`，拿到從最新 `main` 開始的新 worktree，並發出第二個 PR |
| 關閉一個對話 | 兩個 app 都還在 |
| 移除其中一個 worktree | 它的 dev server 結束，branch 和 commit 還在，另一個 app 和共用資料夾不受影響 |
| 接手別的對話沒 commit 的修改 | 新對話直接接續。原本的對話下一次修改前先呼叫 `open_worktree` 要回來 |
| 上線前就開始的對話 | 在原本的地方繼續，互不干擾 |
| 用過 Claude Code 內建 `EnterWorktree` 的對話 | Resume 正常，在 Terminal 說的話也回到聊天 |
| 兩個對話同時要公開的 preview 連結 | 兩個 app 都在沙箱裡建好並啟動，但 Fly 拒絕設為公開（403）。失敗後沒有留下 service、port 或檔案 |

還沒有實測的是公開連結的完整流程，要等 Fly 解除帳號的限制。

## Worktree 隔離不了的部分

- **資料庫和外部服務**　`.env` 是複製的，兩個 worktree 會連到同一個開發資料庫。一邊跑 migration 會影響另一邊。
- **機器資源**　所有對話共用 8 vCPU 和 16 GB RAM。
- **螢幕**　整台機器只有一個。

需要完全分開時，另建一個 bot。

## 其他選項

| 選項 | 不採用的原因 |
| --- | --- |
| 每個 task 一份 `git clone` | stash 也會分開，但每份都要各自 fetch，commit 也要先 push 才能互通 |
| 用 mount 讓每個對話在同一路徑看到不同檔案 | Terminal、螢幕和 agent 會在同一路徑看到不同內容，很難除錯 |
| 把每個對話的起始資料夾改成 worktree | 對話開始時還不知道要改哪個 repo，中途搬移會影響 resume |
| 每個 task 開一台機器 | 要多付開機時間和 compute hours，也要重新設定登入 |

## 順帶修正

- **內建 worktree 的 transcript**　Agent 用 Claude Code 內建的 `EnterWorktree` 時，transcript 會搬到新資料夾，Box 卻只在 `~/work` 對應的資料夾找。在 Test 2 重現：resume 正常，但在 Terminal 裡說的話回到 chat 後全部消失（一般對話寫回 2 則，這個對話 0 則）。改成依 session id 尋找。
- **Preview 啟動不了**　Preview 在沙箱裡用另一個使用者執行，但 Box 更新安裝的檔案只有擁有者能讀，所以只要機器上的 Box 是更新來的，preview 就會失敗。沙箱現在用一份複本。
- **Preview 撐不過 Box 更新**　機器只保留最近兩版 Box，preview 的 service 卻指向啟動它的那一版。Box 現在會把這些 service 改成指向目前的版本。
- **失敗的 preview 留下殘骸**　設為公開失敗時，service 會移除，但 port 和檔案會留下，下一次還會把它當成上一版重新啟動。現在會全部清掉。
