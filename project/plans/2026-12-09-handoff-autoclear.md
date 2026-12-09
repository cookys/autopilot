# handoff-autoclear：交接落地後席位自動清除上下文

Fleet-Task: 01M97DSFKPQ7W0YRQ3JW7QJXF3 · PM 訊息 01M9DDXFWR8FNKJ16CK86KFC6M（2026-12-09）

## handoff-autoclear

問題：交接寫好以後，席位不會自己清除上下文。

機制：
1. Stop 時交接落地，就送 `fleet seat clear <self>`，reason 帶啟動指紋檔的路徑；auto_action=restart 時改送冷重開。
2. 有冷卻和排除名單。除了送 courier 失敗以外都關 fires；失敗有 60 秒退避。
3. SessionStart 在 startup、clear、resume 時記錄啟動指紋，用 hooks.json、plugin.json、.mcp.json 和 fingerprint_files 的 sha16，不讀 $HOME/.claude。
4. 軟、硬兩段門檻預設 200000 和 260000。PostToolUse 只記錄門檻到了，交接要求由 Stop 發出。30 分鐘寬限只在低於軟門檻時給。交接機械段新增「在途」一節。

驗收：sonnet 審 g1+g2 時判 NEEDS-FIX，兩條 🟠 在 7c3544494e 修掉，差異審 SHIP-AS-IS。

回滾：revert 合併 commit；或在 ~/.autopilot/config.json 設 context_budget.auto_restart=false。

## 範圍

```yaml
scope:
  - { id: handoff-autoclear, repo: autopilot, paths: [hooks/README.md, hooks/context-budget.js, hooks/context-land-gate.js, hooks/hooks.json, hooks/lib/brief-header-template.js, hooks/lib/seat-auto-restart.js, hooks/lib/startup-fingerprint.js, hooks/pm-terminal-call-guard.js, hooks/post-tool-chain-lib.js, hooks/session-start.js, hooks/subagent-refill.js, scripts/align-autocompact.js, scripts/dispatch-hetero.sh, scripts/handoff-write.js, scripts/implementer-ctx-stats.js, scripts/lib/config-keys.json, scripts/lib/config-path.js, scripts/lib/handoff-profiles/common.js, scripts/lib/handoff-profiles/pm.js, scripts/lib/handoff-profiles/worker.js, scripts/lib/new-mechanism-gate.js, scripts/lib/runner-binary.js, scripts/lib/runner-capabilities.json, scripts/usage-week-collect.js, scripts/usage-week-report.js] }
```

Codex 鏡像（platforms/codex/plugin/scripts/ 下同名檔）隨之同步。
