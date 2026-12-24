# Continuation table (接續表) — legacy compat, read-only

Moved verbatim from `skills/handoff/SKILL.md` (task 01MAM0RMB824Y4KVG2PW7HA2H4). Old PM handoffs carry a `## 接續表` block with these keys. New handoffs do not write it; a resumed seat may still read it from an old file. Keys: `operator_thread`, `artifacts`, `pending_rulings`, `subagent_outputs`, `card_notes` (with an `executor` sub-field).

```yaml
## 接續表
operator_thread: <thread or 無>
artifacts: <paths or 無>
pending_rulings: 無
subagent_outputs: <reports or 無>
card_notes:
  executor: <address or 無>
```
