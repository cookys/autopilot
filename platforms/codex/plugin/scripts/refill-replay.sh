#!/usr/bin/env bash
# refill-replay.sh — OFFLINE replay of a real refill flood through the shipped refill scripts.
#
# WHY: the 2026-12-13 22:41–22:43Z flood (PM ruling 01M9RVQEFX point 2) re-dispatched the same
# ticket several times in one sweep round: the mnemos seat had 1 candidate but started=8, the ops
# seat 3 candidates but started=8. This replay feeds the fixture sweep rows (the same rows the
# control host wrote that night, trimmed to at/seat/startable/candidates) back through the REAL
# scripts/refill-sweep.sh with stub fleet / ticket-run / engine-route, three rounds standing in
# for the 3-minute systemd timer, plus a separate four-round consecutive-failure scenario. It
# never touches the real HOME, state or fleet: every directory it writes lives under its own
# mktemp sandbox, removed on exit.
#
# USAGE:
#   bash scripts/refill-replay.sh            # replay + verdict JSON on stdout (last line)
#
# ENV (test seams):
#   REFILL_REPLAY_NO_PICKED=1   isolated negative control: omit the per-round picked exclusion
#                               and let each successful run finish before the next pick.
#   REFILL_REPLAY_FIXTURE       the fixture jsonl (default scripts/tests/fixtures/refill-flood-20261213/sweep.jsonl)
#   REFILL_REPLAY_KEEP=1        keep the sandbox directory for inspection (path printed on stderr)
#
# WHAT THE REPLAY MODELS:
#   - one seat sandbox each: temp HOME, temp state dir, temp git repo with an origin/develop ref
#     (built the way scripts/tests/refill-sweep.test.sh builds them), seat map in the state dir;
#   - the fleet stub answers `tasks --assignee` / `task list --assignee-self` with the seat's
#     fixture candidates; a ticket another seat of this courier also listed is excluded from both
#     queues (a ticket two seats listed may only be dispatched by one — the other's pick would be
#     a duplicate in the machine-wide count);
#   - locks use the SAME mechanism production dispatch-refill.sh uses: the stub fleet holds
#     digest:<id> / digest-slot:K locks in the sandbox (flock-guarded), so a dispatched ticket
#     keeps its seat below the cap AND keeps the same ticket out of the next round's pick —
#     rounds 2 and 3 see the earlier dispatches as running;
#   - the fail scenario: the candidate-free seat's only work is one ticket whose ticket-run stub
#     fails every run with the same reason. dispatch-refill records each failure in
#     <state>/refill-sweep-failures.jsonl; a version that has failed once confirmed stays
#     settled, so the sweep skips the ticket with reason=settled — four rounds, at most
#     1 attempt.
#
# VERDICT JSON (stdout, last line):
#   {"seats":N,"rounds":3,"dispatch_total":n,"max_dispatch_per_task":m,
#    "duplicate_dispatches":d,"fail_scenario":{"attempts":a,"stopped_after":s,"settled_rounds":k},
#    "verdict":"PASS"|"FAIL"}
#   PASS requires normal dispatches, no duplicates, exactly 1 fail attempt, and a settled
#   skip observed in every later round.
#
# Rules: never reads credentials; never calls the real fleet; every external command carries a
# timeout. The real scripts/refill-sweep.sh and scripts/dispatch-refill.sh run unmodified.

set -uo pipefail

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
REPO_ROOT="$(cd "$SELF_DIR/.." && pwd)"
FIXTURE="${REFILL_REPLAY_FIXTURE:-$SELF_DIR/tests/fixtures/refill-flood-20261213/sweep.jsonl}"
ROUNDS=3
FAIL_ROUNDS=4
NO_PICKED="${REFILL_REPLAY_NO_PICKED:-0}"

[ -r "$FIXTURE" ] || { echo "refill-replay: fixture unreadable: $FIXTURE" >&2; exit 2; }
command -v node >/dev/null 2>&1 || { echo "refill-replay: node not on PATH" >&2; exit 2; }
command -v flock >/dev/null 2>&1 || { echo "refill-replay: flock not on PATH" >&2; exit 2; }
command -v git >/dev/null 2>&1 || { echo "refill-replay: git not on PATH" >&2; exit 2; }

SANDBOX="$(mktemp -d -t refill-replay-XXXXXX)" || { echo "refill-replay: mktemp failed" >&2; exit 1; }
wait_stubs() {
  local kind="$1" file pid state tries=0 pending
  while :; do
    pending=0
    for file in "$SANDBOX"/stub-*.pids; do
      [ "$kind" = all ] || [[ "${file##*/}" = stub-"$kind"-* ]] || continue
      [ -e "$file" ] || continue
      while read -r pid; do
        [ -n "$pid" ] || continue
        state="$(awk '$1 == "State:" {print $2}' "/proc/$pid/status" 2>/dev/null)"
        [ -z "$state" ] || [ "$state" = Z ] || pending=1
      done < "$file"
    done
    if [ "$kind" = fail ]; then
      [ -z "${FAIL_TASK:-}" ] || [ ! -e "$SANDBOX/locks/digest:$FAIL_TASK" ] || pending=1
    else
      for file in "$SANDBOX"/locks/*; do
        [ ! -e "$file" ] || pending=1
      done
    fi
    [ "$pending" -eq 0 ] && return 0
    tries=$((tries + 1))
    [ "$tries" -lt 600 ] || { echo "refill-replay: timed out waiting for $kind wrappers" >&2; return 1; }
    sleep 0.1
  done
}
cleanup() {
  touch "$SANDBOX/release-gate"
  wait_stubs all || { echo "refill-replay: keeping sandbox with live wrappers: $SANDBOX" >&2; return; }
  if [ "${REFILL_REPLAY_KEEP:-0}" = 1 ]; then
    echo "refill-replay: sandbox kept at $SANDBOX" >&2
  else
    rm -rf "$SANDBOX"
  fi
}
trap cleanup EXIT

SB_HOME="$SANDBOX/home"
SB_STATE="$SANDBOX/state"
SB_STUB="$SANDBOX/stub"
SB_RUNS="$SANDBOX/runs"
SB_TMP="$SANDBOX/tmp"
mkdir -p "$SB_HOME" "$SB_STATE" "$SB_STUB" "$SB_RUNS" "$SB_TMP"

# ---- 1. the fixture's seats, in fixture order ----------------------------------------------------------
# One row per seat (first occurrence wins). Ticket queues are de-duplicated across the courier:
# a ticket more than one seat listed goes to the FIRST listing seat only. The last seat with no
# candidates left is the fail-scenario seat (in production its lane ended on a ticket that then
# failed; the queue read still answers `none`).
mapfile -t SEAT_ROWS < <(node -e '
  const fs = require("fs");
  const seen = new Set();
  const taken = new Set();
  const rows = fs.readFileSync(process.argv[1], "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
  for (const r of rows) {
    if (!r || typeof r.seat !== "string" || seen.has(r.seat)) continue;
    seen.add(r.seat);
    const parts = r.seat.split("/");
    const member = parts.length === 3 ? parts[2] : r.seat;
    const cands = (r.candidates || []).filter((c) => !taken.has(c.id));
    for (const c of cands) taken.add(c.id);
    console.log([r.seat, member, cands.length, cands.map((c) => c.id).join(",")].join("\t"));
  }' "$FIXTURE")
[ "${#SEAT_ROWS[@]}" -gt 0 ] || { echo "refill-replay: fixture has no seat rows" >&2; exit 1; }

FAIL_SEAT_MEMBER=""
for row in "${SEAT_ROWS[@]}"; do
  IFS=$'\t' read -r seat member ncand cand_ids <<< "$row"
  if [ "$ncand" -eq 0 ]; then FAIL_SEAT_MEMBER="$member"; break; fi
done
[ -n "$FAIL_SEAT_MEMBER" ] || { echo "refill-replay: fixture leaves every seat candidates; the fail scenario needs one without" >&2; exit 1; }
# The fail ticket: a ticket some seat listed (the flood's first mnemos-style ticket), dispatched
# once by its owner, then failed identically every attempt in the fail window.
FAIL_TASK=""
for row in "${SEAT_ROWS[@]}"; do
  IFS=$'\t' read -r seat member ncand cand_ids <<< "$row"
  if [ "$ncand" -gt 0 ]; then FAIL_TASK="${cand_ids%%,*}"; break; fi
done
[ -n "$FAIL_TASK" ] || { echo "refill-replay: fixture has no ticket to fail" >&2; exit 1; }

# ---- 2. per-seat sandbox: git repo + seat map -------------------------------------------------------------
# Built the way scripts/tests/refill-sweep.test.sh builds them: a mapped repo per member in the
# state dir's seat map, carrying an origin/develop ref so check-fleet-task-merged.js answers
# honestly (rc 0 clear; rc 1 only when git itself fails).
: > "$SANDBOX/seat-map.tsv"
: > "$SANDBOX/queues.tsv"
for row in "${SEAT_ROWS[@]}"; do
  IFS=$'\t' read -r seat member ncand cand_ids <<< "$row"
  repo="$SANDBOX/repos/$member"
  mkdir -p "$repo"
  # The seed repos are scratch: an inherited core.hooksPath (the operator's global hooks dir)
  # must not run against them, and the commit must not depend on a global git identity.
  git -C "$repo" -c core.hooksPath=/dev/null init -q
  git -C "$repo" -c core.hooksPath=/dev/null -c user.name=replay -c user.email=replay-seed commit -q --allow-empty -m "replay seed $member"
  git -C "$repo" update-ref refs/remotes/origin/develop HEAD
  printf '%s\t%s\n' "$member" "$repo" >> "$SB_STATE/refill-sweep-seats.tsv"
  printf '%s\t%s\t%s\n' "$seat" "$member" "$repo" >> "$SANDBOX/seat-map.tsv"
done

# ---- 3. the fleet stub: directory, whoami, digest locks, task reads ----------------------------------------
# Locks live as files under $SANDBOX/locks guarded by one shared flock: acquire fails on a held
# name (the shipped CLI's busy answer: `held` on stderr, rc 1), release frees it, and `lock list`
# reports ONLY currently-held locks — the production digest-lock contract the sweep counts.
cat > "$SB_STUB/fleet" <<STUB
#!/usr/bin/env bash
set -u
LOCK_DIR="$SANDBOX/locks"
QUEUE_DIR="$SANDBOX/queues"
SEAT_MAP="$SANDBOX/seat-map.tsv"
LOCK_GUARD="$SANDBOX/locks.flock"
mkdir -p "\$LOCK_DIR"
queue_for() { # <seat address> -> that member's queue JSON path (empty when the seat is unknown)
  local seat="\$1" member="\${1##*/}" q=""
  while IFS=\$'\t' read -r s m r; do
    [ "\$m" = "\$member" ] && q="\$QUEUE_DIR/queue-\$m.json"
  done < "\$SEAT_MAP"
  printf '%s' "\$q"
}
case "\${1:-} \${2:-}" in
  'directory --local')
    while IFS=\$'\t' read -r s m r; do printf '%s state=live\n' "\$m"; done < "\$SEAT_MAP" ;;
  'whoami ')
    while IFS=\$'\t' read -r s m r; do printf '  %s\n' "\$s"; done < "\$SEAT_MAP" ;;
  'lock acquire')
    name="\${3:-}"
    (
      flock 9
      if [ -e "\$LOCK_DIR/\$name" ]; then echo "fleet lock: \$name is held by another run" >&2; exit 1; fi
      : > "\$LOCK_DIR/\$name"
      echo "acquired: \$name (ttl)"
    ) 9>"\$LOCK_GUARD" ;;
  'lock release')
    name="\${3:-}"
    (
      flock 9
      rm -f "\$LOCK_DIR/\$name"
      echo "released: \$name"
    ) 9>"\$LOCK_GUARD" ;;
  'lock list')
    (
      flock 9
      for f in "\$LOCK_DIR"/*; do
        [ -e "\$f" ] || continue
        printf '{"name":"%s","state":"ACTIVE","holder":"replay"}\n' "\$(basename "\$f")"
      done
    ) 9>"\$LOCK_GUARD" ;;
  'task show')
    # The sweep counts a digest:<id> lock by its TASK ASSIGNEE member; answer every ticket with
    # the member that owns its queue file (the first one that lists it).
    id="\${3:-}"
    node -e '
      const fs = require("fs");
      const dir = process.argv[1], id = process.argv[2];
      for (const f of fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []) {
        if (!f.startsWith("queue-")) continue;
        for (const r of JSON.parse(fs.readFileSync(dir + "/" + f, "utf8"))) {
          if (r.task_id === id) {
            const member = f.replace(/^queue-/, "").replace(/\.json$/, "");
            console.log(JSON.stringify({ title: r.title, body: "replay brief for " + id, assignee: { member }, refill_ok: true, state: "open" }));
            process.exit(0);
          }
        }
      }
      console.log(JSON.stringify({ title: "unknown task " + id, body: "" }));
    ' "\$QUEUE_DIR" "\$id" ;;
  'tasks --assignee'|'task list')
    # --assignee carries the seat; --assignee-self (the contract flag dispatch-refill tries first)
    # does not, so it reads the seat the replay marked for this dispatch (AUTOPILOT_REPLAY_SEAT).
    seat=""
    prev=""
    for a in "\$@"; do
      if [ "\$prev" = "--assignee" ] || [ "\$prev" = "--seat" ]; then seat="\$a"; fi
      prev="\$a"
    done
    [ -n "\$seat" ] || seat="\${AUTOPILOT_REPLAY_SEAT:-}"
    q="\$(queue_for "\$seat")"
    if [ -n "\$q" ] && [ -r "\$q" ]; then cat "\$q"; else echo '[]'; fi ;;
  'task comment') exit 0 ;;
  'task approvals') printf '%s\n' '{"approvals":[]}' ;;
  *) exit 1 ;;
esac
STUB
chmod +x "$SB_STUB/fleet"

# ---- 4. the queues: every seat's de-duplicated fixture candidates as open P3 tickets --------------------------
mkdir -p "$SANDBOX/queues"
for row in "${SEAT_ROWS[@]}"; do
  IFS=$'\t' read -r seat member ncand cand_ids <<< "$row"
  node -e '
    const fs = require("fs");
    const [fixture, member, outFile] = process.argv.slice(1);
    const parts = member.split("/");
    const rows = fs.readFileSync(fixture, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
    const seen = new Set();
    const out = [];
    for (const r of rows) {
      const rp = String(r.seat || "").split("/");
      if ((rp.length === 3 ? rp[2] : r.seat) !== member) continue;
      for (const c of (r.candidates || [])) {
        if (seen.has(c.id)) continue;
        seen.add(c.id);
        out.push({ task_id: c.id, state: "open", priority: "P3", title: String(c.title || "").slice(0, 120), refill_ok: true,
                   created_at: new Date(Date.parse("2026-12-13T00:00:00Z") + out.length * 1000).toISOString() });
      }
    }
    fs.writeFileSync(outFile, JSON.stringify(out));
  ' "$FIXTURE" "$member" "$SANDBOX/queues/queue-$member.json"
done

# ---- 5. the ticket-run stub: one "<seat> <task>" line per invocation; the fail ticket always fails ----------
# A replay run stays IN FLIGHT until the replay releases it (the release gate), the way a
# production lane runs for minutes across timer rounds: while the gate is closed the stub waits,
# so the dispatch-refill wrapper keeps its digest:<id> / digest-slot:K holds and the next round
# sees the dispatch as running. The fail ticket never waits: it fails at once, every attempt.
cat > "$SB_STUB/ticket-run" <<STUB
#!/usr/bin/env bash
# Stub ticket-run: records every call in the dispatch log, then (except the fail ticket) waits for
# the replay's release gate so its holds stay taken across rounds.
set -u
task=""; out=""
while [ \$# -gt 0 ]; do
  case "\$1" in
    --fleet-task) task="\$2"; shift 2 ;;
    --out) out="\$2"; shift 2 ;;
    *) shift ;;
  esac
done
[ -n "\$task" ] || { echo "stub ticket-run: no --fleet-task" >&2; exit 2; }
kind=ok
[ "\$task" = "$FAIL_TASK" ] && kind=fail
printf '%s\n%s\n' "\$\$" "\$PPID" > "$SANDBOX/stub-\$kind-\$\$.pids"
if [ "\$task" = "$FAIL_TASK" ]; then
  # The fail ticket: logged with its outcome (fail), fails at once with a fixed reason so
  # dispatch-refill records the failure line itself.
  printf '%s %s fail\n' "\${AUTOPILOT_REPLAY_SEAT:-unknown}" "\$task" >> "$SANDBOX/dispatch.log"
  [ -n "\$out" ] && printf '%s\n' '{"steps":[{"status":"failed","reason":"replay_precondition_failed"}]}' > "\$out"
  exit 7
fi
printf '%s %s ok\n' "\${AUTOPILOT_REPLAY_SEAT:-unknown}" "\$task" >> "$SANDBOX/dispatch.log"
# In the isolated negative control, successful runs finish before the next pick.
if [ "\${REPLAY_NO_PICKED:-0}" = 1 ]; then
  sleep 0.7
  [ -n "\$out" ] && printf '%s\n' '{"steps":[{"status":"ok","summary":"replay"}]}' > "\$out"
  exit 0
fi
# The release gate: closed until the replay touches it (bounded, so a forgotten release cannot hang).
gate="$SANDBOX/release-gate"
i=0
while [ ! -e "\$gate" ] && [ "\$i" -lt 600 ]; do sleep 0.1; i=\$((i + 1)); done
[ -n "\$out" ] && printf '%s\n' '{"steps":[{"status":"ok","summary":"replay"}]}' > "\$out"
exit 0
STUB
chmod +x "$SB_STUB/ticket-run"

# ---- 6. the engine-route stub: a local engine, so dispatch-refill does not stop at no_local_engine ----------
cat > "$SB_STUB/resolve" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' '{"runner":"local","model":"qwen4-a3b"}'
STUB
chmod +x "$SB_STUB/resolve"

# The --target round clamps the cap to the local gateway's free slots (01MATKAC9X5G9PBB9PMWDXQ44C).
# A wide-open slots stub (the module's own AUTOPILOT_LOCAL_SLOTS_CMD seam) leaves every replay
# verdict exactly as before; an unreadable read would refuse every pinned admission.
printf '%s\n' '{"free":99,"draining":false}' > "$SB_STUB/gw-slots.json"
export AUTOPILOT_LOCAL_SLOTS_CMD="cat \"$SB_STUB/gw-slots.json\""

# The sweep reads the machine cap basis from the board's gateway.total_in_use and starts nothing
# when it cannot (01MATKAC9X5G9PBB9PMWDXQ44C); the sandbox has no gateway, so stub an idle one.
printf '%s\n' 'process.stdout.write(JSON.stringify({gateway:{ok:true,total_in_use:0},seats:[]}));' > "$SB_STUB/board.js"
export REFILL_SWEEP_BOARD_JS="$SB_STUB/board.js"

# ---- 7. the environment: sandbox HOME/state/tmp only, never the caller's ----------------------------------------
export HOME="$SB_HOME"
export AUTOPILOT_HOME="$SB_HOME"
export AUTOPILOT_STATE_DIR="$SB_STATE"
export TMPDIR="$SB_TMP"
export AUTOPILOT_FLEET_BIN="$SB_STUB/fleet"
export DISPATCH_REFILL_TICKET_RUN="$SB_STUB/ticket-run"
export DISPATCH_REFILL_RESOLVE_DISPATCH="$SB_STUB/resolve"
export AUTOPILOT_DISPATCH_RUNS_DIR="$SB_RUNS"
# The seat the NEXT dispatch is running for: the sweep and dispatch-refill do not export it, so
# every stub inherits it from the replay's own environment (the sweep calls dispatch-refill as a
# child, which inherits the env the replay set before each round).
SWEEP_SH="$REPO_ROOT/scripts/refill-sweep.sh"
DISPATCH_SH="$REPO_ROOT/scripts/dispatch-refill.sh"
cat > "$SB_STUB/dispatch-proxy" <<'STUB'
#!/usr/bin/env bash
err="$(mktemp "$TMPDIR/dispatch-stderr-XXXXXX")" || exit 1
args=()
while [ "$#" -gt 0 ]; do
  if [ "${REPLAY_NO_PICKED:-0}" = 1 ] && [ "$1" = --exclude ]; then shift 2; continue; fi
  args+=("$1"); shift
done
bash "$REPLAY_DISPATCH_SH" "${args[@]}" 2>"$err"
rc=$?
if [ "${REPLAY_NO_PICKED:-0}" = 1 ]; then
  for ((n=0; n<600; n++)); do
    pending=0
    for file in "$REPLAY_SANDBOX"/locks/*; do
      [ ! -e "$file" ] || pending=1
    done
    [ "$pending" -ne 0 ] || break
    sleep 0.1
  done
  [ "$n" -lt 600 ] || exit 1
  for file in "$REPLAY_SANDBOX"/stub-*.pids; do
    [ -e "$file" ] || continue
    while read -r pid; do
      for ((n=0; n<600; n++)); do
        state="$(awk '$1 == "State:" {print $2}' "/proc/$pid/status" 2>/dev/null)"
        [ -z "$state" ] || [ "$state" = Z ] || { sleep 0.1; continue; }
        break
      done
      [ "$n" -lt 600 ] || exit 1
    done < "$file"
  done
fi
cat "$err" >&2
cat "$err" >> "$REPLAY_SKIP_LOG"
rm -f "$err"
exit "$rc"
STUB
chmod +x "$SB_STUB/dispatch-proxy"
export REPLAY_DISPATCH_SH="$DISPATCH_SH" REPLAY_SKIP_LOG="$SANDBOX/skips.log"
export REPLAY_NO_PICKED="$NO_PICKED" REPLAY_SANDBOX="$SANDBOX"
export REFILL_SWEEP_REFILL_SH="$SB_STUB/dispatch-proxy"
: > "$REPLAY_SKIP_LOG"
: > "$SANDBOX/sweep.jsonl"
executed_rounds=0
: > "$SANDBOX/dispatch.log"

# Completed negative-control runs must not be picked again in later sweeps.
close_completed() {
  [ "$NO_PICKED" = 1 ] || return 0
  node -e '
    const fs = require("fs");
    const [log, queue] = process.argv.slice(1);
    const completed = new Set(fs.readFileSync(log, "utf8").split("\n").map(line => line.trim().split(/\s+/)).filter(parts => parts[2] === "ok").map(parts => parts[1]));
    const tasks = JSON.parse(fs.readFileSync(queue, "utf8"));
    for (const task of tasks) if (completed.has(task.task_id)) task.state = "closed";
    fs.writeFileSync(queue, JSON.stringify(tasks));
  ' "$SANDBOX/dispatch.log" "$SANDBOX/queues/queue-$1.json"
}

# ---- 8. three rounds, the 3-minute timer cadence -------------------------------------------------------------------
# Round r sees rounds < r's dispatches as running: their digest:<id> locks are still held by the
# stub fleet, and their seats count them through the sweep's own digest-lock census.
for round in $(seq 1 "$ROUNDS"); do
  for row in "${SEAT_ROWS[@]}"; do
    IFS=$'\t' read -r seat member ncand cand_ids <<< "$row"
    repo="$(awk -F '\t' -v m="$member" '$2 == m {print $3; exit}' "$SANDBOX/seat-map.tsv")"
    AUTOPILOT_REPLAY_SEAT="$seat" bash "$SWEEP_SH" --repo-root "$repo" --seat "$member" --json >> "$SANDBOX/sweep.jsonl"
    wait_stubs fail || exit 1
    close_completed "$member" || exit 1
  done
  executed_rounds=$((executed_rounds + 1))
done

# ---- 9. the consecutive-failure scenario: four more rounds on the fail ticket's owner seat ---------------------------
# The fail ticket's run fails identically every attempt; the version settles on the first
# confirmed failure, so the sweep's settled check must cap the attempts at 1 and skip the
# ticket with reason=settled in every later round. Only the fail ticket's failed wrapper has
# finished before the window (other runs stay in flight): the owner seat would re-attempt the
# fail ticket each round until the settled check marks it — the attempt count and the settled
# skips are what the verdict checks.
FAIL_OWNER_MEMBER=""
for row in "${SEAT_ROWS[@]}"; do
  IFS=$'\t' read -r seat member ncand cand_ids <<< "$row"
  case ",$cand_ids," in *",$FAIL_TASK,"*) FAIL_OWNER_MEMBER="$member"; break ;; esac
done
[ -n "$FAIL_OWNER_MEMBER" ] || { echo "refill-replay: no seat owns the fail ticket" >&2; exit 1; }
FAIL_OWNER_REPO="$(awk -F '\t' -v m="$FAIL_OWNER_MEMBER" '$2 == m {print $3; exit}' "$SANDBOX/seat-map.tsv")"
FAIL_OWNER_SEAT="$(awk -F '\t' -v m="$FAIL_OWNER_MEMBER" '$2 == m {print $1; exit}' "$SANDBOX/seat-map.tsv")"
for round in $(seq 1 "$FAIL_ROUNDS"); do
  AUTOPILOT_REPLAY_SEAT="$FAIL_OWNER_SEAT" bash "$SWEEP_SH" --repo-root "$FAIL_OWNER_REPO" --seat "$FAIL_OWNER_MEMBER" --json >> "$SANDBOX/sweep.jsonl"
  wait_stubs fail || exit 1
  close_completed "$FAIL_OWNER_MEMBER" || exit 1
done

# The negative control runs in this invocation's fresh sandbox. Its proxy removes only the
# picked exclusion and waits for each completed run before the next pick; no prior locks are wiped.
# Every in-flight replay run ends here: the release gate opens, the waiting stubs write their ok
# output and exit, the wrappers release their holds.
touch "$SANDBOX/release-gate"
wait_stubs all || exit 1

# ---- 11. the verdict -----------------------------------------------------------------------------------------
# Count all dispatches and use the actual dispatch-refill skip output.
node -e '
  const fs = require("fs");
  const [sandbox, failTask, rounds] = process.argv.slice(1);
  const lines = fs.readFileSync(sandbox + "/dispatch.log", "utf8").split("\n").filter(Boolean);
  const parse = (l) => { const p = l.trim().split(/\s+/); return { seat: p[0] || "", task: p[1] || "", outcome: p[2] || "ok" }; };
  const dispatches = lines.map(parse);
  // A duplicate is a SUCCESSFUL dispatch of a task beyond its first success: a run that FAILED
  // releases its digest lock, and a bounded retry is the designed behavior, not the flood. The
  // flood re-dispatched tickets that were already RUNNING (successful dispatches) — those are
  // what duplicate_dispatches counts.
  const okPerTask = new Map();
  for (const d of dispatches) if (d.outcome === "ok") okPerTask.set(d.task, (okPerTask.get(d.task) || 0) + 1);
  let maxOk = 0;
  for (const n of okPerTask.values()) if (n > maxOk) maxOk = n;
  const duplicates = dispatches.filter((d) => d.outcome === "ok").length - okPerTask.size;
  // max_dispatch_per_task counts every run attempt of a task (failures included).
  const perTask = new Map();
  for (const d of dispatches) perTask.set(d.task, (perTask.get(d.task) || 0) + 1);
  let maxDispatch = 0;
  for (const n of perTask.values()) if (n > maxDispatch) maxDispatch = n;
  const failAttempts = dispatches.filter((d) => d.task === failTask).length;
  // The settled skips come from the sweep reasons list (sweep.jsonl), not from the
  // dispatch stderr: the sweep settled check runs before dispatch-refill is called for
  // the candidate, so `reason=settled` never reaches skips.log. Count the sweep rows that
  // report the fail ticket as settled; every round after the first failure must show one.
  let settledRounds = 0;
  try {
    for (const line of fs.readFileSync(sandbox + "/sweep.jsonl", "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line);
        if (Array.isArray(row.reasons) && row.reasons.some((r) => r.id === failTask && r.reason === "settled")) settledRounds++;
      } catch {}
    }
  } catch {}
  const stoppedAfter = settledRounds > 0 ? failAttempts : 0;
  // The fail window runs FAIL_ROUNDS rounds on the owner seat after the normal rounds: the
  // first failure settles the version, so the three later rounds must each skip it settled
  // (the first normal round also re-picks it while its failure is not yet recorded).
  const verdictPass = duplicates === 0 && okPerTask.size > 0 && failAttempts === 1 && settledRounds >= 3;
  const out = {
    seats: fs.readFileSync(sandbox + "/seat-map.tsv", "utf8").split("\n").filter(Boolean).length,
    rounds: Number(rounds),
    dispatch_total: dispatches.length,
    max_dispatch_per_task: maxDispatch,
    duplicate_dispatches: duplicates,
    fail_scenario: { attempts: failAttempts, stopped_after: stoppedAfter, settled_rounds: settledRounds },
    verdict: verdictPass ? "PASS" : "FAIL",
  };
  process.stdout.write(JSON.stringify(out) + "\n");
' "$SANDBOX" "$FAIL_TASK" "$executed_rounds"