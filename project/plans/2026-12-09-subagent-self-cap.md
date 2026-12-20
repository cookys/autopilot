# subagent-self-cap：子代理用量硬上限 hook

Fleet-Task: 01M98G60E72XVZ4HCC6CVQ6AFV · PM 裁定：訊息 01M98G5S057EG8RM4DQNPFS4KR（降低席位 token 消耗，三項之一）

## subagent-self-cap

問題：子代理（subagent）沒有用量上限，單一子代理的 cache_read 或上下文可無限長大，燒掉大量額度。

機制：
1. 新增預設開的 PostToolUse hook `hooks/subagent-self-cap.js`：逐行串流讀子代理 transcript 的數字欄位；累計 cache_read 達 8M 或單輪 ctx 達 120k 時，以 exit 2 要求子代理交接。
2. 同一子代理最多提醒 3 次（狀態存於 <sid>.json，原子 tmp+rename），超過後放行；depth-0（主線）直接退出，不做 I/O。
3. hooks.json 設 timeout 10、onFailure continue；設定鍵登記於 `scripts/lib/config-keys.json`（含 Codex 鏡像），文件與版號同步更新。

驗收：`hooks/subagent-self-cap.test.js` 綠；neon（agy/gemini-4-neon-high）g1 三條必修已修，審查結論 SHIP-AS-IS @647f5340bb，3 條 🔵 列為後續（cap-read-isolation-test、full-transcript-rescan、state-and-utf8-hardening；原始結果：/fast/seats-twgame/tmp/gates/tokencut-review.json）。

回滾：revert 合併 commit，或把該 hook 設為關閉。

## 範圍

```yaml
scope:
  - { id: subagent-self-cap, repo: autopilot, paths: [.claude-plugin/marketplace.json, .claude-plugin/plugin.json, CLAUDE.md, README.md, README.zh-TW.md, docs/dev/hook-harness-matrix.md, docs/guide/settings-reference.md, hooks/README.md, hooks/hooks.json, hooks/subagent-self-cap.js, hooks/subagent-self-cap.test.js, platforms/codex/plugin/profiles/baselines/claude-hooks.json, platforms/codex/plugin/scripts/lib/config-keys.json, plugin.json, scripts/lib/config-keys.json] }
```

2026-12-20 依 PM 01MAADZSKG 整條移除
