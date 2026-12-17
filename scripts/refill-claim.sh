#!/usr/bin/env bash
# refill-claim.sh — atomic cross-process claim on (ticket, version).
#
# One active executor per pair. The record stores seat, run, executor pid, fencing
# token and a lease timestamp. Lease expiry never frees a slot: a live executor keeps
# the claim, and an executor whose liveness cannot be confirmed is kept and listed as
# an exception. A confirmed-dead executor is archived under
# archive/<ticket>/<version>/<token>/ and is never overwritten.
#
# Usage:
#   refill-claim.sh version --ticket ID [--revision REV]
#   refill-claim.sh acquire --ticket ID --version VER --seat SEAT --run RUN --executor PID [--ttl SEC]
#   refill-claim.sh bind --ticket ID --version VER --token TOKEN --executor PID
#   refill-claim.sh hold --ticket ID --version VER --token TOKEN
#   refill-claim.sh release --ticket ID --version VER --token TOKEN --outcome complete|failed
#   refill-claim.sh count --seat SEAT
#   refill-claim.sh settled --ticket ID --version VER
#   refill-claim.sh reconcile
#
# Exit: 0 ok; 2 usage; 4 store unreadable; 10 held by a live executor;
#       11 liveness unknown (kept); 12 archive would overwrite; 13 token mismatch.
#
# TEST SEAM: REFILL_CLAIM_PROC_ROOT/<pid> contains alive|dead|unknown.
# Store: REFILL_CLAIM_STORE, else $AUTOPILOT_STATE_DIR/refill-claims,
# else ${AUTOPILOT_HOME:-$HOME/.autopilot}/state/refill-claims.

set -uo pipefail

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"

usage() {
  echo "refill-claim: usage: version|acquire|bind|hold|release|count|reconcile (see header)" >&2
  exit 2
}

if [ "${1:-}" = "" ]; then usage; fi
CMD="$1"
shift

TICKET="" VERSION="" SEAT="" RUN="" EXECUTOR="" TOKEN="" TTL="600" OUTCOME="" REVISION=""
while [ $# -gt 0 ]; do
  case "$1" in
    --ticket) [ $# -ge 2 ] || usage; TICKET="$2"; shift 2 ;;
    --version) [ $# -ge 2 ] || usage; VERSION="$2"; shift 2 ;;
    --seat) [ $# -ge 2 ] || usage; SEAT="$2"; shift 2 ;;
    --run) [ $# -ge 2 ] || usage; RUN="$2"; shift 2 ;;
    --executor) [ $# -ge 2 ] || usage; EXECUTOR="$2"; shift 2 ;;
    --token) [ $# -ge 2 ] || usage; TOKEN="$2"; shift 2 ;;
    --ttl) [ $# -ge 2 ] || usage; TTL="$2"; shift 2 ;;
    --outcome) [ $# -ge 2 ] || usage; OUTCOME="$2"; shift 2 ;;
    --revision) [ $# -ge 2 ] || usage; REVISION="$2"; shift 2 ;;
    *) echo "refill-claim: unknown argument: $1" >&2; usage ;;
  esac
done

state_root="${AUTOPILOT_STATE_DIR:-${AUTOPILOT_HOME:-$HOME/.autopilot}/state}"
STORE="${REFILL_CLAIM_STORE:-$state_root/refill-claims}"

# A revision is the version when the caller has one; otherwise the version is a
# stable digest of the ticket id alone so every start entry names the same key.
if [ "$CMD" = "version" ]; then
  [ -n "$TICKET" ] || usage
  node -e '
    const crypto = require("crypto");
    const rev = process.argv[1] || "";
    const ticket = process.argv[2] || "";
    if (rev !== "") {
      if (!/^[A-Za-z0-9._-]{1,128}$/.test(rev) || rev === "." || rev === "..") process.exit(2);
      process.stdout.write(rev);
    } else {
      process.stdout.write(crypto.createHash("sha256").update(ticket).digest("hex").slice(0, 32));
    }
  ' -- "$REVISION" "$TICKET"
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
    node -- - "$STORE" <<'NODE'
const fs = require("fs");
const path = require("path");
const store = process.argv[2];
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
  const st = stateOf(j.executor);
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
          if (j.outcome !== "complete" && j.outcome !== "failed") j.outcome = "failed";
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
      st="$(executor_state "$old_pid")"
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
    node -e '
      const fs = require("fs");
      const [ticket, version, seat, run, executor, fencing, acquired, lease] = process.argv.slice(1);
      const body = {
        ticket, version, seat, run,
        executor: /^[0-9]+$/.test(executor) ? Number(executor) : null,
        fencing, acquired_at: Number(acquired), lease_until: Number(lease), outcome: null
      };
      fs.writeFileSync(process.argv[9], JSON.stringify(body) + "\n");
    ' -- "$TICKET" "$VERSION" "$SEAT" "$RUN" "$EXECUTOR" "$token" "$now_ms" "$lease_until" "$ACTIVE/claim.json" || {
      rm -rf "$ACTIVE"
      exit 4
    }
    printf '%s\n' "$token"
    exit 0
    ;;
  bind|hold|release)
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
      echo "refill-claim: fencing token mismatch ticket=$TICKET version=$VERSION" >&2
      exit 13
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
      complete|failed) ;;
      *) echo "refill-claim: outcome must be complete or failed" >&2; exit 2 ;;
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
