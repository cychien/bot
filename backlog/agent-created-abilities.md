# Agent-created abilities

狀態為 backlog。目前只有產品預先提供的 catalog，owner 決定安裝、開關和移除。Bot 可獨立建立 skills、routines、triggers 和支援的 connector 申請。

## 使用情境

Bot 將一組重複使用的工作整理成草稿，讓 owner 檢查所需權限、排程、外部事件和 UI 後，安裝到指定 bot。

## 驗收條件

- 沿用 [ability manifest](../spec/ability.md)、checker、安裝紀錄和 runtime。來源與授權由平台保存，manifest 不能自行聲明信任等級。
- 草稿只允許經核准的宣告式元件和操作。拒絕任意程式、host hooks、特權 effects、raw secrets、跨 bot grants 和冒用內建 id。
- 同頁預覽並核准所含的 skill、routine、trigger、connector 需求、action、card 和 activity。第三方觸發、擴權與升版差異要可檢閱。
- 驗證原 session 的暫停、恢復、移除與 Undo，保留個別項目的開關及歷史。停用後從舊 card、舊 tool call、排程與事件都無法啟動新工作。
