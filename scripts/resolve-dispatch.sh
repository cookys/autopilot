#!/usr/bin/env bash
# resolve-dispatch.sh — resolve role → {model, mode, agent} JSON.
# Removes the per-dispatch LLM lookup against model-routing-config.md / defaults.
#
# Usage:
#   scripts/resolve-dispatch.sh --role reviewer
#   scripts/resolve-dispatch.sh --role planner
#   scripts/resolve-dispatch.sh --role implementer --tree
#   scripts/resolve-dispatch.sh --role manager --tree    # exit 3 — never dispatched
#   scripts/resolve-dispatch.sh --role ar-analyst --data-class transcript
#   scripts/resolve-dispatch.sh --role ar-analyst --data-class transcript --model glm-5.3
#   scripts/resolve-dispatch.sh --role ar-analyst --data-class transcript --endpoint qwen_local
#   scripts/resolve-dispatch.sh --role implementer --engine qwen4
#   scripts/resolve-dispatch.sh --role implementer --engine glimmer-1.5
#     local runner via endpoint llmgw; base URL from AUTOPILOT_ENDPOINT_LLMGW_URL.
#     Unset URL prints not ready (exit 0) so fallback can take the next engine.
#   scripts/resolve-dispatch.sh --role implementer --emit-command --prompt-file brief.md [--branch feat/x]
#     prints the canonical dispatch-hetero.sh command instead of JSON: always --no-campaign, a branch name that
#     is free (an existing one gets a suffix; never pre-create it), and a warning when the brief has no Lane
#     header and the repo origin is not autopilot or fleet. No gate is relaxed.
#   scripts/resolve-dispatch.sh --role trio
#     three runner:model lines (fable, astra, neon) plus available:true|false.
#     Ignores project reviewer overrides. A missing codex or agy binary still prints that seat.
#
# Order of precedence:
#   1. ${MODEL_ROUTING_CONFIG_OVERRIDE:-.claude/model-routing-config.md}
#      (project override) — first matching row
#   2. references/model-routing.md defaults (embedded below)
#
# Output: JSON {model, mode, agent, source}. source = "project" | "default".
# With --tree: JSON {model, mode, agent, table, source}.
#   table = "tree" always when --tree is used.
#
# --data-class <name> works with any role. After the role resolves, the engine,
# an optional --model probe, and --endpoint are checked against
# scripts/lib/data-class-policy.json. Transcript content is Claude only
# (anthropic); any non-Claude model or endpoint exits 3 with one reason line on
# stderr saying only Claude is allowed. No flag overrides that file.
# implementer and the mechanical roles move to grok (then agy, codex) while the Claude 5H usage is over 70%
# (scripts/lib/pool-mech-route.js route --load); otherwise they stay on the table default.
# Unset engine: implementer (legacy and --tree) is local glimmer-1.5 (runner local, endpoint
# llmgw, bwrap); the size tiering lives in routing-table.json local_first.size_model_order
# (S qwen4-a3b, M 27B/qwen-local, L/XL glimmer-1.5; the single default is the M engine).
# When no local endpoint answers, the implementer retreats to gpt-6.1-terra (codex, effort medium);
# foreman prefers grok, then cursor, then the table default.
# Reviewer is gpt-6.1-terra (codex); the review loop's family-conflict fallback takes
# gemini-4-neon-high (agy) first when the author is codex family.
# ar-analyst's default seat is haiku, first of haiku, sonnet, opus (Claude only for transcript).
#
# Operator engine exclusion list (scripts/lib/engine-exclude.js, operator config
#   dispatch.engine_exclude): the auto paths below never emit an excluded engine — a host
#   without the engine (e.g. kimi on a build host) excludes it in its own operator config,
#   never in this script or the repo table. Missing list = no exclusions (the default
#   excludes nothing); a malformed list is a hard error (exit 2). Explicit --engine, the
#   local-first probe and --role trio are not filtered.
#
# Exit codes:
#   0  success (JSON on stdout)
#   1  unknown role
#   2  usage / missing required argument / invalid input, or a malformed
#      operator engine-exclusion list
#   3  manager role with --tree (manager is Fable-class and never dispatched
#      as a delegate — Amendment 11; MANAGER_NOT_DISPATCHABLE on stderr),
#      a data-class refusal, the resolved default/tree seat is on the
#      operator engine-exclusion list (engine_excluded reason on stderr), or
#      a published fleet roster leaves no usable reviewer seat (walk listing
#      on stderr)

set -euo pipefail

ROLE=""
TREE_MODE=0
DATA_CLASS=""
MODEL_PROBE=""
ENDPOINT=""
ENGINE_SELECT=""
SIZE_VALUE=""
ALLOW_CLOUD_FALLBACK="${AUTOPILOT_ALLOW_CLOUD_FALLBACK:-0}"
LOCAL_FIRST_MISS=0
LOCAL_FIRST_REASON=""
LOCAL_FIRST_REQUESTED="local/local"
EMIT_COMMAND=0
EMIT_PROMPT=""
EMIT_BRANCH=""
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DATA_CLASS_JS="$SCRIPT_DIR/lib/data-class-policy.js"
QUOTA_SKIP_JS="$SCRIPT_DIR/lib/quota-skip.js"

# Print the resolved JSON. When --data-class is set, refuse first (exit 3, reason on stderr).
# The gate reads only the policy file. A non-zero node status is this script's status.
check_data_class() {
  local model="$1" endpoint="$2"
  if [[ -n "$DATA_CLASS" ]]; then
    local -a args=(check --engine "$model" --data-class "$DATA_CLASS")
    [[ -n "$MODEL_PROBE" ]] && args+=(--model "$MODEL_PROBE")
    [[ -n "$endpoint" ]] && args+=(--endpoint "$endpoint")
    node "$DATA_CLASS_JS" "${args[@]}"
  fi
}

finish_ok() {
  local model="$1" json="$2" ep
  if [[ $# -ge 3 ]]; then ep="$3"; else ep="$ENDPOINT"; fi
  check_data_class "$model" "$ep" || exit $?
  # Role pools from fleet.model-pool: builtin leaves the table unchanged; a feed/cache
  # document refuses a model the role pool does not list. A route-table override is
  # decided by the hub route-table (dispatch.js likewise only probes it; lookup
  # already applies the stop-list), so route-override skips this consult too.
  local pool_runner="" pool_source=""
  pool_runner="$(node -e 'try{const o=JSON.parse(process.argv[1]);process.stdout.write(String(o.runner||""))}catch{process.stdout.write("")}' "$json")"
  pool_source="$(node -e 'try{const o=JSON.parse(process.argv[1]);process.stdout.write(String(o.source||""))}catch{process.stdout.write("")}' "$json")"
  if [[ "$pool_source" != "route-override" ]]; then
  local -a consult=(consult --role "$ROLE" --model "$model")
  [[ -n "$pool_runner" ]] && consult+=(--runner "$pool_runner")
  if ! node "$SCRIPT_DIR/model-pool.js" "${consult[@]}" >/dev/null; then
    printf 'model-pool: role %s does not list %s\n' "$ROLE" "$model" >&2
    exit 3
  fi
  fi
  if [[ "$EMIT_COMMAND" -eq 1 ]]; then
    node "$SCRIPT_DIR/lib/dispatch-command.js" --json "$json" --prompt-file "$EMIT_PROMPT" --branch "$EMIT_BRANCH" --repo-dir "$PWD" || exit $?
    exit 0
  fi
  if [[ "$LOCAL_FIRST_MISS" == 1 ]]; then
    local runner actual_model parsed
    parsed="$(node -e 'try{const o=JSON.parse(process.argv[1]);process.stdout.write(String(o.runner||"cloud")+"\n"+String(o.model??""))}catch{process.stdout.write("cloud\n")}' "$json")"
    runner="${parsed%%$'\n'*}"
    actual_model="${parsed#*$'\n'}"
    printf 'actual_engine: %s/%s (requested %s; reason %s)\n' "$runner" "$actual_model" "$LOCAL_FIRST_REQUESTED" "$LOCAL_FIRST_REASON"
  fi
  printf '%s\n' "$json"
  exit 0
}

# Operator engine exclusion list (scripts/lib/engine-exclude.js): auto paths never emit an
# excluded engine; explicit --engine, the local-first probe and trio are not filtered.
# A missing list excludes nothing; a malformed list is a hard error (exit 2), never ignored.
# Usage: seat_excluded <check args> — e.g. seat_excluded --json "$routed" or seat_excluded --model "$model"
seat_excluded() {
  local rc=0
  node "$SCRIPT_DIR/lib/engine-exclude.js" check "$@" || rc=$?
  if [[ "$rc" -eq 2 ]]; then
    printf 'engine-exclude: operator exclusion list is malformed; refusing to resolve\n' >&2
    exit 2
  fi
  return "$rc"
}

# Fleet-roster reviewer walk (fleet 01MAHKD57QE2GQD5DT809D976X): the review-loop seat is
# unusable, so walk the published reviewer pool in order and take the first seat that
# survives. Skipped: the original default engine (already unusable), the claude family
# (the reviewer stays off it), seats on the operator exclusion list, and seats
# quota-skip.js reports exhausted. A local-side seat carries the endpoint resolved from
# the published local_engines list (rolePool rows have no endpoint column; the address
# is never hardcoded here). Sets RW_MODEL/RW_RUNNER/RW_ENDPOINT/RW_EFFORT and returns 0,
# or returns 3 after listing every tried seat and its reason on stderr.
reviewer_pool_walk() { # <alt_engine> <alt_runner> <alt_why> <orig_reason>
  RW_MODEL="" RW_RUNNER="" RW_ENDPOINT="" RW_EFFORT="default"
  local alt_engine="$1" alt_runner="$2" alt_why="$3" orig_reason="$4"
  local rows
  rows="$(node "$SCRIPT_DIR/model-pool.js" pool-rows --role "$ROLE" 2>/dev/null)" || rows=""
  local tried="" side runner model why qreason ep
  while IFS=$'\t' read -r side runner model; do
    [[ -n "$runner" && -n "$model" ]] || continue
    why=""
    if [[ "$runner" == "$_legacy_runner" && "$model" == "$_legacy_model" ]]; then
      why="原引擎不可用（${orig_reason}）"
    elif [[ "$runner" == "claude-native" ]]; then
      why="claude 家族（reviewer 不走 Claude 家族）"
    elif seat_excluded --json "{\"runner\":\"${runner}\",\"model\":\"${model}\"}"; then
      why="在操作者排除清單上"
    elif qreason="$(node "$QUOTA_SKIP_JS" check --runner "$runner" --model "$model" 2>/dev/null)"; then
      why="$qreason"
    fi
    if [[ -n "$why" ]]; then
      tried+="  ${runner}/${model}: ${why}"$'\n'
      continue
    fi
    ep=""
    if [[ "$side" == "local" ]]; then
      ep="$(node "$SCRIPT_DIR/lib/model-pool.js" pool-endpoint "$model" --field endpoint 2>/dev/null)" || ep=""
    fi
    RW_MODEL="$model" RW_RUNNER="$runner" RW_ENDPOINT="$ep"
    return 0
  done <<< "$rows"
  {
    printf 'engine_excluded: review default unusable for %s and no fleet-roster reviewer seat usable; tried:\n' "$ROLE"
    printf '  review-loop 席 %s/%s: %s\n' "$alt_engine" "${alt_runner:-auto}" "$alt_why"
    printf '%s' "$tried"
  } >&2
  return 3
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --role) ROLE="$2"; shift 2 ;;
    --trio-type)
      if [[ $# -lt 2 || -z "${2:-}" || "${2:-}" == --* ]]; then
        echo "missing --trio-type value" >&2; exit 2
      fi
      TRIO_TYPE="$2"; shift 2 ;;
    --tree) TREE_MODE=1; shift ;;
    --data-class)
      if [[ $# -lt 2 || -z "${2:-}" || "${2:-}" == --* ]]; then
        echo "missing --data-class value" >&2; exit 2
      fi
      DATA_CLASS="$2"; shift 2 ;;
    --model)
      if [[ $# -lt 2 || -z "${2:-}" || "${2:-}" == --* ]]; then
        echo "missing --model value" >&2; exit 2
      fi
      MODEL_PROBE="$2"; shift 2 ;;
    --endpoint)
      if [[ $# -lt 2 || -z "${2:-}" || "${2:-}" == --* ]]; then
        echo "missing --endpoint value" >&2; exit 2
      fi
      ENDPOINT="$2"; shift 2 ;;
    --engine)
      if [[ $# -lt 2 || -z "${2:-}" || "${2:-}" == --* ]]; then
        echo "missing --engine value" >&2; exit 2
      fi
      ENGINE_SELECT="$2"; shift 2 ;;
    --size)
      if [[ $# -lt 2 || -z "${2:-}" || "${2:-}" == --* ]]; then
        echo "missing --size value" >&2; exit 2
      fi
      SIZE_VALUE="$2"; shift 2 ;;
    --emit-command) EMIT_COMMAND=1; shift ;;
    --allow-cloud-fallback) ALLOW_CLOUD_FALLBACK=1; shift ;;
    --prompt-file) EMIT_PROMPT="${2:-}"; shift 2 ;;
    --branch) EMIT_BRANCH="${2:-}"; shift 2 ;;
    -h|--help) awk 'NR>1 && /^[^#]/{exit} NR>1{sub(/^# ?/,""); print}' "$0"; exit 0 ;;
    *) echo "unknown arg: $1" >&2; exit 2 ;;
  esac
done

[[ -z "$ROLE" ]] && { echo "missing --role" >&2; exit 2; }

# Input sanitization: reject inputs that contain shell-special characters.
# $ROLE is interpolated into grep -iE patterns below; an unvalidated value
# such as 'implementer|judge' or '.*' would silently match rows it should not.
if ! [[ "$ROLE" =~ ^[A-Za-z0-9._-]+$ ]]; then
  echo "invalid --role value (only [A-Za-z0-9._-] allowed): $ROLE" >&2
  exit 2
fi

# Trio is a fixed three-seat list. It does not consult reviewer overrides,
# pool routing, or the single-seat role table.
if [[ "$ROLE" == "trio" ]]; then
  TRIO_TYPE="${TRIO_TYPE:-${AUTOPILOT_TRIO_TYPE:-general}}"
  TRIO_LINES="$(node "$SCRIPT_DIR/lib/model-pool.js" trio-lines --type "$TRIO_TYPE")" || exit $?
  printf '%s\n' "$TRIO_LINES" | while IFS=$'\t' read -r runner model effort; do
    [[ -n "$runner" ]] || continue
    avail=true
    if [[ "$runner" == "codex" || "$runner" == "agy" ]]; then
      if ! command -v "$runner" >/dev/null 2>&1; then
        avail=false
      fi
    fi
    if [[ -n "$effort" ]]; then
      printf '%s:%s available:%s effort:%s\n' "$runner" "$model" "$avail" "$effort"
    else
      printf '%s:%s available:%s\n' "$runner" "$model" "$avail"
    fi
  done
  exit 0
fi

# Override-row column values flow into printf-built JSON; allowlist them like
# $ROLE. An invalid value (e.g. a crafted row injecting extra JSON fields) is
# warned and the row ignored — falls through to defaults, mirroring the
# malformed-override resilience convention.
# Grammar: one optional slash-separated namespace, nothing more — lets a project
# override name a namespaced model alias (e.g. kimi-code/k3) in the model column
# without opening the door to multi-segment or leading/trailing-slash values
# (project/plans/_archive/2026/09/2026-09-11-kimi-implementer-rail.md §2.5 / KR2).
valid_token() { [[ "$1" =~ ^[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)?$ ]]; }

# ── Explicit registered engine selection (--engine <name>) ──────────────────
if [[ -n "$ENGINE_SELECT" ]]; then
  if ! valid_token "$ENGINE_SELECT"; then
    echo "invalid --engine value: $ENGINE_SELECT" >&2
    exit 2
  fi
  ROUTING_TABLE_JS="$SCRIPT_DIR/lib/routing-table.js"
  POOL_ROUTE_JS="$SCRIPT_DIR/lib/pool-mech-route.js"
  result="$(node "$ROUTING_TABLE_JS" implementer-engine "$ENGINE_SELECT" --role "$ROLE")" || exit $?
  if printf '%s' "$result" | node -e 'let o; try { o = JSON.parse(require("fs").readFileSync(0, "utf8")); } catch { process.exit(1); } process.exit(o && o.ready === false ? 0 : 1);'; then
    printf '%s\n' "$result"
    exit 0
  fi
  _sel_model="$(node -p 'JSON.parse(process.argv[1]).model || ""' "$result")"
  _sel_endpoint="$(node -p 'JSON.parse(process.argv[1]).endpoint || ""' "$result")"
  if [[ -n "$ENDPOINT" && "${ENDPOINT,,}" != "${_sel_endpoint,,}" ]]; then
    echo "endpoint mismatch: --endpoint ${ENDPOINT} does not match engine ${ENGINE_SELECT} endpoint ${_sel_endpoint:-<none>}" >&2
    exit 2
  fi
  if ! node "$POOL_ROUTE_JS" private-model-ok --model "$_sel_model" ${_sel_endpoint:+--endpoint "$_sel_endpoint"} 2>/dev/null; then
    echo "private lane refuses engine ${_sel_model} for ${ROLE}" >&2
    exit 3
  fi
  if [[ "$TREE_MODE" -eq 1 ]]; then
    finish_ok "$_sel_model" "${result%\}},\"table\":\"tree\",\"source\":\"default\"}" "$_sel_endpoint"
  fi
  finish_ok "$_sel_model" "${result%\}},\"source\":\"default\"}" "$_sel_endpoint"
fi

# ── Hub route-table (scripts/lib/route-table.js) ───────────────────────────
# Mapped roles only: implementer (by --size), reviewer, foreman, debugger,
# planner, consult. source=override beats every other path below; source=default
# ranks after a valid project override row for this role. Each table engine must
# still pass seat_excluded, private-model-ok, the data-class gate and quota-skip,
# in order; the first passing engine wins via finish_ok. An override additionally
# skips the role-pool consult (the hub route-table decides it, as in dispatch.js);
# a default engine still needs the consult.
# Any helper/node failure, or no passing engine, falls through to the logic
# below with stdout untouched and one 模型來源=備援 line on stderr.
_rt_role=""
case "$ROLE" in
  implementer) _rt_role="$(node -e 'const {implRole}=require(process.argv[1]);process.stdout.write(implRole(process.argv[2]||""))' "$SCRIPT_DIR/lib/route-table.js" "$SIZE_VALUE" 2>/dev/null)" || _rt_role="" ;;
  reviewer) _rt_role="review" ;;
  foreman) _rt_role="foreman" ;;
  debugger) _rt_role="rootcause" ;;
  planner) _rt_role="design" ;;
  consult) _rt_role="consult" ;;
esac
if [[ -n "$_rt_role" ]]; then
  _rt_json="$(node "$SCRIPT_DIR/lib/route-table.js" lookup "$_rt_role" 2>/dev/null)" || _rt_json=""
  if [[ -n "$_rt_json" ]]; then
    _rt_source="$(node -p 'try{JSON.parse(process.argv[1]).source||""}catch{""}' "$_rt_json" 2>/dev/null)" || _rt_source=""
    _rt_line="$(node -p 'try{JSON.parse(process.argv[1]).line||""}catch{""}' "$_rt_json" 2>/dev/null)" || _rt_line=""
    _rt_id="$(node -p 'try{const v=JSON.parse(process.argv[1]).id;v==null?"":String(v)}catch{""}' "$_rt_json" 2>/dev/null)" || _rt_id=""
    if [[ "$_rt_source" == "override" || "$_rt_source" == "default" ]]; then
      _rt_skip_for_project=0
      if [[ "$_rt_source" == "default" ]]; then
        _rt_cfg="${MODEL_ROUTING_CONFIG_OVERRIDE:-.claude/model-routing-config.md}"
        _rt_pattern="$ROLE"
        [[ "$TREE_MODE" -eq 1 && "$ROLE" == "implementer" ]] && _rt_pattern="tree:$ROLE"
        _rt_row="$(grep -iE "^\|[[:space:]]*(\*\*)?${_rt_pattern}(\*\*)?[[:space:]]*\|" "$_rt_cfg" 2>/dev/null | head -1 || true)"
        if [[ -n "$_rt_row" && "$ROLE" != "implementer" ]]; then
          _rt_row="$(printf '%s\n' "$_rt_row" | grep -ivE "^\|[[:space:]]*(\*\*)?tree:" | head -1 || true)"
        fi
        if [[ -n "$_rt_row" ]]; then
          _rt_m="$(printf '%s' "$_rt_row" | awk -F'|' '{print $3}' | tr -d ' *')"
          _rt_md="$(printf '%s' "$_rt_row" | awk -F'|' '{print $4}' | tr -d ' *')"
          valid_token "$_rt_m" && valid_token "$_rt_md" && _rt_skip_for_project=1
        fi
      fi
      if [[ "$_rt_skip_for_project" -eq 1 ]]; then
        printf '模型來源=備援（專案 override 列優先於表預設）\n' >&2
      else
        _rt_reasons=()
        while IFS=$'\t' read -r _rt_runner _rt_model; do
          [[ -n "$_rt_runner" && -n "$_rt_model" ]] || continue
          _rt_why=""
          _rt_ep=""
          if [[ "$_rt_runner" == "local" || "$_rt_runner" == "cc-shim" ]]; then
            _rt_ep="$(node "$SCRIPT_DIR/lib/model-pool.js" pool-endpoint "$_rt_model" --field endpoint 2>/dev/null)" || _rt_ep=""
            if [[ -z "$_rt_ep" ]]; then _rt_why="找不到端點"; fi
          fi
          if [[ -z "$_rt_why" ]]; then
            if seat_excluded --json "{\"runner\":\"${_rt_runner}\",\"model\":\"${_rt_model}\"}"; then
              _rt_why="在操作者排除清單上"
            elif ! node "$SCRIPT_DIR/lib/pool-mech-route.js" private-model-ok --model "$_rt_model" ${_rt_ep:+--endpoint "$_rt_ep"} 2>/dev/null; then
              _rt_why="private lane 拒絕"
            elif ! check_data_class "$_rt_model" "$_rt_ep"; then
              _rt_why="資料類別不允許"
            elif [[ "$_rt_source" != "override" ]] && ! node "$SCRIPT_DIR/model-pool.js" consult --role "$ROLE" --model "$_rt_model" --runner "$_rt_runner" >/dev/null 2>&1; then
              _rt_why="不在角色池"
            elif _rt_quota="$(node "$QUOTA_SKIP_JS" check --runner "$_rt_runner" --model "$_rt_model" 2>/dev/null)"; then
              _rt_why="$_rt_quota"
            fi
          fi
          if [[ -z "$_rt_why" ]]; then
            _rt_src="route-default"; [[ "$_rt_source" == "override" ]] && _rt_src="route-override"
            _rt_out="$(node -e 'const o={model:process.argv[1],runner:process.argv[2],mode:"default",agent:""};if(process.argv[3])o.endpoint=process.argv[3];o.source=process.argv[4];o.route_id=process.argv[5];console.log(JSON.stringify(o))' "$_rt_model" "$_rt_runner" "$_rt_ep" "$_rt_src" "$_rt_id")" || continue
            [[ -n "$_rt_line" ]] && printf '%s\n' "$_rt_line" >&2
            finish_ok "$_rt_model" "$_rt_out" "$_rt_ep"
          fi
          _rt_reasons+=("${_rt_runner}:${_rt_model} ${_rt_why}")
        done < <(node -e 'try{for(const e of JSON.parse(process.argv[1]).engines||[])console.log(`${e.runner}\t${e.model}`)}catch{}' "$_rt_json" 2>/dev/null)
        if [[ "${#_rt_reasons[@]}" -gt 0 ]]; then
          _rt_joined=""
          for _rt_r in "${_rt_reasons[@]}"; do _rt_joined+="${_rt_joined:+；}${_rt_r}"; done
          printf '模型來源=備援（改派全被擋：%s）\n' "$_rt_joined" >&2
        else
          [[ -n "$_rt_line" ]] && printf '%s\n' "$_rt_line" >&2
        fi
      fi
    elif [[ "$_rt_source" == "fallback" ]]; then
      [[ -n "$_rt_line" ]] && printf '%s\n' "$_rt_line" >&2
    fi
  fi
fi

# Implementer default: project override, local capacity, then configured cloud tiers.
if [[ "$ROLE" == "implementer" ]]; then
  config="${MODEL_ROUTING_CONFIG_OVERRIDE:-.claude/model-routing-config.md}"
  role_pattern="$ROLE"
  [[ "$TREE_MODE" -eq 1 ]] && role_pattern="tree:$ROLE"
  # A malformed exclusion list stops here with exit 2 (seat_excluded exits by itself).
  seat_excluded --model implementer-order-check || true
  row="$(grep -iE "^\|[[:space:]]*(\*\*)?${role_pattern}(\*\*)?[[:space:]]*\|" "$config" 2>/dev/null | head -1 || true)"
  if [[ -n "$row" ]]; then
    model="$(echo "$row" | awk -F'|' '{print $3}' | tr -d ' *')"
    mode="$(echo "$row" | awk -F'|' '{print $4}' | tr -d ' *')"
    if valid_token "$model" && valid_token "$mode" && ! seat_excluded --model "$model" && node "$SCRIPT_DIR/lib/pool-mech-route.js" private-model-ok --model "$model"; then
      tree_field=""; [[ "$TREE_MODE" -eq 1 ]] && tree_field=',"table":"tree"'
      finish_ok "$model" "$(printf '{"model":"%s","mode":"%s","agent":"","source":"project"%s}' "$model" "$mode" "$tree_field")"
    elif valid_token "$model" && valid_token "$mode" && seat_excluded --model "$model"; then
      echo "warning: override row for ${role_pattern} names an excluded engine; using defaults" >&2
    elif ! valid_token "$model" || ! valid_token "$mode"; then
      echo "warning: ignoring override row for ${role_pattern} (model/mode must match [A-Za-z0-9._-]+); using defaults" >&2
    fi
  fi
  route=""
  ROUTING_TABLE_JS_PATH="$SCRIPT_DIR/lib/routing-table.js"
  # L/XL/S_compile name an engine the published list may not carry (GLM flash, 27B): take the
  # head of that size's chain while its gateway slot is free, before the published-list probe.
  if [[ "${AUTOPILOT_LOCAL_FIRST:-1}" != 0 && "${SIZE_VALUE:-}" =~ ^(L|XL|S_compile)$ ]]; then
    head_model="" head_endpoint=""
    if [[ "${SIZE_VALUE:-}" =~ ^(L|XL)$ ]]; then
      head_line="$(node "$SCRIPT_DIR/lib/local-impl-slot.js" --switch-head --size "$SIZE_VALUE" 2>/dev/null || true)"
      if [[ -n "$head_line" ]]; then read -r head_model head_endpoint <<< "$head_line"; fi
    fi
    if [[ -z "${head_model:-}" ]]; then
      read -r head_model head_endpoint < <(node -e 'try { const { loadModelPool } = require(process.argv[1]); const { orderForSize } = require(process.argv[2]); const { doc } = loadModelPool({}); const { order } = orderForSize({ size: process.argv[3], poolDoc: doc }); const c = require(process.argv[4]).load().local_first; if (order && order.length) { const want = String(order[0]).trim().toLowerCase(); const rows = Array.isArray(doc.local_engines) ? doc.local_engines : []; const row = rows.find((r) => r && [r.id, r.model, ...(Array.isArray((r.dispatch || {}).aliases) ? r.dispatch.aliases : (Array.isArray(r.aliases) ? r.aliases : []))].some((v) => typeof v === "string" && v.trim().toLowerCase() === want)); const ep = row && typeof ((row.dispatch || {}).endpoint || row.endpoint) === "string" && ((row.dispatch || {}).endpoint || row.endpoint) ? ((row.dispatch || {}).endpoint || row.endpoint) : c.switch_order[process.argv[3]][0]; process.stdout.write(`${order[0]} ${ep}\n`); process.exit(0); } throw new Error("empty"); } catch { const c = require(process.argv[4]).load().local_first; process.stdout.write(`${c.size_model_order[process.argv[3]][0]} ${c.switch_order[process.argv[3]][0]}\n`); }' "$SCRIPT_DIR/lib/model-pool.js" "$SCRIPT_DIR/lib/dispatch-config.js" "$SIZE_VALUE" "$ROUTING_TABLE_JS_PATH" 2>/dev/null || true)
    fi
    switched="$(node "$SCRIPT_DIR/lib/local-impl-slot.js" --switch-engine --model "$head_model" --endpoint "$head_endpoint" --size "$SIZE_VALUE")" || switched=""
    route="$(node -e 'try {const r=JSON.parse(process.argv[1]); const to=r.to||(r.detail==="named_free"?r.from:null); if(to) console.log(JSON.stringify({model:to.model,runner:"local",endpoint:to.endpoint,mode:"default",agent:"",source:"local-first"}));} catch {}' "$switched")"
  fi
  if [[ -z "$route" && "${AUTOPILOT_LOCAL_FIRST:-1}" != 0 ]]; then
    args=(--probe-only --role implementer --size "${SIZE_VALUE:-S}")
    probe="$(node "$SCRIPT_DIR/lib/local-impl-slot.js" "${args[@]}")" || rc=$?
    if [[ "${rc:-0}" -eq 2 ]]; then exit 2; fi
    route="$(node -e 'try {const r=JSON.parse(process.argv[1]); if(r.choose) console.log(JSON.stringify({model:r.model,runner:"local",endpoint:r.endpoint,mode:"default",agent:"",source:"local-first"}));} catch {}' "$probe")"
    if [[ -n "$route" ]]; then
      local_model="$(node -p 'JSON.parse(process.argv[1]).model' "$route")"
      local_endpoint="$(node -p 'JSON.parse(process.argv[1]).endpoint || ""' "$route")"
      if ! node "$SCRIPT_DIR/lib/pool-mech-route.js" private-model-ok --model "$local_model" ${local_endpoint:+--endpoint "$local_endpoint"} || ! check_data_class "$local_model" "$local_endpoint"; then
        route=""
      fi
    fi
  fi
  if [[ -z "$route" ]]; then
    route="$(node "$SCRIPT_DIR/lib/implementer-order.js" resolve --size "${SIZE_VALUE:-S}")" || { echo 'engine_unavailable: no implementer seat' >&2; exit 1; }
  fi
  if [[ "$TREE_MODE" -eq 1 ]]; then
    route="$(node -e 'const r=JSON.parse(process.argv[1]); r.table="tree"; console.log(JSON.stringify(r))' "$route")"
  fi
  model="$(node -p 'JSON.parse(process.argv[1]).model' "$route")"
  endpoint="$(node -p 'JSON.parse(process.argv[1]).endpoint || ""' "$route")"
  # A local seat is not a role-pool roster entry: print it as the local-first path always has.
  if [[ "$EMIT_COMMAND" -eq 0 && "$route" == *'"source":"local-first"'* ]]; then
    check_data_class "$model" "$endpoint" || exit $?
    printf '%s\n' "$route"
    exit 0
  fi
  finish_ok "$model" "$route" "$endpoint"
fi

# ── Tree path ────────────────────────────────────────────────────────────────

if [[ "$TREE_MODE" -eq 1 ]]; then
  # Manager (depth 0) is Fable-class and NEVER dispatched as a delegate.
  if [[ "$ROLE" == "manager" ]]; then
    echo "MANAGER_NOT_DISPATCHABLE: manager (depth 0) is Fable-class and is never dispatched as a delegate agent. It is the orchestrator that dispatches others. See references/model-routing.md §Tree roles (Amendment 11)." >&2
    exit 3
  fi

  # Tree default table — from scripts/lib/routing-table.json via routing-table.js
  ROUTING_TABLE_JS="$SCRIPT_DIR/lib/routing-table.js"

  # Try project override (tree: prefixed rows)
  CONFIG="${MODEL_ROUTING_CONFIG_OVERRIDE:-.claude/model-routing-config.md}"
  ROLE_RE="${ROLE//./\\.}"
  if [[ -f "$CONFIG" ]]; then
    row="$(grep -iE "^\|[[:space:]]*(\*\*)?tree:${ROLE_RE}(\*\*)?[[:space:]]*\|" "$CONFIG" 2>/dev/null | head -1 || true)"
    if [[ -n "$row" ]]; then
      model="$(echo "$row" | awk -F'|' '{print $3}' | tr -d ' *')"
      mode="$(echo "$row"  | awk -F'|' '{print $4}' | tr -d ' *')"
      if valid_token "$model" && valid_token "$mode"; then
        if seat_excluded --model "$model"; then
          echo "warning: override row for tree:${ROLE} names an excluded engine; using defaults" >&2
        else
          finish_ok "$model" "$(printf '{"model":"%s","mode":"%s","agent":"","table":"tree","source":"project"}' "$model" "$mode")"
        fi
      else
        echo "warning: ignoring override row for tree:${ROLE} (model/mode must match [A-Za-z0-9._-]+); using defaults" >&2
      fi
    fi
  fi

  # Fall back to tree defaults
  result="$(node "$ROUTING_TABLE_JS" tree-role "$ROLE")" || exit $?
  _tree_model="$(printf '%s' "$result" | sed -n 's/.*"model":"\([^"]*\)".*/\1/p')"
  if seat_excluded --json "$result"; then
    printf 'engine_excluded: tree default %s for %s is on the operator exclusion list\n' "$_tree_model" "$ROLE" >&2
    exit 3
  fi
  finish_ok "$_tree_model" "${result%\}},\"table\":\"tree\",\"source\":\"default\"}"
fi

# ── Legacy path ──────────────────────────────────────────────────────────────

# Default table — from scripts/lib/routing-table.json via routing-table.js
ROUTING_TABLE_JS="$SCRIPT_DIR/lib/routing-table.js"

# Pool-aware mechanical routing (fleet 01M883AEHTJWZH95JSY1MSKEFX): on a seat of a listed account
# pool (routing-table.json pool_mech_route) the mechanical roles resolve to agy / codex A / codex B.
# Off: AUTOPILOT_POOL_MECH_ROUTE=0 or "enabled": false in that section. Not applied to --tree.
POOL_ROUTE_JS="$(dirname "$0")/lib/pool-mech-route.js"
deny_local_first() {
  LOCAL_FIRST_REASON="$1"
  if [[ "$ALLOW_CLOUD_FALLBACK" == "1" ]]; then
    LOCAL_FIRST_MISS=1
    return 0
  fi
  printf 'engine_unavailable: %s reason %s\n' "$LOCAL_FIRST_REQUESTED" "$LOCAL_FIRST_REASON"
  printf '%s\n' "$2"
  exit 1
}
local_first=0
probe=""
probe_rc=0
if [[ "${AUTOPILOT_LOCAL_FIRST:-1}" != 0 ]]; then
  _probe_args=(--probe-only --role "$ROLE")
  [[ -n "$SIZE_VALUE" ]] && _probe_args+=(--size "$SIZE_VALUE")
  probe="$(node "$SCRIPT_DIR/lib/local-impl-slot.js" "${_probe_args[@]}")" && probe_rc=0 || probe_rc=$?
fi
if [[ "$probe_rc" -eq 2 ]]; then
  printf 'resolve-dispatch: endpoint policy refused; no dispatch\n' >&2
  exit 2
fi
if [[ -n "$probe" ]]; then
  local_route=""
  if [[ "$probe_rc" -eq 0 ]] && local_route="$(node -e '
    const r = JSON.parse(process.argv[1]);
    if (!r.choose) process.exit(1);
    console.log(JSON.stringify({runner:"local", model:r.model, endpoint:r.endpoint, mode:"default", agent:"", source:"local-first"}));
  ' "$probe")"; then
    local_model="$(node -p 'JSON.parse(process.argv[1]).model' "$local_route")"
    local_endpoint="$(node -p 'JSON.parse(process.argv[1]).endpoint' "$local_route")"
    LOCAL_FIRST_REQUESTED="local/${local_model}"
    if node "$POOL_ROUTE_JS" private-model-ok --model "$local_model" ${local_endpoint:+--endpoint "$local_endpoint"} &&
       check_data_class "$local_model" "$local_endpoint"; then
      local_first=1
    else
      deny_local_first "local_refused" "$probe"
    fi
  else
    LOCAL_FIRST_REQUESTED="local/local"
    _miss_reason="$(node -e 'try{const o=JSON.parse(process.argv[1]);process.stdout.write(String(o.reason||"local_unavailable"))}catch{process.stdout.write("local_unavailable")}' "$probe")"
    deny_local_first "$_miss_reason" "$probe"
  fi
fi
if [[ "$local_first" == 0 ]] && routed="$(node "$POOL_ROUTE_JS" route --role "$ROLE" 2>/dev/null)"; then
  if seat_excluded --json "$routed"; then
    echo "warning: pool route names an excluded engine for ${ROLE}; using the next candidate" >&2
  else
    # Same data-class gate as every other success path (finish_ok exits).
    _routed_engine="$(printf '%s' "$routed" | sed -n 's/.*"model":"\([^"]*\)".*/\1/p')"
    finish_ok "$_routed_engine" "$routed"
  fi
fi

# Try project override (bare role rows only — tree: prefixed rows are ignored)
CONFIG="${MODEL_ROUTING_CONFIG_OVERRIDE:-.claude/model-routing-config.md}"
ROLE_RE="${ROLE//./\\.}"
if [[ -f "$CONFIG" ]]; then
  # Anchor matches bare role: must NOT start with "tree:" before the role name.
  # Pattern: line starts with | then optional whitespace + optional ** then
  # the role (no "tree:" prefix allowed).
  row="$(grep -iE "^\|[[:space:]]*(\*\*)?${ROLE_RE}(\*\*)?[[:space:]]*\|" "$CONFIG" 2>/dev/null \
    | grep -ivE "^\|[[:space:]]*(\*\*)?tree:" | head -1 || true)"
  if [[ -n "$row" ]]; then
    model="$(echo "$row" | awk -F'|' '{print $3}' | tr -d ' *')"
    mode="$(echo "$row"  | awk -F'|' '{print $4}' | tr -d ' *')"
    if valid_token "$model" && valid_token "$mode"; then
      # The operator exclusion list first (a host without the engine must not try
      # it), then the private-lane gate.
      if seat_excluded --model "$model"; then
        echo "warning: override row for ${ROLE} names an excluded engine; using defaults" >&2
      # Private lanes (listed outside the repo) never resolve to kimi or other Chinese-model engines.
      elif node "$POOL_ROUTE_JS" private-model-ok --model "$model" 2>/dev/null; then
        finish_ok "$model" "$(printf '{"model":"%s","mode":"%s","agent":"","source":"project"}' "$model" "$mode")"
      else
        echo "warning: private lane refuses a Chinese-model override for ${ROLE}; using defaults" >&2
      fi
    else
      echo "warning: ignoring override row for ${ROLE} (model/mode must match [A-Za-z0-9._-]+); using defaults" >&2
    fi
  fi
fi

if [[ "$local_first" == 1 ]]; then
  printf '%s\n' "$local_route"
  exit 0
fi

# Time-limited role order (scripts/lib/role-order-temp.json, fleet 01MAHKD57QE2GQD5DT809D976X):
# after the project override and before every other resolution, an entry whose `until` is in
# the future pins that role to the entry's seat (source "temp-order"). An expired or unreadable
# file changes nothing. A temp seat on the operator exclusion list stops with exit 3 and does
# NOT fall through (on_unavailable "stop"): the entry is an explicit operator instruction, and
# silently resolving to the next candidate would override it. AUTOPILOT_ROLE_ORDER_TEMP_FILE
# overrides the file path (test seam; default is the shipped file).
ROLE_ORDER_TEMP_FILE="${AUTOPILOT_ROLE_ORDER_TEMP_FILE:-$SCRIPT_DIR/lib/role-order-temp.json}"
if [[ -f "$ROLE_ORDER_TEMP_FILE" ]]; then
  _temp_entry="$(node -e '
    const fs = require("fs");
    let data;
    try { data = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); } catch { process.exit(0); }
    const now = Date.now();
    for (const e of (Array.isArray(data && data.entries) ? data.entries : [])) {
      if (!e || e.role !== process.argv[2]) continue;
      const until = Date.parse(e.until || "");
      if (Number.isNaN(until) || until <= now) continue;
      if (!e.seat || typeof e.seat !== "object" || !e.seat.model) continue;
      process.stdout.write(JSON.stringify(e.seat));
      process.exit(0);
    }
  ' "$ROLE_ORDER_TEMP_FILE" "$ROLE")" && [[ -n "$_temp_entry" ]] || _temp_entry=""
  if [[ -n "$_temp_entry" ]]; then
    if seat_excluded --json "$_temp_entry"; then
      printf 'engine_excluded: temp-order seat for %s is on the operator exclusion list; not falling through (on_unavailable=stop)\n' "$ROLE" >&2
      exit 3
    fi
    _temp_model="$(node -p 'JSON.parse(process.argv[1]).model' "$_temp_entry")"
    finish_ok "$_temp_model" "${_temp_entry%\}},\"source\":\"temp-order\"}"
  fi
fi

# Load-aware routing (fleet 01M8S50M04MGC2515NJ8TM2BBX): on any pool, implementer and the mechanical
# roles go to grok (then agy, codex) when the Claude 5H usage read from `fleet seats --quota --json` is over the threshold
# (default 70). Unreadable usage or a low reading falls through to the table default.
# After the project override, so an explicit row still wins. Off: AUTOPILOT_POOL_MECH_ROUTE=0.
if routed="$(node "$POOL_ROUTE_JS" route --load --role "$ROLE" 2>/dev/null)"; then
  if seat_excluded --json "$routed"; then
    echo "warning: load route names an excluded engine for ${ROLE}; using defaults" >&2
  else
    # Quota skip (fleet 01MAHKD57QE2GQD5DT809D976X): a load route onto an exhausted
    # engine (grok under Claude 5h pressure) is treated as no result — the route
    # falls through to the table default instead of dispatching into a 402.
    _load_runner="$(printf '%s' "$routed" | sed -n 's/.*"runner":"\([^"]*\)".*/\1/p')"
    _load_model="$(printf '%s' "$routed" | sed -n 's/.*"model":"\([^"]*\)".*/\1/p')"
    if _load_quota="$(node "$QUOTA_SKIP_JS" check --runner "$_load_runner" --model "$_load_model" 2>/dev/null)"; then
      echo "warning: load route skipped for ${ROLE} (${_load_quota}); using defaults" >&2
    else
      _routed_engine="$(printf '%s' "$routed" | sed -n 's/.*"model":"\([^"]*\)".*/\1/p')"
      finish_ok "$_routed_engine" "$routed"
    fi
  fi
fi

# Foreman availability ladder; callers may skip exhausted rungs after a 402.
# seat_excluded runs on each candidate BEFORE it is selected, so an excluded-but-installed
# engine falls to the next rung instead of the table default. The check carries the rung's
# runner name (the engine the exclusion list names), not its model: the cursor rung serves
# a grok-family model, so a model check would let "grok" retire the cursor rung too.
if [[ "$ROLE" == "foreman" ]]; then
  _skip=",${AUTOPILOT_FOREMAN_SKIP:-},"
  _foreman_route=""
  while IFS=$'\t' read -r _rung_runner _rung_model _rung_effort; do
    case "$_rung_runner" in
      grok) _rung_bin="${GROK_BIN:-grok}" ;;
      cursor) _rung_bin="${CURSOR_AGENT_BIN:-cursor-agent}" ;;
      codex) _rung_bin="${CODEX_BIN:-codex}" ;;
      claude-native) _rung_bin="${CLAUDE_BIN:-claude}" ;;
      *) continue ;;
    esac
    [[ "$_skip" == *,${_rung_runner},* ]] && continue
    command -v "$_rung_bin" >/dev/null 2>&1 || continue
    # Quota skip (fleet 01MAHKD57QE2GQD5DT809D976X): a rung whose quota is exhausted
    # (7d/5h at 100%, reset in the future) is skipped like a missing binary — one line
    # on stderr, then the next rung. Unreadable quota never blocks (check exits 1).
    if _rung_quota="$(node "$QUOTA_SKIP_JS" check --runner "$_rung_runner" --model "$_rung_model" 2>/dev/null)"; then
      printf 'quota-skip: 工頭跳過 %s（%s）\n' "$_rung_runner" "$_rung_quota" >&2
      continue
    fi
    # Check the rung's runner (engine name), not its model: the model may carry the
    # excluded engine's prefix (grok-4.7-low) while the runner is a different engine.
    if seat_excluded --json "{\"runner\":\"${_rung_runner}\"}"; then
      echo "warning: ${_rung_runner} rung for foreman is on the exclusion list; trying next" >&2
      continue
    fi
    # astra foreman-broker-route: cursor broker socket presence means broker is active,
    # which requires composer models. Skip cursor rung when broker socket exists.
    if [[ "$_rung_runner" == cursor ]] && [ -e "${AUTOPILOT_CURSOR_BROKER_SOCK:-/srv/cursor-broker/sock}" ]; then
      echo "warning: cursor rung skipped (broker socket active, requires composer model)" >&2
      continue
    fi
    _foreman_route="{\"model\":\"${_rung_model}\",\"mode\":\"default\",\"agent\":\"\",\"runner\":\"${_rung_runner}\",\"effort\":\"${_rung_effort}\"}"
    break
  done < <(node "$SCRIPT_DIR/lib/routing-table.js" foreman-order)
  if [[ -n "$_foreman_route" ]]; then
    _foreman_model="$(node -p 'JSON.parse(process.argv[1]).model' "$_foreman_route")"
    finish_ok "$_foreman_model" "${_foreman_route%\}},\"source\":\"default\"}"
  fi
fi

# Fall back to defaults
result="$(node "$ROUTING_TABLE_JS" role "$ROLE")" || exit $?
_legacy_model="$(printf '%s' "$result" | sed -n 's/.*"model":"\([^"]*\)".*/\1/p')"
_legacy_runner="$(printf '%s' "$result" | sed -n 's/.*"runner":"\([^"]*\)".*/\1/p')"
_review_reason=""
if [[ "$ROLE" == "reviewer" && -n "$_legacy_runner" ]]; then
  # Review-seat fallback (fleet 01MAHKD57QE2GQD5DT809D976X): the reviewer default is
  # skipped when the operator excludes it or its quota is exhausted, and the review-loop
  # roster's reviewer seat takes over. When that seat is itself unusable (excluded, not
  # listed on a published fleet roster, or quota exhausted), the resolution walks the
  # roster's reviewer role for the next usable seat (reviewer_pool_walk); only with a
  # builtin roster — nothing published to walk — does it still end in exit 3.
  if seat_excluded --json "$result"; then
    _review_reason="on the operator exclusion list"
  elif _quota_reason="$(node "$QUOTA_SKIP_JS" check --runner "$_legacy_runner" --model "$_legacy_model" 2>/dev/null)"; then
    _review_reason="$_quota_reason"
  fi
  if [[ -n "$_review_reason" ]]; then
    _rl_json="$(bash "$SCRIPT_DIR/resolve-review-loop.sh" 2>/dev/null || true)"
    _alt_engine="$(printf '%s' "$_rl_json" | sed -n 's/.*"reviewer_engine":[ ]*"\([^"]*\)".*/\1/p')"
    _alt_runner="$(printf '%s' "$_rl_json" | sed -n 's/.*"reviewer_runner":[ ]*"\([^"]*\)".*/\1/p')"
    _alt_effort="$(printf '%s' "$_rl_json" | sed -n 's/.*"reviewer_effort":[ ]*"\([^"]*\)".*/\1/p')"
    _alt_endpoint="$(printf '%s' "$_rl_json" | sed -n 's/.*"reviewer_endpoint":[ ]*"\([^"]*\)".*/\1/p')"
    if [[ -z "$_alt_engine" ]]; then
      printf 'engine_excluded: review default %s for %s unusable (%s) and no review-loop alternative\n' "$_legacy_model" "$ROLE" "$_review_reason" >&2
      exit 3
    fi
    _alt_mode="$(printf '%s' "$result" | sed -n 's/.*"mode":"\([^"]*\)".*/\1/p')"
    _alt_mode="${_alt_mode:-default}"
    _alt_endpoint_part=""
    if [[ -n "$_alt_endpoint" ]]; then _alt_endpoint_part=",\"endpoint\":\"${_alt_endpoint}\""; fi
    _alt_seat="{\"model\":\"${_alt_engine}\",\"mode\":\"${_alt_mode}\",\"agent\":\"\",\"runner\":\"${_alt_runner}\",\"effort\":\"${_alt_effort}\"${_alt_endpoint_part}}"
    # Usability of the review-loop seat (fleet 01MAHKD57QE2GQD5DT809D976X): operator
    # exclusion first, then — only against a PUBLISHED roster (feed/cache; consult always
    # passes on builtin, which keeps the previous round's behaviour) — roster membership
    # and quota. An unusable seat walks the roster's reviewer role for the next usable
    # seat instead of stopping; with a builtin roster there is no published list to walk
    # and the previous round's behaviour stands.
    _pool_source="$(node "$SCRIPT_DIR/model-pool.js" source 2>/dev/null)" || _pool_source=""
    _alt_unusable=""
    if seat_excluded --json "$_alt_seat"; then
      _alt_unusable="on the operator exclusion list"
    elif [[ "$_pool_source" == "feed" || "$_pool_source" == "cache" ]]; then
      if ! node "$SCRIPT_DIR/model-pool.js" consult --role "$ROLE" --model "$_alt_engine" ${_alt_runner:+--runner "$_alt_runner"} >/dev/null 2>&1; then
        _alt_unusable="不在機隊名單 reviewer 角色上（${_pool_source}）"
      elif _alt_quota="$(node "$QUOTA_SKIP_JS" check --runner "${_alt_runner:-}" --model "$_alt_engine" 2>/dev/null)"; then
        _alt_unusable="$_alt_quota"
      fi
    fi
    if [[ -n "$_alt_unusable" ]]; then
      if [[ "$_pool_source" != "feed" && "$_pool_source" != "cache" ]]; then
        printf 'engine_excluded: review alternative %s for %s is also on the operator exclusion list\n' "$_alt_engine" "$ROLE" >&2
        exit 3
      fi
      reviewer_pool_walk "$_alt_engine" "$_alt_runner" "$_alt_unusable" "$_review_reason" || exit 3
      printf 'reviewer: 原引擎 %s（%s）→ review-loop 席 %s 不可用（%s）→ 換成機隊名單 reviewer 席 %s/%s\n' "$_legacy_model" "$_review_reason" "$_alt_engine" "$_alt_unusable" "$RW_MODEL" "$RW_RUNNER" >&2
      _walk_endpoint_part=""
      if [[ -n "$RW_ENDPOINT" ]]; then _walk_endpoint_part=",\"endpoint\":\"${RW_ENDPOINT}\""; fi
      _walk_seat="{\"model\":\"${RW_MODEL}\",\"mode\":\"${_alt_mode}\",\"agent\":\"\",\"runner\":\"${RW_RUNNER}\",\"effort\":\"${RW_EFFORT}\"${_walk_endpoint_part}}"
      finish_ok "$RW_MODEL" "${_walk_seat%\}},\"source\":\"review-pool\"}" "$RW_ENDPOINT"
    fi
    printf 'reviewer: 原引擎 %s（%s）→ 換成 review-loop 審查席 %s/%s/%s\n' "$_legacy_model" "$_review_reason" "$_alt_engine" "${_alt_runner:-auto}" "${_alt_effort:-default}" >&2
    finish_ok "$_alt_engine" "${_alt_seat%\}},\"source\":\"review-loop\"}" "$_alt_endpoint"
  fi
elif seat_excluded --json "$result"; then
  printf 'engine_excluded: default %s for %s is on the operator exclusion list\n' "$_legacy_model" "$ROLE" >&2
  exit 3
fi
finish_ok "$_legacy_model" "${result%\}},\"source\":\"default\"}"
