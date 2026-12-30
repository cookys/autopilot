# identity-lock-queue（工頭自動產生 M6 計畫）

Fleet-Task: 01MB2027D4XTGG62VAS8WZ1RAM
來源：工頭自動產生（plan 頁路線）；codex terra 非作者審查四輪收斂 SHIP-AS-IS
Size: S
Impl-Engine: local

## 問題
dispatch-hetero worker 身分未以環境變數注入（GIT_AUTHOR/COMMITTER_*）；ticket/digest 鎖取得在截止前未排隊等待，首探逾時誤判；worktree 占用探測未重判。

## 做法
在 `scripts/dispatch-hetero.sh`（與 `platforms/codex/plugin/scripts/dispatch-hetero.sh` 副本）加入 worker 身分逐變數注入、ticket/digest 鎖排隊等待（截止先查再探、每探釋放 metadata 鎖）、digest 首確認 holder 排隊至截止、worktree 占用首次探測重判；`config-keys.json` 登記新鍵；新增/擴充 ticket-loop、digest-lock、ticket-lock、worktree-wait 測試。

## 不做
不修改 scope 以外的檔案；不改動 M6 閘門規則。

## 驗收
```bash
hooks/tests/dispatch-hetero-ticket-loop.test.sh
hooks/tests/dispatch-hetero-digest-lock.test.sh
hooks/tests/dispatch-hetero-worktree-wait.test.sh
scripts/affected-suites.js --base origin/develop --fast --run
```

## 撤銷
撤銷：revert 該分支合併 commit。

```yaml
scope:
  - { id: identity-lock-queue, repo: autopilot, paths: [hooks/tests/dispatch-hetero-digest-lock.test.sh, hooks/tests/dispatch-hetero-ticket-lock.test.sh, hooks/tests/dispatch-hetero-ticket-loop.test.sh, hooks/tests/dispatch-hetero-worktree-wait.test.sh, platforms/codex/plugin/scripts/dispatch-hetero.sh, platforms/codex/plugin/scripts/lib/config-keys.json, scripts/dispatch-hetero.sh, scripts/lib/config-keys.json] }
```
