#!/usr/bin/env bash
# refill-claim.sh — atomic cross-process claim on (ticket, version).
#
# One active executor per pair. The record stores seat, run, executor pid, fencing
# token and a lease timestamp. Lease expiry never frees a slot: a live executor keeps
# the claim, and an executor whose liveness cannot be confirmed is kept and listed as
# an exception. A confirmed-dead executor is archived under
# archive/<ticket>/<version>/<token>/ and is never overwritten.
# Restart reclaim (lane-pipe-cutover u3) checks persisted child identity/epoch
# before treating a pid as dead; alive or unknown is never seized. A ticket that
# still occupies a slot (committed tip, unsettled/blocked completion, live child)
# is kept even when the executor pid is gone.
#
# Usage:
#   refill-claim.sh version --ticket ID [--revision REV]
#   refill-claim.sh acquire --ticket ID --version VER --seat SEAT --run RUN --executor PID [--ttl SEC]
#   refill-claim.sh bind --ticket ID --version VER --token TOKEN --executor PID
#   refill-claim.sh hold --ticket ID --version VER --token TOKEN
#   refill-claim.sh release --ticket ID --version VER --token TOKEN --outcome complete|failed|not_started
#   refill-claim.sh guard --ticket ID --version VER --token TOKEN
#   refill-claim.sh count --seat SEAT
#   refill-claim.sh settled --ticket ID --version VER
#   refill-claim.sh reconcile
#   refill-claim.sh completion-enqueue --ticket ID --version VER --token TOKEN --sha SHA [--attempt A] [--branch B] [--base-sha S] [--repo R]
#   refill-claim.sh completion-guard --ticket ID --version VER --token TOKEN
#   refill-claim.sh completion-gc --task ID [--max-age-days N]
#
# Exit: 0 ok; 2 usage; 4 store unreadable; 10 held by a live executor;
#       11 liveness unknown (kept); 12 archive would overwrite; 13 token mismatch.
#
# Fencing (plan 2026-12-19-refill-own-completion.md unit 2): every claim carries a
# CAS fencing_generation, bumped on every acquire of the key. bind/hold/release/
# guard re-check the token before writing or answering; `guard` and
# `completion-guard` answer whether a token may still produce side effects
# (exit 0 yes + prints the generation / 13 no) without writing. completion-enqueue
# is the claim-script entry that hands a token to the durable completion queue
# (lib/completion-queue.js) — it re-checks the claim under the store lock first.
# completion-gc reaps old terminal rows of one task's queue so it never grows
# unbounded (blocked rows are kept for the operator).
#
# TEST SEAM: REFILL_CLAIM_PROC_ROOT/<pid> contains alive|dead|unknown.
# Store: REFILL_CLAIM_STORE, else $AUTOPILOT_STATE_DIR/refill-claims,
# else ${AUTOPILOT_HOME:-$HOME/.autopilot}/state/refill-claims.

set -uo pipefail

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"

usage() {
  echo "refill-claim: usage: version|acquire|bind|hold|release|guard|count|settled|reconcile|completion-enqueue|completion-guard|completion-gc (see header)" >&2
  exit 2
}

if [ "${1:-}" = "" ]; then usage; fi
CMD="$1"
shift

TICKET="" VERSION="" SEAT="" RUN="" EXECUTOR="" TOKEN="" TTL="600" OUTCOME="" REVISION="" MAX_AGE_DAYS="" ATTEMPT="" ATTEMPT_STATE="" DETAIL="" SHA="" BRANCH="" BASE_SHA="" REPO=""
while [ $# -gt 0 ]; do
  case "$1" in
    --ticket|--task) [ $# -ge 2 ] || usage; TICKET="$2"; shift 2 ;;
    --version) [ $# -ge 2 ] || usage; VERSION="$2"; shift 2 ;;
    --seat) [ $# -ge 2 ] || usage; SEAT="$2"; shift 2 ;;
    --run) [ $# -ge 2 ] || usage; RUN="$2"; shift 2 ;;
    --executor) [ $# -ge 2 ] || usage; EXECUTOR="$2"; shift 2 ;;
    --token) [ $# -ge 2 ] || usage; TOKEN="$2"; shift 2 ;;
    --ttl) [ $# -ge 2 ] || usage; TTL="$2"; shift 2 ;;
    --outcome) [ $# -ge 2 ] || usage; OUTCOME="$2"; shift 2 ;;
    --revision) [ $# -ge 2 ] || usage; REVISION="$2"; shift 2 ;;
    --max-age-days) [ $# -ge 2 ] || usage; MAX_AGE_DAYS="$2"; shift 2 ;;
    --attempt) [ $# -ge 2 ] || usage; ATTEMPT="$2"; shift 2 ;;
    --state) [ $# -ge 2 ] || usage; ATTEMPT_STATE="$2"; shift 2 ;;
    --detail) [ $# -ge 2 ] || usage; DETAIL="$2"; shift 2 ;;
    --sha) [ $# -ge 2 ] || usage; SHA="$2"; shift 2 ;;
    --branch) [ $# -ge 2 ] || usage; BRANCH="$2"; shift 2 ;;
    --base-sha) [ $# -ge 2 ] || usage; BASE_SHA="$2"; shift 2 ;;
    --repo) [ $# -ge 2 ] || usage; REPO="$2"; shift 2 ;;
    *) echo "refill-claim: unknown argument: $1" >&2; usage ;;
  esac
done

state_root="${AUTOPILOT_STATE_DIR:-${AUTOPILOT_HOME:-$HOME/.autopilot}/state}"
STORE="${REFILL_CLAIM_STORE:-$state_root/refill-claims}"

# A revision is the version when the caller has one; otherwise the version is a
# stable digest of the ticket id alone so every start entry names the same key.
# The derivation lives in lib/ticket-claim-key.js (shared with ticket-run.sh's claim
# gate and its writeback re-check — one key, one code path, no drift).
if [ "$CMD" = "version" ]; then
  [ -n "$TICKET" ] || usage
  node -e '
    const { digestOf } = require(process.argv[1]);
    const rev = process.argv[2] || "";
    const ticket = process.argv[3] || "";
    if (rev !== "") {
      if (!/^[A-Za-z0-9._-]{1,128}$/.test(rev) || rev === "." || rev === "..") process.exit(2);
      process.stdout.write(rev);
    } else {
      process.stdout.write(digestOf(ticket));
    }
  ' "$SELF_DIR/lib/ticket-claim-key.js" "$REVISION" "$TICKET"
  exit $?
fi

case "$TTL" in
  ''|*[!0-9]*) echo "refill-claim: ttl must be a non-negative integer" >&2; exit 2 ;;
esac

# Store must already be a directory we can read and write. Never mkdir over a
# file, and never treat an unreadable path as an empty store (that would start
# a second executor).
store_ready() {
  [ -d "$STORE" ] && [ -r "$STORE" ] && [ -w "$STORE" ] && [ -x "$STORE" ]
}

if ! store_ready; then
  mkdir -p "$STORE" 2>/dev/null || true
fi
if ! store_ready; then
  echo "refill-claim: claim store unreadable: $STORE" >&2
  exit 4
fi
mkdir -p "$STORE/active" "$STORE/archive" 2>/dev/null || {
  echo "refill-claim: claim store unreadable: $STORE" >&2
  exit 4
}

# Ticket and version are path components. Refuse anything that could escape the store.
safe_part() {
  local v="$1"
  [ -n "$v" ] && [[ "$v" =~ ^[A-Za-z0-9._-]{1,128}$ ]] && [ "$v" != "." ] && [ "$v" != ".." ]
}

executor_state() { # alive | dead | unknown
  local pid="$1"
  if [ -n "${REFILL_CLAIM_PROC_ROOT:-}" ]; then
    local f="${REFILL_CLAIM_PROC_ROOT}/$pid"
    [ -f "$f" ] || { printf 'unknown'; return 0; }
    local s
    s="$(head -n 1 "$f" 2>/dev/null || true)"
    case "$s" in
      alive|dead|unknown) printf '%s' "$s" ;;
      *) printf 'unknown' ;;
    esac
    return 0
  fi
  case "$pid" in
    ''|*[!0-9]*) printf 'unknown'; return 0 ;;
  esac
  if kill -0 "$pid" 2>/dev/null; then
    printf 'alive'
    return 0
  fi
  # EPERM and ESRCH both make kill -0 fail. A remaining /proc entry is not a
  # confirmed exit, so the claim stays.
  if [ -d "/proc/$pid" ]; then printf 'unknown'; else printf 'dead'; fi
}

# claim_holder_state <claim.json> — alive|dead|unknown using persisted child identity/epoch
# when the claim recorded one. A missing or mismatched identity is unknown (never seized).
claim_holder_state() {
  local claim="$1" pid child epoch rec_child rec_epoch rec_pid
  pid="$(node -e 'try{const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(j.executor==null?"":String(j.executor))}catch{}' -- "$claim" 2>/dev/null || true)"
  child="$(node -e 'try{const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(typeof j.child==="string"?j.child:"")}catch{}' -- "$claim" 2>/dev/null || true)"
  epoch="$(node -e 'try{const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(j.child_epoch==null?"":String(j.child_epoch))}catch{}' -- "$claim" 2>/dev/null || true)"
  if [ -n "$child" ]; then
    rec_child=""
    rec_epoch=""
    rec_pid=""
    local state_dir runs f
    state_dir="${AUTOPILOT_STATE_DIR:-${AUTOPILOT_HOME:-$HOME/.autopilot}/state}"
    runs="${AUTOPILOT_DISPATCH_RUNS_DIR:-$state_dir/runs}"
    for f in "$runs"/*.child.json "$state_dir/runs"/*.child.json "$runs"/*/child.json; do
      [ -f "$f" ] || continue
      rec_child="$(node -e 'try{const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(typeof j.child==="string"?j.child:"")}catch{}' -- "$f" 2>/dev/null || true)"
      [ "$rec_child" = "$child" ] || continue
      rec_epoch="$(node -e 'try{const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(j.epoch!=null?String(j.epoch):(j.started_epoch!=null?String(j.started_epoch):(j.at||"")))}catch{}' -- "$f" 2>/dev/null || true)"
      rec_pid="$(node -e 'try{const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(j.dispatch_pid!=null?String(j.dispatch_pid):(j.pid!=null?String(j.pid):""))}catch{}' -- "$f" 2>/dev/null || true)"
      if [ -z "$rec_pid" ]; then
        rec_pid="$(node -e '
          const fs = require("fs"), path = require("path");
          const childFile = process.argv[1];
          const cands = [];
          if (childFile.endsWith(".child.json")) {
            const stem = childFile.slice(0, -".child.json".length);
            cands.push(stem + ".log", stem + ".qwen4.log", stem + ".q4l.log");
          } else if (path.basename(childFile) === "child.json") {
            const dir = path.dirname(childFile);
            cands.push(path.join(dir, "qwen4.log"), path.join(dir, "q4l.log"));
            try { for (const n of fs.readdirSync(dir)) if (n.endsWith(".log")) cands.push(path.join(dir, n)); } catch {}
          }
          for (const file of cands) {
            try {
              const j = JSON.parse(fs.readFileSync(file, "utf8"));
              if (j && j.dispatch_pid != null) { process.stdout.write(String(j.dispatch_pid)); process.exit(0); }
            } catch {}
          }
        ' -- "$f" 2>/dev/null || true)"
      fi
      break
    done
    if [ -z "$rec_child" ]; then printf 'unknown'; return 0; fi
    if [ -n "$epoch" ] && [ -n "$rec_epoch" ] && [ "$epoch" != "$rec_epoch" ]; then printf 'unknown'; return 0; fi
    if [ -n "$rec_pid" ]; then pid="$rec_pid"; fi
  fi
  executor_state "$pid"
}

ticket_live_child() { # <ticket> — rc 0 when persisted child identity is alive or unknown
  local ticket="$1" state_dir store repo
  state_dir="${AUTOPILOT_STATE_DIR:-${AUTOPILOT_HOME:-$HOME/.autopilot}/state}"
  store="${REFILL_CLAIM_STORE:-$state_dir/refill-claims}"
  repo="${REFILL_RECONCILE_REPO:-}"
  node -e '
    const skip = require(process.argv[1]);
    const ev = skip.collectTicketEvidence(process.argv[2], {
      stateDir: process.argv[3],
      claimStore: process.argv[4],
      repoRoot: process.argv[5],
      runsDir: process.env.AUTOPILOT_DISPATCH_RUNS_DIR || "",
      procRoot: process.env.REFILL_CLAIM_PROC_ROOT || "",
      reconciled: true,
    });
    process.exit(ev.liveChild ? 0 : 1);
  ' "$SELF_DIR/lib/dispatch-skip.js" "$ticket" "$state_dir" "$store" "$repo" 2>/dev/null
}

ticket_occupies_or_live() { # <ticket> — rc 0 when the ticket must keep its slot / not be seized
  local ticket="$1" state_dir store repo
  state_dir="${AUTOPILOT_STATE_DIR:-${AUTOPILOT_HOME:-$HOME/.autopilot}/state}"
  store="${REFILL_CLAIM_STORE:-$state_dir/refill-claims}"
  repo="${REFILL_RECONCILE_REPO:-}"
  node -e '
    const skip = require(process.argv[1]);
    const ev = skip.collectTicketEvidence(process.argv[2], {
      stateDir: process.argv[3],
      claimStore: process.argv[4],
      repoRoot: process.argv[5],
      runsDir: process.env.AUTOPILOT_DISPATCH_RUNS_DIR || "",
      procRoot: process.env.REFILL_CLAIM_PROC_ROOT || "",
      reconciled: true,
    });
    process.exit(skip.occupiesSlot(ev) || ev.liveChild ? 0 : 1);
  ' "$SELF_DIR/lib/dispatch-skip.js" "$ticket" "$state_dir" "$store" "$repo" 2>/dev/null
}

persist_child_on_claim() { # <claim.json> <ticket>
  local claim="$1" ticket="$2" state_dir runs f child epoch
  state_dir="${AUTOPILOT_STATE_DIR:-${AUTOPILOT_HOME:-$HOME/.autopilot}/state}"
  runs="${AUTOPILOT_DISPATCH_RUNS_DIR:-$state_dir/runs}"
  for f in "$runs/$ticket".*.child.json "$state_dir/runs/$ticket".*.child.json "$runs"/*/child.json; do
    [ -f "$f" ] || continue
    child="$(node -e 'try{const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); if(j.task && j.task!==process.argv[2] && !(process.argv[1]||"").includes(process.argv[2])) process.exit(0); process.stdout.write(typeof j.child==="string"?j.child:"")}catch{}' -- "$f" "$ticket" 2>/dev/null || true)"
    [ -n "$child" ] || continue
    epoch="$(node -e 'try{const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(j.epoch!=null?String(j.epoch):(j.started_epoch!=null?String(j.started_epoch):(j.at||"")))}catch{}' -- "$f" 2>/dev/null || true)"
    node -e '
      const fs = require("fs");
      const p = process.argv[1];
      const j = JSON.parse(fs.readFileSync(p, "utf8"));
      j.child = process.argv[2];
      if (process.argv[3]) j.child_epoch = process.argv[3];
      fs.writeFileSync(p, JSON.stringify(j) + "\n");
    ' -- "$claim" "$child" "$epoch" 2>/dev/null || true
    return 0
  done
}

note_exception() {
  local why="$1" ticket="$2" version="$3"
  node -e '
    const fs = require("fs");
    const row = { at: Date.now(), ticket: process.argv[1], version: process.argv[2], why: process.argv[3] };
    fs.appendFileSync(process.argv[4], JSON.stringify(row) + "\n");
  ' -- "$ticket" "$version" "$why" "$STORE/exceptions.jsonl" 2>/dev/null || true
  echo "refill-claim: exception $why ticket=$ticket version=$version" >&2
}

archive_active() {
  # Move active/<ticket>/<version> to archive/<ticket>/<version>/<token>/.
  # Refuse when that token directory already exists.
  local ticket="$1" version="$2"
  local src="$STORE/active/$ticket/$version"
  [ -d "$src" ] || return 0
  local tok
  tok="$(node -e 'try{const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(j.fencing||""))}catch{process.exit(1)}' -- "$src/claim.json")" || return 12
  safe_part "$tok" || return 12
  local dest="$STORE/archive/$ticket/$version/$tok"
  if [ -e "$dest" ]; then
    echo "refill-claim: archive exists, refusing overwrite: $dest" >&2
    return 12
  fi
  mkdir -p "$STORE/archive/$ticket/$version" || return 4
  mv "$src" "$dest" || return 4
  return 0
}

with_lock() {
  exec 8>>"$STORE/.lock" || return 4
  flock 8 || return 4
}

case "$CMD" in
  completion-enqueue|completion-guard)
    # These two name (ticket, version) directly; ACTIVE is assigned after the case
    # below, so resolve it here — with the same component validation the rest gets.
    safe_part "$TICKET" || exit 2
    safe_part "$VERSION" || exit 2
    ACTIVE="$STORE/active/$TICKET/$VERSION"
    ;;
  settled|completion-gc|count|reconcile|version)
    ;;
  *)
    safe_part "$TICKET" || { echo "refill-claim: ticket is not a safe id" >&2; exit 2; }
    safe_part "$VERSION" || { echo "refill-claim: version is not a safe component" >&2; exit 2; }
    ACTIVE="$STORE/active/$TICKET/$VERSION"
    ;;
esac

case "$CMD" in
  settled)
    [ -n "$TICKET" ] && [ -n "$VERSION" ] || usage
    safe_part "$TICKET" || exit 2
    safe_part "$VERSION" || exit 2
    with_lock || exit 4
    node -e '
      const fs = require("fs");
      const path = require("path");
      const dir = path.join(process.argv[1], "archive", process.argv[2], process.argv[3]);
      let names = [];
      try { names = fs.readdirSync(dir); } catch { process.exit(1); }
      for (const name of names) {
        try {
          const j = JSON.parse(fs.readFileSync(path.join(dir, name, "claim.json"), "utf8"));
          if (j.outcome === "complete" || j.outcome === "failed") process.exit(0);
        } catch {}
      }
      process.exit(1);
    ' -- "$STORE" "$TICKET" "$VERSION"
    exit $?
    ;;
  completion-gc)
    # Reap terminal rows of one task's durable completion queue (plan unit 2:
    # the queue must not grow unbounded). A row is terminal when its stage is a
    # completed or dead end (handed_in / failed / blocked-forever are NOT reaped:
    # blocked rows stay for the operator). Rows past --max-age-days (default 7)
    # whose updated_at is older than the age are removed together with their
    # journal. Read of the queue is via lib/completion-queue.js list; removal is
    # unlink of the row + journal files only — never another task's files.
    [ -n "$TICKET" ] || usage
    safe_part "$TICKET" || exit 2
    # The default (7) applies BEFORE the integer check: omitting --max-age-days is the
    # documented default reap, not a usage error. Only a NON-empty value must be a
    # non-negative integer.
    AGE_DAYS="${MAX_AGE_DAYS:-7}"
    case "$AGE_DAYS" in
      ''|*[!0-9]*) echo "refill-claim: max-age-days must be a non-negative integer" >&2; exit 2 ;;
    esac
    CQ_JS="$SELF_DIR/lib/completion-queue.js"
    [ -r "$CQ_JS" ] || { echo "refill-claim: completion queue lib missing: $CQ_JS" >&2; exit 4; }
    rows_json="$(node "$CQ_JS" list --store "$STORE" --task "$TICKET" 2>/dev/null)" || {
      echo "refill-claim: completion queue unreadable for task=$TICKET" >&2
      exit 4
    }
    node -e '
      const fs = require("fs"), path = require("path");
      const [store, task, ageDays, listJson] = process.argv.slice(1);
      const TERMINAL = new Set(["handed_in"]);
      const cutoff = Date.now() - ageDays * 86400000;
      let rows = [];
      try { rows = (JSON.parse(listJson).rows) || []; } catch { rows = []; }
      let reaped = 0;
      for (const r of rows) {
        if (!TERMINAL.has(r.stage)) continue;
        const updated = Number(r.updated_at || r.created_at || 0);
        if (!(updated > 0) || updated > cutoff) continue;
        const dir = path.join(store, "completion", task);
        for (const f of [`${r.commit_sha}.json`, `${r.commit_sha}.journal.jsonl`]) {
          try { fs.unlinkSync(path.join(dir, f)); reaped += 1; } catch {}
        }
      }
      process.stdout.write(String(reaped));
    ' -- "$STORE" "$TICKET" "$AGE_DAYS" "$rows_json" || exit 4
    echo
    exit 0
    ;;
  completion-enqueue)
    # Fenced enqueue of one (task, sha) row: the claim script is the only entry
    # that may hand a token to the queue, and it re-checks the claim under the
    # store lock first. --attempt/--branch/--base/--repo ride through to the row.
    [ -n "$TICKET" ] && [ -n "$VERSION" ] && [ -n "$TOKEN" ] && [ -n "$SHA" ] || usage
    safe_part "$TICKET" || exit 2
    safe_part "$VERSION" || exit 2
    CQ_JS="$SELF_DIR/lib/completion-queue.js"
    [ -r "$CQ_JS" ] || { echo "refill-claim: completion queue lib missing: $CQ_JS" >&2; exit 4; }
    with_lock || exit 4
    if [ ! -r "$ACTIVE/claim.json" ]; then
      echo "refill-claim: no active claim ticket=$TICKET version=$VERSION" >&2
      exit 11
    fi
    have_tok="$(node -e 'try{const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(j.fencing||""))}catch{process.exit(1)}' -- "$ACTIVE/claim.json")" || {
      note_exception "claim_unreadable" "$TICKET" "$VERSION"
      exit 11
    }
    if [ "$have_tok" != "$TOKEN" ]; then
      echo "refill-claim: fencing token mismatch ticket=$TICKET version=$VERSION" >&2
      exit 13
    fi
    node "$CQ_JS" enqueue --store "$STORE" --task "$TICKET" --version "$VERSION" --token "$TOKEN" \
      --sha "$SHA" ${ATTEMPT:+--attempt "$ATTEMPT"} ${BRANCH:+--branch "$BRANCH"} ${BASE_SHA:+--base "$BASE_SHA"} ${REPO:+--repo "$REPO"}
    exit $?
    ;;
  completion-guard)
    # Read-only fence check: exit 0 when the token may still produce side effects
    # (prints the generation), 13 when it may not. Never writes.
    [ -n "$TICKET" ] && [ -n "$VERSION" ] && [ -n "$TOKEN" ] || usage
    safe_part "$TICKET" || exit 2
    safe_part "$VERSION" || exit 2
    with_lock || exit 4
    if [ ! -r "$ACTIVE/claim.json" ]; then
      echo "refill-claim: no active claim ticket=$TICKET version=$VERSION" >&2
      exit 11
    fi
    have_tok="$(node -e 'try{const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(j.fencing||""))}catch{process.exit(1)}' -- "$ACTIVE/claim.json")" || {
      note_exception "claim_unreadable" "$TICKET" "$VERSION"
      exit 11
    }
    if [ "$have_tok" != "$TOKEN" ]; then
      echo "refill-claim: fencing token mismatch ticket=$TICKET version=$VERSION" >&2
      exit 13
    fi
    node -e 'try{const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(j.fencing_generation==null?0:j.fencing_generation))}catch{process.stdout.write("0")}' -- "$ACTIVE/claim.json"
    echo
    exit 0
    ;;
  count)
    [ -n "$SEAT" ] || usage
    with_lock || exit 4
    node -e '
      const fs = require("fs");
      const path = require("path");
      const seat = process.argv[1];
      const root = process.argv[2];
      let n = 0;
      function walk(dir) {
        let names = [];
        try { names = fs.readdirSync(dir); } catch { return; }
        for (const name of names) {
          const p = path.join(dir, name);
          let st; try { st = fs.statSync(p); } catch { continue; }
          if (st.isDirectory()) {
            const claim = path.join(p, "claim.json");
            if (fs.existsSync(claim)) {
              try {
                const j = JSON.parse(fs.readFileSync(claim, "utf8"));
                if (j.seat === seat) n += 1;
              } catch { n += 1; }
            } else walk(p);
          }
        }
      }
      walk(path.join(root, "active"));
      process.stdout.write(String(n));
    ' -- "$SEAT" "$STORE"
    exit $?
    ;;
  reconcile)
    with_lock || exit 4
    node - "$STORE" "$SELF_DIR" <<'NODE'
const fs = require("fs");
const path = require("path");
const store = process.argv[2];
const selfDir = process.argv[3];
const { spawnSync } = require("child_process");
function stateOf(pid) {
  const root = process.env.REFILL_CLAIM_PROC_ROOT;
  if (root) {
    const f = path.join(root, String(pid));
    try {
      const s = fs.readFileSync(f, "utf8").split("\n")[0].trim();
      if (s === "alive" || s === "dead" || s === "unknown") return s;
    } catch { return "unknown"; }
    return "unknown";
  }
  if (!/^[0-9]+$/.test(String(pid || ""))) return "unknown";
  const kill = spawnSync("kill", ["-0", String(pid)]);
  if (kill.status === 0) return "alive";
  try { if (fs.statSync("/proc/" + pid).isDirectory()) return "unknown"; } catch {}
  return "dead";
}
function walk(dir, acc) {
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return; }
  for (const name of names) {
    const p = path.join(dir, name);
    const claim = path.join(p, "claim.json");
    if (fs.existsSync(claim)) acc.push(p);
    else {
      try { if (fs.statSync(p).isDirectory()) walk(p, acc); } catch {}
    }
  }
}
const found = [];
walk(path.join(store, "active"), found);
const dead = [];
const lines = [];
for (const dir of found) {
  let j;
  try { j = JSON.parse(fs.readFileSync(path.join(dir, "claim.json"), "utf8")); }
  catch {
    const rel = path.relative(path.join(store, "active"), dir).split(path.sep);
    const row = { at: Date.now(), ticket: rel[0] || "", version: rel[1] || "", why: "claim_unreadable" };
    fs.appendFileSync(path.join(store, "exceptions.jsonl"), JSON.stringify(row) + "\n");
    lines.push(JSON.stringify(row));
    continue;
  }
  let st = stateOf(j.executor);
  if (j.child) {
    // Identity/epoch is the restart authority: unknown or alive is never seized.
    const runs = process.env.AUTOPILOT_DISPATCH_RUNS_DIR
      || path.join(process.env.AUTOPILOT_STATE_DIR || path.join(process.env.AUTOPILOT_HOME || path.join(process.env.HOME || "", ".autopilot"), "state"), "runs");
    let matched = null;
    const consider = (file) => {
      try {
        const rec = JSON.parse(fs.readFileSync(file, "utf8"));
        if (rec && rec.child === j.child) matched = rec;
      } catch {}
    };
    try {
      for (const name of fs.readdirSync(runs)) {
        const p = path.join(runs, name);
        if (name.endsWith(".child.json")) consider(p);
        else {
          try { if (fs.statSync(p).isDirectory()) consider(path.join(p, "child.json")); } catch {}
        }
      }
    } catch {}
    if (!matched) st = "unknown";
    else if (j.child_epoch && (matched.epoch || matched.started_epoch || matched.at) && String(j.child_epoch) !== String(matched.epoch || matched.started_epoch || matched.at)) st = "unknown";
    else if (matched.dispatch_pid || matched.pid) st = stateOf(matched.dispatch_pid || matched.pid);
    else {
      const runs = process.env.AUTOPILOT_DISPATCH_RUNS_DIR
        || path.join(process.env.AUTOPILOT_STATE_DIR || path.join(process.env.AUTOPILOT_HOME || path.join(process.env.HOME || "", ".autopilot"), "state"), "runs");
      let logPid = "";
      const considerLog = (file) => {
        if (logPid) return;
        try {
          const rec = JSON.parse(fs.readFileSync(file, "utf8"));
          if (rec && rec.task && rec.task !== j.ticket) return;
          if (rec && rec.dispatch_pid != null) logPid = String(rec.dispatch_pid);
        } catch {}
      };
      try {
        for (const name of fs.readdirSync(runs)) {
          if (name.endsWith(".qwen4.log") || name.endsWith(".q4l.log") || name.endsWith(".log")) considerLog(path.join(runs, name));
          else {
            try {
              if (fs.statSync(path.join(runs, name)).isDirectory()) {
                considerLog(path.join(runs, name, "qwen4.log"));
                considerLog(path.join(runs, name, "q4l.log"));
              }
            } catch {}
          }
        }
      } catch {}
      if (logPid) st = stateOf(logPid);
    }
  }
  if (st === "dead") {
    // Occupying tickets (tip / blocked / live child) keep the slot: do not archive.
    try {
      const skip = require(path.join(selfDir, "lib", "dispatch-skip.js"));
      const stateDir = process.env.AUTOPILOT_STATE_DIR
        || path.join(process.env.AUTOPILOT_HOME || path.join(process.env.HOME || "", ".autopilot"), "state");
      const ev = skip.collectTicketEvidence(j.ticket, {
        stateDir, claimStore: store, repoRoot: process.env.REFILL_RECONCILE_REPO || "",
        runsDir: process.env.AUTOPILOT_DISPATCH_RUNS_DIR || "",
        procRoot: process.env.REFILL_CLAIM_PROC_ROOT || "",
        reconciled: true,
      });
      if (skip.occupiesSlot(ev) || ev.liveChild) st = "alive";
    } catch { /* skip module missing: fall through to pid verdict */ }
  }
  if (st === "dead") dead.push(dir);
  else if (st === "unknown") {
    const row = { at: Date.now(), ticket: j.ticket, version: j.version, why: "executor_unknown", fencing: j.fencing };
    fs.appendFileSync(path.join(store, "exceptions.jsonl"), JSON.stringify(row) + "\n");
    lines.push(JSON.stringify(row));
  }
}
fs.writeFileSync(path.join(store, ".reconcile-dead"), dead.join("\n") + (dead.length ? "\n" : ""));
process.stdout.write(lines.join("\n") + (lines.length ? "\n" : ""));
NODE
    if [ -f "$STORE/.reconcile-dead" ]; then
      while IFS= read -r dir; do
        [ -n "$dir" ] || continue
        # A confirmed exit with no recorded outcome is a confirmed failure.
        # Expiry alone never reaches this branch (the executor was still alive).
        node -e '
          const fs = require("fs");
          const p = process.argv[1];
          const j = JSON.parse(fs.readFileSync(p, "utf8"));
          if (j.outcome !== "complete" && j.outcome !== "failed" && j.outcome !== "not_started") j.outcome = "failed";
          fs.writeFileSync(p, JSON.stringify(j) + "\n");
        ' -- "$dir/claim.json" 2>/dev/null || true
        rel="${dir#"$STORE/active/"}"
        tkt="${rel%%/*}"
        ver="${rel#*/}"
        archive_active "$tkt" "$ver" || exit $?
      done < "$STORE/.reconcile-dead"
      rm -f "$STORE/.reconcile-dead"
    fi
    exit 0
    ;;
esac

safe_part "$TICKET" || { echo "refill-claim: ticket is not a safe id" >&2; exit 2; }
safe_part "$VERSION" || { echo "refill-claim: version is not a safe component" >&2; exit 2; }

ACTIVE="$STORE/active/$TICKET/$VERSION"

read_claim() {
  node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); process.stdout.write([j.fencing||"", j.executor==null?"":String(j.executor), j.seat||"", j.run||"", String(j.lease_until||0)].join("\n"))' -- "$ACTIVE/claim.json"
}

case "$CMD" in
  acquire)
    [ -n "$SEAT" ] && [ -n "$RUN" ] && [ -n "$EXECUTOR" ] || usage
    with_lock || exit 4
    if [ -d "$ACTIVE" ]; then
      if [ ! -r "$ACTIVE/claim.json" ]; then
        note_exception "claim_unreadable" "$TICKET" "$VERSION"
        exit 11
      fi
      meta="$(read_claim 2>/dev/null)" || { note_exception "claim_unreadable" "$TICKET" "$VERSION"; exit 11; }
      old_tok="$(printf '%s\n' "$meta" | sed -n '1p')"
      old_pid="$(printf '%s\n' "$meta" | sed -n '2p')"
      st="$(claim_holder_state "$ACTIVE/claim.json")"
      # A live persisted child is never seized, even when the recorded executor pid is gone.
      if ticket_live_child "$TICKET"; then
        echo "refill-claim: held by live child ticket=$TICKET version=$VERSION" >&2
        exit 10
      fi
      case "$st" in
        alive)
          echo "refill-claim: held by live executor pid=$old_pid ticket=$TICKET version=$VERSION" >&2
          exit 10
          ;;
        unknown)
          note_exception "executor_unknown" "$TICKET" "$VERSION"
          exit 11
          ;;
        dead)
          archive_active "$TICKET" "$VERSION" || exit $?
          ;;
      esac
    fi
    mkdir -p "$STORE/active/$TICKET" 2>/dev/null || exit 4
    if ! mkdir "$ACTIVE" 2>/dev/null; then
      # Lost the mkdir race after the lock (or a leftover). Fail closed.
      note_exception "claim_unreadable" "$TICKET" "$VERSION"
      exit 11
    fi
    token="$(node -e 'process.stdout.write(require("crypto").randomBytes(16).toString("hex"))')" || exit 4
    now_ms="$(date +%s%3N)"
    lease_until=$((now_ms + TTL * 1000))
    # CAS fencing generation: the highest fencing_generation ever used for this
    # (ticket, version) key (archive/<ticket>/<version>/*/claim.json) plus one. A
    # re-acquire after a dead executor therefore invalidates every older token for
    # good — the completion queue (lib/completion-queue.js) refuses mutations whose
    # token no longer matches the CURRENT claim.
    gen_base="$(node -e '
      const fs = require("fs"), path = require("path");
      const [store, ticket, version] = process.argv.slice(1);
      const dir = path.join(store, "archive", ticket, version);
      let max = 0;
      let names = [];
      try { names = fs.readdirSync(dir); } catch { names = []; }
      for (const n of names) {
        try {
          const j = JSON.parse(fs.readFileSync(path.join(dir, n, "claim.json"), "utf8"));
          const g = Number(j.fencing_generation);
          if (Number.isFinite(g) && g > max) max = g;
        } catch {}
      }
      process.stdout.write(String(max));
    ' -- "$STORE" "$TICKET" "$VERSION")" || gen_base=0
    case "$gen_base" in ''|*[!0-9]*) gen_base=0 ;; esac
    fencing_generation=$((gen_base + 1))
    node -e '
      const fs = require("fs");
      const [ticket, version, seat, run, executor, fencing, generation, acquired, lease] = process.argv.slice(1);
      const body = {
        ticket, version, seat, run,
        executor: /^[0-9]+$/.test(executor) ? Number(executor) : null,
        fencing, fencing_generation: Number(generation), acquired_at: Number(acquired), lease_until: Number(lease), outcome: null
      };
      fs.writeFileSync(process.argv[10], JSON.stringify(body) + "\n");
    ' -- "$TICKET" "$VERSION" "$SEAT" "$RUN" "$EXECUTOR" "$token" "$fencing_generation" "$now_ms" "$lease_until" "$ACTIVE/claim.json" || {
      rm -rf "$ACTIVE"
      exit 4
    }
    persist_child_on_claim "$ACTIVE/claim.json" "$TICKET"
    printf '%s\n' "$token"
    exit 0
    ;;
  bind|hold|release|guard)
    [ -n "$TOKEN" ] || usage
    with_lock || exit 4
    if [ ! -r "$ACTIVE/claim.json" ]; then
      echo "refill-claim: no active claim ticket=$TICKET version=$VERSION" >&2
      exit 11
    fi
    have="$(node -e 'try{const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(j.fencing||""))}catch{process.exit(1)}' -- "$ACTIVE/claim.json")" || {
      note_exception "claim_unreadable" "$TICKET" "$VERSION"
      exit 11
    }
    if [ "$have" != "$TOKEN" ]; then
      # An invalidated token (a re-acquire bumped fencing_generation) can no longer
      # produce side effects: guard, bind, hold and release all refuse here.
      echo "refill-claim: fencing token mismatch ticket=$TICKET version=$VERSION" >&2
      exit 13
    fi
    if [ "$CMD" = "guard" ]; then
      # Read-only: the token is current and the claim exists. Print the generation
      # so a writer can stamp it on the row it is about to touch.
      node -e 'try{const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(j.fencing_generation==null?0:j.fencing_generation))}catch{process.stdout.write("0")}' -- "$ACTIVE/claim.json"
      echo
      exit 0
    fi
    ;;
  *) usage ;;
esac

case "$CMD" in
  hold)
    printf '%s\n' "$TOKEN"
    exit 0
    ;;
  bind)
    [ -n "$EXECUTOR" ] || usage
    node -e '
      const fs = require("fs");
      const p = process.argv[1];
      const j = JSON.parse(fs.readFileSync(p, "utf8"));
      j.executor = /^[0-9]+$/.test(process.argv[2]) ? Number(process.argv[2]) : null;
      fs.writeFileSync(p, JSON.stringify(j) + "\n");
    ' -- "$ACTIVE/claim.json" "$EXECUTOR" || exit 4
    printf '%s\n' "$TOKEN"
    exit 0
    ;;
  release)
    case "$OUTCOME" in
      complete|failed|not_started) ;; # not_started: refused before any run began; the version stays open for the next round
      *) echo "refill-claim: outcome must be complete, failed or not_started" >&2; exit 2 ;;
    esac
    node -e '
      const fs = require("fs");
      const p = process.argv[1];
      const j = JSON.parse(fs.readFileSync(p, "utf8"));
      j.outcome = process.argv[2];
      fs.writeFileSync(p, JSON.stringify(j) + "\n");
    ' -- "$ACTIVE/claim.json" "$OUTCOME" || exit 4
    archive_active "$TICKET" "$VERSION" || exit $?
    printf '%s\n' "$TOKEN"
    exit 0
    ;;
esac
