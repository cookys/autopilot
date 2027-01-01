# W5 殘留掃描盤點（01MAEJYZDRT45WT106MRXJZZ9K）

盤點日期：2027-01-01，底版 origin/develop 486ec6629ab。結論先講：現有程式已在
多次收斂後分工明確（掃描／刪除／保留／暫存目錄），本提交新增單一**只列不刪**
掃描入口 `scripts/residue-scan.js`（Node built-ins only），未刪任何程式——
下表每支都有 live 呼叫端、測試或註冊表，刪任一支都會破壞呼叫端或
`platforms/codex/plugin` 鏡像。刪除清單：**0 支**，理由逐支在下表。

## 新增

| 程式 | 角色 |
|---|---|
| `scripts/residue-scan.js` | 單一掃描入口：`scan --repo`（工作樹，四條件中三項讀數：遠端主線祖先、含 ignored 的乾淨、/proc 實際使用；fetch 失敗 fail-closed）與 `scan --root`（暫存根目錄閒置清單）。只列不刪，`--json` 逐筆附 readings + blockers + route_to。刪除前須取共用鎖再判一次，本程式不刪。 |

## 既有程式 → 取代 / 保留

| 舊程式 | 判定 | 理由 |
|---|---|---|
| `scripts/repo-residue-sweep.js` | 保留（刪除/保留的權威路徑） | 呼叫端：`land-branch.js`、`residue-list-only.js`、`reap-dispatch-branches.sh`、`dispatch-foreman.sh`、面板；原生 `native/ap-scan` 與其 parity 測試以它為準。掃描讀數已涵蓋祖先/乾淨/使用判定，刪了整條刪除路徑斷掉。 |
| `native/ap-scan`（`scripts/ap-scan-residue.test.js`） | 保留（唯讀快速掃描） | 面板看守用；輸出與 sweep scan 逐筆一致的契約。 |
| `scripts/residue-list-only.js` | 保留（唯一自動時間點入口） | `dispatch-hetero.sh` 每派工呼叫；只跑 sweep `--dry-run`。排程入口維持它，`residue-scan.js` 是人工/驗收用的統一清單。 |
| `scripts/fast-residue-clean.js` | 保留（/fast 暫存根清理） | 增量 24 小時只列不刪、借用關係重查；`--root` 掃描已接上（見 CHANGELOG 01MB2KGM 系列）。 |
| `scripts/cleanup-orphan-worktrees.py` + `platforms/codex/plugin` 鏡像 | 保留 | 鏡像對 + `leak-guard-registry.json` / `tmp-residue-allowlist.json` 註冊 + Python 測試；刪需同步鏡像與註冊表，非本提交範圍。 |
| `scripts/reap-dispatch-worktrees.sh` | 保留 | `lifecycle-residue-receipt.js`、`reap-dispatch-branches.sh` 呼叫；派工紀錄驅動的刪除路徑，與共用掃描不同輸入。 |
| `scripts/lib/dispatch-residue.js`、`scripts/lib/worktree-reap.sh`、`scripts/lib/safe-delete.js` | 保留（共用刪除規則） | 祖先判定、flock、使用檢查、刪除前重判都在這裡；`residue-scan.js` 只列候選，刪除仍走它們。 |
| `scripts/lifecycle-residue-receipt.js` | 保留 | 派工生命週期收據，不是掃描器。 |
| `scripts/check-tmp-residue-registry.js`、`scripts/check-tmp-prefix.js`、`scripts/lib/tmp-residue.js` | 保留（註冊表/前綴守門） | 驗證暫存目錄命名與註冊，不是工作樹掃描。 |
| `scripts/kimi-clean-dispatch.js` | 保留（引擎專用清理） | 僅 kimi 派工路徑，`config-keys.json` 註冊。 |
| `hooks/residue-auto-reap.js` | 保留（墓碑） | 已刪 hook 的墓碑，讓未重載席位不報錯；刪了反而報錯。 |
| `scripts/resolve-worktree-teardown.sh` | 保留 | `dispatch-hetero.sh` 設定解析入口。 |

## 兩天清單驗收格式（待補實測）

`node scripts/residue-scan.js scan --repo <dir> --json` 逐筆格式：
`{path, head, ref, readings:{ancestor:{value,evidence}, clean:{value,evidence}, live:{value,evidence}}, verdict, blockers[], route_to}`。
兩天內每日跑一次、逐筆核對三項讀數後貼單；真實兩天無法在本提交內等完，
標記為未完成（見單上回報）。本提交附 fixture 證據：`scripts/residue-scan.test.js` 5 題全過
（已合併乾淨→候選、ignored 檔→留、未合併→留且分支移動後讀數翻轉、行程 cwd 在樹內→留、proc 讀不到→fail-closed）。

## 未完成

- 兩天真實清單各三讀（需兩日實際跑程）。
- 5 次真派工讀回含 1 次逾時（需換版後，單上 next_step）。
- 刪除舊程式：0 支（見上表），如要收斂需另立單同步鏡像與註冊表。
