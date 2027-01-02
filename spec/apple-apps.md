# Apple 的原生 App

2026-12-30

**目標**　Owner 在 iPhone、iPad 和 Mac 上用原生 App 完成 Bucky 的所有工作。Bot 向 owner 要的東西，例如位置、照片、登入或核准，都能在 App 裡給完。

**做法**　一個 SwiftUI App。iPhone 和 iPad 的介面用系統的 Liquid Glass，Mac 照 web 的設計。它和 web 用同一組 API，伺服器只為推播和登入多了幾條路。

**狀態**　程式完成，在模擬器和這台 Mac 上實測過。2026-12-30 起在 TestFlight 上。沒有在真的 iPhone 上跑過，也還沒收過 Apple 送來的推播。見[還沒驗證的部分](#還沒驗證的部分)。

如何執行、測試和發布見 [apps/apple](../apps/apple/README.md)。

## 每種 App 做它做得到的

功能看 App 的種類支援什麼，做法可以不同。Web 和 PWA 維持原樣。

| Bot 或 owner 要做的事 | Web 和 PWA | iPhone 和 iPad | Mac |
| --- | --- | --- | --- |
| 分享位置 | 瀏覽器的定位 | 系統定位，送出前在地圖上看到大概的範圍 | 同左 |
| 給照片 | 選檔案 | 相機或照片圖庫，不需要圖庫權限 | 照片圖庫、檔案、拖放 |
| 給檔案 | 選檔案 | 檔案 App、拖放 | 開啟視窗、拖放 |
| 從其他 App 傳給 bot | 沒有 | 分享選單，bot 排在建議的對象裡 | 分享選單 |
| 看照片、影片與文件 | 從聊天裡的位置放大 | 檔案從原位展開到滿版，左右滑看同一個聊天的其他檔案，往下拖縮回原位；照片可以雙擊放大，影片與聲音用系統播放器，只有系統認得的檔案另開系統預覽 | 自己的視窗 |
| 把檔案帶走 | 下載，或瀏覽器的分享 | 分享選單（含存到照片）、拖出去 | 分享選單、另存、拖出去 |
| 通知 | Web Push | 長按單則通知，在原對話回覆或選答案 | Apple 推播，可直接選答案或回覆 |
| 更新通告 | 側欄下方的 card | iPhone 由下往上的 card，iPad 在中央；Settings 裡有 What’s new | 還沒有 |
| 登入 Bucky | 登入頁 | 按一次 Sign in with Google，直接到 Google 選帳號，選完回到 App | 同左 |
| 連接 Google、GitHub、Slack | 整頁跳轉 | 系統的登入視窗，完成後回到原本的卡片 | 同左 |
| 用 passkey 核准 | 核准頁 | 核准頁開在 App 上面 | 核准頁開在瀏覽器 |
| 操作 bot 的電腦 | 網頁 | 原生畫面，手指或觸控板，鍵盤上方有特殊鍵 | 自己的視窗 |
| 出借網路 | 沒有 | 沒有 | 有，預設關閉 |

## 和 web 刻意不同的地方

- iPhone 上只看得到方案、用量和空間，沒有購買或升級的連結，避開 App Store 的付款規定。
- 回答裡的 React 元件和 Mermaid 檔案以程式碼顯示。App 不認識的 ability 卡片會附上開啟 web 的按鈕。
- 技能的 ZIP 匯入，以及在技能裡新增、改名或刪除檔案，仍在 web 上做。
- 中文旁的 `**粗體**` 和 web 判讀一致。`~~刪除線~~` 旁邊是中文時，App 比 web 更常認得出來。

## Mac 的外觀

Mac 版照 web 的設計：側欄、灰底上的一張白紙、session 分頁、卡片和對話框。留用原生做法的只有三處：空白聊天的大頭、側欄的 bot 列，以及檔案和 bot 的電腦開在自己的視窗。

⌘W 先關目前的分頁，只剩一個分頁時關視窗。⇧⌘W 一律關視窗。

## Bot 的動作和 card

Bot 的動作和節奏，以及 Mac 上那張 card 的石紋和切面，都和 web 一樣。iPhone 和 iPad 的設定頁沒有 card，bot 直接站在頁面上。[StoneMove](../apps/apple/BuckyKit/Sources/BuckyKit/Look/StoneMove.swift) 和 [LookGround](../apps/apple/BuckyKit/Sources/BuckyKit/Look/LookGround.swift) 用 web 產生的 fixture 對照，改了 web 的規則就要重新產生。

App 多了兩件 web 沒有的事：

- 在 iPhone 上戳 bot 和它落地時有輕微震動。
- Mac 的 card 在深色模式有自己的配色，有顏色的石紋會發亮。

空白聊天裡的 bot 不接收觸控，改從 window 讀手指和游標的位置，所以從它身上開始拖，一樣能捲動和收鍵盤。

## 不打開 App 就回覆

長按單則通知可以輸入或用鍵盤聽寫。單選題最多列三個短選項，也可以用自己的話回覆。需要核准、登入或提供檔案、位置等資料的請求，點通知回原本的卡片處理。

從鎖定畫面回覆時需要裝置驗證。回覆送到發出通知的對話，不會跟著 App 目前開啟的對話改變。

## 出借與 Electron 版

原生 Mac App 只出借網路，用 box 原本的協定，也同樣拒絕區域網路和這台 Mac 本身的位址。手機熱點和低資料用量模式時暫停。

出借 Chrome 需要離開 sandbox 去啟動另一個程式，所以仍由 [Electron 版](../apps/mac/src/main.ts)負責。留在 sandbox 裡，Mac 版才能和 iPhone 版一起走 TestFlight。

一個帳號有好幾台電腦出借時，Desk 固定用最早登記的那一台。兩個 App 裝在同一台 Mac 上時也是這樣。

## 伺服器多了什麼

- 通知回覆呼叫 `POST /v1/client/quick-reply`。Desk 在同一個同步步驟核對帳號所屬的 bot、tab、原訊息和題目狀態後才送出。兩台裝置答同一題，只收第一個有效答案。舊通知上的文字若未確認送達，App 存成草稿供檢查，不會自動重送。
- [Pushes](../services/chat/src/pushes.ts) 管理每台裝置的訂閱，Web Push 和 [Apple 推播](../services/chat/src/apns.ts)走同一套規則。Owner 在一台裝置看過之後，其他 Apple 裝置上的那則通知會自己收回。
- 登入 Bucky 時，App 直接從 `/v1/client/signin` 去 Google，`next` 是帶著 `direct` 的 `/open-app`。Owner 剛為這個 App 選過帳號，所以 callback 直接把一次性的 code 交回 `bucky://signed-in`。只有瀏覽器原本就登入時，`/open-app` 仍要按一次 Open Bucky，別的 App 才拿不走 session。
- 登入 provider 時帶上 `app`，完成後的頁面回到 `bucky://connected`。
- 原生 Mac App 用推播收通知，它的電腦連線帶 `notices=off`，只在出借時保持。

## 讀不懂的資料

新版伺服器會送出舊版 App 不認識的東西。清單裡讀不懂的項目直接略過，其他照常顯示。整個回應都讀不懂時，App 說明要更新。

略過也會藏住型別寫錯的問題。[ReadingTests](../apps/apple/BuckyKit/Tests/BuckyKitTests/ReadingTests.swift) 因此逐項嚴格地讀完一個帳號。用真實帳號跑過 144 個對話、976 則訊息和 2,609 個步驟，找到一個錯：刪除過 bot 的帳號打不開方案頁。假資料沒有這種帳號。同一批訊息也找出中文粗體露出星號的錯，428 則回覆裡有 78 則。

## 發佈與更新

iPhone、iPad 和 Mac 都走 TestFlight，一個指令上傳：[release.py](../apps/apple/scripts/release.py)。TestFlight 會自動更新，每個版本上傳 90 天後失效。

家人放在內部測試群組，不必等 Apple 審查，但每個人都要先成為 App Store Connect 帳號的使用者。不想給帳號時改用外部群組，第一個版本要先通過 Beta App Review。

急著給沒有 TestFlight 的 Mac 時，可以用沒有 Apple 簽署的 DMG。它沒有通知和分享選單，也不會自己更新。

## 還沒驗證的部分

- 任何真的 iPhone，包含相機、背景喚醒、通知 extension 和戳 bot 的震動。
- Apple 實際送達的推播。Worker 送出的內容有測試，但本機的 workerd 不支援 HTTP/2，要等 key 設好後在正式環境確認一次。
- Mac 的通知、分享選單和共用 keychain，都需要簽署。
- 用 passkey 核准的正式頁面。
- 借網路給正式的 bot。協定用本機的 Desk 和 box 的程式測過。
- 沒有 CI 會編譯這個 App。macOS runner 要另外付費，加上 workflow 也需要 owner 動手。

## 之後可以做

即時動態顯示 bot 的進度、Siri 和捷徑（App Intents）、在原生版出借 Chrome。
