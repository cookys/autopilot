#!/usr/bin/env bash
# Push this host's seven-day dispatch usage snapshot, its ledger rows bundle (skill-usage + dispatch-usage)
# and the hourly hook-usage rows bundle (last 26 hours) to the configured fleet address.
set -euo pipefail

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)

# --roll-only: only run the hourly hook-usage rollup (the hook-usage-rollup.timer path). No upload, no
# send, and it must work without AUTOPILOT_USAGE_PUSH_TO: a host that never pushes still rolls.
# A failed roll exits non-zero here — this is the timer's own result, nothing else depends on it.
if [[ ${1:-} = --roll-only ]]; then
  exec node "$script_dir/hook-usage-rollup.js" roll
fi

if [[ -z ${AUTOPILOT_USAGE_PUSH_TO:-} ]]; then
  printf '%s\n' 'dispatch-usage-push: AUTOPILOT_USAGE_PUSH_TO is unset; skipping'
  exit 0
fi
# fleet recent only returns the newest 50 messages, so a busy seat loses packs between runs. When
# AUTOPILOT_USAGE_PUSH_TASK names a fleet task, every sent ref is also written to that task's comments,
# which usage-inbox-pull.js --task reads back. A failed comment only warns; it never changes the exit code.
comment_task() {
  [[ -n ${AUTOPILOT_USAGE_PUSH_TASK:-} ]] || return 0
  if ! "${FLEET_BIN:-fleet}" task comment "$AUTOPILOT_USAGE_PUSH_TASK" "$1" >/dev/null 2>&1; then
    printf '%s\n' 'dispatch-usage-push: task comment failed' >&2
  fi
}
umask 077
if ! usage_tmp=$(mktemp "${XDG_RUNTIME_DIR:-/dev/shm}/dispatch-usage-push.XXXXXXXX"); then
  printf '%s\n' 'dispatch-usage-push: temporary file creation failed' >&2
  exit 1
fi
export USAGE_PUSH_TMP="$usage_tmp"
# One EXIT trap for every temp file this script creates; the guarded ${hooks_tmp:-} rm covers the
# hook-usage bundle from its allocation (below) to exit, so the residue gate sees guaranteed cleanup.
trap 'node -e '\''for (const f of [process.env.USAGE_PUSH_TMP, process.env.USAGE_PUSH_ROWS_TMP, process.env.USAGE_PUSH_HOOK_TMP]) { try { require("fs").unlinkSync(f); } catch {} }'\''; rm -f "${hooks_tmp:-}"' EXIT
if ! node "$script_dir/dispatch-usage-report.js" --since 7d --out "$usage_tmp" >/dev/null 2>&1; then
  printf '%s\n' 'dispatch-usage-push: report failed' >&2
  exit 1
fi
chmod 0644 "$usage_tmp"
summary="dispatch-usage $(hostname) $(date +%F)"
if ! upload_output=$("${FLEET_BIN:-fleet}" upload "$usage_tmp" --summary "$summary" 2>/dev/null); then
  printf '%s\n' 'dispatch-usage-push: upload failed' >&2
  exit 1
fi
sha=$(printf '%s' "$upload_output" | node -e 'let s=""; process.stdin.on("data", c => s += c); process.stdin.on("end", () => { const m = s.match(/[0-9a-fA-F]{64}/); if (m) process.stdout.write(m[0].toLowerCase()); else process.exitCode = 1; });') || {
  printf '%s\n' 'dispatch-usage-push: upload returned no sha256' >&2
  exit 1
}
if ! "${FLEET_BIN:-fleet}" send "$AUTOPILOT_USAGE_PUSH_TO" "$summary ref=$sha" >/dev/null 2>&1; then
  printf '%s\n' 'dispatch-usage-push: send failed' >&2
  exit 1
fi
comment_task "$summary ref=$sha"

# Ledger rows bundle (skill-usage + dispatch-usage rows of the last seven days), sent the same way: upload, then send the ref.
# usage-count.js --days reads such files from any host's directory. No rows in the window means nothing is sent.
if ! rows_tmp=$(mktemp "${XDG_RUNTIME_DIR:-/dev/shm}/dispatch-usage-push.rows.XXXXXXXX"); then
  printf '%s\n' 'dispatch-usage-push: temporary file creation failed' >&2
  exit 1
fi
export USAGE_PUSH_ROWS_TMP="$rows_tmp"
if ! node "$script_dir/usage-count.js" --export 7 --out "$rows_tmp" >/dev/null 2>&1; then
  printf '%s\n' 'dispatch-usage-push: rows export failed' >&2
  exit 1
fi
if [[ -s $rows_tmp ]]; then
  chmod 0644 "$rows_tmp"
  rows_summary="usage-rows $(hostname) $(date +%F)"
  if ! rows_upload=$("${FLEET_BIN:-fleet}" upload "$rows_tmp" --summary "$rows_summary" 2>/dev/null); then
    printf '%s\n' 'dispatch-usage-push: rows upload failed' >&2
    exit 1
  fi
  rows_sha=$(printf '%s' "$rows_upload" | node -e 'let s=""; process.stdin.on("data", c => s += c); process.stdin.on("end", () => { const m = s.match(/[0-9a-fA-F]{64}/); if (m) process.stdout.write(m[0].toLowerCase()); else process.exitCode = 1; });') || {
    printf '%s\n' 'dispatch-usage-push: rows upload returned no sha256' >&2
    exit 1
  }
  if ! "${FLEET_BIN:-fleet}" send "$AUTOPILOT_USAGE_PUSH_TO" "$rows_summary ref=$rows_sha" >/dev/null 2>&1; then
    printf '%s\n' 'dispatch-usage-push: rows send failed' >&2
    exit 1
  fi
  comment_task "$rows_summary ref=$rows_sha"
fi

# Hook usage rows bundle (hook-usage/1 hourly rows of the last 26 hours; export --hours rolls first).
# A failure here only warns and never changes the exit code: the two packages above are already out
# when this runs. Hosts with several accounts keep the summary line host-only; the account travels in
# each row's os_user/seat. An empty export (no hook rows in the window) sends nothing, like usage-rows.
hooks_tmp=$(mktemp "${XDG_RUNTIME_DIR:-/dev/shm}/dispatch-usage-push.hooks.XXXXXXXX") || {
  printf '%s\n' 'dispatch-usage-push: hook-usage temporary file creation failed' >&2
}
if [[ -n $hooks_tmp ]]; then
  export USAGE_PUSH_HOOK_TMP="$hooks_tmp"
  hooks_summary="hook-usage $(hostname) $(date +%F)"
  if ! node "$script_dir/hook-usage-rollup.js" export --hours 26 --out "$hooks_tmp" >/dev/null 2>&1; then
    printf '%s\n' 'dispatch-usage-push: hook-usage export failed' >&2
  elif [[ -s $hooks_tmp ]]; then
    chmod 0644 "$hooks_tmp"
    if ! hooks_upload=$("${FLEET_BIN:-fleet}" upload "$hooks_tmp" --summary "$hooks_summary" 2>/dev/null); then
      printf '%s\n' 'dispatch-usage-push: hook-usage upload failed' >&2
    elif ! hooks_sha=$(printf '%s' "$hooks_upload" | node -e 'let s=""; process.stdin.on("data", c => s += c); process.stdin.on("end", () => { const m = s.match(/[0-9a-fA-F]{64}/); if (m) process.stdout.write(m[0].toLowerCase()); else process.exitCode = 1; });'); then
      printf '%s\n' 'dispatch-usage-push: hook-usage upload returned no sha256' >&2
    elif ! "${FLEET_BIN:-fleet}" send "$AUTOPILOT_USAGE_PUSH_TO" "$hooks_summary ref=$hooks_sha" >/dev/null 2>&1; then
      printf '%s\n' 'dispatch-usage-push: hook-usage send failed' >&2
    else
      comment_task "$hooks_summary ref=$hooks_sha"
    fi
  fi
fi
