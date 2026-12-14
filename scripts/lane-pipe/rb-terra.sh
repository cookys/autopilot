#!/usr/bin/env bash
# Read-only verification. A Terra implementation must be checked by another family.
set -eu
source "$(dirname "$0")/common.sh"
task=$1
out=$STATE/runs/rbt/${2:-$task}
cd "$REPO"
pin=${LIVE_SHA:-}
if [[ -z $pin && -e $LIVE_PIN ]]; then pin=$(basename "$(realpath "$LIVE_PIN")"); fi
if [[ ${3:-local} == codex || $LOCAL_FAMILY == openai || $LOCAL_FAMILY == codex ]]; then
  opts=(--runner grok --model "$GROK_MODEL")
else
  opts=(--runner codex --model "$TERRA_MODEL" --effort low)
fi
{
  echo "Read only. Check each done_when item against the repository at $REPO and live pin ${pin:-unknown}."
  echo 'For each criterion emit ITEM <number> | REPO-MET <file:line evidence> or ITEM <number> | NOT-MET <gap>.'
  echo 'A live requirement needs ancestry evidence against the live pin. Never infer deployment from a merge.'
  timeout 20 fleet task show "$task" --json
  timeout 20 fleet task done-when "$task" show
  git log -10 --fixed-strings --grep="Fleet-Task: $task" --format='%H %s' --stat
  if [[ -n $pin ]]; then git log -10 --fixed-strings --grep="Fleet-Task: $task" --oneline "$pin" || echo 'Pin unavailable'; fi
} > "$out.prompt"
timeout 1500 "$AP/scripts/dispatch-author.sh" "${opts[@]}" --prompt-file "$out.prompt" \
  --repo-root "$REPO" --fleet-task "$task" --timeout 20m > "$out.out" 2> "$out.err"
raw=$(node "$BIN/runs.js" field "$out.out" raw_log)
[[ -n $raw ]] || raw=$out.out
grep -E '^ITEM [0-9]+ *\| *(NOT-MET|REPO-MET)( |$)' "$raw" > "$out.verdict"
