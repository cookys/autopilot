# 紅測收據工具 red-test-receipt.js

Fleet-Task: 01M9E7214EB4450HE5XH3CGBDT（fleet--claude 摩擦清單第 5 項；PM 裁定 01M9EATB6F：計畫審查用 neon 主審 + sonnet 深審）

## 問題
negative control（拿掉修正、測試要轉紅）目前靠人工跑、人工貼輸出。實際發生過兩種誤判：
1. 篩選條件選不到任何測試，`0 passed`、rc=0，被當成「跑過了」。
2. 測試因環境問題（缺依賴、路徑錯）以非 0 結束，但沒有任何一條斷言失敗，被當成「轉紅」。

## 做法
新增 `scripts/red-test-receipt.js`（node，無外部相依），codex 鏡像同檔。

- 用法：`--repo <dir> --fix-commit <sha> --test-cmd "<cmd>" --test-name <name> --out <receipt.json>`。
- 在 `os.tmpdir()` 下開暫時 detached worktree（基於 fix-commit），在其中 `git revert --no-commit <fix-commit>`，跑 test-cmd，收集結果，最後移除 worktree。主 checkout 不動。
- 判定 `red_ok: true` 只在兩者同時成立：test-cmd 退出非 0，且輸出中數得到至少 1 個失敗（node --test 的 `ℹ fail N`、N≥1，或 bash 套件的 FAIL 行）。其餘一律 false，並寫明原因（`no_failures_counted`、`still_green`、`revert_conflict` 等）。
- 收據記：red_ok、reason、repo HEAD 與 fix-commit（寫入前都以 `git rev-parse --verify <x>^{commit}` 解成 40 碼完整 sha，HEAD、短 sha、分支名都先解析）、test-cmd、test-name、rc、數到的失敗數、輸出前若干行、時間。
- `--check <receipt.json> --fix-commit <sha> [--repo <dir>]`：給合併端核對。先把 --fix-commit 在 --repo（預設目前目錄）解成 40 碼 sha，與收據比對；對不上、或收據 red_ok 不是 true，一律拒（rc 非 0）。
- 清理：暫時 worktree 在 try/finally 裡移除，用 `git worktree remove --force`（revert 後必定是髒樹或衝突狀態），再 `git worktree prune`；revert 衝突、test-cmd 丟例外、產生未追蹤檔都走同一條清理路徑。

## 不做
- 不改任何既有閘門或 hook 的判定；工具只產出收據，是否強制使用另案再談。
- 不讀 live 設定或憑證；測試一律沙箱 HOME。

## 驗收
- 測試 `scripts/red-test-receipt.test.js`：真紅 → true；空轉（0 passed、rc=0）→ false；拿掉修正仍綠 → false；非 0 但數不到失敗 → false；`--check` 錯 sha 拒絕；負對照（把判定改成只看 rc）會紅。
- 測試另含：revert 衝突與 test-cmd 失敗時暫時 worktree 都被清掉（`git worktree list` 不留殘餘）；`--check` 對 red_ok=false 的收據拒絕；短 sha 與 HEAD 會被解成完整 sha。
- 換版後讀數：資料來源為換版後 7 天內本 repo 合併訊息與 fleet 單上引用的紅測收據；分母是期間產生的收據數（少於 3 張則只回報張數、不下結論）。量兩種誤判：「0 passed、rc=0 被判紅」與「非 0 但數不到失敗被判紅」，目標都是 0。工具是選用的，所以同時回報「有負對照但沒附收據」的合併數，避免用量太少造成假的 0。

```yaml
scope:
  - { id: red-test-receipt, repo: autopilot, paths: [scripts/red-test-receipt.js, scripts/red-test-receipt.test.js, platforms/codex/plugin/scripts/red-test-receipt.js, docs/scripts-inventory.md, docs/dev/scripts-index.md] }
```

## Review log
- R0 作者：neon（實作已交 74fbff8196，sonnet 程式審查 SHIP-AS-IS）。
- g1（neon 主審 + sonnet 深審，皆 CONDITIONAL，0 blocker）：四項 R2/R3/R3/R5 已改文字——收據含 red_ok/reason、sha 解成完整 40 碼、--check 要 red_ok=true、清理走 finally + --force、讀數補來源/窗/分母/第二種誤判。
