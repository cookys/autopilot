#!/bin/sh
# operator-quote-source-guard.sh — pure-sh pre-filter in front of hooks/operator-quote-source-guard.js
# (the per-turn-gate-subagent.sh precedent, 單 01MA6CR59EE13MR5XBR6A7CWF4).
#
# hooks.json registers ONE command for the PreToolUse member (mcp__fleet__send|reply|dispatch|task_comment):
#   f=${CLAUDE_PLUGIN_ROOT}/hooks/operator-quote-source-guard.sh;[ -f "$f" ]|| { …放行並留紀錄…; exit 0; }; exec sh "$f"
# Every fleet message would otherwise start node just to be told "no quote, no reminder" — most messages never
# mention the operator. This filter drops exactly that case with shell built-ins only (reading stdin starts no
# process): when the payload contains NONE of 操作員 / operator (any case) / \u (a JSON escape — undecidable
# here), the guard provably stays silent (its TRIGGER_RE can only fire on 操作員 or operator), so exit 0 with
# no output and without starting node.
#
# Soundness contract — node starts whenever anything is undecidable:
#   - any of the three markers present (a \u escape may hide an escaped 操作員/operator);
#   - empty content or an unreadable stdin: node judges the payload it is given (fail-open there);
#   - the shared preload or the hook itself missing (the hooks.json guard lets through and logs).
# The payload is forwarded BYTE-EXACT (builtins read it into a variable, printf re-emits it), so node sees
# the same stdin it would have seen without the filter; output and exit code are node's own.
set -u

ROOT=${CLAUDE_PLUGIN_ROOT:-$(cd -- "$(dirname -- "$0")/.." 2>/dev/null && pwd)}

nl='
'
input=
line=
while :; do
  if IFS= read -r line; then
    input="$input$line$nl"      # a successful read consumed one terminator: put it back
  elif [ -n "$line" ]; then
    input="$input$line"         # EOF cut the last line short: no terminator to restore
    break
  else
    break
  fi
done

# Empty content or a failed read is undecidable here — hand the original command the original stdin.
[ -n "$input" ] || { printf %s "$input" | node --require="$ROOT/hooks/_shared/gate-preload.js" "$ROOT/hooks/operator-quote-source-guard.js"; exit $?; }

case $input in
  *操作員*|*[oO][pP][eE][rR][aA][tT][oO][rR]*|*'\u'*) : ;;
  *) exit 0 ;;
esac

printf %s "$input" | node --require="$ROOT/hooks/_shared/gate-preload.js" "$ROOT/hooks/operator-quote-source-guard.js"
