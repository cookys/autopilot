# waste-three 1229 — measurement

Fleet-Task: 01MAW0RBSXTTK2092845Y3ZVYH

## Before (given, not re-measured)

| Source | Baseline |
|---|---|
| PM, 2026-12-28, reread-stats.py ref 838c66883e71… (last 100 mainline calls) | median length 178,570; 147 calls/hour; opening 42,765. Top sources: file-search output 3.6M chars, opening skill list 2.6M, own command text 2.48M. |
| This session baseline (8e58abf7.jsonl, last 100) | ctx_len_median 141742; calls_per_hour_span 82.4; growth boot:skill_listing 14952; tool-result:Bash(read/search) reread 2,190,290. |

The two baseline transcripts were not readable from inside this sealed
sandbox, so no re-measurement of them was attempted and no guard was
worked around. `scripts/reread-stats.py` (stdlib, `--self-test`) is the
tool to re-run them with:

```sh
python3 scripts/reread-stats.py --window 100 <transcript>.jsonl
```

Note: no fetched copy of reread-stats.py existed in this sandbox; the
shipped copy is a fresh stdlib implementation with the same reported
fields (ctx_len_median, calls_per_hour_span, growth_by_source).

## After — measured in this worktree

- `cap-output.sh` on `seq 1 500`: printed 18 lines (judge fields + first 3
  + last 10) instead of 500; full output preserved in the printed
  `full_output=` temp file (`lines=500`, `bytes=1892`).
- `mainline-digest.sh`: one call replaces status/branch/HEAD/merge-base/
  worktree/unmerged checks in the fixture repo (see
  `scripts/mainline-digest.test.sh`).
- `skill-prune-local.sh`: dry-run by default; `--apply` only inside the
  caller's cwd settings file (tests use fixture `--settings` paths).

## After procedure (for the next live session)

1. Run `python3 scripts/reread-stats.py --window 100 <new transcript>.jsonl`
   and compare `ctx_len_median`, `calls_per_hour_span`, and the
   `boot:skill_listing` / `tool-result:Bash` growth entries against the
   before table above.
2. Run `scripts/skill-prune-local.sh <recent transcripts>` (dry-run),
   then `--apply` only after reviewing the candidate list.
