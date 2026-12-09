# 紅測收據工具 red-test-receipt.js

Fleet-Task: 01M9E7214EB4450HE5XH3CGBDT（摩擦第 5 項；PM 01M9EATB6F：neon 主審 + sonnet 深審）

## 問題
負對照靠人工跑。誤判：(1) 篩選選不到測試，0 passed rc=0 被當紅；(2) 環境錯誤非 0、無斷言失敗被當紅。

## 做法
新增 `scripts/red-test-receipt.js` 與 codex 鏡像，無外部相依。
- 用法：`--repo --fix-commit --test-cmd --test-name --out`。在 `os.tmpdir()` 開暫時 detached worktree，`git revert --no-commit <fix>` 後跑測試；主 checkout 不動。
- red_ok 只在 rc 非 0 且數到 ≥1 個失敗時為 true，否則 false 並附 reason。
- 收據：red_ok、reason、rc、失敗數、輸出前段、時間、test-cmd、test-name，以及 HEAD 與 fix-commit（以 `rev-parse --verify` 解成 40 碼）。
- `--check <receipt> --fix-commit <sha> [--repo]`：sha 解成 40 碼比對，不符或 red_ok 非 true 即拒。
- 清理在 finally：`git worktree remove --force` 加 prune。

## 不做
不改既有閘門；不讀 live 設定或憑證。

## 驗收
- 測試：真紅 true；0 passed、仍綠、非 0 無失敗皆 false；`--check` 錯 sha 或 red_ok=false 拒；短 sha 解析；失敗路徑不留 worktree；負對照（只看 rc）紅。
- 換版後 7 天：收據數為分母（<3 只報數）；兩種誤判皆 0；另報「有負對照無收據」的合併數。

```yaml
scope:
  - { id: red-test-receipt, repo: autopilot, paths: [scripts/red-test-receipt.js, scripts/red-test-receipt.test.js, platforms/codex/plugin/scripts/red-test-receipt.js, docs/scripts-inventory.md, docs/dev/scripts-index.md] }
```

## Review log
- R0 neon 實作 74fbff8196，sonnet SHIP-AS-IS。g1 兩席 CONDITIONAL、0 blocker，四項（R2 清理、R3×2 收據與 sha、R5 讀數）已改。
