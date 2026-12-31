#!/usr/bin/env bash
# pipe4.sh <name> <worktree> <task> — thin wrapper: ticket-run --from-branch owns
# review, gate, QC, the repair cap, and merge. This script keeps the lane-pipe
# invocation contract, candidate npm isolation, and the REGATE_CMD preflight.
set -eu

# Fleet-Task 01MAHJ9DHE0ZHNA2NJV09P8M1R: a caller's GIT_DIR/GIT_WORK_TREE/... (a git
# hook, `!` alias, `rebase --exec`) would redirect every `git -C "$wt"` / `git -C "$REPO"`
# below to the caller's repo: the tip pin, the branch creation and the review base would
# answer the leaked repo. Clear the repo-selecting GIT_* set before any argument or git
# call. Contract and rationale: lib/git-env-sanitize.sh.
. "$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)/../lib/git-env-sanitize.sh"
git_env_sanitize

source "$(dirname "$0")/common.sh"
export FLEET_GATE_BUDGET_S=${FLEET_GATE_BUDGET_S:-0}
n=$1 wt=$2 task=$3
[[ $n =~ ^[a-zA-Z0-9_.-]+$ && -d $wt ]] || exit 2
mkdir -p "$STATE/rev" "$STATE/runs" "$STATE/briefs"
echo "$wt" > "$STATE/runs/$n.wt"
record() { echo "$n $*" >> "$STATE/pipe.result"; }
cd "$REPO"
if [[ -z ${REGATE_CMD:-} ]]; then
  [[ -f deploy/wt-regate.sh ]] || { record "REGATE-RED rc=127"; exit 1; }
else
  # The config is trusted Bash; preserve quoting in command arguments.
  eval "set -- $REGATE_CMD"
  if (( $# == 0 )) || ! (cd "$wt" && command -v -- "$1" >/dev/null && { [[ $1 != */* ]] || [[ -f $1 && -x $1 ]]; }); then
    record "REGATE_CMD not found: $REGATE_CMD"
    exit 1
  fi
fi
# Candidate lifecycle scripts must never execute with owner privileges: buf is
# built with --ignore-scripts, and the install itself runs inside the sandbox
# with the candidate tree read-only and a disposable HOME.
if [[ -f $wt/package-lock.json && ! -x $wt/node_modules/.bin/buf ]]; then
  # npm ci needs a writable node_modules; the candidate tree stays read-only
  # apart from that bind. Only the install's exit status matters per
  # subproject: a hub or plugins install without the buf dependency is fine.
  # buf itself is the root's: the pipeline may only proceed once the root
  # install provides it.
  for sub in . hub plugins; do
    [[ -f $wt/$sub/package-lock.json ]] || continue
    rc=0
    bash "$BIN/cand-sandbox.sh" --run-dir "$STATE/runs/npm-$n-$sub" \
      --bind "$wt/$sub/node_modules" --ro "$wt/$sub" \
      -- npm ci --prefix "$wt/$sub" --ignore-scripts --no-audit --no-fund || rc=$?
    if (( rc != 0 )); then
      record "NPM-RED rc=$rc"
      exit 1
    fi
  done
  if [[ ! -x $wt/node_modules/.bin/buf ]]; then
    record "NPM-RED rc=0"
    exit 1
  fi
fi
gate=$STATE/runs/regate-$n.log
rc=0
if [[ -n ${REGATE_CMD:-} ]]; then
  (cd "$wt" && "$@" "$wt") > "$gate" 2>&1 || rc=$?
else
  bash deploy/wt-regate.sh "$wt" > "$gate" 2>&1 || rc=$?
fi
echo "regate rc=$rc" >> "$gate"
if (( rc != 0 )); then
  record "REGATE-RED rc=$rc"
  exit 1
fi
sha=$(git -C "$wt" rev-parse HEAD)
# Baseline junk_in_diff sanity gate (pre-wrapper pipe4). ticket-run has no
# equivalent reject for target/, .scratch/, hidden deploy/ files, or >1500-line
# non-test paths, so this stays in the wrapper before review.
node - "$wt" "$STATE/pipe.result" "$n" "$sha" <<'SANITY' || exit 15
function junkPaths(wt) {
  const diff=(...args)=>require('node:child_process').execFileSync('git',
    ['-C',wt,'diff','--no-renames','-z',...args,process.env.BASE+'...HEAD','--'],
    {encoding:'utf8',maxBuffer:32<<20}).split('\0').filter(Boolean)
  const added=new Set(diff('--name-only','--diff-filter=A'))
  const bad=[]
  for (const entry of diff('--numstat')) {
    const [count,,...parts]=entry.split('\t')
    const path=parts.join('\t')
    const test=/(^|\/)tests?\/|(^|\/)(?:test[-_.]|[^/]+[_.-]tests?\.)/i.test(path)
    if (/(^|\/)(?:\.target-local|target|\.scratch)\//.test(path) ||
        (added.has(path) && /^deploy\/(?:.*\/)?\./.test(path)) ||
        (Number(count)>1500 && !test)) bad.push(path)
  }
  return bad
}
const fs = require('node:fs')
const [worktree, result, name, commit] = process.argv.slice(2)
const bad = junkPaths(worktree)
if (bad.length) {
  fs.appendFileSync(result, name+' junk_in_diff '+JSON.stringify(bad)+'\n')
  process.exit(1)
}
fs.writeFileSync(process.env.STATE+'/runs/'+name+'.log',
  JSON.stringify({status:'done',worktree,commit})+'\n')
SANITY

# ticket-run --from-branch is the single review/gate/QC/fix authority (plan §3).
# The persisted ticket-run budget is the only repair cap.
branch=$(git -C "$wt" rev-parse --abbrev-ref HEAD 2>/dev/null || true)
if [[ -z $branch || $branch == HEAD ]]; then
  if git -C "$REPO" rev-parse --verify --quiet "refs/heads/impl/$n" >/dev/null; then
    branch="impl/$n"
  elif git -C "$REPO" rev-parse --verify --quiet "refs/heads/$n" >/dev/null; then
    branch="$n"
  else
    # Detached candidate worktrees (buf-scope and similar) still have a tip;
    # pin a branch at that sha so ticket-run --from-branch can review it.
    branch="pipe4/$n"
  fi
fi
# Pin the from-branch at the candidate worktree HEAD. A same-name ref that
# already exists at another commit must not be reviewed or merged as-is.
# branch -f refuses a ref checked out in another worktree; the tip check
# below then fails closed.
git -C "$REPO" branch -f "$branch" "$sha" 2>/dev/null || true
repo_root="$REPO"
if ! git -C "$repo_root" rev-parse --verify --quiet "$branch" >/dev/null; then
  repo_root=$(git -C "$wt" rev-parse --show-toplevel)
  git -C "$repo_root" branch -f "$branch" "$sha" 2>/dev/null || true
fi
tip=$(git -C "$repo_root" rev-parse --verify "$branch^{commit}" 2>/dev/null || true)
if [[ $tip != "$sha" ]]; then
  record "tip_mismatch ${tip:-none} $sha"
  exit 1
fi
# With REPO and HETERO_CLONE as separate clones the candidate commit does not exist
# in REPO: repo_root fell back to the worktree's toplevel (whose gitdir belongs to
# that other clone), where the branch was pinned. Run ticket-run from THAT tree,
# never from a REPO checkout that may not know the sha. Single-clone case: repo_root
# is REPO and this is the same cwd as the cd above.
cd "$repo_root"
brief="$STATE/briefs/$n.md"
if [[ ! -f $brief ]]; then
  {
    echo "Fleet-Task: $task"
    echo "Review, gate, and land the candidate on $branch."
  } > "$brief"
fi
# Fixture seats point AP at a stub dir; ticket-run lives in this checkout.
ticket_run="${LANE_TICKET_RUN:-$(cd "$BIN/.." && pwd)/ticket-run.sh}"
[[ -f $ticket_run ]] || { record "ticket-run missing"; exit 1; }
# A seat AP stub dir may carry the review rail the old local loop called.
if [[ -z ${TICKET_RUN_REVIEW:-} && -f $AP/scripts/dispatch-review.sh ]]; then
  export TICKET_RUN_REVIEW="$AP/scripts/dispatch-review.sh"
fi
# Reviewer seat stays with ticket-run (review_pool + same-family skip).
# Do not pass --review-runner/--review-model from REVIEWERS[0].
nopush=()
if [[ ${LANE_PIPE_NO_PUSH:-0} == 1 ]] || ! git -C "$repo_root" remote get-url origin >/dev/null 2>&1; then
  nopush=(--no-push)
fi
out="$STATE/runs/$n.ticket.json"
rc=0
bash "$ticket_run" --brief "$brief" --fleet-task "$task" --branch "$branch" \
  --from-branch "$branch" --repo-root "$repo_root" --base "$BASE" --out "$out" \
  "${nopush[@]}" || rc=$?
terminal=""
if [[ -f $out ]]; then
  terminal=$(node -e 'try{const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(j.terminal||""))}catch{process.stdout.write("")}' "$out")
fi
if [[ $terminal == merged ]]; then
  record "review=SHIP-AS-IS"
elif [[ $terminal == red ]]; then
  record "REGATE-RED rc=1"
  # Red can follow a passed review: record the last review step's real verdict
  # (ok / ok_rN = SHIP-AS-IS); null only when the ticket carries no review step.
  verdict=$(node -e 'try{const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const r=(j.steps||[]).filter(s=>/^review/.test(s.step||"")).pop();const v=String((r&&r.status)||"");process.stdout.write(/^ok(_|$)/.test(v)?"SHIP-AS-IS":v)}catch{}' "$out")
  record "review=${verdict:-null}"
elif [[ $terminal == escalated || $terminal == needs_fix ]]; then
  # The recorded review is the terminal ticket-run actually ended in — the ticket
  # keeps its real state. Never a collapsed repair verdict.
  record "review=$terminal"
else
  # Any other terminal (review_head_moved, precondition_failed, ...) records
  # itself; an empty answer records null. Never an invented verdict.
  record "review=${terminal:-null}"
fi
# The hotpath QC/AB measurement stage (hp-run.sh) is deferred with the
# qc/A-B tooling: a reviewed branch stops here with its review receipt.
echo "hotpath measurement deferred; ticket-run terminal=${terminal:-none} at $out" >&2
exit "$rc"
