#!/usr/bin/env bash
# ticket-run.sh — one fleet ticket from dispatch to merge, with NO main-line (Claude)
# model call anywhere in between: implement via dispatch-hetero.sh, review via
# dispatch-review.sh, test via affected-suites.js, then merge into develop. The main
# line only writes the brief and reads the terminal-state JSON (--out).
#
# USAGE:
#   bash scripts/ticket-run.sh --brief <file> --fleet-task <26-char ULID> --branch <feat/x>
#       --repo-root <clone> [--impl-runner local|grok|...] [--impl-model <id>]
#       [--review-runner agy] [--review-model gemini-4-neon-high] [--base origin/develop]
#       [--out <state.json>] [--no-push] [--allow-merged] [--dry-run]
#       [--from-branch <br>]   (intake entry: skip impl, start at review)
#       [--live <name>=<sha>]   (repeatable; readback after merge via pins-json)
#
# STEPS (each writes one entry into the --out JSON array):
#   1. impl    dispatch-hetero.sh (--runner/--model per flags, --fleet-task, --branch,
#              --base, --prompt-file, --repo-root, --no-campaign). stdout JSON: status
#              must be "committed" AND tip_verify.status "pass", else terminal impl_failed.
#              The one exception is status "verify_timeout" with a commit: the rail
#              delivered a clean commit and only the tip verification ran out of time,
#              so the impl step is recorded "verify_timeout" (not ok, not impl_failed)
#              and the run continues to review.
#              The commit sha is taken from the JSON; a "usage" object on it is copied
#              verbatim into tokens.local.
#              --from-branch <br> SKIPS this step entirely: the branch was already
#              delivered by a local implementer (dispatch-hetero status committed);
#              the run starts at review. --brief is still required (the brief names
#              the ticket's work); --impl-runner/--impl-model are refused with it.
#   2. review  dispatch-review.sh on the branch tip (--head-sha = git rev-parse of the
#              branch at repo-root, 40 hex). Diff file = base...tip (three-dot). Verdict must be
#              SHIP-AS-IS, else terminal needs_fix (review record path attached). No
#              automatic re-dispatch. A "usage" object on the verdict JSON is copied
#              verbatim into tokens.review.
#   3. tests   git checkout <branch> in repo-root (output appended to the tests log;
#              checkout failure → terminal red), then node scripts/affected-suites.js
#              --base <base> --fast --run; non-zero exit → terminal red.
#   4. merge   BEFORE merging, the hot-path judgement runs: node scripts/lib/hot-path.js
#              --repo-root <clone> --base <base> --head <tip> reads .autopilot/hot-paths.json
#              from the BASE ref (git show <base>:...), never the checked-out working tree —
#              the branch cannot edit or delete its own policy (glob list; file absent on base
#              = every path non-hot). A judge failure (rc != 0) is
#              terminal hot_judge_failed — fail closed, never merge on an unreadable judgement.
#              hot=true: review and gates already ran and passed, but the merge path is
#              refused — exit 5, terminal hot_path, nothing merged, no push; the ticket is
#              left for the train batch (typed wait train:<repo>, written by the lane, not
#              here). hot=false: checkout develop, pull --ff-only, git merge --no-ff <branch>;
#              the message goes to a temp file exported as AUTOPILOT_MERGE_MESSAGE_FILE
#              (title line, QC-Verdict: PASS (<review model> SHIP-AS-IS, <date>), Fleet-Task: <id>).
#              --no-push skips the push; otherwise git push origin develop, failure →
#              terminal push_failed. --allow-merged is passed through to
#              dispatch-hetero so a ticket that already has a merge commit can still be
#              dispatched for follow-up fixes (the rail otherwise refuses with
#              already_merged).
#   5. live    (only when --live <name>=<sha> was given) pins-json readback, run after
#              the merge step — including when the merge failed or was skipped, so the
#              readback always reflects what is actually live. The executable is
#              $TICKET_RUN_PINS_JSON_BIN, else $HOME/projects/hangar/bin/pins-json;
#              called as `timeout 300 <bin> --check`, stdout only (stderr goes to the
#              step log). stdout is TSV with header host subject live_sha upstream
#              behind reason; a row matches <name> when its subject contains the literal
#              "<name> live". Rows whose reason contains not_own_account, or whose
#              live_sha is neither a 7–40 hex git sha nor "-" nor empty (e.g. an npm
#              version like 2.1.325), are not readable here — this seat cannot judge
#              them — and are set aside as not applicable. Per name: no matching row
#              → not_met (no_rows); no applicable rows but some not-applicable →
#              not_applicable, never live_not_met; any applicable row with live_sha
#              "-" or empty → not_met (unreadable host=<host>); else the
#              name is verified when EVERY applicable row's live_sha is a prefix of <sha> or vice
#              versa, not_met (mismatch host=<host> live=<live_sha>) otherwise. Records a
#              step="live" entry and a top-level "live": [{name,sha,status,reason}] in the
#              --out JSON. Any not_met after a merge → exit 4 with terminal live_not_met;
#              an earlier failure keeps its own terminal and exit code.
#   6. merged  terminal state with the merge sha.
#
# --dry-run prints each step's command and executes nothing; terminal dry_run.
#
# RULES: never calls Claude; never reads/writes the user's Claude config dir; no
# force-push, no stash, no --no-verify. Every external command carries a timeout
# (impl 3600s, review 1800s, tests 300s, git 120s).
#
# TEST SEAMS (script paths, for hooks/tests/ticket-run.test.sh):
#   TICKET_RUN_HETERO   default <repo>/scripts/dispatch-hetero.sh
#   TICKET_RUN_REVIEW   default <repo>/scripts/dispatch-review.sh
#   TICKET_RUN_SUITES   default <repo>/scripts/affected-suites.js
#   TICKET_RUN_HOT_PATH default <repo>/scripts/lib/hot-path.js
#   TICKET_RUN_PINS_JSON_BIN  default $HOME/projects/hangar/bin/pins-json
#
# OUT JSON: {"task": "<26-char>", "branch": "...", "base": "...", "repo_root": "...",
#            "steps": [{"step","status","sha","log","started_at","ended_at"}, ...],
#            "tokens": {"local": <usage object>|null, "review": <usage object>|null, "main": null},
#            "hot": <bool> (only when the judgement ran),
#            "live": [{"name","sha","status","reason"}, ...]   (only with --live),
#            "terminal": "merged"|"live_not_met"|"impl_failed"|"needs_fix"|"red"|"push_failed"|"merge_failed"|"hot_path"|"hot_judge_failed"|"dry_run"}
# EXIT: 0 = merged or dry_run; 1 = impl_failed / needs_fix / red / push_failed / merge_failed;
#       4 = live_not_met (a --live readback name did not verify); 5 = hot_path (the branch
#       touches a hot path: reviewed and gated, but never auto-merged — waits for the next
#       train batch); 2 = usage; 3 = the hot-path judgement itself failed (fail closed).

set -uo pipefail

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
HETERO_SCRIPT="${TICKET_RUN_HETERO:-$SELF_DIR/dispatch-hetero.sh}"
REVIEW_SCRIPT="${TICKET_RUN_REVIEW:-$SELF_DIR/dispatch-review.sh}"
SUITES_SCRIPT="${TICKET_RUN_SUITES:-$SELF_DIR/affected-suites.js}"
HOT_PATH_SCRIPT="${TICKET_RUN_HOT_PATH:-$SELF_DIR/lib/hot-path.js}"
# The judge runs after the branch is checked out in repo-root; when this script lives
# inside that checkout, the branch's own hot-path.js would judge itself. Snapshot it now.
HOT_JUDGE_COPY="$(mktemp -t ticket-run-hot-judge-XXXXXX.js)"
cp "$HOT_PATH_SCRIPT" "$HOT_JUDGE_COPY"
PINS_JSON_BIN="${TICKET_RUN_PINS_JSON_BIN:-$HOME/projects/hangar/bin/pins-json}"

TIMEOUT_IMPL=3600
TIMEOUT_REVIEW=1800
TIMEOUT_TESTS=300
TIMEOUT_GIT=120
TIMEOUT_LIVE=300

usage() {
  cat >&2 <<'EOF'
usage: bash scripts/ticket-run.sh --brief <file> --fleet-task <26-char ULID> --branch <feat/x>
       --repo-root <clone> [--impl-runner <runner>] [--impl-model <id>]
       [--review-runner <runner>] [--review-model <id>] [--base <ref>]
       [--out <state.json>] [--no-push] [--allow-merged] [--from-branch <br>]
       [--live <name>=<sha>] [--dry-run]

  --allow-merged   pass --allow-merged through to dispatch-hetero (a ticket that already
                   has a merge commit may still be dispatched for follow-up fixes).
  --from-branch    intake entry: the branch was already delivered (a local implementer's
                   dispatch-hetero run returned status committed); skip the impl step and
                   start at review. --impl-runner/--impl-model are refused with it.
  --live           repeatable; after the merge step, read live state back via pins-json
                   --check and require <name>'s live rows to match <sha> (prefix either
                   direction). Any name unverified exits 4 (terminal live_not_met).
EOF
  exit 2
}

# ---- args ----
BRIEF="" ; FLEET_TASK="" ; BRANCH="" ; REPO_ROOT="" ; BASE="origin/develop"
IMPL_RUNNER="" ; IMPL_MODEL="" ; REVIEW_RUNNER="" ; REVIEW_MODEL=""
OUT="" ; NO_PUSH=0 ; ALLOW_MERGED=0 ; DRY_RUN=0
FROM_BRANCH=0            # 1 when --from-branch was given: skip impl, start at review
FROM_BRANCH_ARG=""       # the branch the intake entry names (informational; --branch is the run's branch)
LIVE_SPECS=()   # each "<name>=<sha>", in the order given
while [ $# -gt 0 ]; do
  case "$1" in
    --brief)         [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; BRIEF="$2"; shift 2 ;;
    --fleet-task)    [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; FLEET_TASK="$2"; shift 2 ;;
    --branch)        [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; BRANCH="$2"; shift 2 ;;
    --repo-root)     [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; REPO_ROOT="$2"; shift 2 ;;
    --impl-runner)   [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; IMPL_RUNNER="$2"; shift 2 ;;
    --impl-model)    [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; IMPL_MODEL="$2"; shift 2 ;;
    --review-runner) [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; REVIEW_RUNNER="$2"; shift 2 ;;
    --review-model)  [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; REVIEW_MODEL="$2"; shift 2 ;;
    --base)          [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; BASE="$2"; shift 2 ;;
    --out)           [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; OUT="$2"; shift 2 ;;
    --from-branch)   [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; FROM_BRANCH=1; FROM_BRANCH_ARG="$2"; shift 2 ;;
    --no-push)       NO_PUSH=1; shift ;;
    --allow-merged)  ALLOW_MERGED=1; shift ;;
    --live)
      [ $# -ge 2 ] && [ -n "${2:-}" ] || usage
      # <name>=<sha>: split on the FIRST '=' so an empty name or sha is refused
      # cleanly (a later '=' belongs to the sha side and fails the sha pattern check
      # below; live names never carry '=').
      LIVE_ARG="$2"
      case "$LIVE_ARG" in
        *=*)
          LIVE_NAME="${LIVE_ARG%%=*}"
          LIVE_SHA_SPEC="${LIVE_ARG#*=}"
          if [ -z "$LIVE_NAME" ] || [ -z "$LIVE_SHA_SPEC" ]; then usage; fi
          if [[ ! "$LIVE_NAME" =~ ^[A-Za-z0-9._-]+$ ]] || [[ ! "$LIVE_SHA_SPEC" =~ ^[0-9A-Fa-f]{4,40}$ ]]; then usage; fi
          LIVE_SPECS+=("$LIVE_ARG")
          ;;
        *) usage ;;
      esac
      shift 2
      ;;
    --dry-run)       DRY_RUN=1; shift ;;
    *) usage ;;
  esac
done

[ -n "$BRIEF" ] || usage
[ -n "$FLEET_TASK" ] || usage
[ -n "$BRANCH" ] || usage
[ -n "$REPO_ROOT" ] || usage
[[ "$FLEET_TASK" =~ ^[0-9A-HJKMNP-TV-Z]{26}$ ]] || usage
# --from-branch names an ALREADY-DELIVERED branch: the impl step is skipped, so an impl
# runner/model would be silently dropped. Refuse the combination instead.
if [ "$FROM_BRANCH" -eq 1 ]; then
  if [ -n "$IMPL_RUNNER" ] || [ -n "$IMPL_MODEL" ]; then
    echo "ticket-run: --from-branch skips the impl step; --impl-runner/--impl-model are not accepted with it" >&2
    exit 2
  fi
fi
[ -f "$BRIEF" ] && [ -r "$BRIEF" ] || { echo "ticket-run: brief not readable: $BRIEF" >&2; exit 2; }
[ -d "$REPO_ROOT" ] || { echo "ticket-run: repo-root not a directory: $REPO_ROOT" >&2; exit 2; }
command -v timeout >/dev/null 2>&1 || { echo "ticket-run: timeout binary not found" >&2; exit 2; }

if [ -z "$OUT" ]; then
  OUT="$(mktemp -t ticket-run-state-XXXXXX.json)"
fi

# ---- state JSON ----
STATE_TMP="$(mktemp -t ticket-run-state-XXXXXX)"
DIFF_FILE=""
MSG_FILE=""
trap 'rm -f "$STATE_TMP" ${DIFF_FILE:+"$DIFF_FILE"} ${MSG_FILE:+"$MSG_FILE"} ${IMPL_STDOUT:+"$IMPL_STDOUT"} ${REVIEW_STDOUT:+"$REVIEW_STDOUT"} ${HOT_JSON:+"$HOT_JSON"} ${HOT_JUDGE_COPY:+"$HOT_JUDGE_COPY"}' EXIT

json_escape() {
  node -e 'const s=process.argv[1]||"";process.stdout.write(JSON.stringify(s))' "$1"
}
now_iso() { date -u +%Y-%m-%dT%H:%M:%SZ; }

STEPS_JSON="[]"
# Token usage snapshot, always carried in --out as the top-level "tokens" object:
# {"local": <usage object>|null, "review": <usage object>|null, "main": null}.
# local/review are copied verbatim from each rail's result-JSON "usage" field when
# that field is an object; a missing or non-object "usage" stays null (never 0).
# main is null here — the main line makes no model call in this run; a later batch
# summary backfills it. Each parsed rail result updates this via set_tokens_field.
TOKENS_JSON='{"main":null,"review":null,"local":null}'

set_tokens_field() { # <field: local|review> <json-object|null>
  TOKENS_JSON="$(node -e '
    const [field, raw] = process.argv.slice(1);
    let usage = null;
    try { usage = JSON.parse(raw); } catch {}
    if (usage === null || typeof usage !== "object" || Array.isArray(usage)) usage = null;
    const doc = JSON.parse(process.argv[3]);
    doc[field] = usage;
    process.stdout.write(JSON.stringify(doc));
  ' "$1" "${2:-null}" "$TOKENS_JSON")" || exit 1
}
# --live readback: LIVE_SPECS holds the "<name>=<sha>" args in order (set at parse
# time). LIVE_ENABLED (1 when any --live was given) decides whether the top-level "live"
# key appears at all; LIVE_JSON carries the computed [{name,sha,status,reason}] rows.
# HAS_LIVE_FLAG is the argv form of LIVE_ENABLED: "${arr[@]+x}" always expands to exactly
# one word (empty array included), so it cannot double as a boolean.
LIVE_ENABLED=0
HAS_LIVE_FLAG=""
if [ "${#LIVE_SPECS[@]}" -gt 0 ]; then
  LIVE_ENABLED=1
  HAS_LIVE_FLAG="1"
fi
LIVE_JSON=""
LIVE_CHECKED=0
# Hot-path judgement (step 4): HAS_HOT_FLAG is "1" once the judgement has run, so the
# top-level "hot" key appears on every write from that point on (including the terminal
# writes of the hot_path / hot_judge_failed / merged paths). HOT_STATE carries the
# {hot,matched,config} object; it stays empty (key absent) before the judgement runs.
HAS_HOT_FLAG=""
HOT_STATE=""
# Overwritten by finish(); intermediate snapshots say the run is still in progress.
TERMINAL_NOW="running"

write_state() { # terminal [extra_json_object]
  local terminal="$1" extra="${2:-}"
  local out_dir out_tmp cp_rc mv_rc
  node -e '
    const [task,branch,base,repoRoot,stepsJson,terminal,extraJson,hasLive,liveJson,tokensJson,hasHot,hotJson] = process.argv.slice(1);
    const doc = {
      task, branch, base, repo_root: repoRoot,
      steps: JSON.parse(stepsJson),
      tokens: JSON.parse(tokensJson),
      terminal,
    };
    if (hasLive) doc.live = JSON.parse(liveJson || "[]");
    if (hasHot) doc.hot = JSON.parse(hotJson || "{}");
    if (extraJson) Object.assign(doc, JSON.parse(extraJson));
    process.stdout.write(JSON.stringify(doc, null, 2) + "\n");
  ' "$FLEET_TASK" "$BRANCH" "$BASE" "$REPO_ROOT" "$STEPS_JSON" "$terminal" "$extra" "$HAS_LIVE_FLAG" "$LIVE_JSON" "$TOKENS_JSON" "${HAS_HOT_FLAG:-}" "${HOT_STATE:-}" > "$STATE_TMP" \
    || { echo "ticket-run: cannot write state" >&2; exit 1; }
  # Write a sibling temp, then mv onto --out so readers never see a partial file.
  out_dir="$(dirname "$OUT")"
  out_tmp="$(mktemp "$out_dir/ticket-run-out-XXXXXX")" || { echo "ticket-run: mktemp for state failed" >&2; exit 1; }
  cp "$STATE_TMP" "$out_tmp"
  cp_rc=$?
  if [ "$cp_rc" -ne 0 ]; then
    echo "ticket-run: cp state failed rc=$cp_rc" >&2
    rm -f "$out_tmp"
    exit 1
  fi
  mv "$out_tmp" "$OUT"
  mv_rc=$?
  if [ "$mv_rc" -ne 0 ]; then
    echo "ticket-run: mv state failed rc=$mv_rc" >&2
    rm -f "$out_tmp"
    exit 1
  fi
}

record_step() { # step status sha log started ended
  local entry
  entry="$(node -e '
    const [step,status,sha,log,started,ended] = process.argv.slice(1);
    process.stdout.write(JSON.stringify({
      step, status,
      sha: sha || null, log: log || null,
      started_at: started || null, ended_at: ended || null,
    }));
  ' "$1" "$2" "${3:-}" "${4:-}" "${5:-}" "${6:-}")" || exit 1
  STEPS_JSON="$(node -e '
    const steps = JSON.parse(process.argv[1]);
    steps.push(JSON.parse(process.argv[2]));
    process.stdout.write(JSON.stringify(steps));
  ' "$STEPS_JSON" "$entry")" || exit 1
  # Flush after every step so a later step can observe earlier records in --out.
  write_state "$TERMINAL_NOW"
}

# ---- live readback (--live <name>=<sha>, repeatable) ----
# Runs inside finish() on EVERY terminal path, after the merge step (or after the skip
# that prevented it). Calls pins-json --check, reads its stdout TSV
# (header: host	subject	live_sha	upstream	behind	reason), and judges each
# <name>=<sha>: rows whose subject contains the literal "<name> live" (case-sensitive)
# are that name's rows. Rows whose reason contains not_own_account (another account's
# version, unreadable from this seat), or whose live_sha is not "-" / empty / a 7-40 hex
# git sha (e.g. an npm version like 2.1.325), are not applicable. No rows -> not_met
# (no_rows); no applicable rows but some not applicable -> not_applicable, which never
# turns the terminal live_not_met; any applicable row live_sha "-" or empty ->
# not_met (unreadable host=<host>); otherwise verified only when EVERY applicable row's live_sha
# is a prefix of <sha> or vice versa. Sets LIVE_JSON, LIVE_ALL_VERIFIED, records one
# step="live" entry. The pins-json binary: $TICKET_RUN_PINS_JSON_BIN, else
# $HOME/projects/hangar/bin/pins-json. Never the real binary in tests.
LIVE_ALL_VERIFIED=1

run_live_check() {
  local live_log live_started live_ended live_tsv pins_rc
  local live_rows_json=""
  live_log="$(mktemp -t ticket-run-live-XXXXXX.log)"
  live_started="$(now_iso)"
  live_tsv="$(mktemp -t ticket-run-live-XXXXXX.tsv)"
  echo "ticket-run: live readback via $PINS_JSON_BIN --check" >"$live_log"
  pins_rc=0
  timeout "$TIMEOUT_LIVE" "$PINS_JSON_BIN" --check >"$live_tsv" 2>>"$live_log" || pins_rc=$?
  if [ "$pins_rc" -ne 0 ]; then
    echo "ticket-run: pins-json --check failed rc=$pins_rc" >>"$live_log"
    # Fail closed: no usable TSV means nothing can be verified.
    live_rows_json="$(node -e '
      const pinsRc = process.argv[1];
      const specs = process.argv.slice(2);
      process.stdout.write(JSON.stringify(specs.map((s) => {
        const i = s.indexOf("=");
        return { name: s.slice(0, i), sha: s.slice(i + 1), status: "not_met", reason: "pins_json_failed rc=" + pinsRc };
      })));
    ' "$pins_rc" "${LIVE_SPECS[@]}" 2>/dev/null)" || live_rows_json="[]"
    LIVE_JSON="$live_rows_json"
    LIVE_ALL_VERIFIED=0
    live_ended="$(now_iso)"
    record_step "live" "not_met" "" "$live_log" "$live_started" "$live_ended"
    return 0
  fi
  # Judge each spec against the TSV in one node pass (TSV parsing, substring match,
  # prefix check): the verdict JSON is {"rows":[{name,sha,status,reason},...],"all":bool}.
  live_rows_json="$(node -e '
    const fs = require("fs");
    const [tsvPath] = process.argv.slice(1);
    const specs = process.argv.slice(2);
    const rows = [];
    for (const line of fs.readFileSync(tsvPath, "utf8").split("\n")) {
      if (!line.trim()) continue;
      const cols = line.split("\t");
      if (cols[0] === "host" && cols[1] === "subject") continue; // header
      rows.push({ host: cols[0] || "", subject: cols[1] || "", live_sha: cols[2] || "", reason: cols[5] || "" });
    }
    const out = [];
    let allVerified = true;
    for (const spec of specs) {
      const eq = spec.indexOf("=");
      const name = spec.slice(0, eq);
      const sha = spec.slice(eq + 1);
      const matching = rows.filter((r) => r.subject.includes(name + " live"));
      // A row is not applicable when this seat cannot judge it: another account
      // version (reason carries not_own_account) or a non-git live_sha (present but
      // not a 7-40 hex git sha, e.g. an npm version like 2.1.325). "-" and empty
      // stay applicable so the existing unreadable verdict still fires.
      const isApplicable = (r) =>
        !r.reason.includes("not_own_account") &&
        (r.live_sha === "-" || r.live_sha === "" || /^[0-9a-fA-F]{7,40}$/.test(r.live_sha));
      const applicable = matching.filter(isApplicable);
      const inapplicable = matching.filter((r) => !isApplicable(r));
      let status = "verified";
      let reason = "";
      if (matching.length === 0) {
        status = "not_met"; reason = "no_rows";
      } else if (applicable.length === 0) {
        // Nothing judgeable: not a failure, and allVerified stays untouched.
        status = "not_applicable"; reason = "not_applicable rows=" + inapplicable.length;
      } else {
        const unreadable = applicable.find((r) => r.live_sha === "-" || r.live_sha === "");
        if (unreadable) {
          status = "not_met"; reason = "unreadable host=" + unreadable.host;
        } else {
          for (const r of applicable) {
            const a = r.live_sha.toLowerCase(), b = sha.toLowerCase();
            if (!(a.startsWith(b) || b.startsWith(a))) {
              status = "not_met"; reason = "mismatch host=" + r.host + " live=" + r.live_sha;
              break;
            }
          }
        }
      }
      if (status !== "verified" && status !== "not_applicable") allVerified = false;
      out.push({ name, sha, status, reason });
    }
    process.stdout.write(JSON.stringify({ rows: out, all: allVerified }));
  ' "$live_tsv" "${LIVE_SPECS[@]}" 2>>"$live_log")" || live_rows_json=""
  rm -f "$live_tsv"
  if [ -z "$live_rows_json" ]; then
    echo "ticket-run: live TSV judging failed; failing closed" >>"$live_log"
    live_rows_json="$(node -e '
      const specs = process.argv.slice(1);
      process.stdout.write(JSON.stringify(specs.map((s) => {
        const i = s.indexOf("=");
        return { name: s.slice(0, i), sha: s.slice(i + 1), status: "not_met", reason: "judge_failed" };
      })));
    ' "${LIVE_SPECS[@]}" 2>/dev/null)" || live_rows_json="[]"
    LIVE_JSON="$live_rows_json"
    LIVE_ALL_VERIFIED=0
  else
    LIVE_JSON="$(node -e 'const j=JSON.parse(process.argv[1]);process.stdout.write(JSON.stringify(j.rows))' "$live_rows_json")"
    if [ "$(node -e 'const j=JSON.parse(process.argv[1]);process.stdout.write(j.all?"1":"0")' "$live_rows_json")" != "1" ]; then
      LIVE_ALL_VERIFIED=0
    fi
  fi
  live_ended="$(now_iso)"
  record_step "live" "$([ "$LIVE_ALL_VERIFIED" -eq 1 ] && echo verified || echo not_met)" "" "$live_log" "$live_started" "$live_ended"
}

finish() { # terminal exit_code [extra_json_object]
  local terminal="$1" rc="$2" extra="${3:-}"
  TERMINAL_NOW="$terminal"
  # A --live readback runs on EVERY terminal path (merged, failed, skipped): it reads
  # what is actually live, independent of whether this run's merge succeeded.
  if [ "$LIVE_ENABLED" -eq 1 ] && [ "$LIVE_CHECKED" -eq 0 ]; then
    LIVE_CHECKED=1
    run_live_check
    # run_live_check set LIVE_JSON and recorded the "live" step.
    # Only a merged run turns into live_not_met: a run that already failed keeps its own
    # terminal (needs_fix, red, ...) so the cause is not hidden behind the live readback.
    if [ "$LIVE_ALL_VERIFIED" -ne 1 ] && [ "$terminal" = "merged" ]; then
      terminal="live_not_met"
      rc=4
    fi
  fi
  write_state "$terminal" "$extra"
  cat "$STATE_TMP"
  exit "$rc"
}

dry_finish() {
  write_state "dry_run"
  cat "$STATE_TMP"
  exit 0
}

# ---- dry-run: print the commands to stderr, execute nothing ----
# (stdout stays reserved for the terminal-state JSON, so the caller can pipe it.)
if [ "$DRY_RUN" -eq 1 ]; then
  {
    if [ "$FROM_BRANCH" -eq 1 ]; then
      echo "[dry-run] impl:    skipped (--from-branch: branch already delivered)"
    else
      echo "[dry-run] impl:    timeout $TIMEOUT_IMPL bash $HETERO_SCRIPT ${IMPL_RUNNER:+--runner $IMPL_RUNNER} ${IMPL_MODEL:+--model $IMPL_MODEL} --fleet-task $FLEET_TASK --branch $BRANCH --base $BASE --prompt-file $BRIEF --repo-root $REPO_ROOT --no-campaign${ALLOW_MERGED:+ --allow-merged}"
    fi
    echo "[dry-run] review:  timeout $TIMEOUT_REVIEW bash $REVIEW_SCRIPT ${REVIEW_RUNNER:+--runner $REVIEW_RUNNER} ${REVIEW_MODEL:+--model $REVIEW_MODEL} --diff-file <base...tip diff> --head-sha <40-hex tip sha>"
    echo "[dry-run] tests:   timeout $TIMEOUT_TESTS node $SUITES_SCRIPT --root $REPO_ROOT --base $BASE --fast --run   (cwd: $REPO_ROOT on $BRANCH)"
    echo "[dry-run] hot:     node $HOT_PATH_SCRIPT --repo-root $REPO_ROOT --base $BASE --head <tip>   (config read from the $BASE ref via git show: .autopilot/hot-paths.json; hot=true refuses the merge, exit 5)"
    echo "[dry-run] merge:   git -C $REPO_ROOT checkout develop && git -C $REPO_ROOT pull --ff-only && git -C $REPO_ROOT merge --no-ff $BRANCH   (message via AUTOPILOT_MERGE_MESSAGE_FILE; hot=false only)"
    if [ "$NO_PUSH" -eq 0 ]; then
      echo "[dry-run] push:    git -C $REPO_ROOT push origin develop"
    else
      echo "[dry-run] push:    skipped (--no-push)"
    fi
    if [ "$LIVE_ENABLED" -eq 1 ]; then
      echo "[dry-run] live:    timeout $TIMEOUT_LIVE $PINS_JSON_BIN --check   (readback: ${LIVE_SPECS[*]})"
    fi
  } >&2
  dry_finish
fi

# ---- repo sanity (git reads only; every git command carries a timeout) ----
git_t() { timeout "$TIMEOUT_GIT" git -C "$REPO_ROOT" "$@"; }

if ! git_t rev-parse --git-dir >/dev/null 2>&1; then
  echo "ticket-run: repo-root is not a git repository: $REPO_ROOT" >&2
  exit 2
fi

# ---- step 1: implement (or skip it: --from-branch) ----
if [ "$FROM_BRANCH" -eq 1 ]; then
  # Intake entry: the branch was already delivered by a local implementer (dispatch-hetero
  # status committed). No impl dispatch, no impl record — the run starts at review. The
  # branch tip is resolved in step 2 like any other run, so a branch that does not exist
  # at repo-root still ends needs_fix with a recorded reason.
  IMPL_STDOUT=""
else
  IMPL_LOG="$(mktemp -t ticket-run-impl-XXXXXX.log)"
  IMPL_STARTED="$(now_iso)"
  impl_args=(--fleet-task "$FLEET_TASK" --branch "$BRANCH" --base "$BASE"
             --prompt-file "$BRIEF" --repo-root "$REPO_ROOT" --no-campaign)
  [ -n "$IMPL_RUNNER" ] && impl_args+=(--runner "$IMPL_RUNNER")
  [ -n "$IMPL_MODEL" ] && impl_args+=(--model "$IMPL_MODEL")
  # A ticket that already has a merge commit must still be dispatchable for follow-up
  # fixes; without this the rail refuses with already_merged.
  [ "$ALLOW_MERGED" -eq 1 ] && impl_args+=(--allow-merged)
  IMPL_STDOUT="$(mktemp -t ticket-run-impl-XXXXXX.out)"
  # stdout is the result document; stderr is the log. Never parse stderr.
  timeout "$TIMEOUT_IMPL" bash "$HETERO_SCRIPT" "${impl_args[@]}" >"$IMPL_STDOUT" 2>"$IMPL_LOG"
  IMPL_RC=$?
  IMPL_ENDED="$(now_iso)"
  # The rail prints one result JSON object on stdout (possibly multi-line); take the LAST that parses.
  IMPL_JSON="$(node -e '
    const fs = require("fs");
    const lines = fs.readFileSync(process.argv[1], "utf8").split("\n");
    // The object may be pretty-printed over several lines: grow each "{" line until it parses.
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].trim().startsWith("{")) continue;
      for (let k = i; k < lines.length; k++) {
        try { const j = JSON.parse(lines.slice(i, k + 1).join("\n")); if (j && typeof j === "object" && "status" in j) { process.stdout.write(JSON.stringify(j)); process.exit(0); } break; } catch {}
      }
    }
    process.exit(1);
  ' "$IMPL_STDOUT" 2>/dev/null)" || IMPL_JSON=""
  { printf '\n--- stdout ---\n'; cat "$IMPL_STDOUT"; } >>"$IMPL_LOG" 2>/dev/null || true

  IMPL_STATUS="" ; TIP_VERIFY="" ; COMMIT="" ; WORKTREE=""
  if [ -n "$IMPL_JSON" ]; then
    IMPL_STATUS="$(node -e 'try{const j=JSON.parse(process.argv[1]);process.stdout.write(String(j.status??""))}catch{process.stdout.write("")}' "$IMPL_JSON")"
    TIP_VERIFY="$(node -e 'try{const j=JSON.parse(process.argv[1]);const t=j.tip_verify;process.stdout.write(typeof t==="object"&&t?String(t.status??""):"")}catch{process.stdout.write("")}' "$IMPL_JSON")"
    COMMIT="$(node -e 'try{const j=JSON.parse(process.argv[1]);process.stdout.write(typeof j.commit==="string"?j.commit:"")}catch{process.stdout.write("")}' "$IMPL_JSON")"
    WORKTREE="$(node -e 'try{const j=JSON.parse(process.argv[1]);process.stdout.write(typeof j.worktree==="string"?j.worktree:"")}catch{process.stdout.write("")}' "$IMPL_JSON")"
    # Copy the rail's usage object verbatim into tokens.local: set_tokens_field maps a
    # missing or non-object "usage" to null (never 0), so "usage":null on the rail side
    # and an absent field both land as null here.
    IMPL_USAGE="$(node -e 'try{const j=JSON.parse(process.argv[1]);process.stdout.write(j.usage===undefined?"null":JSON.stringify(j.usage))}catch{process.stdout.write("null")}' "$IMPL_JSON")" || IMPL_USAGE="null"
    set_tokens_field local "$IMPL_USAGE"
  fi

  # ok only when the semantic gate passes. rc=0 with a failed gate is impl_failed, never ok.
  # verify_timeout is the one non-"committed" status that still moves to review: the
  # rail already delivered a clean commit and only the verification ran out of time,
  # so the record says "verify_timeout" (neither ok nor impl_failed) and review reads
  # the tip itself. A real verify failure stays terminal.
  IMPL_PROCEEDS=0
  if [ "$IMPL_RC" -eq 0 ] && [ "$IMPL_STATUS" = "committed" ] && [ "$TIP_VERIFY" = "pass" ] && [ -n "$COMMIT" ]; then
    IMPL_STEP_STATUS="ok"
    IMPL_PROCEEDS=1
  elif [ "$IMPL_RC" -eq 0 ] && [ "$IMPL_STATUS" = "verify_timeout" ] && [ -n "$COMMIT" ]; then
    IMPL_STEP_STATUS="verify_timeout"
    IMPL_PROCEEDS=1
  elif [ "$IMPL_RC" -ne 0 ]; then
    IMPL_STEP_STATUS="rc=$IMPL_RC"
  else
    IMPL_STEP_STATUS="impl_failed"
  fi
  record_step "impl" "$IMPL_STEP_STATUS" "$COMMIT" "$IMPL_LOG" "$IMPL_STARTED" "$IMPL_ENDED"

  if [ "$IMPL_PROCEEDS" -ne 1 ]; then
    record_step "review" "skipped" "" "" "$(now_iso)" "$(now_iso)"
    record_step "tests" "skipped" "" "" "$(now_iso)" "$(now_iso)"
    record_step "merge" "skipped" "" "" "$(now_iso)" "$(now_iso)"
    finish "impl_failed" 1 "$(node -e '
      const [rc,status,tipVerify,commit,worktree] = process.argv.slice(1);
      process.stdout.write(JSON.stringify({detail:{impl_rc:Number(rc),impl_status:status||null,tip_verify:tipVerify||null,commit:commit||null,worktree:worktree||null}}));
    ' "$IMPL_RC" "$IMPL_STATUS" "$TIP_VERIFY" "$COMMIT" "$WORKTREE")"
  fi
fi

# ---- step 2: review the branch tip ----
REVIEW_LOG="$(mktemp -t ticket-run-review-XXXXXX.log)"
REVIEW_STARTED="$(now_iso)"
fail_review_git() { # detail-json
  record_step "review" "failed" "" "$REVIEW_LOG" "$REVIEW_STARTED" "$(now_iso)"
  record_step "tests" "skipped" "" "" "$(now_iso)" "$(now_iso)"
  record_step "merge" "skipped" "" "" "$(now_iso)" "$(now_iso)"
  finish "needs_fix" 1 "$1"
}
HEAD_SHA="$(git_t rev-parse "$BRANCH" 2>/dev/null)" || \
  fail_review_git '{"detail":"branch tip not resolvable at repo-root"}'
if [[ ! "$HEAD_SHA" =~ ^[0-9a-f]{40}$ ]]; then
  HEAD_SHA="$(git_t rev-parse "$HEAD_SHA" 2>/dev/null)" || \
    fail_review_git '{"detail":"branch tip not resolvable at repo-root"}'
fi
if [[ ! "$HEAD_SHA" =~ ^[0-9a-f]{40}$ ]]; then
  fail_review_git '{"detail":"branch tip not resolvable at repo-root"}'
fi
BASE_SHA="$(git_t rev-parse "$BASE" 2>/dev/null)" || \
  fail_review_git '{"detail":"base ref not resolvable at repo-root"}'
DIFF_FILE="$(mktemp -t ticket-run-diff-XXXXXX.diff)"
git_t diff "$BASE_SHA...$HEAD_SHA" >"$DIFF_FILE" 2>>"$REVIEW_LOG"
DIFF_RC=$?
if [ "$DIFF_RC" -ne 0 ]; then
  fail_review_git "$(node -e '
    const [rc] = process.argv.slice(1);
    process.stdout.write(JSON.stringify({detail:{diff_rc:Number(rc),reason:"git diff failed"}}));
  ' "$DIFF_RC")"
fi

review_args=(--diff-file "$DIFF_FILE" --head-sha "$HEAD_SHA")
[ -n "$REVIEW_RUNNER" ] && review_args+=(--runner "$REVIEW_RUNNER")
[ -n "$REVIEW_MODEL" ] && review_args+=(--model "$REVIEW_MODEL")
# dispatch-review caps each runner at 5m by default; grok-4.7 at xhigh routinely needs longer and came back
# rc=124 with no verdict (01M9KHSTJX, 2026-12-12). Stay under the outer TIMEOUT_REVIEW so the verdict is parsed.
review_args+=(--timeout "$(( TIMEOUT_REVIEW / 60 - 5 ))m")
REVIEW_STDOUT="$(mktemp -t ticket-run-review-XXXXXX.out)"
# stdout is the result document; stderr is the log. A stderr line with no newline
# must not be concatenated onto the verdict JSON.
timeout "$TIMEOUT_REVIEW" bash "$REVIEW_SCRIPT" "${review_args[@]}" >"$REVIEW_STDOUT" 2>>"$REVIEW_LOG"
REVIEW_RC=$?
REVIEW_ENDED="$(now_iso)"
REVIEW_JSON="$(node -e '
  const fs = require("fs");
  const lines = fs.readFileSync(process.argv[1], "utf8").split("\n");
  // The object may be pretty-printed over several lines: grow each "{" line until it parses.
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].trim().startsWith("{")) continue;
    for (let k = i; k < lines.length; k++) {
      try { const j = JSON.parse(lines.slice(i, k + 1).join("\n")); if (j && typeof j === "object" && "verdict" in j) { process.stdout.write(JSON.stringify(j)); process.exit(0); } break; } catch {}
    }
  }
  process.exit(1);
' "$REVIEW_STDOUT" 2>/dev/null)" || REVIEW_JSON=""
{ printf '\n--- stdout ---\n'; cat "$REVIEW_STDOUT"; } >>"$REVIEW_LOG" 2>/dev/null || true
VERDICT="$(node -e 'try{const j=JSON.parse(process.argv[1]);process.stdout.write(String(j.verdict??""))}catch{process.stdout.write("")}' "$REVIEW_JSON")"
REVIEW_MODEL_ECHO="$(node -e 'try{const j=JSON.parse(process.argv[1]);process.stdout.write(typeof j.model==="string"?j.model:"")}catch{process.stdout.write("")}' "$REVIEW_JSON")"
# Copy the review's usage object verbatim into tokens.review (same rule as local:
# missing or non-object → null).
if [ -n "$REVIEW_JSON" ]; then
  REVIEW_USAGE="$(node -e 'try{const j=JSON.parse(process.argv[1]);process.stdout.write(j.usage===undefined?"null":JSON.stringify(j.usage))}catch{process.stdout.write("null")}' "$REVIEW_JSON")" || REVIEW_USAGE="null"
  set_tokens_field review "$REVIEW_USAGE"
fi
# ok only for SHIP-AS-IS. rc=0 with any other verdict is needs_fix, never ok.
if [ "$REVIEW_RC" -eq 0 ] && [ "$VERDICT" = "SHIP-AS-IS" ]; then
  REVIEW_STEP_STATUS="ok"
elif [ "$REVIEW_RC" -ne 0 ]; then
  REVIEW_STEP_STATUS="rc=$REVIEW_RC"
else
  REVIEW_STEP_STATUS="needs_fix"
fi
record_step "review" "$REVIEW_STEP_STATUS" "$HEAD_SHA" "$REVIEW_LOG" "$REVIEW_STARTED" "$REVIEW_ENDED"

if [ "$REVIEW_RC" -ne 0 ] || [ "$VERDICT" != "SHIP-AS-IS" ]; then
  record_step "tests" "skipped" "" "" "$(now_iso)" "$(now_iso)"
  record_step "merge" "skipped" "" "" "$(now_iso)" "$(now_iso)"
  finish "needs_fix" 1 "$(node -e '
    const [rc,verdict,log] = process.argv.slice(1);
    process.stdout.write(JSON.stringify({detail:{review_rc:Number(rc),verdict:verdict||null,review_log:log}}));
  ' "$REVIEW_RC" "$VERDICT" "$REVIEW_LOG")"
fi

# ---- step 3: affected suites ----
TESTS_LOG="$(mktemp -t ticket-run-tests-XXXXXX.log)"
TESTS_STARTED="$(now_iso)"
# Dispatch may leave the worktree on another branch. Suites must run on $BRANCH.
git_t checkout "$BRANCH" >>"$TESTS_LOG" 2>&1
CHECKOUT_RC=$?
if [ "$CHECKOUT_RC" -ne 0 ]; then
  TESTS_ENDED="$(now_iso)"
  record_step "tests" "failed" "$HEAD_SHA" "$TESTS_LOG" "$TESTS_STARTED" "$TESTS_ENDED"
  record_step "merge" "skipped" "" "" "$(now_iso)" "$(now_iso)"
  finish "red" 1 "$(node -e '
    const [rc,log] = process.argv.slice(1);
    process.stdout.write(JSON.stringify({detail:{checkout_rc:Number(rc),tests_log:log,reason:"git checkout branch failed"}}));
  ' "$CHECKOUT_RC" "$TESTS_LOG")"
fi
( cd "$REPO_ROOT" && timeout "$TIMEOUT_TESTS" node "$SUITES_SCRIPT" --root "$REPO_ROOT" --base "$BASE" --fast --run ) >>"$TESTS_LOG" 2>&1
TESTS_RC=$?
TESTS_ENDED="$(now_iso)"
record_step "tests" "$([ "$TESTS_RC" -eq 0 ] && echo ok || echo "rc=$TESTS_RC")" "$HEAD_SHA" "$TESTS_LOG" "$TESTS_STARTED" "$TESTS_ENDED"
if [ "$TESTS_RC" -ne 0 ]; then
  record_step "merge" "skipped" "" "" "$(now_iso)" "$(now_iso)"
  finish "red" 1 "$(node -e '
    const [rc,log] = process.argv.slice(1);
    process.stdout.write(JSON.stringify({detail:{tests_rc:Number(rc),tests_log:log}}));
  ' "$TESTS_RC" "$TESTS_LOG")"
fi

# ---- step 4: hot-path judgement, then merge ----
# The judgement runs BEFORE any merge git command: a hot branch is reviewed and gated
# like any other, but the merge path is refused (exit 5, terminal hot_path) — it waits
# for the next train batch. A judge failure is terminal too (fail closed: never merge on
# an unreadable judgement, exit 3).
HOT_LOG="$(mktemp -t ticket-run-hot-XXXXXX.log)"
HOT_STARTED="$(now_iso)"
HOT_JSON="$(mktemp -t ticket-run-hot-XXXXXX.json)"
timeout "$TIMEOUT_GIT" node "$HOT_JUDGE_COPY" --repo-root "$REPO_ROOT" --base "$BASE_SHA" --head "$HEAD_SHA" >"$HOT_JSON" 2>>"$HOT_LOG"
HOT_RC=$?
HOT_ENDED="$(now_iso)"
if [ "$HOT_RC" -ne 0 ]; then
  { printf '\n--- hot-path stdout ---\n'; cat "$HOT_JSON"; } >>"$HOT_LOG" 2>/dev/null || true
  record_step "merge" "skipped" "" "$HOT_LOG" "$(now_iso)" "$(now_iso)"
  finish "hot_judge_failed" 3 "$(node -e '
    const [rc,log] = process.argv.slice(1);
    process.stdout.write(JSON.stringify({detail:{hot_rc:Number(rc),hot_log:log,reason:"hot-path judgement failed; refusing to merge"}}));
  ' "$HOT_RC" "$HOT_LOG")"
fi
HOT_VERDICT="$(node -e 'try{const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(j.hot===true?"1":"0")}catch{process.stdout.write("")}' "$HOT_JSON" 2>/dev/null)" || HOT_VERDICT=""
HOT_MATCHED="$(node -e 'try{const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(Array.isArray(j.matched)?j.matched.join(","):"")}catch{process.stdout.write("")}' "$HOT_JSON" 2>/dev/null)" || HOT_MATCHED=""
HOT_CONFIG="$(node -e 'try{const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(typeof j.config==="string"?j.config:"")}catch{process.stdout.write("")}' "$HOT_JSON" 2>/dev/null)" || HOT_CONFIG=""
# An unparseable verdict JSON is a judge failure, not a silent "not hot".
if [ "$HOT_VERDICT" != "0" ] && [ "$HOT_VERDICT" != "1" ]; then
  { printf '\n--- hot-path stdout (unparseable) ---\n'; cat "$HOT_JSON"; } >>"$HOT_LOG" 2>/dev/null || true
  record_step "merge" "skipped" "" "$HOT_LOG" "$(now_iso)" "$(now_iso)"
  finish "hot_judge_failed" 3 "$(node -e '
    const [log] = process.argv.slice(1);
    process.stdout.write(JSON.stringify({detail:{hot_log:log,reason:"hot-path verdict unparseable; refusing to merge"}}));
  ' "$HOT_LOG")"
fi
# Built from the verdict file itself: matched paths keep their own text (a comma in a path
# is not a separator), and a failed rebuild still carries the verdict, never a silent false.
HOT_STATE="$(node -e '
  const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));
  process.stdout.write(JSON.stringify({hot:j.hot===true,matched:Array.isArray(j.matched)?j.matched:[],config:typeof j.config==="string"?j.config:null}));
' "$HOT_JSON")" || HOT_STATE="{\"hot\":$([ "$HOT_VERDICT" = "1" ] && echo true || echo false),\"matched\":[],\"config\":null}"
# The top-level "hot" key carries the judgement on EVERY terminal write from here on.
# The judgement is NOT a step record: the step vocabulary stays impl/review/tests/merge
# (the [intake] comment vocabulary is review|gate|merge|live|readback|handin), and the
# hot log is attached to the merge record / hot_path detail instead.
HAS_HOT_FLAG="1"

if [ "$HOT_VERDICT" = "1" ]; then
  # Hot branch: reviewed and gated, but never auto-merged. The lane owns the typed wait
  # (train:<repo>) on the ticket; this run only refuses the merge and says why. The extra
  # JSON must NOT carry a top-level "hot" key: Object.assign would overwrite the
  # {hot,matched,config} object write_state already placed there.
  record_step "merge" "skipped" "" "$HOT_LOG" "$(now_iso)" "$(now_iso)"
  finish "hot_path" 5 "$(node -e '
    const [head,state,log] = process.argv.slice(1);
    const s = JSON.parse(state);
    process.stdout.write(JSON.stringify({head:head,matched:s.matched,config:s.config,
      detail:{reason:"branch touches a hot path; waits for the next train batch (typed wait train:<repo> on the ticket)",hot_log:log}}));
  ' "$HEAD_SHA" "$HOT_STATE" "$HOT_LOG")"
fi

MERGE_LOG="$(mktemp -t ticket-run-merge-XXXXXX.log)"
MERGE_STARTED="$(now_iso)"
MERGE_MODEL="${REVIEW_MODEL_ECHO:-${REVIEW_MODEL:-unknown}}"
MERGE_DATE="$(date -u +%Y-%m-%d)"
MSG_FILE="$(mktemp -t ticket-run-merge-msg-XXXXXX)"
{
  echo "Merge $BRANCH: $FLEET_TASK"
  echo ""
  echo "QC-Verdict: PASS ($MERGE_MODEL SHIP-AS-IS, $MERGE_DATE)"
  echo "Fleet-Task: $FLEET_TASK"
} > "$MSG_FILE"

MERGE_SHA=""
merge_ok=1
git_t checkout develop >>"$MERGE_LOG" 2>&1 || merge_ok=0
if [ "$merge_ok" -eq 1 ]; then
  git_t pull --ff-only >>"$MERGE_LOG" 2>&1 || merge_ok=0
fi
if [ "$merge_ok" -eq 1 ]; then
  # AUTOPILOT_MERGE_MESSAGE_FILE: repo hooks (.githooks/pre-merge-commit and friends)
  # read the merge message from this file when set; keep it in the environment of the
  # merge so a hook gate sees the same text git records.
  if ! AUTOPILOT_MERGE_MESSAGE_FILE="$MSG_FILE" git_t merge --no-ff "$BRANCH" -F "$MSG_FILE" >>"$MERGE_LOG" 2>&1; then
    git_t merge --abort >>"$MERGE_LOG" 2>&1 || true
    merge_ok=0
  fi
fi
if [ "$merge_ok" -eq 1 ]; then
  MERGE_SHA="$(git_t rev-parse HEAD 2>/dev/null)"
  REV_RC=$?
  if [ "$REV_RC" -ne 0 ] || [ -z "$MERGE_SHA" ]; then
    merge_ok=0
    MERGE_SHA=""
    echo "ticket-run: git rev-parse HEAD failed rc=$REV_RC" >>"$MERGE_LOG"
  fi
fi
if [ "$merge_ok" -eq 1 ] && [ "$NO_PUSH" -eq 0 ]; then
  timeout "$TIMEOUT_GIT" git -C "$REPO_ROOT" push origin develop >>"$MERGE_LOG" 2>&1
  PUSH_RC=$?
  if [ "$PUSH_RC" -ne 0 ]; then
    MERGE_ENDED="$(now_iso)"
    record_step "merge" "push_failed" "$MERGE_SHA" "$MERGE_LOG" "$MERGE_STARTED" "$MERGE_ENDED"
    finish "push_failed" 1 "$(node -e '
      const [rc,log] = process.argv.slice(1);
      process.stdout.write(JSON.stringify({detail:{push_rc:Number(rc),merge_log:log}}));
    ' "$PUSH_RC" "$MERGE_LOG")"
  fi
fi
MERGE_ENDED="$(now_iso)"
record_step "merge" "$([ "$merge_ok" -eq 1 ] && echo ok || echo failed)" "${MERGE_SHA:-}" "$MERGE_LOG" "$MERGE_STARTED" "$MERGE_ENDED"

if [ "$merge_ok" -ne 1 ] || [ -z "$MERGE_SHA" ]; then
  # checkout/pull/merge failed (the task names only push_failed for push; a failed
  # merge gets its own terminal so the state file never claims a push problem).
  finish "merge_failed" 1 "$(node -e '
    const [log] = process.argv.slice(1);
    process.stdout.write(JSON.stringify({detail:{merge_log:log}}));
  ' "$MERGE_LOG")"
fi

# ---- step 5: terminal merged ----
finish "merged" 0 "$(node -e '
  const [sha] = process.argv.slice(1);
  process.stdout.write(JSON.stringify({merge_sha:sha}));
' "$MERGE_SHA")"