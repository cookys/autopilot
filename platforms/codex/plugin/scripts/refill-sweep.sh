#!/usr/bin/env bash
# refill-sweep.sh — the resident refill: every run, walk this courier's seats and top each one's
# local-engine lanes back up to the cap, so a seat with ZERO running dispatches still gets work.
#
# WHY: dispatch-refill.sh runs only from dispatch-hetero.sh's finished-row hook, i.e. when one of
# that seat's lanes ENDS. A seat that never dispatched has no finished row, so the hook never
# fires and its queue sits untouched until someone notices. This sweep drops the dependency on
# "a lane just ended": a systemd user timer (scripts/systemd/autopilot-refill-sweep.{service,
# timer}, OnUnitInactiveSec=3min) calls it every 3 minutes for every seat, whatever their state.
#
# Usage: bash scripts/refill-sweep.sh [--repo-root DIR] [--seat MEMBER] [--dry-run] [--json] [--max-per-seat N]
# Count active digest:<task-id> fleet locks by task assignee member. Fail closed if the
# lock list or a task cannot be read. AUTOPILOT_REFILL_PER_SEAT defaults to 8 and
# AUTOPILOT_REFILL_MACHINE_CAP defaults to 92. AUTOPILOT_REFILL_SLOTS defaults to 8.
# A dry run prints measured running, up to three candidates and rejection reasons.
# Real runs append one JSON row per seat to the state directory under a single flock.

set -uo pipefail

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
FLEET="${AUTOPILOT_FLEET_BIN:-${FLEET_BIN:-fleet}}"
if [ "$FLEET" = fleet ] && [ -z "${AUTOPILOT_FLEET_BIN:-}${FLEET_BIN:-}" ] && ! command -v fleet >/dev/null 2>&1; then
  for fleet_candidate in "$HOME/.local/bin/fleet" /usr/local/bin/fleet; do
    if [ -x "$fleet_candidate" ]; then FLEET="$fleet_candidate"; break; fi
  done
fi
REFILL_SH="${REFILL_SWEEP_REFILL_SH:-$SELF_DIR/dispatch-refill.sh}"
CHECK_MERGED_JS="${REFILL_SWEEP_CHECK_MERGED_JS:-$SELF_DIR/check-fleet-task-merged.js}"
PER_SEAT_DEFAULT=8
PER_SEAT="${AUTOPILOT_REFILL_PER_SEAT:-$PER_SEAT_DEFAULT}"
MACHINE_CAP="${AUTOPILOT_REFILL_MACHINE_CAP:-92}"
SLOTS="${AUTOPILOT_REFILL_SLOTS:-8}"

usage() {
  cat >&2 <<'EOF'
usage: bash scripts/refill-sweep.sh [--repo-root DIR] [--dry-run] [--json] [--max-per-seat N]
EOF
  exit 2
}

REPO_ROOT="$(cd "$SELF_DIR/.." && pwd)"
DRY_RUN=0
JSON_OUT=0
MAX_PER_SEAT="$PER_SEAT"
SEAT_FILTER=""
while [ $# -gt 0 ]; do
  case "$1" in
    --repo-root)    [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; REPO_ROOT="$2"; shift 2 ;;
    --seat)         [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; SEAT_FILTER="$2"; shift 2 ;;
    --dry-run)      DRY_RUN=1; shift ;;
    --json)         JSON_OUT=1; shift ;;
    --max-per-seat) [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; MAX_PER_SEAT="$2"; shift 2 ;;
    -h|--help)      usage ;;
    *) echo "refill-sweep: unknown argument: $1" >&2; usage ;;
  esac
done
[ -d "$REPO_ROOT" ] || { echo "refill-sweep: repo-root not a directory: $REPO_ROOT" >&2; exit 2; }
# A non-integer target would make every arithmetic comparison below fail open or closed at random.
case "$PER_SEAT" in
  ''|*[!0-9]*) echo "refill-sweep: AUTOPILOT_REFILL_PER_SEAT must be a non-negative integer, got: $PER_SEAT" >&2; exit 2 ;;
esac
case "$MAX_PER_SEAT" in
  ''|*[!0-9]*) echo "refill-sweep: --max-per-seat must be a non-negative integer, got: $MAX_PER_SEAT" >&2; exit 2 ;;
esac

for value in "$MACHINE_CAP" "$SLOTS"; do
  case "$value" in ''|*[!0-9]*) echo "refill-sweep: invalid machine cap or slots" >&2; exit 2 ;; esac
done

# The state directory: AUTOPILOT_HOME's state/ is the contract's path; AUTOPILOT_STATE_DIR (what
# lib/state-dir.js resolves) overrides it wholesale.
state_dir="${AUTOPILOT_STATE_DIR:-${AUTOPILOT_HOME:-$HOME/.autopilot}/state}"
state_file="$state_dir/refill-sweep.jsonl"
lock_file="$state_dir/refill-sweep.lock"

# ---- the single-instance lock -------------------------------------------------------------------------------------
# Non-blocking, and a held lock is NOT a failure (see header). A directory that cannot be made,
# or no `flock` at all, IS: two sweeps without the lock dispatch the same queue at once.
if ! mkdir -p "$state_dir" 2>/dev/null; then
  echo "refill-sweep: cannot create state dir: $state_dir" >&2
  exit 1
fi
if ! command -v flock >/dev/null 2>&1; then
  echo "refill-sweep: flock not on PATH; refusing to run without the single-instance lock" >&2
  exit 1
fi
exec 9>"$lock_file" || { echo "refill-sweep: cannot open lock file: $lock_file" >&2; exit 1; }
if ! flock -n 9; then
  echo "refill-sweep: already running"
  exit 0
fi

# ---- 1. the seats of this courier ----------------------------------------------------------------------------------
# `fleet directory --local` reads the LOCAL registry, so a courier outage does not empty the sweep.
dir_rc=0
dir_err="$(mktemp -t refill-directory-XXXXXX)" || exit 3
dir_text="$(timeout 20 "$FLEET" directory --local 2>"$dir_err")" || dir_rc=$?
dir_error="$(head -n 1 "$dir_err")"
rm -f "$dir_err"
if [ "$dir_rc" -ne 0 ]; then
  echo "refill-sweep: fleet directory --local unreadable rc=$dir_rc stderr=$dir_error; nothing swept" >&2
  exit 3
fi

# Each seat's address, from `fleet whoami`. A whoami that does not answer leaves every seat at its
# bare member form rather than inventing a namespace.
whoami_rc=0
whoami_text="$(timeout 20 "$FLEET" whoami 2>/dev/null)" || whoami_rc=$?
if [ "$whoami_rc" -ne 0 ]; then whoami_text=""; fi

# The bare member is the safe fallback, and whoami alone cannot say which address a directory
# member has: it prints one `address:` line for this CLI's own identity plus a `local members:`
# list of the courier's members, several of which are the live seats here. The address is taken
# from whoami only when whoami names this member; qualifying a member it never named would
# dispatch to a seat that was never measured.
# The list is indented in whoami's output and each line carries the full address as its FIRST
# token, so the match is on that token's last segment: a whole-line compare would depend on the
# indentation, a first-token equality would compare an address to a member, and a last-field
# compare would match the field after the address. A member whoami does not list keeps its bare
# form — dispatch-refill.sh resolves that through the member form of the list, and qualifying it
# here would dispatch to a seat that was never measured.
member_address() { # <member> -> that member's address from whoami, or the bare member
  local addr=""
  if [ -n "$whoami_text" ]; then
    addr="$(printf '%s\n' "$whoami_text" \
      | awk -v want="$1" '{ n = split($1, p, "/"); if (n == 3 && p[3] == want) { print $1; exit } }')"
  fi
  # Only an ns/courier/member token is an address. Anything else (an empty match, a bare token,
  # a two-part string) is not one, and the member's own form is what dispatch-refill.sh resolves.
  case "$addr" in
    */*/*) printf '%s' "$addr" ;;
    *)     printf '%s' "$1" ;;
  esac
}

# Live seats only, de-duplicated, sorted. The member must be a usable address component: a
# token that is not one is skipped rather than turned into a malformed fleet address. The
# directory's own trailing `(--local: ...)` note opens with `(`, which that check rejects.
seats="$(printf '%s\n' "$dir_text" | awk '
  {
    member = $1
    if (member == "") next
    live = 0
    for (i = 2; i <= NF; i++) if ($i == "state=live") live = 1
    if (!live) next
    if (member !~ /^[A-Za-z0-9][A-Za-z0-9._@+-]*$/) next
    if (seen[member]++) next
    print member
  }' | sort)"

if [ -z "$seats" ]; then
  echo "refill-sweep: fleet directory lists no live seat; nothing swept" >&2
  exit 3
fi

# ---- 2. digest locks: count tickets by their assignee, never by lock holder ----
lock_output="$(timeout 30 "$FLEET" lock list --json 2>/dev/null)" || { echo "refill-sweep: lock list unreadable" >&2; exit 3; }
lock_ids="$(printf '%s\n' "$lock_output" | node -e '
  const s = require("fs").readFileSync(0, "utf8"); let rows;
  try { const v = JSON.parse(s); rows = Array.isArray(v) ? v : [v]; }
  catch { rows = []; for (const line of s.split(/\n/)) { if (!line.trim()) continue; try { rows.push(JSON.parse(line)); } catch { process.exit(1); } } }
  for (const row of rows) if (row && /^digest:[0-9A-HJKMNP-TV-Z]{26}$/.test(row.name || "") && (!row.state || row.state === "ACTIVE")) console.log(row.name.slice(7));
')" || { echo "refill-sweep: invalid lock list: ${lock_output:0:200}" >&2; exit 3; }
digest_total=0
running_counts=""
while IFS= read -r id; do
  [ -n "$id" ] || continue
  digest_total=$((digest_total + 1))
  task_json="$(timeout 20 "$FLEET" task show "$id" --json 2>/dev/null)" || { echo "refill-sweep: task $id unreadable" >&2; exit 3; }
  assignee="$(printf '%s' "$task_json" | node -e '
    const s = require("fs").readFileSync(0, "utf8");
    try { const j = JSON.parse(s.slice(s.indexOf("{"), s.lastIndexOf("}") + 1)); const a = j.assignee || j.assignee_addr; const member = typeof a === "string" ? a.split("/").pop() : a && a.member; if (!member) process.exit(1); process.stdout.write(member); } catch { process.exit(1); }
  ')" || { echo "refill-sweep: task $id has no assignee member" >&2; exit 3; }
  running_counts="${running_counts}${assignee}"$'\n'
done <<< "$lock_ids"
running_of() { printf '%s' "$running_counts" | awk -v member="${1##*/}" '$0 == member {n++} END {print n+0}'; }

# ---- 3. the seat's tickets -------------------------------------------------------------------------------------------
# One node pass: every open/accepted ticket split into what dispatch-refill's pick would take and
# what it would not. <id>\t<title>\n per line on stream 1, a JSON array of {id, reason} on stream 2.
# Stream 2 is empty only for a queue this could not read; the caller turns that into the
# queue_unreadable reason rather than reporting a seat with no tickets.
seat_queue_rows() {
  printf '%s' "$1" | node -e '
    let s = ""; process.stdin.on("data", (d) => { s += d; }); process.stdin.on("end", () => {
      let rows; try { rows = JSON.parse(s); } catch { process.exit(1); }
      if (!Array.isArray(rows)) process.exit(1);
      const PRIO = { P0: 0, P1: 1, P2: 2, P3: 3, P4: 4 };
      const cands = [], reasons = [];
      for (const r of rows) {
        if (!r || typeof r !== "object") continue;
        const id = typeof r.task_id === "string" ? r.task_id : (typeof r.id === "string" ? r.id : "");
        if (!/^[0-9A-HJKMNP-TV-Z]{26}$/.test(id)) continue;
        const state = String(r.state || "");
        if (state !== "open" && state !== "task_accepted" && state !== "accepted") continue;
        const waiting = r.waiting_on;
        if (waiting !== null && waiting !== undefined && String(waiting).trim() !== "") {
          reasons.push({ id, reason: "waiting_on" });
          continue;
        }
        const prio = PRIO[String(r.priority)] !== undefined ? PRIO[String(r.priority)] : 99;
        const created = Date.parse(String(r.created_at || ""));
        cands.push({ id, prio, created: Number.isFinite(created) ? created : Number.MAX_SAFE_INTEGER, title: String(r.title || "").split("\n")[0].slice(0, 120) });
      }
      cands.sort((a, b) => (a.prio - b.prio) || (a.created - b.created) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      for (const c of cands) process.stdout.write(c.id + "\t" + c.title + "\n");
      process.stderr.write(JSON.stringify(reasons));
    });' 2>"$REFILL_SWEEP_REASONS_FILE"
}

# One merged-check for one ticket, the same call dispatch-refill's pick makes: rc 3 merged,
# rc 0 clear, anything else (git failed, wedged index, the timeout's 124) is undecidable. The
# timeout is load-bearing for the same reason it is there: a wedged git would otherwise hang the
# sweep holding the single-instance lock until the timer's next run also loses.
merged_verdict() { # <id> -> merged | undecidable | clear
  local rc=0
  timeout 20 node "$CHECK_MERGED_JS" "$1" --repo-root "$REPO_ROOT" --target origin/develop --json >/dev/null 2>&1 || rc=$?
  case "$rc" in
    3) printf 'merged' ;;
    0) printf 'clear' ;;
    *) printf 'undecidable' ;;
  esac
}

# ---- 4. one seat ---------------------------------------------------------------------------------------------
# Prints that seat's row as one JSON line on stdout. Fills the seat, then reports it.
sweep_seat() { # <member>
  local member="$1"
  local seat="$member"
  local running=0 started=0 startable=0 reason="" notes="" reason_json="" queue_json="" queue_ok=0
  local m="" cid="" out="" rc=0 slots=0 candidates="[]" refill_args=()

  # whoami names this member's own address, so use it; otherwise the bare member, which
  # dispatch-refill.sh resolves through the member form of the list.
  seat="$(member_address "$member")"

  # The queue is read once and used for both the reasons list and the startable count, so the
  # row never reports a count from a different read than the reasons beside it.
  if queue_json="$(timeout 20 "$FLEET" tasks --assignee "$seat" --json 2>/dev/null)" && queue_ok=1; then
    :
  fi

  if [ "$queue_ok" -eq 1 ]; then
    printf '%s' "$queue_json" | node -e '
      let s = ""; process.stdin.on("data", (d) => { s += d; }); process.stdin.on("end", () => {
        try { const j = JSON.parse(s); process.exit(Array.isArray(j) ? 0 : 1); } catch { process.exit(1); }
      });' 2>/dev/null || queue_ok=0
  fi

  running="$(running_of "$seat")"
  case "$running" in ''|*[!0-9]*) running=0 ;; esac

  # ---- the fill ------------------------------------------------------------------------------------------
  local mapped_repo=""
  if [ ! -f "$state_dir/refill-sweep-seats.tsv" ]; then
    notes="no_seat_map"
  else
    mapped_repo="$(awk -F '\t' -v member="$member" '$1 == member {print $2; exit}' "$state_dir/refill-sweep-seats.tsv")"
    if [ -z "$mapped_repo" ]; then
      notes="no_repo_mapping"
    elif [[ "$mapped_repo" != /* ]] || ! git -C "$mapped_repo" rev-parse --git-dir >/dev/null 2>&1; then
      notes="repo_not_git"
    else
      REPO_ROOT="$mapped_repo"
    fi
  fi
  while [ -z "$notes" ]; do
    [ "$(wc -l < "$REFILL_SWEEP_PICKED_FILE")" -lt 8 ] || { notes="run_cap"; break; }
    [ "$((digest_total + started))" -lt "$MACHINE_CAP" ] || { notes="machine_cap"; break; }
    [ "$running" -lt "$PER_SEAT" ] || { notes="per_seat_cap"; break; }
    [ "$started" -lt "$MAX_PER_SEAT" ] || break

    if [ "$DRY_RUN" -eq 1 ]; then
      break
    fi

    refill_args=(--seat "$seat" --repo-root "$REPO_ROOT")
    # Bound the slot pool ceiling by machine capacity, not remaining headroom.
    slots="$SLOTS"; [ "$slots" -le "$MACHINE_CAP" ] || slots="$MACHINE_CAP"
    [ "$slots" -gt 0 ] || { notes="slots_full"; break; }
    refill_args+=(--slots "$slots" --exclude "$(paste -sd, "$REFILL_SWEEP_PICKED_FILE")")

    out="$(cd "$REPO_ROOT" && timeout 300 bash "$REFILL_SH" "${refill_args[@]}" 9>&- 2>&1)"
    rc=$?
    if [ "$rc" -ne 0 ]; then
      # A hard error: one line and stop this seat. Retrying the same broken lock 8 times is
      # 8 failures, not 8 attempts.
      notes="refill_exit_$rc"
      break
    fi
    case "$out" in
      *"refill: slots full"*) notes="slots_full"; break ;;
      *"refill: none"*)       notes="none";        break ;;
      *"refill: dispatched"*)
        cid="$(printf '%s\n' "$out" | sed -n 's/.*refill: dispatched task=\([0-9A-HJKMNP-TV-Z]\{26\}\).*/\1/p' | head -n 1)"
        [ -n "$cid" ] || { notes="unexpected_answer"; break; }
        printf '%s\n' "$cid" >> "$REFILL_SWEEP_PICKED_FILE"
        started=$((started + 1)) ;;
      # An answer the contract does not describe is not a success: record it and stop, so a
      # dispatch-refill.sh that starts printing something else cannot be looped 8 times.
      *) notes="unexpected_answer"; break ;;
    esac

    running=$((running + 1))
  done

  # ---- the report ------------------------------------------------------------------------------------------
  if [ "$queue_ok" -eq 0 ]; then
    reason_json='[{"id":"-","reason":"queue_unreadable"}]'
    startable=0
  else
    : > "$REFILL_SWEEP_REASONS_FILE" 2>/dev/null || true
    seat_queue_rows "$queue_json" >/dev/null
    reason_json="$(cat "$REFILL_SWEEP_REASONS_FILE" 2>/dev/null)"
    [ -n "$reason_json" ] || reason_json="[]"
    # Candidates are narrowed by the same merged check dispatch-refill's pick runs, so a ticket
    # whose trailer already landed on origin/develop is reported merged and not counted.
    startable=0
    while IFS=$'\t' read -r cid _ctitle; do
      [ -n "$cid" ] || continue
      m="$(merged_verdict "$cid")"
      if [ "$m" = "clear" ]; then
        startable=$((startable + 1))
        if [ "$startable" -le 3 ]; then
          candidates="$(printf '%s' "$candidates" | node -e 'const fs=require("fs"); const a=JSON.parse(fs.readFileSync(0,"utf8")); a.push({id:process.argv[1],title:process.argv[2]}); process.stdout.write(JSON.stringify(a));' "$cid" "$_ctitle")"
        fi
        continue
      fi
      [ "$m" = "merged" ] && reason="merged" || reason="undecidable"
      reason_json="$(printf '%s' "$reason_json" | node -e '
        let s = ""; process.stdin.on("data", (d) => { s += d; }); process.stdin.on("end", () => {
          let arr; try { arr = JSON.parse(s); } catch { arr = []; }
          if (!Array.isArray(arr)) arr = [];
          arr.push({ id: process.argv[1], reason: process.argv[2] });
          process.stdout.write(JSON.stringify(arr));
        });' "$cid" "$reason")"
      [ -n "$reason_json" ] || reason_json="[]"
    done < <(seat_queue_rows "$queue_json" 2>/dev/null)
  fi

  if [ -n "$notes" ]; then
    reason_json="$(printf '%s' "$reason_json" | node -e 'const fs=require("fs"); const a=JSON.parse(fs.readFileSync(0,"utf8")); a.push({id:"-",reason:process.argv[1]}); process.stdout.write(JSON.stringify(a));' "$notes")"
  fi
  node -e '
    const [at, seat, running, started, startable, reasons, candidates] = process.argv.slice(1);
    process.stdout.write(JSON.stringify({
      at, seat, running_source: "digest_locks", running: Number(running), started: Number(started),
      startable: Number(startable), candidates: JSON.parse(candidates), reasons: JSON.parse(reasons),
    }) + "\n");' \
    "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$seat" "$running" "$started" "$startable" "$reason_json" "$candidates" \
    2>/dev/null
}

# ---- 5. the walk -----------------------------------------------------------------------------------------------
# Every seat, one at a time: one seat's failure is that seat's row, never the sweep's exit. The
# row is written on every real run; a dry run prints it and writes nothing.
REFILL_SWEEP_REASONS_FILE="$(mktemp -t refill-sweep-reasons-XXXXXX)" || {
  echo "refill-sweep: mktemp failed" >&2; exit 1; }
REFILL_SWEEP_PICKED_FILE="$(mktemp -t refill-sweep-picked-XXXXXX)" || exit 1
trap 'rm -f "$REFILL_SWEEP_REASONS_FILE" "$REFILL_SWEEP_PICKED_FILE"' EXIT

while IFS= read -r member; do
  [ -n "$member" ] || continue
  [ -z "$SEAT_FILTER" ] || [ "$member" = "${SEAT_FILTER##*/}" ] || continue
  row="$(sweep_seat "$member")"
  [ -n "$row" ] || continue
  started_for_seat="$(printf '%s' "$row" | node -e 'const fs=require("fs"); try { console.log(JSON.parse(fs.readFileSync(0,"utf8")).started || 0); } catch { console.log(0); }')"
  digest_total=$((digest_total + started_for_seat))
  if [ "$DRY_RUN" -eq 1 ] || [ "$JSON_OUT" -eq 1 ]; then
    printf '%s\n' "$row"
  fi
  if [ "$DRY_RUN" -eq 0 ]; then
    printf '%s\n' "$row" >> "$state_file" 2>/dev/null \
      || echo "refill-sweep: warn: could not append the state row for $member" >&2
  fi
done <<< "$seats"

exit 0