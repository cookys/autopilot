# hetero-review knobs — off / on / auto

Moved verbatim from `skills/hetero-review/SKILL.md` (task 01MAM0RMB824Y4KVG2PW7HA2H4). The three knobs `plan_review`, `hetero_review`, and `consult_dispatch` each take off/on/auto:

- `off`: stage is skipped, an opt-out receipt is written, and a `capability_warnings` line is emitted.
- `on`: an explicit tuple is required; incomplete or invalid tuple exits 3 with existing message shape.
- `auto`: with ≥1 qualified seat expands tuple from topology and stamps `resolved_from: topology`; with absent file, malformed JSON, or zero seats falls back to native claude-native seat, stamps `resolved_from: native-fallback`, emits a `capability_warnings` line, and the stage still runs (never `on` with an empty tuple, never silently skipped).
