#!/usr/bin/env bash
# fake-wt-registry.sh — test double for hangar/bin/wt-registry.sh (H01 contract; reference R:
# /fast/seats-twgame/tmp/ap-lane/wta-ref/wt-registry.real.sh). It is NOT the real registry, but
# it implements R's OBSERVABLE contract so the A01/A02 wiring can be tested end to end without
# the hangar merge:
#
#   - persistent per-test state under WT_REGISTRY_STATE (resources/<id>.json — atomic tmp+rename,
#     0600; locks/<id>.lock — per-resource flock, R's take_lock shape)
#   - real flag parsing per subcommand: unknown flag / missing value / value starting with `--`
#     -> 64; the same subcommand/flag set as R
#   - state machine creating -> active -> released/retained/protected/needs_owner/failed ->
#     evaluating -> removed, with R's transitions; duplicate create refused (22);
#     activate only from creating (22); release validates owner identity + liveness (22);
#     retain never shortens retain_until; CAS via --expect-revision/--expect-generation (22)
#   - exit codes: 0 success (incl. idempotent no-ops), 64 usage/parameter, 22 conditional
#     refusal, 2 environment (no jq/lock tool), 4 I/O failure
#   - write subcommands print {"ok":true,"cmd":<sub>,"registry_schema":1} on success
#   - get --id ID --json prints the record; list [--state S] --json prints the array
#
# It also records its received argv (one element per line) to $FAKE_WT_LOG so tests can assert
# exactly which subcommand + arguments the rail sent.
#
# Env knobs for tests:
#   WT_REGISTRY_STATE          — state root (REQUIRED for writes; R defaults to the real
#                                per-host path, which a test must never touch)
#   FAKE_WT_LOG                — file to append the argv trace to (optional)
#   FAKE_WT_REGISTRY_FORCE_RC  — if set to an integer, every subcommand exits with it after
#                                logging (injection knob for failure tests)
set -euo pipefail

PROG="fake-wt-registry"
CLI_VERSION="1.0.0"
SCHEMA_VERSION=1

# Record the full argv (one element per line, bracketed by the program name) before we
# consume/shift anything, so the trace is faithful to the invocation.
if [ -n "${FAKE_WT_LOG:-}" ]; then
  {
    printf '# %s\n' "$PROG"
    for _a in "$@"; do
      printf '%s\n' "$_a"
    done
    printf '# /%s\n' "$PROG"
  } >> "$FAKE_WT_LOG" 2>/dev/null || true
fi

FORCE_RC="${FAKE_WT_REGISTRY_FORCE_RC:-}"

die() { local rc=$1; shift; echo "$PROG: $*" >&2; exit "$rc"; }
usage() { die 64 "usage: $PROG <version|create|activate|transfer|finish|release|retain|observe|protect|claim|archive-record|complete|fail|get|list> [args]"; }

# --- environment (R: 2 environment, 4 I/O) --------------------------------------
command -v jq >/dev/null 2>&1 || die 2 "jq not found in PATH"
if command -v flock >/dev/null 2>&1; then LOCK_TOOL=flock
elif command -v shlock >/dev/null 2>&1; then LOCK_TOOL=shlock
else die 2 "no lock tool found (need flock(1) or shlock(1))"
fi

state_root="${WT_REGISTRY_STATE:-}"
RES_DIR="$state_root/resources"
LOCK_DIR="$state_root/locks"
NOW="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

# --- identity ---------------------------------------------------------------------
HOSTNAME_VAL="$(hostname 2>/dev/null || true)"; [ -n "$HOSTNAME_VAL" ] || HOSTNAME_VAL="$(uname -n 2>/dev/null || echo unknown)"
UID_VAL="$(id -u)"
boot_id() {
  local b=""
  [ -r /proc/sys/kernel/random/boot_id ] && b="$(cat /proc/sys/kernel/random/boot_id 2>/dev/null || true)"
  printf '%s' "${b:-unknown}"
}
pid_start_ticks() {
  local p=$1 t=""
  if [ -n "$p" ] && [ -r "/proc/$p/stat" ]; then t="$(awk '{sub(/^.*\) /, ""); print $20}' "/proc/$p/stat" 2>/dev/null || true)"; fi
  printf '%s' "${t:-unknown}"
}

# --- id/path validation (R's rules, verbatim shape) --------------------------------
validate_id() {
  case $1 in
    ''|.*|*[!A-Za-z0-9._-]*) die 64 "invalid resource id: $1" ;;
  esac
}
validate_path() {
  local p=$1
  case "/$p/" in */../*) die 64 "parent traversal in path: $1" ;; esac
  while [ -n "$p" ]; do
    if [ -L "$p" ]; then die 64 "symlink in path: $1"; fi
    [[ $p == */* ]] || break
    p=${p%/*}
  done
}
res_path() { validate_id "$1"; printf '%s/%s.json' "$RES_DIR" "$1"; }
lock_path() { validate_id "$1"; printf '%s/%s.lock' "$LOCK_DIR" "$1"; }

# Writes need an explicit isolated state root: without one this fake would default to the
# REAL per-host registry path, which a test must never touch.
require_state_root() {
  [ -n "$state_root" ] || die 64 "WT_REGISTRY_STATE must be set (isolated test state root; the real per-host path is never touched)"
}

# --- locking (R: per-resource flock, max 10s; busy -> 4) -----------------------------
take_lock() {
  local lp=$1 fd=9
  eval "exec $fd>\"\$lp\"" || return 1
  if [ "$LOCK_TOOL" = flock ]; then
    flock -w 10 "$fd" 2>/dev/null && return 0 || return 1
  else
    local deadline=$(( $(date +%s) + 10 ))
    while [ "$(date +%s)" -lt "$deadline" ]; do
      shlock -p $$ -f "$lp" 2>/dev/null && return 0
      sleep 0.1
    done
    return 1
  fi
}

atomic_write() {
  local path=$1 content=$2 tmp
  tmp="$(mktemp "${path}.tmp.XXXXXX")" || return 4
  printf '%s' "$content" >"$tmp" || { rm -f "$tmp"; return 4; }
  chmod 0600 "$tmp" 2>/dev/null || true
  mv -f "$tmp" "$path" || { rm -f "$tmp"; return 4; }
  return 0
}

new_record_json() {
  jq -n \
    --argjson schema_version "$SCHEMA_VERSION" \
    --arg resource_id "$1" \
    --arg host "$HOSTNAME_VAL" --arg uid "$UID_VAL" \
    '{
      schema_version: $schema_version,
      resource_id: $resource_id,
      revision: 0,
      host: $host,
      uid: $uid,
      source: "",
      resource_type: "",
      owner_seat: "",
      run_id: "",
      session_id: "",
      pid: null,
      pid_start_ticks: "",
      boot_id: "",
      repo: "",
      git_common_dir: "",
      git_dir: "",
      path: "",
      device: "",
      inode: "",
      branch_ref: "",
      tip_sha: "",
      integration_ref: "",
      created_at: "",
      first_seen_at: "",
      finished_at: "",
      dead_confirmed_at: "",
      retain_until: "",
      retain_reason: "",
      owner_generation: 0,
      handoff_state: "",
      state: "",
      reason: "",
      last_error: "",
      archive_remote: "",
      archive_ref: "",
      archive_sha: "",
      verified_at: "",
      removed_at: ""
    }'
}

# with_lock <resource-id> <body-fn>: holds the per-resource lock, runs the body (receiving the
# record path as $1, emitting the new JSON on stdout), then atomically renames it into place.
# An empty body output is an idempotent no-op: nothing is written (R's with_lock).
with_lock() {
  local rid=$1 body=$2 lp new fp
  lp="$(lock_path "$rid")"
  if ! take_lock "$lp"; then die 4 "resource lock busy: $rid"; fi
  fp="$(res_path "$rid")"
  new="$("$body" "$fp")" || return $?
  if [ -n "$new" ]; then
    atomic_write "$fp" "$new" || die 4 "write failed for $rid"
  fi
  return 0
}

CONFLICT_REV=0 CONFLICT_GEN=0
cond_check() {
  local f=$1 rev=${2:-} gen=${3:-}
  local cur_rev cur_gen
  cur_rev="$(jq -r '.revision' "$f" 2>/dev/null || echo 0)"
  cur_gen="$(jq -r '.owner_generation' "$f" 2>/dev/null || echo 0)"
  CONFLICT_REV=0; CONFLICT_GEN=0
  [ -z "$rev" ] || [ "$rev" = "$cur_rev" ] || CONFLICT_REV=1
  [ -z "$gen" ] || [ "$gen" = "$cur_gen" ] || CONFLICT_GEN=1
  [ "$CONFLICT_REV" = 0 ] && [ "$CONFLICT_GEN" = 0 ]
}
conflict_err() {
  local rid=$1
  if [ "$CONFLICT_REV" = 1 ]; then echo "$PROG: stale revision on $rid (expected revision does not match stored)" >&2
  elif [ "$CONFLICT_GEN" = 1 ]; then echo "$PROG: old owner generation on $rid" >&2
  fi
}
cond_or_die() {
  local fp=$1 rev=${2:-} gen=${3:-} rid=${4:-}
  if ! cond_check "$fp" "$rev" "$gen"; then conflict_err "$rid" >&2; return 22; fi
}
guard_not_removed() {
  local fp=$1 sub=$2 rid=$3 st
  st="$(jq -r '.state' "$fp")"
  [ "$st" != "removed" ] && return 0
  echo "$PROG: $sub: resource $rid is in state removed (terminal; no further writes)" >&2
  return 22
}
noop_msg() { echo "$PROG: $1 (idempotent no-op)" >&2; }

# --- forced RC injection (after logging, before any state work) ----------------------
[ -z "$FORCE_RC" ] || { [ "${1:-}" = "version" ] || [ "${1:-}" = "--version" ] || true; }

# --- subcommand implementations (flag sets identical to R) ----------------------------

cmd_version() {
  jq -cn --arg cli "$CLI_VERSION" --argjson schema "$SCHEMA_VERSION" '{cli: $cli, registry_schema: $schema}'
}

cmd_create() {
  require_state_root
  local id="" path="" source="" rtype="" seat="" run_id="" session="" branch="" integ="" exp_rev="" exp_gen=""
  while [ $# -gt 0 ]; do
    case $1 in
      --id) id=${2-}; shift 2 ;;
      --path) path=${2-}; shift 2 ;;
      --source) source=${2-}; shift 2 ;;
      --resource-type) rtype=${2-}; shift 2 ;;
      --owner-seat) seat=${2-}; shift 2 ;;
      --run-id) run_id=${2-}; shift 2 ;;
      --session-id) session=${2-}; shift 2 ;;
      --branch-ref) branch=${2-}; shift 2 ;;
      --integration-ref) integ=${2-}; shift 2 ;;
      --expect-revision) exp_rev=${2-}; shift 2 ;;
      --expect-generation) exp_gen=${2-}; shift 2 ;;
      *) die 64 "create: unknown flag $1" ;;
    esac
  done
  [ -n "$id" ] || die 64 "create: --id required"
  validate_path "$path"
  CR_ID=$id CR_PATH=$path CR_SOURCE=$source CR_RTYPE=$rtype CR_SEAT=$seat CR_RUN=$run_id
  CR_SESSION=$session CR_BRANCH=$branch CR_INTEG=$integ CR_EXP_REV=$exp_rev CR_EXP_GEN=$exp_gen
  mkdir -p "$RES_DIR" "$LOCK_DIR" || die 4 "cannot create state root $state_root"
  with_lock "$id" _create_body
}
_create_body() {
  local fp=$1
  if [ -e "$fp" ]; then die 22 "duplicate resource id: $CR_ID"; fi
  if ! cond_check "$fp" "${CR_EXP_REV:-}" "${CR_EXP_GEN:-}"; then conflict_err "$CR_ID" >&2; return 22; fi
  new_record_json "$CR_ID" | jq \
    --arg state creating --arg created_at "$NOW" \
    --arg source "$CR_SOURCE" --arg rtype "$CR_RTYPE" --arg seat "$CR_SEAT" \
    --arg run_id "$CR_RUN" --arg session "$CR_SESSION" \
    --arg path "$CR_PATH" --arg branch "$CR_BRANCH" --arg integ "$CR_INTEG" \
    '.state=$state | .created_at=$created_at | .source=$source | .resource_type=$rtype
     | .owner_seat=$seat | .run_id=$run_id | .session_id=$session
     | .path=$path | .branch_ref=$branch | .integration_ref=$integ
     | .owner_generation=1 | .revision=1 | .reason="" | .last_error=""'
}

cmd_activate() {
  require_state_root
  local id="" exp_rev="" exp_gen="" path="" repo="" gcd="" gd="" dev="" ino="" branch="" tip="" integ="" seat="" run_id="" session="" pid=""
  while [ $# -gt 0 ]; do
    case $1 in
      --id) id=${2-}; shift 2 ;;
      --expect-revision) exp_rev=${2-}; shift 2 ;;
      --expect-generation) exp_gen=${2-}; shift 2 ;;
      --path) path=${2-}; shift 2 ;;
      --repo) repo=${2-}; shift 2 ;;
      --git-common-dir) gcd=${2-}; shift 2 ;;
      --git-dir) gd=${2-}; shift 2 ;;
      --device) dev=${2-}; shift 2 ;;
      --inode) ino=${2-}; shift 2 ;;
      --branch-ref) branch=${2-}; shift 2 ;;
      --tip-sha) tip=${2-}; shift 2 ;;
      --integration-ref) integ=${2-}; shift 2 ;;
      --owner-seat) seat=${2-}; shift 2 ;;
      --run-id) run_id=${2-}; shift 2 ;;
      --session-id) session=${2-}; shift 2 ;;
      --pid) pid=${2-}; shift 2 ;;
      *) die 64 "activate: unknown flag $1" ;;
    esac
  done
  [ -n "$id" ] || die 64 "activate: --id required"
  local fp; fp="$(res_path "$id")"
  [ -e "$fp" ] || die 22 "no such resource: $id"
  AC_ID=$id AC_EXP_REV=$exp_rev AC_EXP_GEN=$exp_gen AC_PATH=$path AC_REPO=$repo AC_GCD=$gcd AC_GD=$gd
  AC_DEV=$dev AC_INO=$ino AC_BRANCH=$branch AC_TIP=$tip AC_INTEG=$integ AC_SEAT=$seat
  AC_RUN=$run_id AC_SESSION=$session AC_PID=$pid
  with_lock "$id" _activate_body
}
_activate_body() {
  local fp=$1
  local st; st="$(jq -r '.state' "$fp")"
  [ "$st" = "creating" ] || die 22 "activate: resource $AC_ID is in state $st, expected creating"
  cond_or_die "$fp" "${AC_EXP_REV:-}" "${AC_EXP_GEN:-}" "$AC_ID" || return 22
  validate_path "${AC_PATH:-$(jq -r '.path' "$fp")}"
  validate_path "$AC_REPO"
  validate_path "$AC_GCD"
  validate_path "$AC_GD"
  jq --arg now "$NOW" \
     --arg path "$AC_PATH" --arg repo "$AC_REPO" --arg gcd "$AC_GCD" --arg gd "$AC_GD" \
     --arg dev "$AC_DEV" --arg ino "$AC_INO" --arg branch "$AC_BRANCH" --arg tip "$AC_TIP" \
     --arg integ "$AC_INTEG" --arg seat "$AC_SEAT" --arg run_id "$AC_RUN" --arg session "$AC_SESSION" \
     --arg pid "$AC_PID" --arg boot "$(boot_id)" --arg ticks "$(pid_start_ticks "${AC_PID:-$$}")" \
     '.state="active" | .first_seen_at=(if .first_seen_at=="" then $now else .first_seen_at end)
      | .path=(if $path=="" then .path else $path end)
      | .repo=(if $repo=="" then .repo else $repo end)
      | .git_common_dir=(if $gcd=="" then .git_common_dir else $gcd end)
      | .git_dir=(if $gd=="" then .git_dir else $gd end)
      | .device=(if $dev=="" then .device else $dev end)
      | .inode=(if $ino=="" then .inode else $ino end)
      | .branch_ref=(if $branch=="" then .branch_ref else $branch end)
      | .tip_sha=(if $tip=="" then .tip_sha else $tip end)
      | .integration_ref=(if $integ=="" then .integration_ref else $integ end)
      | .owner_seat=(if $seat=="" then .owner_seat else $seat end)
      | .run_id=(if $run_id=="" then .run_id else $run_id end)
      | .session_id=(if $session=="" then .session_id else $session end)
      | .pid=(if $pid=="" then .pid else ($pid|tonumber) end)
      | .boot_id=$boot | .pid_start_ticks=$ticks
      | .revision=(.revision+1) | .last_error=""' "$fp"
}

cmd_transfer() {
  require_state_root
  local id="" gen="" ngen="" seat="" session="" run_id="" pid="" reason="" exp_rev=""
  while [ $# -gt 0 ]; do
    case $1 in
      --id) id=${2-}; shift 2 ;;
      --owner-generation) gen=${2-}; shift 2 ;;
      --new-owner-gen) ngen=${2-}; shift 2 ;;
      --target-seat) seat=${2-}; shift 2 ;;
      --target-session) session=${2-}; shift 2 ;;
      --target-run) run_id=${2-}; shift 2 ;;
      --target-pid) pid=${2-}; shift 2 ;;
      --reason) reason=${2-}; shift 2 ;;
      --expect-revision) exp_rev=${2-}; shift 2 ;;
      *) die 64 "transfer: unknown flag $1" ;;
    esac
  done
  [ -n "$id" ] && [ -n "$gen" ] && [ -n "$ngen" ] && [ -n "$seat" ] || die 64 "transfer: --id --owner-generation --new-owner-gen --target-seat required"
  local fp; fp="$(res_path "$id")"
  [ -e "$fp" ] || die 22 "no such resource: $id"
  TR_ID=$id TR_GEN=$gen TR_NGEN=$ngen TR_SEAT=$seat TR_SESSION=$session TR_RUN=$run_id
  TR_PID=$pid TR_REASON=$reason TR_EXP_REV=$exp_rev
  with_lock "$id" _transfer_body
}
_transfer_body() {
  local fp=$1
  cond_or_die "$fp" "${TR_EXP_REV:-}" "$TR_GEN" "$TR_ID" || return 22
  local cur_state cur_gen
  cur_state="$(jq -r '.state' "$fp")"
  cur_gen="$(jq -r '.owner_generation' "$fp")"
  case $cur_state in
    creating|active|released) ;;
    *) die 22 "transfer: resource $TR_ID is in state $cur_state (must be creating/active/released)" ;;
  esac
  [ "$TR_NGEN" -gt "$cur_gen" ] || die 64 "transfer: --new-owner-gen must be greater than current generation $cur_gen"
  jq --arg seat "$TR_SEAT" --arg session "$TR_SESSION" --arg run "$TR_RUN" --arg pid "$TR_PID" \
     --arg boot "$(boot_id)" --arg ticks "$(pid_start_ticks "$TR_PID")" \
     --arg now "$NOW" --argjson ngen "$TR_NGEN" --arg reason "$TR_REASON" \
     '.owner_seat=$seat | .session_id=(if $session=="" then .session_id else $session end)
      | .run_id=(if $run=="" then .run_id else $run end)
      | .pid=(if $pid=="" then null else ($pid|tonumber) end)
      | .boot_id=$boot | .pid_start_ticks=$ticks
      | .owner_generation=$ngen | .handoff_state="complete"
      | .reason=(if $reason=="" then "transferred" else $reason end)
      | .first_seen_at=(if .first_seen_at=="" then $now else .first_seen_at end)
      | .revision=(.revision+1) | .last_error=""' "$fp"
}

cmd_finish() {
  require_state_root
  local id="" exp_rev="" exp_gen="" ec="" reason=""
  while [ $# -gt 0 ]; do
    case $1 in
      --id) id=${2-}; shift 2 ;;
      --expect-revision) exp_rev=${2-}; shift 2 ;;
      --expect-generation) exp_gen=${2-}; shift 2 ;;
      --exit-code) ec=${2-}; shift 2 ;;
      --reason) reason=${2-}; shift 2 ;;
      *) die 64 "finish: unknown flag $1" ;;
    esac
  done
  [ -n "$id" ] || die 64 "finish: --id required"
  local fp; fp="$(res_path "$id")"
  [ -e "$fp" ] || die 22 "no such resource: $id"
  FIN_ID=$id FIN_EXP_REV=$exp_rev FIN_EXP_GEN=$exp_gen FIN_EC=$ec FIN_REASON=$reason
  with_lock "$id" _finish_body
}
_finish_body() {
  local fp=$1
  guard_not_removed "$fp" finish "$FIN_ID" || return 22
  cond_or_die "$fp" "${FIN_EXP_REV:-}" "${FIN_EXP_GEN:-}" "$FIN_ID" || return 22
  local cur_fin
  cur_fin="$(jq -r '.finished_at' "$fp")"
  if [ -n "$cur_fin" ]; then
    noop_msg "finish already recorded for $FIN_ID at $cur_fin"
    return 0
  fi
  local st
  st="$(jq -r '.state' "$fp")"
  case $st in
    creating|active) ;;
    *) die 22 "finish: resource $FIN_ID already in state $st" ;;
  esac
  jq --arg now "$NOW" --arg ec "$FIN_EC" --arg reason "$FIN_REASON" \
     '.finished_at=$now | .reason=(if $reason=="" then "finished" else $reason end)
      | .last_error=(if $ec=="" then "" else "exit_code=" + $ec end)
      | .revision=(.revision+1)' "$fp"
}

cmd_release() {
  require_state_root
  local id="" gen="" seat="" session="" pid="" handoff="complete" exp_rev=""
  while [ $# -gt 0 ]; do
    case $1 in
      --id) id=${2-}; shift 2 ;;
      --owner-generation) gen=${2-}; shift 2 ;;
      --seat) seat=${2-}; shift 2 ;;
      --session) session=${2-}; shift 2 ;;
      --pid) pid=${2-}; shift 2 ;;
      --handoff) handoff=${2-}; shift 2 ;;
      --expect-revision) exp_rev=${2-}; shift 2 ;;
      *) die 64 "release: unknown flag $1" ;;
    esac
  done
  [ -n "$id" ] && [ -n "$gen" ] || die 64 "release: --id --owner-generation required"
  case $handoff in complete|partial) ;; *) die 64 "release: --handoff must be complete|partial" ;; esac
  local fp; fp="$(res_path "$id")"
  [ -e "$fp" ] || die 22 "no such resource: $id"
  REL_ID=$id REL_GEN=$gen REL_SEAT=$seat REL_SESSION=$session REL_PID=$pid REL_HANDOFF=$handoff REL_EXP_REV=$exp_rev
  with_lock "$id" _release_body
}
_release_body() {
  local fp=$1
  cond_or_die "$fp" "${REL_EXP_REV:-}" "$REL_GEN" "$REL_ID" || return 22
  local st; st="$(jq -r '.state' "$fp")"
  local handoff
  handoff="$(jq -r '.handoff_state' "$fp")"
  case "$st:$handoff:$REL_HANDOFF" in
    active:*|released:partial:*|released:complete:complete) ;;
    *) die 22 "release: invalid transition for $REL_ID ($st/$handoff to $REL_HANDOFF)" ;;
  esac
  local cur_seat cur_session cur_pid matched=1 presented=0
  cur_seat="$(jq -r '.owner_seat' "$fp")"
  cur_session="$(jq -r '.session_id' "$fp")"
  cur_pid="$(jq -r '.pid // ""' "$fp")"
  if [ -n "$REL_SEAT" ]; then
    presented=1
    [ "$REL_SEAT" = "$cur_seat" ] || matched=0
  fi
  if [ -n "$REL_SESSION" ]; then
    presented=1
    [ "$REL_SESSION" = "$cur_session" ] || matched=0
  fi
  if [ -n "$REL_PID" ]; then
    presented=1
    [ "$REL_PID" = "$cur_pid" ] || matched=0
  fi
  if [ "$presented" = 0 ]; then
    die 22 "release: caller must present an owner identity (--seat/--session/--pid)"
  fi
  if [ "$matched" != 1 ]; then
    die 22 "release: caller is not the recorded owner of $REL_ID"
  fi
  local recorded_pid
  recorded_pid="$(jq -r '.pid // empty' "$fp")"
  if [ -n "$recorded_pid" ]; then
    if [ ! -r "/proc/$recorded_pid/stat" ]; then
      die 22 "release: recorded owner process $recorded_pid is gone; release must come from the live owner side"
    fi
    local rec_ticks rec_boot cur_ticks cur_boot
    rec_ticks="$(jq -r '.pid_start_ticks' "$fp")"
    rec_boot="$(jq -r '.boot_id' "$fp")"
    cur_ticks="$(pid_start_ticks "$recorded_pid")"
    cur_boot="$(boot_id)"
    if [ "$rec_ticks" != "unknown" ] && [ "$cur_ticks" != "unknown" ] && [ "$rec_ticks" != "$cur_ticks" ]; then
      die 22 "release: recorded process $recorded_pid is not the same process (start ticks differ)"
    fi
    if [ "$rec_boot" != "unknown" ] && [ "$cur_boot" != "unknown" ] && [ "$rec_boot" != "$cur_boot" ]; then
      die 22 "release: recorded process $recorded_pid was from another boot"
    fi
  fi
  if [ "$st" = released ] && [ "$handoff" = "$REL_HANDOFF" ]; then
    noop_msg "release already recorded for $REL_ID"
    return 0
  fi
  jq --arg now "$NOW" --arg handoff "$REL_HANDOFF" --arg seat "$REL_SEAT" --arg session "$REL_SESSION" \
     '.state="released" | .handoff_state=$handoff | .first_seen_at=(if .first_seen_at=="" then $now else .first_seen_at end)
      | (if $seat=="" then . else .owner_seat=$seat end)
      | (if $session=="" then . else .session_id=$session end)
      | .revision=(.revision+1) | .reason="released" | .last_error=""' "$fp"
}

cmd_retain() {
  require_state_root
  local id="" until="" reason="" exp_rev=""
  while [ $# -gt 0 ]; do
    case $1 in
      --id) id=${2-}; shift 2 ;;
      --until) until=${2-}; shift 2 ;;
      --reason) reason=${2-}; shift 2 ;;
      --expect-revision) exp_rev=${2-}; shift 2 ;;
      *) die 64 "retain: unknown flag $1" ;;
    esac
  done
  [ -n "$id" ] && [ -n "$until" ] && [ -n "$reason" ] || die 64 "retain: --id --until --reason required"
  local fp; fp="$(res_path "$id")"
  [ -e "$fp" ] || die 22 "no such resource: $id"
  RET_ID=$id RET_UNTIL=$until RET_REASON=$reason RET_EXP_REV=$exp_rev
  with_lock "$id" _retain_body
}
_retain_body() {
  local fp=$1
  guard_not_removed "$fp" retain "$RET_ID" || return 22
  cond_or_die "$fp" "${RET_EXP_REV:-}" "" "$RET_ID" || return 22
  local cur_until cur_reason st
  cur_until="$(jq -r '.retain_until' "$fp")"
  cur_reason="$(jq -r '.retain_reason' "$fp")"
  st="$(jq -r '.state' "$fp")"
  local keep="$RET_UNTIL"
  if [ -n "$cur_until" ] && [[ "$cur_until" > "$keep" ]]; then keep="$cur_until"; fi
  if [ "$st" = "retained" ] && [ "$keep" = "$cur_until" ] && [ "$RET_REASON" = "$cur_reason" ] &&
     jq -e '.verified_at==""' "$fp" >/dev/null; then
    noop_msg "retain unchanged for $RET_ID"
    return 0
  fi
  jq --arg until "$keep" --arg reason "$RET_REASON" --arg now "$NOW" \
     '.retain_until=$until | .retain_reason=$reason | .reason="retained"
      | .archive_remote="" | .archive_ref="" | .archive_sha="" | .verified_at=""
      | .state=(if (.state|test("^(retained|protected|needs_owner|failed)$")) then .state else "retained" end)
      | .first_seen_at=(if .first_seen_at=="" then $now else .first_seen_at end)
      | .revision=(.revision+1)' "$fp"
}

cmd_observe() {
  require_state_root
  local id="" first="" dead="" exp_rev=""
  while [ $# -gt 0 ]; do
    case $1 in
      --id) id=${2-}; shift 2 ;;
      --first-seen) first=${2-}; shift 2 ;;
      --dead) dead=${2-}; shift 2 ;;
      --expect-revision) exp_rev=${2-}; shift 2 ;;
      *) die 64 "observe: unknown flag $1" ;;
    esac
  done
  [ -n "$id" ] || die 64 "observe: --id required"
  [ -n "$first" ] || [ -n "$dead" ] || die 64 "observe: need --first-seen and/or --dead"
  local fp; fp="$(res_path "$id")"
  [ -e "$fp" ] || die 22 "no such resource: $id"
  OBS_ID=$id OBS_FIRST=$first OBS_DEAD=$dead OBS_EXP_REV=$exp_rev
  with_lock "$id" _observe_body
}
_observe_body() {
  local fp=$1
  guard_not_removed "$fp" observe "$OBS_ID" || return 22
  local cur_first cur_dead
  cur_first="$(jq -r '.first_seen_at' "$fp")"
  cur_dead="$(jq -r '.dead_confirmed_at' "$fp")"
  if { [ -z "$OBS_FIRST" ] || [ "$OBS_FIRST" = "$cur_first" ]; } && { [ -z "$OBS_DEAD" ] || [ "$OBS_DEAD" = "$cur_dead" ]; }; then
    noop_msg "observe already recorded for $OBS_ID"
    return 0
  fi
  cond_or_die "$fp" "${OBS_EXP_REV:-}" "" "$OBS_ID" || return 22
  jq --arg first "$OBS_FIRST" --arg dead "$OBS_DEAD" --arg now "$NOW" \
     '.first_seen_at=(if $first=="" then .first_seen_at
        elif .first_seen_at=="" or .first_seen_at > $first then $first
        else .first_seen_at end)
      | .dead_confirmed_at=(if $dead=="" then .dead_confirmed_at
        elif .dead_confirmed_at=="" or .dead_confirmed_at > $dead then $dead
        else .dead_confirmed_at end)
      | .revision=(.revision+1)' "$fp"
}

cmd_protect() {
  require_state_root
  local id="" reason="" kind="" exp_rev=""
  while [ $# -gt 0 ]; do
    case $1 in
      --id) id=${2-}; shift 2 ;;
      --reason) reason=${2-}; shift 2 ;;
      --dirty) kind=dirty; shift ;;
      --locked) kind=locked; shift ;;
      --unknown) kind=unknown; shift ;;
      --expect-revision) exp_rev=${2-}; shift 2 ;;
      *) die 64 "protect: unknown flag $1" ;;
    esac
  done
  [ -n "$id" ] && [ -n "$reason" ] || die 64 "protect: --id --reason required"
  local fp; fp="$(res_path "$id")"
  [ -e "$fp" ] || die 22 "no such resource: $id"
  PROT_ID=$id PROT_REASON=$reason PROT_KIND=$kind PROT_EXP_REV=$exp_rev
  with_lock "$id" _protect_body
}
_protect_body() {
  local fp=$1
  guard_not_removed "$fp" protect "$PROT_ID" || return 22
  cond_or_die "$fp" "${PROT_EXP_REV:-}" "" "$PROT_ID" || return 22
  local reason="${PROT_KIND:+$PROT_KIND:}$PROT_REASON"
  local cur_reason st
  cur_reason="$(jq -r '.reason' "$fp")"
  st="$(jq -r '.state' "$fp")"
  if [ "$st" = "protected" ] && [ "$cur_reason" = "$reason" ] &&
     jq -e '.verified_at==""' "$fp" >/dev/null; then
    noop_msg "protect already recorded for $PROT_ID"
    return 0
  fi
  jq --arg reason "$reason" --arg now "$NOW" \
     '.state="protected" | .reason=$reason
      | .archive_remote="" | .archive_ref="" | .archive_sha="" | .verified_at=""
      | .first_seen_at=(if .first_seen_at=="" then $now else .first_seen_at end)
      | .revision=(.revision+1)' "$fp"
}

cmd_claim() {
  require_state_root
  local id="" gen="" seat="" session="" finalizer="" exp_rev=""
  while [ $# -gt 0 ]; do
    case $1 in
      --id) id=${2-}; shift 2 ;;
      --owner-generation) gen=${2-}; shift 2 ;;
      --seat) seat=${2-}; shift 2 ;;
      --session) session=${2-}; shift 2 ;;
      --finalizer) finalizer=${2-}; shift 2 ;;
      --expect-revision) exp_rev=${2-}; shift 2 ;;
      *) die 64 "claim: unknown flag $1" ;;
    esac
  done
  [ -n "$id" ] && [ -n "$gen" ] && [ -n "$seat" ] || die 64 "claim: --id --owner-generation --seat required"
  local fp; fp="$(res_path "$id")"
  [ -e "$fp" ] || die 22 "no such resource: $id"
  CLM_ID=$id CLM_GEN=$gen CLM_SEAT=$seat CLM_SESSION=$session CLM_FINALIZER=$finalizer CLM_EXP_REV=$exp_rev
  with_lock "$id" _claim_body
}
_claim_body() {
  local fp=$1
  cond_or_die "$fp" "${CLM_EXP_REV:-}" "$CLM_GEN" "$CLM_ID" || return 22
  local st handoff
  st="$(jq -r '.state' "$fp")"
  handoff="$(jq -r '.handoff_state' "$fp")"
  case $st in
    released|retained|protected|needs_owner|failed) ;;
    *) die 22 "claim: resource $CLM_ID is in state $st (must be released/retained/protected/needs_owner/failed)" ;;
  esac
  if [ "$st" = "released" ] && [ "$handoff" != "complete" ]; then
    local recorded_pid rec_ticks rec_boot
    recorded_pid="$(jq -r '.pid // empty' "$fp")"
    if [ -z "$recorded_pid" ]; then
      die 22 "claim: $CLM_ID handoff is $handoff and no owner pid recorded; not claimable"
    fi
    rec_ticks="$(jq -r '.pid_start_ticks' "$fp")"
    rec_boot="$(jq -r '.boot_id' "$fp")"
    local cur_boot cur_ticks
    cur_boot="$(boot_id)"
    case "$rec_boot:$cur_boot" in
      :*|unknown:*|null:*|*:unknown|*:) die 22 "claim: cannot verify owner boot for $CLM_ID" ;;
    esac
    if [ "$rec_boot" = "$cur_boot" ]; then
      [ -r /proc/self/stat ] || die 22 "claim: cannot verify owner process"
      if [ -d "/proc/$recorded_pid" ]; then
        cur_ticks="$(pid_start_ticks "$recorded_pid")"
        if ! [[ $rec_ticks =~ ^[0-9]+$ && $cur_ticks =~ ^[0-9]+$ && $rec_ticks != "$cur_ticks" ]]; then
          die 22 "claim: owner process $recorded_pid still alive or identity uncertain"
        fi
      fi
    fi
  fi
  local ngen=$(( CLM_GEN + 1 ))
  jq --arg seat "$CLM_SEAT" --arg session "$CLM_SESSION" --arg fin "$CLM_FINALIZER" --argjson ngen "$ngen" --arg now "$NOW" \
     '.state="evaluating" | .owner_seat=$seat | .session_id=(if $session=="" then .session_id else $session end)
      | .owner_generation=$ngen | .handoff_state="claimed"
      | .reason=(if $fin=="" then "claimed" else "claimed_by=" + $fin end)
      | .first_seen_at=(if .first_seen_at=="" then $now else .first_seen_at end)
      | .archive_remote="" | .archive_ref="" | .archive_sha="" | .verified_at=""
      | .revision=(.revision+1)' "$fp"
}

cmd_archive_record() {
  require_state_root
  local id="" gen="" remote="" ref="" sha="" verified="" exp_rev=""
  while [ $# -gt 0 ]; do
    case $1 in
      --id) id=${2-}; shift 2 ;;
      --owner-generation) gen=${2-}; shift 2 ;;
      --remote) remote=${2-}; shift 2 ;;
      --ref) ref=${2-}; shift 2 ;;
      --sha) sha=${2-}; shift 2 ;;
      --verified-at) verified=${2-}; shift 2 ;;
      --expect-revision) exp_rev=${2-}; shift 2 ;;
      *) die 64 "archive-record: unknown flag $1" ;;
    esac
  done
  [ -n "$id" ] && [ -n "$gen" ] && [ -n "$remote" ] && [ -n "$ref" ] && [ -n "$sha" ] \
    || die 64 "archive-record: --id --owner-generation --remote --ref --sha required"
  local fp; fp="$(res_path "$id")"
  [ -e "$fp" ] || die 22 "no such resource: $id"
  AR_ID=$id AR_GEN=$gen AR_REMOTE=$remote AR_REF=$ref AR_SHA=$sha AR_VERIFIED=$verified AR_EXP_REV=$exp_rev
  with_lock "$id" _archive_record_body
}
_archive_record_body() {
  local fp=$1
  cond_or_die "$fp" "${AR_EXP_REV:-}" "$AR_GEN" "$AR_ID" || return 22
  local st; st="$(jq -r '.state' "$fp")"
  case $st in evaluating|retained|protected|needs_owner|failed) ;; *) die 22 "archive-record: resource $AR_ID is in state $st (must be evaluating/retained/protected/needs_owner/failed)" ;; esac
  local v="$AR_VERIFIED"; [ -n "$v" ] || v="$NOW"
  jq --arg remote "$AR_REMOTE" --arg ref "$AR_REF" --arg sha "$AR_SHA" --arg v "$v" \
     '.archive_remote=$remote | .archive_ref=$ref | .archive_sha=$sha | .verified_at=$v
      | .revision=(.revision+1)' "$fp"
}

cmd_complete() {
  require_state_root
  local id="" gen="" result="" reason="" removed_at="" exp_rev=""
  while [ $# -gt 0 ]; do
    case $1 in
      --id) id=${2-}; shift 2 ;;
      --owner-generation) gen=${2-}; shift 2 ;;
      --result) result=${2-}; shift 2 ;;
      --reason) reason=${2-}; shift 2 ;;
      --removed-at) removed_at=${2-}; shift 2 ;;
      --expect-revision) exp_rev=${2-}; shift 2 ;;
      *) die 64 "complete: unknown flag $1" ;;
    esac
  done
  [ -n "$id" ] && [ -n "$gen" ] && [ -n "$result" ] || die 64 "complete: --id --owner-generation --result required"
  case $result in removed|partial|retained|failed) ;; *) die 64 "complete: --result must be removed|partial|retained|failed" ;; esac
  local fp; fp="$(res_path "$id")"
  [ -e "$fp" ] || die 22 "no such resource: $id"
  CMP_ID=$id CMP_GEN=$gen CMP_RESULT=$result CMP_REASON=$reason CMP_REMOVED_AT=$removed_at CMP_EXP_REV=$exp_rev
  with_lock "$id" _complete_body
}
_complete_body() {
  local fp=$1
  cond_or_die "$fp" "${CMP_EXP_REV:-}" "$CMP_GEN" "$CMP_ID" || return 22
  local st; st="$(jq -r '.state' "$fp")"
  if [ "$st" = "removed" ] && [ "$CMP_RESULT" = "removed" ]; then
    noop_msg "complete already removed $CMP_ID"
    return 0
  fi
  case $st in evaluating|retained|protected|needs_owner|failed) ;; *) die 22 "complete: resource $CMP_ID is in state $st" ;; esac
  if [ "$CMP_RESULT" = "removed" ]; then
    local verified a_sha a_ref
    verified="$(jq -r '.verified_at' "$fp")"
    a_sha="$(jq -r '.archive_sha' "$fp")"
    a_ref="$(jq -r '.archive_ref' "$fp")"
    if [ -z "$verified" ] || [ -z "$a_sha" ] || [ -z "$a_ref" ]; then
      die 22 "complete: no complete archive evidence for this generation; removal of $CMP_ID refused"
    fi
    local ra="$CMP_REMOVED_AT"; [ -n "$ra" ] || ra="$NOW"
    jq --arg now "$ra" --arg reason "$CMP_REASON" \
       '.state="removed" | .removed_at=$now | .reason=(if $reason=="" then "removed" else $reason end)
        | .revision=(.revision+1)' "$fp"
  else
    jq --arg result "$CMP_RESULT" --arg reason "$CMP_REASON" --arg now "$NOW" \
       '.state=(if $result=="partial" then "needs_owner" else $result end)
        | .reason=(if $reason=="" then $result else $reason end)
        | .archive_remote="" | .archive_ref="" | .archive_sha="" | .verified_at=""
        | .revision=(.revision+1)' "$fp"
  fi
}

cmd_fail() {
  require_state_root
  local id="" reason="" err="" exp_rev=""
  while [ $# -gt 0 ]; do
    case $1 in
      --id) id=${2-}; shift 2 ;;
      --reason) reason=${2-}; shift 2 ;;
      --error) err=${2-}; shift 2 ;;
      --expect-revision) exp_rev=${2-}; shift 2 ;;
      *) die 64 "fail: unknown flag $1" ;;
    esac
  done
  [ -n "$id" ] && [ -n "$reason" ] || die 64 "fail: --id --reason required"
  local fp; fp="$(res_path "$id")"
  [ -e "$fp" ] || die 22 "no such resource: $id"
  FAIL_ID=$id FAIL_REASON=$reason FAIL_ERR=$err FAIL_EXP_REV=$exp_rev
  with_lock "$id" _fail_body
}
_fail_body() {
  local fp=$1
  guard_not_removed "$fp" fail "$FAIL_ID" || return 22
  cond_or_die "$fp" "${FAIL_EXP_REV:-}" "" "$FAIL_ID" || return 22
  jq --arg reason "$FAIL_REASON" --arg err "$FAIL_ERR" --arg now "$NOW" \
     '.state="failed" | .reason=$reason | .last_error=$err
      | .archive_remote="" | .archive_ref="" | .archive_sha="" | .verified_at=""
      | .first_seen_at=(if .first_seen_at=="" then $now else .first_seen_at end)
      | .revision=(.revision+1)' "$fp"
}

cmd_get() {
  require_state_root
  local id="" json=""
  while [ $# -gt 0 ]; do
    case $1 in
      --id) id=${2-}; shift 2 ;;
      --json) json=1; shift ;;
      *) die 64 "get: unknown flag $1" ;;
    esac
  done
  [ -n "$id" ] || die 64 "get: --id required"
  local fp; fp="$(res_path "$id")"
  [ -e "$fp" ] || die 22 "no such resource: $id"
  if [ -n "$json" ]; then cat "$fp"; else print_ok; fi
}

cmd_list() {
  require_state_root
  local state="" json=""
  while [ $# -gt 0 ]; do
    case $1 in
      --state) state=${2-}; shift 2 ;;
      --json) json=1; shift ;;
      *) die 64 "list: unknown flag $1" ;;
    esac
  done
  if [ -n "$state" ]; then json=1; fi
  if [ -n "$json" ]; then
    shopt -s nullglob
    local files=("$RES_DIR"/*.json)
    shopt -u nullglob
    if [ "${#files[@]}" -eq 0 ]; then echo '[]'; return 0; fi
    if [ -n "$state" ]; then
      jq -s --arg st "$state" '[ .[] | select(.state == $st) ]' "${files[@]}"
    else
      jq -s '.' "${files[@]}"
    fi
  else
    print_ok
  fi
}

print_ok() {
  jq -cn --arg cmd "$sub" --argjson schema "$SCHEMA_VERSION" \
    '{ok: true, cmd: $cmd, registry_schema: $schema}'
}

# --- dispatch (R: WRITESUBS, check_values, the case table) ---------------------------
WRITESUBS=" create activate transfer finish release retain observe protect claim archive-record complete fail "
[ $# -gt 0 ] || usage
sub=$1; shift

check_values() {
  while [ "$#" -gt 0 ]; do
    case "$sub:$1" in
      protect:--dirty|protect:--locked|protect:--unknown|get:--json|list:--json|version:--json|--version:--json)
        shift ;;
      *)
        [ "$#" -ge 2 ] && [[ "$2" != --* ]] || die 64 "$sub: missing value for $1"
        shift 2 ;;
    esac
  done
}
check_values "$@"

# Forced RC injection: after logging and usage validation, before any state work. A test
# simulates a CAS conflict / owner mismatch / environment failure on a real subcommand.
if [ -n "$FORCE_RC" ]; then
  case "$sub" in
    version|--version|-h|--help|help) ;;
    *) exit "$FORCE_RC" ;;
  esac
fi

case $sub in
  version|--version) cmd_version "$@" ;;
  create)         cmd_create "$@" ;;
  activate)       cmd_activate "$@" ;;
  transfer)       cmd_transfer "$@" ;;
  finish)         cmd_finish "$@" ;;
  release)        cmd_release "$@" ;;
  retain)         cmd_retain "$@" ;;
  observe)        cmd_observe "$@" ;;
  protect)        cmd_protect "$@" ;;
  claim)          cmd_claim "$@" ;;
  archive-record) cmd_archive_record "$@" ;;
  complete)       cmd_complete "$@" ;;
  fail)           cmd_fail "$@" ;;
  get)            cmd_get "$@" ;;
  list)           cmd_list "$@" ;;
  -h|--help|help) usage ;;
  *) die 64 "unknown subcommand: $sub" ;;
esac
rc=$?
if [ "$rc" -eq 0 ] && [[ "$WRITESUBS" == *" $sub "* ]]; then
  print_ok
fi
exit "$rc"
