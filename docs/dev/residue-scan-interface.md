# residue-scan `list` 介面

只列不刪：`list` 掃描目錄並寫出固定格式 TSV 清單給外部清掃程式讀，
不刪除、移動或修改被掃描的目錄；所有 git 操作都帶 `--no-optional-locks`，
不 fetch、不 gc、不 prune。

## 用法

```sh
node scripts/residue-scan.js list [--root <dir>]... [--out <file>] [--proc-root <dir>] [--borrow-root <dir>]... [--skip-unreadable-foreign-procs-under <dir>]...
```

- `--root`：要掃描的根目錄（可重複）。預設 `/fast/<使用者>`（`os.userInfo().username`）。
- `--out`：輸出 TSV 路徑。預設 `/fast/<使用者>/residue-scan/latest.tsv`。
- `--proc-root`：`/proc` 的替代根目錄（測試用空目錄）。預設 `/proc`。
- `--borrow-root`：額外納入借用（alternates）探測的根目錄（可重複）；借用探測的 roots 包含所有 `--root` 與 `--borrow-root`。
- `--skip-unreadable-foreign-procs-under`：傳給既有 `liveProcessUse` 的既有選項（可重複）。

## 列什麼

- 在 root 下有限深度（6 層）尋找 git 工作目錄，不跟符號連結走，path 是 realpath：
  `.git` 是檔案且指向 `.../worktrees/<名>` → `kind=worktree`；
  `.git` 是目錄或 bare repo → `kind=clone`。
  找到 git 目錄後不再往一般子目錄深入找 `kind=dir`，但繼續找巢狀的 git；
  不進 `node_modules`、`.git` 內部。
- root 的第一、二層中，底下完全沒有 git 的目錄 → `kind=dir`。
- 路徑含 TAB 或換行的目錄不列；略過筆數只在 stderr 印 `skipped_unprintable_paths=<n>`，不寫進 TSV。

## 欄位（8 欄，TAB 分隔，無表頭）

| # | 欄位 | 定義 |
|---|---|---|
| 1 | `path` | 目錄的 realpath |
| 2 | `kind` | `worktree` / `clone` / `dir` |
| 3 | `verdict` | `delete` / `ask` / `keep` |
| 4 | `reason` | 一句話理由，不含 TAB 或換行（寫出前換成空格） |
| 5 | `head` | 掃描時 HEAD 的 40 碼；`kind=dir` 或讀不到寫 `-` |
| 6 | `ticket` | 從路徑或分支名取的第一個符合 `01[0-9A-HJKMNP-TV-Z]{6,24}` 的字串，沒有寫 `-` |
| 7 | `size_kib` | 整數（`du -sk`）；失敗寫 `0` 且該列不得 `delete` |
| 8 | `borrowed` | `yes` / `no` / `unknown`（見下） |

`borrowed` 來自 `scripts/lib/residue-probe.js` 的 `collectBorrowAndRefs(roots, candidates)`：
alternates 的 `targetReal` 落在該目錄內且 borrower 在該目錄外 → `yes`；
`scanErrors` 有 `global` 或影響到該目錄 → `unknown`；否則 `no`。

最後一行（不算資料列）：

```
#end <資料列數> <產生時間 ISO8601>
```

寫法：先寫同目錄的暫存檔，再 rename 成 `--out`（自動 `mkdir -p` 父目錄），原子寫入。

## 判定規則（fail-closed）

任何讀不到或錯誤一律不得 `delete`。判定順序：

1. **keep**：使用中或使用狀況未知（既有 `liveProcessUse`）；主 checkout（有登記 worktree 的 clone：clone 底下或別處還有它登記的工作樹、或目錄底下包含任何工作樹）；`borrowed` 是 `yes` 或 `unknown`（unknown 也可以是 ask，但絕不 delete）；掃描錯誤。
2. **git 目錄**：主線 = 該 repo 的 `origin/develop`、`origin/main`、`origin/master` 第一個存在者（既有 `resolveIntegrationRef`）；沒有主線 → `ask`。
   - 提交：HEAD 是主線祖先 → 無獨有提交。否則看 `git rev-list <主線>..HEAD` 每個提交改到的 blob（`git log -m --first-parent --raw --no-abbrev --no-renames`）是否全部存在於主線可達物件（`git rev-list --objects <主線>`，每個 repo 算一次快取）；有不在的 → 有獨有提交。clone 另外要看所有本地分支與 stash（不只 HEAD）。
   - 未提交檔（`git status --porcelain -z --untracked-files=all --ignored=matching`）：目錄項要展開。檔案的 git blob sha（`git hash-object`，不寫入物件）在主線可達物件裡 → 不算獨有。否則副檔名符合程式副檔名清單、或大於 8MiB、或是符號連結 → 獨有程式；其他（紀錄、測試輸出）→ 只剩紀錄。
   - 有獨有提交或獨有程式 → `ask`（reason 寫出幾個提交、幾個檔）。否則 `delete`（reason 說明：內容都在主線，或只剩紀錄）。
3. **`kind=dir`**：24 小時內有寫入 → `keep`；閒置且裡面沒有任何程式副檔名或大檔 → `delete`；否則 `ask`。

既有 `scan` 子命令行為不變。

## systemd user 單元檔（附全文，不安裝）

`residue-scan-list.service`（oneshot）：

```ini
[Unit]
Description=residue-scan list (read-only TSV)

[Service]
Type=oneshot
ExecStart=/usr/bin/env node <autopilot 安裝路徑>/scripts/residue-scan.js list
Nice=15
```

`residue-scan-list.timer`：

```ini
[Unit]
Description=Run residue-scan list nightly

[Timer]
OnCalendar=*-*-* 23:40
Persistent=true
Unit=residue-scan-list.service

[Install]
WantedBy=timers.target
```
