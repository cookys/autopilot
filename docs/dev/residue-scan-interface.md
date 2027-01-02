# residue-scan `list` 介面

只列不刪：`list` 掃描目錄並寫出固定格式 TSV 清單給外部清掃程式讀，
不刪除、移動或修改被掃描的目錄；所有 git 操作都帶 `--no-optional-locks`，
不 fetch、不 gc、不 prune。

## 用法

```sh
node scripts/residue-scan.js list [--root <dir>]... [--out <file>] [--proc-root <dir>] [--borrow-root <dir>]... [--skip-unreadable-foreign-procs-under <dir>]... [--jobs <n>]
```

- `--root`：要掃描的根目錄（可重複）。預設 `/fast/<使用者>`（`os.userInfo().username`）。
- `--out`：輸出 TSV 路徑。預設 `/fast/<使用者>/residue-scan/latest.tsv`。
- `--proc-root`：`/proc` 的替代根目錄（測試用空目錄）。預設 `/proc`。
- `--borrow-root`：額外納入借用（alternates）探測的根目錄（可重複）；借用探測的 roots 包含所有 `--root` 與 `--borrow-root`。
- `--skip-unreadable-foreign-procs-under`：傳給既有 `liveProcessUse` 的既有選項（可重複）。
- `--jobs`：內容比對的平行路數，1–32，預設 4。列的順序與判定不隨路數改變；整支以 nice 10 以上執行。任一路失敗整趟失敗（rc 2），不寫半份清單。

## 列什麼

- 在 root 下有限深度（6 層）尋找 git 工作目錄，不跟符號連結走，path 是 realpath：
  `.git` 是檔案且指向 `.../worktrees/<名>` → `kind=worktree`；
  `.git` 是目錄或 bare repo → `kind=clone`。
  找到 git 目錄後不再往一般子目錄深入找 `kind=dir`，但繼續找巢狀的 git；
  不進 `node_modules`、`.git` 內部。
- root 的第一、二層中，底下完全沒有 git 的目錄 → `kind=dir`。
- 路徑含 TAB 或換行的目錄不列；略過筆數只在 stderr 印 `skipped_unprintable_paths=<n>`，不寫進 TSV。

## 欄位（7 欄，TAB 分隔，無表頭）

| # | 欄位 | 定義 |
|---|---|---|
| 1 | `path` | 目錄的 realpath |
| 2 | `kind` | `worktree` / `clone` / `dir` |
| 3 | `verdict` | `delete` / `ask` / `keep` |
| 4 | `reason` | 一句話理由，不含 TAB 或換行（寫出前換成空格） |
| 5 | `head` | 掃描時 HEAD 的 40 碼；`kind=dir` 或讀不到寫 `-` |
| 6 | `ticket` | 從路徑或分支名取的第一個符合 `01[0-9A-HJKMNP-TV-Z]{6,24}` 的字串，沒有寫 `-` |
| 7 | `size_mb` | 整數：`du -sk` 的 KiB 除以 1024 無條件進位（`Math.ceil`）；du 失敗寫 `0`，且該列不得 `delete`（降為 keep，reason 寫 `size unreadable (du failed)`） |

借用判定沒有獨立欄位：probe 是 `yes`（alternates 的 `targetReal` 落在該目錄內、
borrower 在該目錄外）或 `unknown`（`scanErrors` 有 `global` 或影響到該目錄）時，
verdict 一律 `keep`，原因寫進 `reason`（`borrowed objects from outside` /
`borrow status unknown`）。probe 是 `scripts/lib/residue-probe.js` 的
`collectBorrowAndRefs(roots, candidates)`，且**只查 `--root` 與 `--borrow-root`
範圍內**的 alternates：範圍外的借用不會被看見（也因此不會誤判）。

最後一行（不算資料列）：

```
#end <資料列數> <產生時間 ISO8601>
```

寫法：先寫同目錄的暫存檔，再 rename 成 `--out`（自動 `mkdir -p` 父目錄），原子寫入。

## 判定規則（fail-closed）

任何讀不到或錯誤一律不得 `delete`。判定順序：

1. **keep**：使用中或使用狀況未知（既有 `liveProcessUse`）；主 checkout（有登記 worktree 的 clone：clone 底下或別處還有它登記的工作樹、或目錄底下包含任何工作樹）；worktree 底下包含任何其他 git 目錄；索引裡的子模組已初始化；目錄底下任何深度遇到 `.git`（超過 6 層發現限制的巢狀 repo 也照算）；被借（alternates，見上）或借用狀態未知（unknown 也可以是 ask，但絕不 delete）；任何掃描錯誤（含 lstat 非 ENOENT、git 指令失敗、du 失敗）。
2. **git 目錄**：主線 = 該 repo 的 `origin/develop`、`origin/main`、`origin/master` 第一個存在者（既有 `resolveIntegrationRef`）；沒有主線 → `ask`。
   - 提交：HEAD 是主線祖先 → 無獨有提交。否則看 `git rev-list <主線>..HEAD` 每個提交改到的 blob（`git log -m --raw --no-abbrev --no-renames`）是否全部存在於主線可達物件（`git rev-list --objects <主線>`，依主線 sha 快取，同一庫的多個完整 clone 共用，shallow clone 自己算）；有不在的 → 有獨有提交。clone 另外要看所有本地分支、tag 與其他本地 ref(refs/remotes 除外)、**整個 stash reflog**（不只 tip；每個 stash 的 `^2` 索引提交、`^3` untracked 提交也比對）。
   - 未提交檔（`git status --porcelain -z --untracked-files=all --ignored=matching`）：目錄項（`?? dir/`、`!! dir/`）要展開比對底下每個檔；項目本身或底下名為 `node_modules` 的略過；展開遇到任何名為 `.git` 的項目（巢狀 repo）→ 整列 keep。檔案的 git blob sha（`git hash-object --stdin-paths` 批次、含換行路徑個別做，不寫入物件）在主線可達物件裡 → 不算獨有。否則副檔名符合程式副檔名清單、或大於 8MiB、或是符號連結 → 獨有程式；其他（紀錄、測試輸出）→ 只剩紀錄。
     - 子模組索引（`git ls-files -s -z`）讀取失敗 → 整列 keep（reason `index unreadable`），不得略過該檢查。
     - status `-z` 紀錄不依長度預先濾除：長度 ≤ 3 的紀錄在迴圈內 `continue`，改名／複製紀錄才跳過下一筆來源路徑，短來源路徑不得吞掉後續紀錄。
     - `--untracked-files=all` 把未追蹤裸庫展開成個別檔案：檔案紀錄的 basename 為 `HEAD` 且其父目錄經 `classifyGitDir` 判定為 git 目錄 → 巢狀 git，整列 keep。
   - 另外比對 assume-unchanged／skip-worktree 檔的磁碟內容；暫存區有未解衝突 → keep；裸庫形狀的子目錄同巢狀 repo → keep。
   - 只在暫存區的內容（`git add` 後工作檔被刪掉或改回）：`git diff --cached --raw --no-abbrev --no-renames HEAD` 的新 blob 不在主線可達物件 → 算獨有（依副檔名分程式／紀錄）；指令失敗 → keep。
   - 有獨有提交或獨有程式 → `ask`（reason 寫出幾個提交、幾個檔）。否則 `delete`（reason 說明：內容都在主線，或只剩紀錄）。
3. **`kind=dir`**：底下任何深度有 `.git` → `keep`；24 小時內有寫入 → `keep`；閒置且裡面沒有任何程式副檔名或大檔 → `delete`；否則 `ask`。

既有 `scan` 子命令行為不變。

## systemd user 單元檔（不安裝）

單元檔是 repo 內的模板（`@REPO_PATH@` 安裝時取代、`systemctl --user` 使用），
全文以檔案為準，這裡不重貼：

- `scripts/systemd/residue-scan-list.service` — oneshot，跑一次 `list`（`--borrow-root %h/projects`，`TimeoutStartSec=3600`）。
- `scripts/systemd/residue-scan-list.timer` — 每天 23:40 觸發上面的 service。

## 清單的使用中檢查(PM 裁定 2027-01-02,只用在 `list`)

- 本帳號讀不到 cwd/fd 的行程,只有 `sshd-session`、`systemd --user`、`(sd-pam)`、`ssh-agent`(名字與命令列都符合,表在 `OWN_UNREADABLE_OK`)視為沒在用;命令列提到候選路徑仍算在用。
- 其他本帳號讀不到的:記下 pid 與起始時間,其餘掃完後每 5 秒回頭看一次、最多 90 秒:已結束(pid 不在或起始時間變了)不算在用,變成可讀照常看 cwd/fd;90 秒後仍活著且讀不到 → 全部列維持判不出(keep),stderr 列出行程名、pid、存活時間。
- 別帳號(非 root)行程:候選的某一層上層目錄是本帳號的 0700 時不計。
- root 行程照原規則:只有 `--skip-unreadable-foreign-procs-under` 範圍內、閒置 24 小時的 git 目錄可豁免;`kind=dir` 維持判不出。
