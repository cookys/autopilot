#!/usr/bin/env bash
# scripts/reread-stats.test.sh — smoke test on a fixture jsonl.
set -uo pipefail
REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
fail=0
check() { if [[ "$2" == "$3" ]]; then echo "ok - $1"; else echo "FAIL - $1 (want [$3] got [$2])"; fail=1; fi; }

python3 -I "$REPO_ROOT/scripts/reread-stats.py" --self-test; check "--self-test" "$?" "0"

cat > "$TMP/fixture.jsonl" <<'EOF'
{"type":"assistant","timestamp":"2026-12-28T00:00:00Z","message":{"usage":{"input_tokens":10,"cache_read_input_tokens":100,"cache_creation_input_tokens":0},"content":[{"type":"tool_use","id":"t1","name":"Bash","input":{"command":"ls"}}]}}
{"type":"user","timestamp":"2026-12-28T00:10:00Z","message":{"content":[{"type":"tool_result","tool_use_id":"t1","content":"0123456789"}]}}
{"type":"assistant","timestamp":"2026-12-28T00:20:00Z","message":{"usage":{"input_tokens":20,"cache_read_input_tokens":200,"cache_creation_input_tokens":0},"content":[{"type":"text","text":"done"}]}}
EOF
out="$(python3 -I "$REPO_ROOT/scripts/reread-stats.py" "$TMP/fixture.jsonl" 2>&1)"; rc=$?
check "fixture exit 0" "$rc" "0"
check "calls=2" "$(printf '%s' "$out" | python3 -c 'import json,sys; print(json.load(sys.stdin)["calls"])')" "2"
check "median 165" "$(printf '%s' "$out" | python3 -c 'import json,sys; print(int(json.load(sys.stdin)["ctx_len_median"]))')" "165"
check "Bash growth 10" "$(printf '%s' "$out" | python3 -c 'import json,sys; print(json.load(sys.stdin)["growth_by_source"].get("tool-result:Bash"))')" "10"

# Finding 2: calls_per_hour only from selected assistant-call timestamps.
python3 - "$TMP/window.jsonl" <<'PY'
import json,sys
def a(ts): return {"type":"assistant","timestamp":ts,"message":{"usage":{"input_tokens":10,"cache_read_input_tokens":0,"cache_creation_input_tokens":0},"content":[{"type":"text","text":"x"}]}}
def u(ts): return {"type":"user","timestamp":ts,"message":{"content":[{"type":"text","text":"y"}]}}
rows=[a("2026-12-28T00:00:00Z"),u("2026-12-28T00:05:00Z"),u("2026-12-28T00:07:00Z"),u("2026-12-28T00:09:00Z"),a("2026-12-28T00:10:00Z"),u("2026-12-28T00:30:00Z")]
open(sys.argv[1],"w").write("\n".join(json.dumps(r) for r in rows)+"\n")
PY
out="$(python3 -I "$REPO_ROOT/scripts/reread-stats.py" --window 2 "$TMP/window.jsonl" 2>&1)"
check "window calls=2" "$(printf '%s' "$out" | python3 -c 'import json,sys; print(json.load(sys.stdin)["calls"])')" "2"
check "window rate only assistant stamps" "$(printf '%s' "$out" | python3 -c 'import json,sys; print(json.load(sys.stdin)["calls_per_hour_span"])')" "12.0"
check "window text:assistant counted" "$(printf '%s' "$out" | python3 -c 'import json,sys; print(json.load(sys.stdin)["growth_by_source"].get("text:assistant"))')" "2"

# Finding 3: growth restricted to first selected assistant call onward.
python3 - "$TMP/growth-window.jsonl" <<'PY'
import json,sys
def a(ts,content): return {"type":"assistant","timestamp":ts,"message":{"usage":{"input_tokens":10,"cache_read_input_tokens":0,"cache_creation_input_tokens":0},"content":content}}
rows=[
 a("2026-12-28T00:00:00Z",[{"type":"tool_use","id":"t1","name":"Bash","input":{}}]),
 {"type":"user","timestamp":"2026-12-28T00:05:00Z","message":{"content":[{"type":"tool_result","tool_use_id":"t1","content":"X"*5000}]}},
 a("2026-12-28T00:10:00Z",[{"type":"tool_use","id":"t2","name":"Bash","input":{}}]),
 {"type":"user","timestamp":"2026-12-28T00:11:00Z","message":{"content":[{"type":"tool_result","tool_use_id":"t2","content":"0123456789"}]}},
]
open(sys.argv[1],"w").write("\n".join(json.dumps(r) for r in rows)+"\n")
PY
out="$(python3 -I "$REPO_ROOT/scripts/reread-stats.py" --window 1 "$TMP/growth-window.jsonl" 2>&1)"
check "growth window excludes pre-window Bash" "$(printf '%s' "$out" | python3 -c 'import json,sys; print(json.load(sys.stdin)["growth_by_source"].get("tool-result:Bash"))')" "10"

# Finding 4: ordinary text blocks counted.
cat > "$TMP/text.jsonl" <<'EOF'
{"type":"assistant","timestamp":"2026-12-28T00:00:00Z","message":{"usage":{"input_tokens":10,"cache_read_input_tokens":0,"cache_creation_input_tokens":0},"content":[{"type":"text","text":"hello world"}]}}
{"type":"user","timestamp":"2026-12-28T00:01:00Z","message":{"content":[{"type":"text","text":"hi"}]}}
EOF
out="$(python3 -I "$REPO_ROOT/scripts/reread-stats.py" "$TMP/text.jsonl" 2>&1)"
check "text:assistant 11" "$(printf '%s' "$out" | python3 -c 'import json,sys; print(json.load(sys.stdin)["growth_by_source"].get("text:assistant"))')" "11"
check "text:user 2" "$(printf '%s' "$out" | python3 -c 'import json,sys; print(json.load(sys.stdin)["growth_by_source"].get("text:user"))')" "2"

# Finding 1: two assistant records sharing message.id are ONE call.
cat > "$TMP/dup.jsonl" <<'EOF'
{"type":"assistant","timestamp":"2026-12-28T00:00:00Z","message":{"id":"msg_1","usage":{"input_tokens":100,"cache_read_input_tokens":0,"cache_creation_input_tokens":0},"content":[{"type":"text","text":"a"}]}}
{"type":"assistant","timestamp":"2026-12-28T00:01:00Z","message":{"id":"msg_1","usage":{"input_tokens":200,"cache_read_input_tokens":0,"cache_creation_input_tokens":0},"content":[{"type":"text","text":"b"}]}}
EOF
out="$(python3 -I "$REPO_ROOT/scripts/reread-stats.py" "$TMP/dup.jsonl" 2>&1)"
check "dup message.id calls=1" "$(printf '%s' "$out" | python3 -c 'import json,sys; print(json.load(sys.stdin)["calls"])')" "1"
check "dup message.id median first" "$(printf '%s' "$out" | python3 -c 'import json,sys; print(int(json.load(sys.stdin)["ctx_len_median"]))')" "100"

# Finding 5: duplicate message.id counts as one call but distinct content
# blocks from all records sharing the id count toward growth_by_source.
cat > "$TMP/dup-growth.jsonl" <<'EOF'
{"type":"assistant","timestamp":"2026-12-28T00:00:00Z","message":{"id":"msg_dup","usage":{"input_tokens":100,"cache_read_input_tokens":0,"cache_creation_input_tokens":0},"content":[{"type":"text","text":"aaa"}]}}
{"type":"assistant","timestamp":"2026-12-28T00:01:00Z","message":{"id":"msg_dup","usage":{"input_tokens":200,"cache_read_input_tokens":0,"cache_creation_input_tokens":0},"content":[{"type":"text","text":"bbbbb"}]}}
EOF
out="$(python3 -I "$REPO_ROOT/scripts/reread-stats.py" "$TMP/dup-growth.jsonl" 2>&1)"
check "dup-growth calls=1" "$(printf '%s' "$out" | python3 -c 'import json,sys; print(json.load(sys.stdin)["calls"])')" "1"
check "dup-growth text:assistant 8" "$(printf '%s' "$out" | python3 -c 'import json,sys; print(json.load(sys.stdin)["growth_by_source"].get("text:assistant"))')" "8"

# Finding 2: string-valued message.content counts as ordinary text.
cat > "$TMP/string-content.jsonl" <<'EOF'
{"type":"assistant","timestamp":"2026-12-28T00:00:00Z","message":{"usage":{"input_tokens":10,"cache_read_input_tokens":0,"cache_creation_input_tokens":0},"content":[{"type":"text","text":"x"}]}}
{"type":"user","timestamp":"2026-12-28T00:01:00Z","message":{"content":"hello"}}
EOF
out="$(python3 -I "$REPO_ROOT/scripts/reread-stats.py" "$TMP/string-content.jsonl" 2>&1)"
check "string content text:user 5" "$(printf '%s' "$out" | python3 -c 'import json,sys; print(json.load(sys.stdin)["growth_by_source"].get("text:user"))')" "5"

# Fix4-1: opening skill_listing before the first selected assistant call
# (window=1, listing precedes both calls) still reports boot:skill_listing.
python3 - "$TMP/boot-listing.jsonl" <<'PY'
import json,sys
def a(ts): return {"type":"assistant","timestamp":ts,"message":{"usage":{"input_tokens":10,"cache_read_input_tokens":0,"cache_creation_input_tokens":0},"content":[{"type":"text","text":"x"}]}}
rows=[
 {"type":"user","timestamp":"2026-12-28T00:00:00Z","message":{"content":[{"type":"text","text":"The following skills are available: "+"x"*100}]}},
 a("2026-12-28T00:01:00Z"), a("2026-12-28T00:02:00Z"),
]
open(sys.argv[1],"w").write("\n".join(json.dumps(r) for r in rows)+"\n")
PY
out="$(python3 -I "$REPO_ROOT/scripts/reread-stats.py" --window 1 "$TMP/boot-listing.jsonl" 2>&1)"
check "boot listing pre-window present" "$(printf '%s' "$out" | python3 -c 'import json,sys; print("boot:skill_listing" in json.load(sys.stdin)["growth_by_source"])')" "True"
check "boot listing pre-window length" "$(printf '%s' "$out" | python3 -c 'import json,sys; print(json.load(sys.stdin)["growth_by_source"].get("boot:skill_listing"))')" "136"

# Fix5-2: skill_listing inside the selected window counts once as
# boot:skill_listing and must not also count as text:user.
python3 - "$TMP/inwindow-listing.jsonl" <<'PY'
import json,sys
def a(ts): return {"type":"assistant","timestamp":ts,"message":{"usage":{"input_tokens":10,"cache_read_input_tokens":0,"cache_creation_input_tokens":0},"content":[{"type":"text","text":"x"}]}}
rows=[a("2026-12-28T00:00:00Z"),
 {"type":"user","timestamp":"2026-12-28T00:01:00Z","message":{"content":[{"type":"text","text":"The following skills are available: "+"x"*100}]}},
 a("2026-12-28T00:02:00Z")]
open(sys.argv[1],"w").write("\n".join(json.dumps(r) for r in rows)+"\n")
PY
out="$(python3 -I "$REPO_ROOT/scripts/reread-stats.py" --window 10 "$TMP/inwindow-listing.jsonl" 2>&1)"
check "in-window listing boot once" "$(printf '%s' "$out" | python3 -c 'import json,sys; print(json.load(sys.stdin)["growth_by_source"].get("boot:skill_listing"))')" "136"
check "in-window listing not text:user" "$(printf '%s' "$out" | python3 -c 'import json,sys; print(json.load(sys.stdin)["growth_by_source"].get("text:user", 0))')" "0"
check "in-window listing text:assistant only" "$(printf '%s' "$out" | python3 -c 'import json,sys; print(json.load(sys.stdin)["growth_by_source"].get("text:assistant"))')" "2"

# Fix4-2: omitted cache-token fields treated as zero when input_tokens present.
cat > "$TMP/omitted-cache.jsonl" <<'EOF'
{"type":"assistant","timestamp":"2026-12-28T00:00:00Z","message":{"usage":{"input_tokens":100},"content":[{"type":"text","text":"x"}]}}
EOF
out="$(python3 -I "$REPO_ROOT/scripts/reread-stats.py" "$TMP/omitted-cache.jsonl" 2>&1)"
check "omitted cache calls=1" "$(printf '%s' "$out" | python3 -c 'import json,sys; print(json.load(sys.stdin)["calls"])')" "1"
check "omitted cache median 100" "$(printf '%s' "$out" | python3 -c 'import json,sys; print(int(json.load(sys.stdin)["ctx_len_median"]))')" "100"
# Fix6-3: first record of an id has no usage, second has usage 100 -> counted.
cat > "$TMP/dup-late-usage.jsonl" <<'EOF'
{"type":"assistant","timestamp":"2026-12-28T00:00:00Z","message":{"id":"msg_late","content":[{"type":"text","text":"a"}]}}
{"type":"assistant","timestamp":"2026-12-28T00:01:00Z","message":{"id":"msg_late","usage":{"input_tokens":100,"cache_read_input_tokens":0,"cache_creation_input_tokens":0},"content":[{"type":"text","text":"b"}]}}
EOF
out="$(python3 -I "$REPO_ROOT/scripts/reread-stats.py" "$TMP/dup-late-usage.jsonl" 2>&1)"
check "dup late-usage calls=1" "$(printf '%s' "$out" | python3 -c 'import json,sys; print(json.load(sys.stdin)["calls"])')" "1"
check "dup late-usage median 100" "$(printf '%s' "$out" | python3 -c 'import json,sys; print(int(json.load(sys.stdin)["ctx_len_median"]))')" "100"
exit "$fail"
