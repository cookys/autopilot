# 清理 dispatch-hetero 保留的 worktree

Fleet-Task: 01M9FJAQY437HBPBBXSWZKW57C（fleet--claude 派，PM msg 01M9FJACXV）

## 問題
dispatch-hetero 失敗或 verify_failed 時會保留 worktree 供檢查，之後沒有人收。本帳號主 checkout 一處就累積 56 個，佔磁碟，也讓 worktree 預算提早觸頂。

## 做法
- scripts/reap-retained-hetero-worktrees.sh `--repo <path> [--dry-run] [--max-age-days N]`，只看 hetero-* 保留 worktree。
- 保護先判：有活行程 cwd 在裡面（讀 /proc，一次 readlink）或有未提交改動，一律保留。
- 已合併到主幹：`git worktree remove`（不加 force）後刪分支。
- 乾淨且 commit 時間與目錄 mtime 都超過 N 天（預設 3）：先推 `archive/<branch>`，ls-remote 讀回 sha 相符才移除；讀回不符就保留並報錯。
- 其餘保留。每個 worktree 印一行判定與理由。

## 不做
不碰 disk-guard，不加 --force，不刪未推 archive 的未合併工作。

## 驗收
- hooks/tests/reap-retained-hetero-worktrees.test.sh：已合併刪、未合併先 archive 再刪、活 cwd 保留、dirty 保留、未滿天數保留、dry-run 不動。
- 上線後讀回：本帳號一次真實 dry run 清單（2026-12-10：44 merged、1 aged_clean、3 dirty、9 未滿天數、2 活 cwd）。

```yaml
scope:
  - { id: reap-retained-hetero-wt, repo: autopilot, paths: [scripts/reap-retained-hetero-worktrees.sh, platforms/codex/plugin/scripts/reap-retained-hetero-worktrees.sh, hooks/tests/reap-retained-hetero-worktrees.test.sh, docs/scripts-inventory.md, docs/dev/scripts-index.md] }
```

## Review log
- R1 grok-4.7 dispatch-review 整段差量 SHIP-AS-IS（4a5f4a1131）。
