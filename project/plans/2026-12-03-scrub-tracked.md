# Plan - 清掉已追蹤檔案裡的個人資料（scrub-tracked）

> Status: draft（待 PM 收據，M6）。Owner: autopilot lane。Fleet-Task: 01M8WMA6MKTVY9AKDFQFRNV9VX。依據：PM 裁定 01M8XMAPBH（選 A）、01M8XWP60V、01M8XWQX9T。

## 1. Problem
匯出成 public repo 之前，工作樹中已追蹤的歷史紀錄檔（evidence 與 `_archive` 目錄）含有家目錄路徑、暫存路徑、主機名、私有 IP、email 等個人資料。leak-guard 對這些檔案有大量命中，沒有工具可以安全地一次改成佔位符。

## 2. 設計（scripts/scrub-tracked.js，一支檔，沿用 scripts/lib/personal-data-patterns.js 的類別）
- 預設乾跑（不寫檔）；`--apply` 才寫。乾跑只印計數與「檔案:行號」，絕不印出命中的值。
- 不改寫歷史：只改工作樹裡的檔案內容，不碰 git 歷史、索引、refs，不 commit、不 push。舊 commit 內的內容維持原樣，不在本計畫範圍。
- 可改寫類：路徑含 `evidence` 或 `_archive` 目錄段的紀錄檔；命中重疊「排除類」（例如 secret、env 檔）的地方不改。
- 需人工處理類（程式碼、shell／可執行檔、任何 `#!` 開頭、secret、env 檔、二進位、非 UTF-8）：只計數與列位置，不改寫。
- 安全：寫入前檢查父目錄真實路徑在 repo 內；保留 BOM 與檔案模式；不跟隨 symlink；不寫到 repo 外；第二次 `--apply` 不改任何東西（冪等）。
- `--apply` 沒有主機清單就拒絕。
- 分類沿用 pattern 模組。改動只有：模組新增「命中重疊排除類時不替換」的判斷與可選類別過濾；leak-guard.js 只多匯出 registry 載入函式；scripts/CLAUDE.md 只加索引。任何偵測規則都不放寬。

## 3. 範圍外
- 需人工處理的約 488 個檔案另開單，不在本計畫。
- 掃描與寫入之間父目錄被換成別的連結：需要同帳號同時寫入工作樹，不在威脅模型內（PM 已接受）。
- 改寫 git 歷史、建立 public repo、轉私有：另有裁定，不在本計畫。

## 4. 驗收
1. 先乾跑：在真 repo 上乾跑一次，數字（可改寫檔數、行數、各類別）寫進收據。
2. 正向：`--apply` 後，同一份樣本中可改寫類的 leak-guard 命中為 0；再跑一次 `--apply` 不產生任何變更。
3. 反向（必備）：二進位、非 UTF-8、`#!` 檔、symlink、父目錄逃出 repo、缺主機清單、命中重疊排除類，全都不被改寫（或拒絕），且輸出不含命中值。
4. 完成門檻：「可改寫類 leak-guard 命中 = 0」。依據 PM 裁定 01M8XMAPBH 選 A 與 01M8XWQX9T；需人工處理類不計入此門檻。

## 5. Scope（M6）
```yaml
scope:
  - { id: scrub, repo: autopilot, paths: [scripts/scrub-tracked.js, scripts/leak-guard.js, scripts/lib/personal-data-patterns.js, scripts/CLAUDE.md] }
```
