#!/usr/bin/env bash
# m6-receipt.sh — write the M6 merge-gate receipt (mech-receipt-<id>.json + trio-<id>.json) for one mechanism.
#
# Usage:
#   scripts/m6-receipt.sh --plan <path>@<sha> --id <mechanism id> --impl-branch <ref> \
#       --review-json <file> --pm-msg <26-char message id> [--base <ref>] [--plan-base-sha <sha>] \
#       [--plan-repo-root <dir>] [--plan-repo-name <name>] [--repo-root <dir>] [--out-dir <dir>] [--note <text>] \
#       [--pm-adjudicated --generation <n> --follows <26-char task id>]
#   scripts/m6-receipt.sh --task <26-char task id> --impl-branch <ref> --review-json <file> \
#       --pm-msg <26-char message id> [--base <ref>] [--repo-root <dir>] [--out-dir <dir>] [--note <text>] \
#       [--pm-adjudicated --generation <n> --follows <26-char task id>]
#
#   --plan           plan path inside the plan repo and the commit that holds the final plan (B)
#   --task           the task-plan path (PM ruling 01MAZJYBR1BK0DGWA8433NCS1A): the ticket itself is the plan
#                    (it states goal/scope/cmd done_when; the gate re-checks at merge). No plan repo is needed
#                    and the receipt carries no plan_base_sha/trio; receipt.plan is the task id itself and the
#                    receipt file is mech-receipt-<task id>.json. Exclusive with --plan/--id.
#   --impl-branch    branch whose tip is merged; its changed managed files become the receipt's files[]
#   --review-json    the verbatim review object (dispatch-review JSON line): needs runner, model, verdict, head_sha;
#                    head_sha must be the branch tip or an ancestor of it
#   --pm-msg         PM ruling message id (26-char ULID). On the passing-review path it lets that review count as
#                    "implements". With --pm-adjudicated it is the ruling id recorded as impl_review.pm_msg.
#   --pm-adjudicated PM adjudication at the generation cap. The review verdict is stored as given (it need not be
#                    SHIP / SHIP-AS-IS / pass). generation_cap is stamped from the hetero-loops cap
#                    (scripts/lib/repair-recheck.js GENERATION_CAP), never from the caller.
#   --generation     review generation (non-negative integer). Required with --pm-adjudicated.
#   --policy-version 2 (default, cap 5; early handoff outcomes accepted by the gate, D8/D9) or 1 (historical, cap 2; refused for a new receipt); stamped on every impl_review. A review JSON that carries `convergence` has it copied to impl_review.convergence for the gate.
#   --follows        task id (26-char ULID) this adjudication follows. Required with --pm-adjudicated.
#   --base           the branch it merges into (default: resolved trunk via autopilot.trunk / origin/HEAD / origin/develop / origin/main, else local develop/main); files[] = base vs the merged tree, as the gate sees it;
#                    regenerate if base later moves a listed file
#   --plan-base-sha  trio-converged base A (default: the plan sha, i.e. A == B)
#   --plan-repo-name repo prefix of the receipt plan id <name>:<path>@<sha>#<id> (default: the config repo name;
#                    set it, e.g. pm, for a cross-repo plan); must match [A-Za-z0-9_-]+
#   --out-dir        default <repo-root>/.autopilot/mech-receipts
# Host names, private paths, seat roots, seat addresses, decision card ids and listed internal repo names in the review
# JSON and the note are written as placeholders (scripts/lib/personal-data-patterns.js scrubInternal).
# Output: the two files (the trio file is skipped in --task mode), one line of JSON on stdout.
# Exit: 0 written, 2 usage / input mismatch (nothing written).
# Files and blob ids come from scripts/lib/new-mechanism-gate.js (the same detector the merge gate runs), never retyped.
# Contract: this header. Tests: hooks/tests/m6-receipt.test.sh.

set -u
PLAN= ID= BRANCH= REVIEW= PM= BASE= PLAN_BASE= PLAN_REPO= PLAN_NAME= REPO= OUT= NOTE= TASK=
PM_ADJ=0 GEN= FOLLOWS= POLICY=2
die() { echo "m6-receipt: $*" >&2; exit 2; }
while [ $# -gt 0 ]; do
  if [ "$1" = "--pm-adjudicated" ]; then PM_ADJ=1; shift; continue; fi
  [ $# -ge 2 ] || die "missing value for $1"
  case "$1" in
    --plan) PLAN=$2 ;; --id) ID=$2 ;; --task) TASK=$2 ;; --impl-branch) BRANCH=$2 ;; --review-json) REVIEW=$2 ;;
    --pm-msg) PM=$2 ;; --base) BASE=$2 ;; --plan-base-sha) PLAN_BASE=$2 ;; --plan-repo-root) PLAN_REPO=$2 ;; --plan-repo-name) PLAN_NAME=$2 ;;
    --repo-root) REPO=$2 ;; --out-dir) OUT=$2 ;; --note) NOTE=$2 ;;
    --generation) GEN=$2 ;; --follows) FOLLOWS=$2 ;; --policy-version) POLICY=$2 ;;
    *) die "unknown argument $1" ;;
  esac
  shift 2
done
# --task is the task-plan path: the ticket itself is the plan, so --plan/--id have nothing to say and are refused.
if [ -n "$TASK" ]; then
  [[ "$TASK" =~ ^[0-7][0-9A-HJKMNP-TV-Z]{25}$ ]] || die "--task must be a 26-char ULID"
  if [ -n "$PLAN" ] || [ -n "$ID" ]; then die "--task is exclusive with --plan/--id"; fi
else
  for v in PLAN ID; do [ -n "${!v}" ] || die "--$(echo "$v" | tr 'A-Z_' 'a-z-') is required"; done
  [[ "$PLAN" =~ ^[^@[:space:]]+@[0-9a-f]{7,40}$ ]] || die "--plan must be <path>@<sha>"
  [[ "$ID" =~ ^[A-Za-z0-9_-]+$ ]] || die "--id must match [A-Za-z0-9_-]+"
fi
for v in BRANCH REVIEW PM; do [ -n "${!v}" ] || die "--$(echo "$v" | tr 'A-Z_' 'a-z-') is required"; done
[[ "$PM" =~ ^[0-7][0-9A-HJKMNP-TV-Z]{25}$ ]] || die "--pm-msg must be a 26-char ULID"
if [ "$PM_ADJ" = 1 ]; then
  [[ "$GEN" =~ ^[0-9]+$ ]] || die "--generation must be a non-negative integer"
  [[ "$FOLLOWS" =~ ^[0-7][0-9A-HJKMNP-TV-Z]{25}$ ]] || die "--follows must be a 26-char ULID"
fi
[[ "$POLICY" == 2 ]] || die "--policy-version must be 2 (a new version-1 freeze is refused; historical receipts stay valid)"
[ -z "$PLAN_NAME" ] || [[ "$PLAN_NAME" =~ ^[A-Za-z0-9_-]+$ ]] || die "--plan-repo-name must match [A-Za-z0-9_-]+"
[ -f "$REVIEW" ] || die "--review-json file not found: $REVIEW"
SELF=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
[ -n "$REPO" ] || REPO=$(git rev-parse --show-toplevel) || die "not in a git repo"
[ -n "$PLAN_REPO" ] || PLAN_REPO=$REPO
[ -n "$OUT" ] || OUT=$REPO/.autopilot/mech-receipts

M6_PLAN=$PLAN M6_ID=$ID M6_TASK=$TASK M6_BRANCH=$BRANCH M6_REVIEW=$REVIEW M6_PM=$PM M6_BASE=$BASE M6_PLAN_BASE=$PLAN_BASE \
M6_PLAN_REPO=$PLAN_REPO M6_PLAN_NAME=$PLAN_NAME M6_REPO=$REPO M6_OUT=$OUT M6_NOTE=$NOTE M6_GATE="$SELF/lib/new-mechanism-gate.js" \
M6_PM_ADJ=$PM_ADJ M6_GEN=$GEN M6_FOLLOWS=$FOLLOWS M6_POLICY=$POLICY \
exec node -e '
const fs = require("fs"), path = require("path"), crypto = require("crypto"), cp = require("child_process");
const E = process.env;
const fail = (m) => { process.stderr.write(`m6-receipt: ${m}\n`); process.exit(2); };
const git = (root, a) => cp.spawnSync("git", ["-C", root, ...a], { encoding: "utf8", maxBuffer: 1 << 28 });
const rev = (root, r) => { const x = git(root, ["rev-parse", "--verify", `${r}^{commit}`]); return x.status === 0 ? x.stdout.trim() : null; };
const isTask = E.M6_TASK && E.M6_TASK !== "";
let planPath = "", planSha = "", B = "", A = "", textA = "", textB = "";
if (!isTask) {
  [planPath, planSha] = E.M6_PLAN.split(/@(?=[0-9a-f]{7,40}$)/);
  B = rev(E.M6_PLAN_REPO, planSha); if (!B) fail(`plan sha ${planSha} not found in ${E.M6_PLAN_REPO}`);
  A = E.M6_PLAN_BASE ? rev(E.M6_PLAN_REPO, E.M6_PLAN_BASE) : B; if (!A) fail(`plan base ${E.M6_PLAN_BASE} not found`);
  if (git(E.M6_PLAN_REPO, ["merge-base", "--is-ancestor", A, B]).status !== 0) fail("plan base A is not an ancestor of plan sha B");
  const showPlan = (s) => { const x = git(E.M6_PLAN_REPO, ["show", `${s}:${planPath}`]); if (x.status !== 0) fail(`${planPath} missing at ${s}`); return x.stdout; };
  textA = showPlan(A); textB = showPlan(B);
}
const gate = require(E.M6_GATE);
if (!isTask) {
  const scope = gate.parseScope(textB);
  if (!scope.some((i) => i.id === E.M6_ID)) fail(`mechanism id ${E.M6_ID} is not in the plan scope block at ${B}`);
}
let rv; try { rv = JSON.parse(fs.readFileSync(E.M6_REVIEW, "utf8").split("\n").filter((l) => l.trim().startsWith("{")).join("\n")); } catch (e) { fail(`review json unreadable: ${e.message}`); }
// Receipts are committed to a public repo: placeholders for host names, private paths and seat roots.
const { redact, scrubInternal } = require(path.join(path.dirname(E.M6_GATE), "personal-data-patterns.js"));
const scrubText = (t) => redact(scrubInternal(t)).text.replace(/\/fast\/seats-[A-Za-z0-9_-]+/g, "/fast/seats-user");
const scrub = (v) => typeof v === "string" ? scrubText(v) : Array.isArray(v) ? v.map(scrub)
  : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, scrub(x)])) : v;
rv = scrub(rv);
for (const k of ["runner", "model", "verdict", "head_sha"]) if (!rv[k]) fail(`review json lacks ${k}`);
const adjudicated = E.M6_PM_ADJ === "1";
if (!adjudicated && !/^(SHIP|SHIP-AS-IS|pass)$/i.test(String(rv.verdict))) fail(`review verdict ${JSON.stringify(rv.verdict)} is not SHIP / SHIP-AS-IS / pass; a non-passing review cannot become "implements"`);
const tip = rev(E.M6_REPO, E.M6_BRANCH); if (!tip) fail(`impl branch ${E.M6_BRANCH} not found`);
const baseRef = E.M6_BASE || gate.resolveTrunkRef(E.M6_REPO) || (rev(E.M6_REPO, "develop") ? "develop" : (rev(E.M6_REPO, "main") ? "main" : "develop"));
const base = rev(E.M6_REPO, baseRef); if (!base) fail(`base ${baseRef} not found`);
const head = rev(E.M6_REPO, rv.head_sha); if (!head) fail(`review head ${rv.head_sha} not in ${E.M6_REPO}`);
if (git(E.M6_REPO, ["merge-base", "--is-ancestor", head, tip]).status !== 0) fail(`review head ${head} is not the tip or an ancestor of ${E.M6_BRANCH} (${tip})`);
const cfg = gate.loadConfig(E.M6_REPO, base);
const mt = git(E.M6_REPO, ["merge-tree", "--write-tree", base, tip]); // what the gate sees: base vs the merged tree
if (mt.status !== 0) fail(`${E.M6_BRANCH} does not merge cleanly into ${baseRef}`);
const det = gate.detect(E.M6_REPO, base, mt.stdout.split("\n")[0], cfg);
if (!det.files.length) fail(`no managed file changed in ${baseRef}..${E.M6_BRANCH}`);
const mechId = isTask ? E.M6_TASK : E.M6_ID;
const planRaw = isTask ? E.M6_TASK : `${E.M6_PLAN_NAME || cfg.repo}:${planPath}@${B}#${E.M6_ID}`;
const rr = require(path.join(path.dirname(E.M6_GATE), "repair-recheck.js"));
const policy = Number(E.M6_POLICY);
const cap = typeof rr.generationCapFor === "function" ? rr.generationCapFor(policy, "code") : rr.GENERATION_CAP;
const note = scrub(E.M6_NOTE) || (adjudicated
  ? `PM ruling ${E.M6_PM}: generation ${E.M6_GEN} of cap ${cap} adjudicated (follows ${E.M6_FOLLOWS}); review verdict ${rv.verdict} kept as given.`
  : isTask
    ? `PM ruling ${E.M6_PM}: task ${E.M6_TASK} carries goal/scope/cmd done_when (M6 task-plan path); one single-seat ${rv.verdict} review (of ${head}) counts as implements.`
    : `PM ruling ${E.M6_PM}: one single-seat ${rv.verdict} review (of ${head}) counts as implements.`);
const impl = { reviewer: `${rv.runner}/${rv.model}`, verdict: adjudicated ? rv.verdict : "implements", mechanism_id: mechId, source_verdict: rv.verdict, source_head_sha: head, review_verbatim: rv, policy_version: policy };
if (rv.convergence !== undefined) impl.convergence = rv.convergence;
if (adjudicated) Object.assign(impl, { basis: "pm_adjudicated", generation: Number(E.M6_GEN), generation_cap: cap, policy_version: policy, pm_msg: E.M6_PM, follows_task: E.M6_FOLLOWS });
const files = det.files.map((f) => ({ path: f.path, mode: f.mode, before: f.before, after: f.after }));
// Task-plan receipts carry no plan_base_sha/trio_artifact: there is no plan repo and no lineage to check.
const receipt = isTask
  ? { plan: planRaw, pm_ruling: E.M6_PM, note, impl_review: impl, files }
  : { plan: planRaw, plan_base_sha: A, trio_artifact: `trio-${E.M6_ID}.json`, pm_ruling: E.M6_PM, note, impl_review: impl, files };
fs.mkdirSync(E.M6_OUT, { recursive: true });
const rf = path.join(E.M6_OUT, `mech-receipt-${mechId}.json`);
fs.writeFileSync(rf, JSON.stringify(receipt, null, 2) + "\n");
let tf = null;
if (!isTask) {
  const trio = { plan_sha256: crypto.createHash("sha256").update(textA).digest("hex"), note: `Plan base ${A}${A === B ? " (A == B, no later plan edit)" : ""}; no trio plan review. ${note}` };
  tf = path.join(E.M6_OUT, `trio-${E.M6_ID}.json`);
  fs.writeFileSync(tf, JSON.stringify(trio, null, 2) + "\n");
}
process.stdout.write(JSON.stringify({ receipt: rf, trio: tf, plan: planRaw, tip, base, files: receipt.files.length }) + "\n");
'
