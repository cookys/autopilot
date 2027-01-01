# hooks/tests/lib.sh — assertions + per-test sandbox for *.test.sh scripts.
#
# Source this from each test file:
#   . "$(dirname "$0")/lib.sh"
#
# Provides:
#   - TEST_NAME, TEST_TMP (mktemp -d, auto-cleaned on exit)
#   - HOOKS_DIR, REPO_ROOT
#   - assert_eq, assert_neq, assert_contains, assert_not_contains
#   - assert_file_exists, assert_file_absent, assert_exit_code
#   - run_hook (capture stdout/stderr/exit into vars)
#   - fail (print + exit 1), finalize_test (call once at EOF: PASS/FAIL summary + exit)
#   - Per-test sandbox AUTOPILOT_HOME (overrides ~/.autopilot so tests don't
#     touch the user's real state). Hooks read os.homedir() → HOME, so we set
#     HOME to TEST_TMP for hook invocations via run_hook.

# ── Process-space isolation (must run before any temp dir, child or trap) ──
# The whole entry (verification, re-exec, exit-97 handling) lives in
# isolate-entry.sh, shared with test files that do not source lib.sh (they
# source it directly); see the header there.
__iso_entry_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" 2>/dev/null && pwd)"
if [ -f "$__iso_entry_dir/isolate-entry.sh" ]; then
  # shellcheck source=./isolate-entry.sh
  . "$__iso_entry_dir/isolate-entry.sh"
else
  printf 'lib.sh: isolate-entry.sh missing next to %s; refusing to run unisolated\n' "${BASH_SOURCE[0]}" >&2
  # Fail closed: a return would fall through and run the sourcing test body
  # unisolated. 97 = the isolation layer could not be entered.
  exit 97
fi
unset __iso_entry_dir

# Tests never write the real state dir: the hook decision log is off in sandboxes.
export AUTOPILOT_HOOK_LOG=off
export AUTOPILOT_GATE_EVENTS=off

# M1 data-class lane gate: unregistered lane = private = Claude-only. Unrelated tests carry no
# registered Lane, so they run with the gate off; data-class-gate.test.js and the shed tests pin enforce.
export AUTOPILOT_DATA_CLASS_LANE_MODE=off

# Card pre-open gate (M1): always on in production; unrelated tests that open cards without --tier/--scope/--hangar-path skip it.
export AUTOPILOT_CARD_PREGATE=off

# ctl-host detection (resolve_ctl_host_detection in scripts/dispatch-hetero.sh) reads
# FLEET_ADDRESS / AUTOPILOT_FLEET_ADDRESS first and, when neither is set, asks
# `fleet whoami --json` and refuses the dispatch when that answer is unreadable.
# A suite that runs the real rail from a sandbox HOME must not depend on the host
# having a fleet identity; such suites call pin_fake_build_host after sourcing
# this file. A caller's real seat address must never leak into a suite: the scrub
# below drops every inherited address.

set -uo pipefail   # NOT -e — we want to handle assertion failures explicitly

# Environment hygiene (see run.sh): git exports GIT_DIR etc. to hooks, and a
# test's scratch `git init` + `git config` would then rewrite the REAL repo's
# shared config. REPO_ROOT below is path-derived, so unsetting is safe here.
__git_local_vars="$(git rev-parse --local-env-vars 2>/dev/null)" || __git_local_vars=""
[ -n "$__git_local_vars" ] || __git_local_vars="GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_CONFIG GIT_CONFIG_PARAMETERS GIT_CONFIG_COUNT GIT_PREFIX GIT_NAMESPACE GIT_SHALLOW_FILE GIT_GRAFT_FILE GIT_IMPLICIT_WORK_TREE GIT_INTERNAL_SUPER_PREFIX GIT_NO_REPLACE_OBJECTS GIT_REPLACE_REF_BASE"
# shellcheck disable=SC2086
unset $__git_local_vars
unset __git_local_vars
# git's own list omits GIT_NAMESPACE and GIT_INTERNAL_SUPER_PREFIX; the shared snippet adds every src/status/git-env.js REPO_SELECTING name.
. "$(dirname "${BASH_SOURCE[0]}")/../../scripts/lib/test-git-env.sh"

# G9: scratch dirs without their own .git must not discover a repo above them.
__g9_td="${TMPDIR:-/tmp}"
if [ -n "${GIT_CEILING_DIRECTORIES:-}" ]; then
  export GIT_CEILING_DIRECTORIES="${GIT_CEILING_DIRECTORIES}:${__g9_td}:/tmp"
else
  export GIT_CEILING_DIRECTORIES="${__g9_td}:/tmp"
fi
unset __g9_td

# `session-mode.js set` starts a detached project watcher unless this is 0; no suite may leave one alive.
# A suite that wants a watcher (session-mode-watcher.test.sh) re-exports 1 itself.
export AUTOPILOT_RUNS_WATCH_AUTOSTART=0
# The watcher ensures the host review server unless this is 0; no suite may spawn one by accident.
export AUTOPILOT_REVIEW_SERVER_AUTOSTART=0
# open-decision.js sends a card notice to the program PM through the real `fleet` unless this is off; no suite may message the fleet by accident.
# A suite that tests the notice re-exports it with a stub AUTOPILOT_FLEET_BIN.
export AUTOPILOT_CARD_NOTIFY=off
# The post-compaction handoff runs `fleet tasks` and reads capacity's AR file unless this is off; no suite may reach the real fleet by accident.
# A suite that tests the Fleet State block re-exports it as on with a stub AUTOPILOT_FLEET_BIN.
export AUTOPILOT_CHECKPOINT_FLEET=off
# fleet-task-ref.js checks a Fleet-Task id with `$FLEET_BIN task show`. On a host with a real fleet that says not_found for a fixture id
# (or for any id once a suite swaps HOME/XDG_RUNTIME_DIR); with no binary it is "unavailable" and fails open. Suites run hermetic: point it at
# nothing. A suite that tests the check or the progress lines exports its own stub FLEET_BIN.
export FLEET_BIN="${FLEET_BIN:-/nonexistent/fleet-not-for-tests}"

# Fake-runner prompt + nonce-frame helpers (generic over AUTOPILOT-REVIEW /
# AUTOPILOT-AUTHOR). Lifted from hooks/tests/dispatch-review-{a,b,c}.test.sh so consumer
# suites do not duplicate the parser. Source with AUTOPILOT_TEST_LIB_HELPERS_ONLY=1
# from a --bin stub so this file does not create a nested TEST_TMP / EXIT trap.
read_fake_runner_prompt() {
  local prompt=""
  local i=1
  local arg next_index next_arg
  while [ "$i" -le "$#" ]; do
    arg="${!i}"
    if [ "$arg" = "--prompt-file" ] || [ "$arg" = "-p" ]; then
      next_index=$((i + 1))
      next_arg="${!next_index}"
      case "$next_arg" in
        ''|-*) : ;;
        *)
          if [ -f "$next_arg" ]; then
            prompt="$(cat "$next_arg")"
          else
            prompt="$next_arg"
          fi
          break
          ;;
      esac
    fi
    i=$((i + 1))
  done
  if [ -z "$prompt" ]; then
    prompt="$(cat)"
  fi
  printf '%s' "$prompt"
}

extract_autopilot_frame_markers() {
  local prefix="$1"
  local prompt="$2"
  local begin end
  if [ -z "$prompt" ]; then
    return 1
  fi
  begin="$(printf '%s\n' "$prompt" | sed -n "s/^\\(<<<${prefix}-[0-9a-f]\\{32\\}>>>\\)\$/\\1/p" | sed -n '1p')"
  end="$(printf '%s\n' "$prompt" | sed -n 's/^\(<<<AUTOPILOT-END-[0-9a-f]\{32\}>>>\)$/\1/p' | sed -n '1p')"
  if [ -z "$begin" ] || [ -z "$end" ]; then
    return 1
  fi
  printf '%s\n%s\n' "$begin" "$end"
}

print_autopilot_frame_markers() {
  local prefix="$1"
  shift
  local prompt
  prompt="$(read_fake_runner_prompt "$@")"
  extract_autopilot_frame_markers "$prefix" "$prompt"
}

# Layout-registry helpers (3.0.0 relayout). A fixture that models THIS repo takes its paths from the live registry
# (layout_path: always the LIVE registry, ignoring REPO_LAYOUT_REGISTRY); a fixture that models a repo keeping its work records under docs/ (a consuming project) runs the
# scripts under test with REPO_LAYOUT_REGISTRY=$(docs_layout_registry), so it is green at any stage of the live one.
__LIB_REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
layout_path() { (cd "$__LIB_REPO_ROOT" && env -u REPO_LAYOUT_REGISTRY node scripts/lib/repo-layout.js path "$1"); }
# fixture_path <key>: where a scratch repo that is NOT this repo keeps that work record. The registry describes this repo only
# (scripts/lib/repo-layout.js pathFor); every other repo a script is pointed at gets the docs/ convention, at any live stage.
fixture_path() { (cd "$__LIB_REPO_ROOT" && REPO_LAYOUT_REGISTRY="$(docs_layout_registry)" node scripts/lib/repo-layout.js path "$1"); }
docs_layout_registry() {
  local f="$TEST_TMP/docs-layout-registry.json"
  [ -s "$f" ] || node "$__LIB_REPO_ROOT/hooks/tests/lib/docs-layout-registry.js" "$f" || return 1
  printf '%s' "$f"
}

# materialise_graph_named_paths <repo-clone>: the repo's active Mission graph is sealed (its digest is bound into the routing
# config), so the repo-relative files it names cannot follow a relayout of the live tree (a sealed graph that names
# docs/BACKLOG.md keeps naming it after the backlog moved). Admission requires every named path to exist, so a scratch
# clone gets an empty file for each absent one (the clone is disposable; the live tree is never touched).
materialise_graph_named_paths() {
  node -e '
    const fs = require("fs"), path = require("path");
    const repo = process.argv[1];
    const cfg = JSON.parse(fs.readFileSync(path.join(repo, ".claude/mission-routing-config.json"), "utf8"));
    const graph = JSON.parse(fs.readFileSync(path.join(repo, cfg.graph_path), "utf8"));
    const names = new Set();
    JSON.stringify(graph, (k, v) => { if (typeof v === "string" && /^(hooks|scripts|src|docs|project|skills|references|agents|platforms|\.claude)\/[A-Za-z0-9_.\/-]+\.[A-Za-z0-9]+$/.test(v)) names.add(v); return v; });
    // Only strings that match the repo-relative pattern above are collected. Anything else (an absolute path such as /abs/x.md,
    // or any other string) is not collected: it is skipped and never written, and it does not fail the call.
    // For a collected path the real defences are: a ".." segment is refused outright (the pattern admits "."), and the
    // resolved path must still sit under the clone root. Nothing is written when any collected path is refused.
    // A symlink inside the clone must not carry a write out of it either: the nearest EXISTING ancestor of the target is
    // resolved with realpath and has to stay under the clone root (also resolved).
    const root = path.resolve(repo);
    const realRoot = fs.realpathSync(root);
    const lexists = (d) => { try { fs.lstatSync(d); return true; } catch { return false; } };
    // a dangling symlink exists for lstat but cannot be resolved: that is refused too (null)
    const nearestReal = (abs) => { let d = abs; while (!lexists(d)) d = path.dirname(d); try { return fs.realpathSync(d); } catch { return null; } };
    for (const n of names) {
      const abs = path.resolve(root, n);
      const real = nearestReal(abs);
      if (n.split("/").includes("..") || !(abs + path.sep).startsWith(root + path.sep)
          || real === null || !(real === realRoot || (real + path.sep).startsWith(realRoot + path.sep))) {
        console.error("materialise_graph_named_paths: refusing a graph-named path outside the clone: " + n);
        process.exit(2);
      }
    }
    for (const n of names) {
      const abs = path.join(root, n);
      if (!fs.existsSync(abs)) { fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, ""); }
    }
  ' "$1"
}

if [ "${AUTOPILOT_TEST_LIB_HELPERS_ONLY:-}" = 1 ]; then
  return 0 2>/dev/null || exit 0
fi


# Hermetic assert_eq: Node util.inspect under FORCE_COLOR wraps numbers in ANSI
# (e.g. expected '2' vs got '[33m2[39m'). Disable color for all hook tests.
export NO_COLOR=1
unset FORCE_COLOR 2>/dev/null || true

TEST_NAME="${TEST_NAME:-$(basename "${BASH_SOURCE[1]:-$0}" .test.sh)}"
__TEST_ORIG_TMPDIR="${TMPDIR:-/tmp}"
# An unwritable TMPDIR must never silently become an empty TEST_TMP. `set -u` does not catch it
# (the assignment succeeds with an empty value), and an empty TEST_TMP rewrites every sandbox
# path below to an absolute one under `/`: the suite then reports dozens of unrelated assertion
# failures (a fake CLI "not found", a registry "no such resource", a mutant "cannot copy") and
# never names the real cause. Recover through the repo's big-scratch resolver the way
# post-merge-suite.sh does (big-tmp.js, then $TMPDIR), and die loudly only when both fail.
# Test root: every test-produced directory lives under
# ${TMPDIR:-/tmp}/autopilot-tests-<uid>/ (0700, created once per user, never
# removed by lib.sh). Each run gets its own short-named run dir under it;
# cleanup deletes ONLY the run dir it created, and only when the path is
# verified to sit strictly under the root. See test-root-layout.test.sh.
# Registry: scripts/lib/tmp-residue-registry.json (autopilot-tests-*) —
# the reaper never deletes the root itself, but descends one level into
# it and lock-gates each run-* child the same way as first-layer entries:
# a free, aged .autopilot-live.lock means dead and reaps; a held lock, a
# missing lock, or a fresh lock is skipped. A SIGKILLed run's children
# are therefore auto-recovered once their lock ages out; cleanup_test_tmp
# still removes only its own run on normal exit.
# The short run basename keeps AF_UNIX sockets under 100 chars even when
# TMPDIR is a long /fast/... path.
autopilot_test_root() {
  # Pinned at allocation time (AUTOPILOT_TEST_ROOT): lib.sh exports
  # TMPDIR="$HOOK_TMPDIR" below, so deriving from $TMPDIR on every call
  # would move the root under TEST_TMP itself.
  if [ -n "${AUTOPILOT_TEST_ROOT:-}" ]; then
    printf '%s' "$AUTOPILOT_TEST_ROOT"
  else
    printf '%s/autopilot-tests-%s' "${TMPDIR:-/tmp}" "$(id -u)"
  fi
}
# alloc_run_tmp <prefix>: allocate a short run dir under the test root and
# print its path. On success, umask guarantees 0700 via mktemp.
alloc_run_tmp() {
  local root
  root="$(autopilot_test_root)"
  mkdir -p "$root" 2>/dev/null && chmod 700 "$root" 2>/dev/null || true
  mktemp -d "$root/run-${1:-test}-XXXXXX"
}
# rm_run_tmp <path>: delete ONLY <path> when it is strictly under the test
# root and a real directory (not a symlink). Prints a reason and returns 1
# otherwise; never touches the root itself or another run.
rm_run_tmp() {
  local path="${1:-}" root real base
  if [ -z "$path" ]; then echo "rm_run_tmp: path is empty" >&2; return 1; fi
  # Strip trailing slashes before the symlink check: [ -L "$path/" ] follows
  # the link and reports false, so a trailing-slash symlink would slip past
  # and realpath would resolve to the target.
  while [ "${#path}" -gt 1 ] && [ "${path%/}" != "$path" ]; do path="${path%/}"; done
  if [ -L "$path" ]; then echo "rm_run_tmp: refusing symlink: $path" >&2; return 1; fi
  if [ ! -d "$path" ]; then echo "rm_run_tmp: not a directory: $path" >&2; return 1; fi
  root="$(autopilot_test_root)"
  real="$(realpath "$path" 2>/dev/null)" || { echo "rm_run_tmp: realpath failed for $path" >&2; return 1; }
  base="$(realpath "$root" 2>/dev/null)" || { echo "rm_run_tmp: realpath failed for root $root" >&2; return 1; }
  case "$real" in
    "$base"/*) ;;
    *) echo "rm_run_tmp: refusing to delete outside the test root: $path (root: $base)" >&2; return 1 ;;
  esac
  if [ "$real" = "$base" ]; then echo "rm_run_tmp: refusing to delete the test root itself: $path" >&2; return 1; fi
  chmod -R u+w "$real" 2>/dev/null || true
  rm -rf -- "$real"
}
__test_alloc_tmp() { # <template-basename> -> absolute dir on stdout, "" when every root failed
  local base="$1" root candidate
  # Preferred: the recognised test root. A run dir named after the test
  # keeps the reaper's lock-gated patterns matching, and the short `run-`
  # prefix is what TEST_SHORT_TMP is built from below.
  if candidate="$(alloc_run_tmp "test-$base" 2>/dev/null)"; then
    [ -n "$candidate" ] && [ -d "$candidate" ] && { printf '%s' "$candidate"; return 0; }
  fi
  for root in "$__TEST_ORIG_TMPDIR" "$__TEST_BIG_TMP" "${TMPDIR:-}" /tmp "$__LIB_REPO_ROOT"; do
    [ -n "$root" ] || continue
    candidate="$(mktemp -d "$root/$base-XXXXXX" 2>/dev/null)" || continue
    [ -n "$candidate" ] && [ -d "$candidate" ] && { printf '%s' "$candidate"; return 0; }
  done
  return 1
}
# Same resolver the bash callers use (scripts/post-merge-suite.sh:81): the big-scratch disk, not
# the root partition. Resolved before the first attempt so a host with an unwritable TMPDIR still
# lands its sandbox on the disk with room for it. __LIB_REPO_ROOT (above) is absolute: BASH_SOURCE
# is relative when a suite sources lib.sh by a relative path, and a relative resolver path would
# make the lookup fail from the wrong directory.
__TEST_BIG_TMP="$(node "$__LIB_REPO_ROOT/scripts/lib/big-tmp.js" 2>/dev/null)" || __TEST_BIG_TMP=""
# Pin the test root BEFORE the first allocation (TMPDIR is re-pointed below).
# Base: ${TMPDIR:-/tmp} when writable, else the big-scratch disk — a read-only
# /tmp must not strand every run on the fallback roots.
AUTOPILOT_TEST_ROOT=""
for __tr_base in "${TMPDIR:-/tmp}" "$__TEST_BIG_TMP" /tmp; do
  [ -n "$__tr_base" ] && [ -w "$__tr_base" ] || continue
  AUTOPILOT_TEST_ROOT="$__tr_base/autopilot-tests-$(id -u)"
  break
done
[ -n "$AUTOPILOT_TEST_ROOT" ] || AUTOPILOT_TEST_ROOT="/tmp/autopilot-tests-$(id -u)"
export AUTOPILOT_TEST_ROOT
unset __tr_base
TEST_TMP="$(__test_alloc_tmp "autopilot-test-${TEST_NAME}")" || TEST_TMP=""
if [ -z "$TEST_TMP" ]; then
  echo "lib.sh: FATAL: cannot allocate the per-test sandbox under any candidate root." >&2
  echo "lib.sh:        tried: '$__TEST_ORIG_TMPDIR' '$__TEST_BIG_TMP' /tmp '$__LIB_REPO_ROOT' (all unwritable for this user)." >&2
  echo "lib.sh:        every sandbox path derives from TEST_TMP; set AUTOPILOT_BIG_TMP or TMPDIR to a writable directory." >&2
  exit 1
fi
# TEST_ROOT / TEST_RUN: the recognised root and this run's dir. TEST_TMP is
# the run dir (under the root in the normal case; the fallback roots above
# only apply when the root is unwritable).
TEST_ROOT="$(autopilot_test_root)"
TEST_RUN="$TEST_TMP"
export TEST_ROOT TEST_RUN
# A suite must never reach the real fleet courier (a card notice / decision answer once went to the PM for real). Every suite gets a
# sentinel `fleet` first on PATH and no inherited fleet identity; a suite with its own stub sets AUTOPILOT_FLEET_BIN/FLEET_BIN after this line.
# Any send/dispatch that lands on the sentinel is recorded and fails finalize_test.
for __v in $(compgen -e | grep '^FLEET_' || true); do unset "$__v"; done; unset __v
# AUTOPILOT_FLEET_ADDRESS is the same ctl-detection fallback but does not match the
# FLEET_* prefix, so scrub it too: a caller's real seat must not reach a suite.
unset AUTOPILOT_FLEET_ADDRESS
# Suites that run the real dispatch-hetero rail from a sandbox HOME call this so
# ctl detection stays env-sourced. It is not exported by default: tests that assert
# no seat identity leaked into the process (lib-fleet-sentinel.test.sh) must see none.
pin_fake_build_host() {
  export FLEET_ADDRESS="testns/build/lane--claude"
}
FLEET_SENTINEL_DIR="$TEST_TMP/.fleet-sentinel"; mkdir -p "$FLEET_SENTINEL_DIR"
# Digest lock state lives next to the sentinel so dispatch-hetero's digest:<ticket>
# acquire stays inside TEST_TMP. A host session that exported AUTOPILOT_FLEET_BIN at
# the real courier would otherwise take digest:<fixture ULID> on the hub.
cat > "$FLEET_SENTINEL_DIR/fleet" <<'SH'
#!/usr/bin/env bash
state="$(dirname "$0")/locks"
mkdir -p "$state"
lock_file() { printf '%s/%s' "$state" "$(printf '%s' "$1" | tr '/:' '__')"; }
case "$1" in
  send|dispatch|reply) printf '%s %s\n' "$1" "$2" >> "$(dirname "$0")/outbound"; printf '{"ok":true,"member":"%s","message_id":"01SENTINEL"}\n' "$2"; exit 0;;
  event) cat >/dev/null; exit 0;;
  --help) printf 'fleet\n\nUSAGE:\n  fleet send x\n'; exit 1;;
  lock)
    case "$2" in
      acquire)
        name="$3"
        f="$(lock_file "$name")"
        if [ -f "$f" ] && [ "$(cat "$f")" != test-suite ]; then
          printf 'fleet lock: %s is held by %s\n' "$name" "$(cat "$f")" >&2
          exit 1
        fi
        printf 'test-suite\n' > "$f"
        printf 'acquired: %s holder=test-suite ttl=86400s\n' "$name"
        exit 0
        ;;
      release)
        name="$3"
        rm -f "$(lock_file "$name")"
        printf 'released: %s\n' "$name"
        exit 0
        ;;
      list)
        for f in "$state"/*; do
          [ -f "$f" ] || continue
          base="$(basename "$f")"
          name="$(printf '%s' "$base" | sed 's/_/:/')"
          printf '{"name":"%s","holder":"%s","state":"ACTIVE","mine":true}\n' "$name" "$(cat "$f")"
        done
        exit 0
        ;;
    esac
    exit 1
    ;;
  *) exit 1;;
esac
SH
chmod +x "$FLEET_SENTINEL_DIR/fleet"
export PATH="$FLEET_SENTINEL_DIR:$PATH"
unset AUTOPILOT_FLEET_BIN
# dispatch-hetero refuses (disk-guard) below 20% free on the worktree filesystem; a suite result must not depend on how full this host disk is.
# A suite that tests the guard exports its own AUTOPILOT_DISK_GUARD_FAKE_STATFS.
if [ -z "${AUTOPILOT_DISK_GUARD_FAKE_STATFS:-}" ]; then printf '{"free_pct":50}\n' > "$TEST_TMP/disk-guard-fake-statfs.json"; export AUTOPILOT_DISK_GUARD_FAKE_STATFS="$TEST_TMP/disk-guard-fake-statfs.json"; fi
# A token-seat host session (AUTOPILOT_TOKEN_SEAT=1) makes every claude-spawning rail refuse without an OAuth token; a suite result must not
# depend on the host seat. A suite that tests the seat guard sets the variable itself after this line.
unset AUTOPILOT_TOKEN_SEAT
# A suite result must not depend on whether the host session exported a Fleet-Task id (attribution fixtures);
# suites that need no id unset/override it themselves.
export AUTOPILOT_FLEET_TASK=01ARZ3NDEKTSV4RRFFQ69G5FAV
# lib.sh pins that fixture ULID, so dispatch-hetero takes the per-ticket flock. The shipped
# default dir is host-wide (/tmp/autopilot-ticket-locks-<uid>); a concurrent holder answers
# lane_busy or stalls the suite. Pin a 0700 dir under TEST_TMP so every suite locks in its
# own sandbox. A suite that needs a different namespace re-exports AUTOPILOT_TICKET_LOCK_DIR
# after this line.
export AUTOPILOT_TICKET_LOCK_DIR="$TEST_TMP/ticket-locks"
mkdir -p "$AUTOPILOT_TICKET_LOCK_DIR"
chmod 700 "$AUTOPILOT_TICKET_LOCK_DIR"
# The foreman exam keeps a durable anti-rerun log; a test must never write the real one.
export AUTOPILOT_FOREMAN_EVIDENCE_DIR="$TEST_TMP/foreman-evidence"
# G37: a wired claude caller (dispatch-*, probe-*, qc-panel, eval runners ...) goes through the account layer when a
# registry exists at AUTOPILOT_ACCOUNTS_DIR (default ~/.config/autopilot/accounts). A suite must never see the operator's
# real registry: it would change what the suite spawns (or refuse to spawn). Every suite gets a path that does not exist,
# so the callers run their no-registry path. A suite that tests the account layer exports its own fixture dir after this
# line; AUTOPILOT_TEST_KEEP_ACCOUNTS_DIR=1 keeps the caller's value (only the isolation negative control uses it).
if [ "${AUTOPILOT_TEST_KEEP_ACCOUNTS_DIR:-}" != 1 ]; then export AUTOPILOT_ACCOUNTS_DIR="$TEST_TMP/no-accounts"; fi
if [ "${AUTOPILOT_TEST_KEEP_ACCOUNTS_DIR:-}" = 1 ]; then echo "WARNING: AUTOPILOT_TEST_KEEP_ACCOUNTS_DIR=1: the caller's AUTOPILOT_ACCOUNTS_DIR is kept; a wired claude caller may read the operator's REAL account registry (WARNING)" >&2; fi
# A host with a real /etc/claude-code/managed-settings.json would change what the autocompact resolver
# reports; point it at a path that never exists (a test needing a managed file overrides this).
export AUTOPILOT_MANAGED_SETTINGS_FILE="$TEST_TMP/.no-managed-settings.json"
# A claude-native dispatch seeds its child's config dir from the source .credentials.json (fail closed
# without it). A suite that dispatches claude-native calls this on the config dir it points
# CLAUDE_CONFIG_DIR at, so it never reads the operator's real ~/.claude.
# An inherited CLAUDE_CONFIG_DIR (the operator's real one) must never reach a suite: each suite uses only
# the directory it sets itself, so a native path with no fake credentials fails closed instead of reading it.
unset CLAUDE_CONFIG_DIR
# Same for the seat guard: a suite run from inside a token-seat session would otherwise make every claude-native
# dispatch refuse (AUTOPILOT_TOKEN_SEAT=1 without a token). A suite that tests the guard sets it itself.
unset AUTOPILOT_TOKEN_SEAT
seed_fake_claude_credentials() {
  # expiresAt: epoch ms a few days out (dispatch's login-copy gate refuses a
  # file without a readable expiry), computed at run time — never hardcoded.
  mkdir -p "$1" && printf '{"claudeAiOauth":{"accessToken":"fake-test-token","expiresAt":%s}}\n' "$(( $(date +%s) * 1000 + 3 * 86400000 ))" > "$1/.credentials.json"
}
HOOKS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO_ROOT="$(cd "$HOOKS_DIR/.." && pwd)"

# Each hook reads from os.homedir(). Redirecting HOME to the per-test sandbox
# isolates ~/.autopilot/* writes.
HOOK_HOME="$TEST_TMP/home"
mkdir -p "$HOOK_HOME"
# ledger_of <config dir or empty> — where cost-tracker writes this profile's ledger (the shared default of scripts/lib/config-path.js).
ledger_of() { CLAUDE_CONFIG_DIR="$1" node -e "process.stdout.write(require('$REPO_ROOT/scripts/lib/config-path.js').costsFileOf())"; }
# Real home of this uid (passwd, never $HOME). Arms agy_assert_disposable_home in the dispatch rails:
# an agy launch whose HOME still equals it fails. Then HOME itself becomes the disposable sandbox so
# no rail started from a suite can mkdir/migrate the operator's ~/.gemini.
export AUTOPILOT_TEST_REAL_HOME="$(getent passwd "$(id -u)" | cut -d: -f6)"
export HOME="$HOOK_HOME"
# go under the sandbox HOME must never download a GOTOOLCHAIN (~240 MB, read-only module cache, rm -rf then fails
# and the temp dir leaks). Use the local go; -modcacherw keeps any module cache it does write removable.
export GOTOOLCHAIN=local
case " ${GOFLAGS:-} " in *" -modcacherw "*) ;; *) export GOFLAGS="${GOFLAGS:+$GOFLAGS }-modcacherw" ;; esac

# Some hooks also write to os.tmpdir() (accumulator.js, batch-format.js).
# Redirect TMPDIR
# alongside HOME so test runs don't leak `/tmp/claude-*` files into the host
# tmp namespace. The hook-spawning `run_hook` exports this for the child.
HOOK_TMPDIR="$TEST_TMP/tmp"
mkdir -p "$HOOK_TMPDIR"

# Export the redirect GLOBALLY, not just via run_hook: tests that invoke
# scripts/*.sh directly (dispatch-hetero.test.sh etc.) used to inherit the REAL
# /tmp, so every mktemp the script-under-test performed leaked into the host tmp
# namespace — 616 hetero-feat-*/hetero-t-* fixture logs accumulated and helped
# exhaust the /tmp per-user quota (2026-07-13 incident, BACKLOG (c)). TEST_TMP
# itself was created above with the REAL TMPDIR (it must be, to survive this
# export) and the EXIT trap cleans everything under it. A test that needs a
# different TMPDIR can still export its own after sourcing lib.sh.
export TMPDIR="$HOOK_TMPDIR"
export GIT_CEILING_DIRECTORIES="${GIT_CEILING_DIRECTORIES}:${TMPDIR}"

# A host may have a real codeforge on PATH. Dispatch suites that reach a throwaway
# claude config dir must not invoke it. off skips the helper with no log.
# hooks/tests/codeforge-collect.test.sh unsets this and puts its own fake first on PATH.
export AUTOPILOT_CODEFORGE_COLLECT=off

# residue.tmp_prune now only gates dispatch-author's log retention (the sweep no longer prunes temp
# roots). Keep it off by default so a suite never prunes the real host's logs; the dispatch-author log
# test turns it on against fixture dirs.
export AUTOPILOT_RESIDUE_TMP_PRUNE="${AUTOPILOT_RESIDUE_TMP_PRUNE:-0}"

# Live-state leak (mods P1a review, 2026-10-04): `autopilot status runs` wrote
# /run/user/<uid>/autopilot/runs-enrich-cursor.json from a suite that never set a live
# dir. Default every suite to its own tmpfs live dir; a caller that already exports
# AUTOPILOT_LIVE_DIR (suites that assert on it) keeps theirs untouched. Removed by
# cleanup_test_tmp. resolveLiveDir only accepts tmpfs, hence /dev/shm (skipped when absent).
__TEST_OWN_LIVE_DIR=""
if [ -z "${AUTOPILOT_LIVE_DIR:-}" ] && [ -d /dev/shm ] && [ -w /dev/shm ]; then
  __TEST_OWN_LIVE_DIR="$(mktemp -d -p /dev/shm "autopilot-test-live-${TEST_NAME}-XXXXXX" 2>/dev/null || true)"
  if [ -n "$__TEST_OWN_LIVE_DIR" ]; then
    chmod 700 "$__TEST_OWN_LIVE_DIR"
    export AUTOPILOT_LIVE_DIR="$__TEST_OWN_LIVE_DIR"
  fi
fi

# Same class of leak, one layer up (2026-08-22 incident). HOOK_HOME above exists
# precisely because "~/.autopilot/* writes must be isolated", but HOME is only
# handed to hook children — a test that invokes scripts/*.sh directly still lets
# the SCRIPT resolve its store from the real os.homedir(). That is how
# dispatch-hetero.sh's seat_strike_capture wrote 46 fixture strike rows into the
# operator's ~/.autopilot/engine-capability/strikes.jsonl across three separate
# suites (dispatch-hetero, and the dispatch-lineage family found only on a second
# sweep). Patching suites one at a time kept missing one, so isolate the stores
# GLOBALLY here — the same reasoning, and the same fix, that TMPDIR got above.
# A suite needing a different store can still export its own after sourcing lib.sh
# (several do, for case-specific fixtures).
#
# Note this is a floor, not a substitute for asserting: a store env var that is set
# but never checked is indistinguishable from one that is ignored. Suites that
# actually dispatch also assert the real store's size is unchanged.
HOOK_ENGINE_CAPABILITY_DIR="$TEST_TMP/engine-capability"
HOOK_ENGINE_SCORECARD_DIR="$TEST_TMP/engine-scorecard"
mkdir -p "$HOOK_ENGINE_CAPABILITY_DIR" "$HOOK_ENGINE_SCORECARD_DIR"
export ENGINE_CAPABILITY_DIR="$HOOK_ENGINE_CAPABILITY_DIR"
export ENGINE_SCORECARD_DIR="$HOOK_ENGINE_SCORECARD_DIR"
# Hook tests never start the SessionStart price refresh (it would reach the network).
export AUTOPILOT_PRICES_FETCH=0
# A test that removes a runner from PATH on purpose must not fall back to the real ~/.local/bin/codex (or
# agy, grok, kimi) and spend money: the HOME lookup of scripts/lib/runner-fallback-bin.sh and runner-binary.js
# is off here. Only runner-fallback-bin.test.sh turns it on, with a fixture HOME.
export AUTOPILOT_RUNNER_HOME_FALLBACK=off
# ...and never read the operator's real price cache: it would make ladder order depend on the host.
export AUTOPILOT_PRICES_CACHE_DIR="$TEST_TMP/prices-cache"
# Existing tests point --endpoint at dead 127.0.0.1 ports with a stub runner; the pre-dispatch /models probe
# (scripts/lib/endpoint-probe.sh) is off here. Only endpoint-preprobe.test.sh turns it on, against fake servers.
export AUTOPILOT_ENDPOINT_PREPROBE=off

# scrub_session_env -- drop every session-identity variable a launching Claude Code session or
# foreman leaks into the test process. Rails resolve their child's parent id from this chain
# (scripts/lib/repo-identity.sh child_session_env_setup), so a suite whose output must not depend on
# who launched it calls this right after sourcing lib.sh. Suites that exercise the identity chain set
# their own values per command, after the call.
scrub_session_env() {
  unset AUTOPILOT_PARENT_SESSION_ID AUTOPILOT_CHILD_SESSION_ID AUTOPILOT_SESSION_ID CLAUDE_SESSION_ID CLAUDE_CODE_SESSION_ID
}

# The session-mode gate in dispatch-hetero.sh reads ${HOME}/.autopilot/session-mode when this
# is unset — i.e. the OPERATOR's markers. A live l5/l6 marker there turned every dispatch test
# red, and each stale marker cost the suite a node start per dispatch (2026-09-24: 20 expired
# markers, ~1,800 node calls in dispatch-hetero.test.sh alone). Point it at an empty
# per-suite directory; suites that exercise the gate pass their own directory per command.
export AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session-mode"

# BL-0180: the operator config (topology.exclude_seats, run_approval.mode, ...) is read from
# $AUTOPILOT_CONFIG_FILE (default ~/.autopilot/config.json) by resolve-dispatch-topology.js and
# run-approval.js, which ~100 suites reach through dispatch-hetero / dispatch-author /
# resolve-review-loop / dispatch-contract. Pin it to an empty per-suite `{}` so a host config can
# neither redden nor greenen a suite (BL-0179). run.sh pins the same for L1 and the non-lib.sh
# suites; a suite that exercises the config overwrites this file or re-exports the variable.
# BL-0181: hooks now honor this variable too, so the pin is the file a hook would read from the fake
# HOME ($HOOK_HOME/.autopilot/config.json): a suite that writes its config there keeps working.
mkdir -p "$HOOK_HOME/.autopilot"
export AUTOPILOT_CONFIG_FILE="$HOOK_HOME/.autopilot/config.json"
[ -e "$AUTOPILOT_CONFIG_FILE" ] || printf '{}\n' >"$AUTOPILOT_CONFIG_FILE"

write_mission_governance() {
  local target="$1"
  local mode="$2"
  node - "$REPO_ROOT/.claude/owner-kernel-governance.json" "$target" "$mode" <<'NODE'
const fs = require('fs');
const [source, target, mode] = process.argv.slice(2);
const value = JSON.parse(fs.readFileSync(source, 'utf8'));
value.mission_convergence = {
  schema_version: 1,
  enforcement_mode: mode,
  max_campaigns: 8,
  max_wall_seconds: 7200,
  max_tool_calls: 1000,
  max_engine_attempts: 100,
  max_external_wait_seconds: 600,
  max_canonical_changed_files: 100,
  max_output_bytes: 1000000,
  max_deliverables: 8,
  max_parallel: 3,
  max_batches: 4,
  max_graph_depth: 4,
  max_gate_attempts: 16,
  closure_ratio: 1,
  max_stagnant_campaigns: 2,
};
fs.writeFileSync(target, `${JSON.stringify(value, null, 2)}\n`);
NODE
}

# fresh_pace_fixture <src.json> <dst.json>: copy a pace fixture with every ISO timestamp shifted by
# (now - generated_at), so rows stay fresh (pace-select reads the real clock) while hours_to_reset and
# the ordering of seen_at/reset_at are preserved. A fixture frozen at a calendar date goes stale on its own.
fresh_pace_fixture() {
  node -e '
    const fs = require("node:fs");
    const p = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const d = Date.now() - Date.parse(p.generated_at);
    const iso = /^\d{4}-\d\d-\d\dT[\d:.]+Z$/;
    const shift = (v) => Array.isArray(v) ? v.map(shift)
      : (v && typeof v === "object") ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shift(x)]))
      : (typeof v === "string" && iso.test(v)) ? new Date(Date.parse(v) + d).toISOString() : v;
    fs.writeFileSync(process.argv[2], JSON.stringify(shift(p)));
  ' "$1" "$2"
}

# Put the stdin-transport adapter (lib/agy-stdin-adapter.js) in front of a legacy agy stub that
# reads its prompt from a `-p <prompt>` argv. Use for stubs that do not go through
# make_agy_stub_versioned (which already does this). Call after the stub body is complete.
make_agy_stdin_stub() {
  local stub="$1"
  mv "$stub" "${stub}.agy-implementation"
  printf '#!/usr/bin/env bash\nexec node %q %q "$@"\n' \
    "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/agy-stdin-adapter.js" "${stub}.agy-implementation" > "$stub"
  chmod +x "$stub"
}

# Promote an executable test double to the minimum agy CLI contract used by
# production dispatch: an exact version probe plus transparent delegation for
# every other invocation. Call this only after the fixture body is complete.
make_agy_stub_versioned() {
  local stub="$1"
  local implementation="${stub}.agy-implementation"
  mv "$stub" "$implementation"
  cat > "$stub" <<'STUB'
#!/usr/bin/env bash
if [ "${1:-}" = "--version" ]; then
  printf '1.1.10\n'
  exit 0
fi
if [ "${1:-}" = "models" ]; then
  # Model inventory is part of the minimum contract: the built-in --model default is an agy
  # *alias*, so every --model-less dispatch resolves it here. A fixture that answers `models`
  # needs a different inventory sets AGY_STUB_MODELS (delegating to the implementation is NOT an
  # option: these stubs commit files and print fixture JSON for every argv shape).
  # Two columns on purpose — real `agy models` prints "<id><TAB><Display Name>", and an id-only
  # fixture is exactly what hid the whole-line alias-matching bug until 2026-09-02.
  if [ -n "${AGY_STUB_MODELS:-}" ]; then
    printf '%s\n' "$AGY_STUB_MODELS"
    exit 0
  fi
  printf 'gemini-3.7-flash-high\tGemini 3.7 Flash (High)\n'
  printf 'gemini-3.7-flash-medium\tGemini 3.7 Flash (Medium)\n'
  printf 'gemini-3.7-flash-low\tGemini 3.7 Flash (Low)\n'
  exit 0
fi
exec node "__AGY_ADAPTER__" "${0}.agy-implementation" "$@"
STUB
  # The rails send the prompt on stdin (stream-json); the adapter decodes it for legacy stubs.
  sed -i "s#__AGY_ADAPTER__#$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/agy-stdin-adapter.js#" "$stub"
  chmod +x "$stub"
}

# Best-effort liveness sidecar: hold an exclusive flock on
# $TEST_TMP/.autopilot-live.lock for the lifetime of this test. This is what
# lets a standalone `*.test.sh` run survive hooks/tests/lib/suite-residue-reap.sh
# when it fires from a concurrently running suite in another shell — TEST_TMP
# carries no dispatch-worktree marker or lock of its own, so without this the
# reaper's lockless branch would `rm -rf` a live test's TEST_TMP out from under
# it. Entirely best-effort: any failure here (no flock, no free fd, etc.)
# leaves the test running exactly as before this lock was added.
#
# This `exec {fd}>>path` creates the lock FILE before the flock a few lines
# down acquires it — the reaper's age gate on this exact open->flock gap
# (AUTOPILOT_SUITE_REAP_MIN_AGE, hooks/tests/lib/suite-residue-reap.sh) is
# what makes this window safe rather than a race the reaper could win.
__TEST_LIVE_LOCK_PATH="$TEST_TMP/.autopilot-live.lock"
__TEST_LIVE_LOCK_FD=""
# NOTE: `exec {fd}>>path` with no command applies ALL its redirections
# (including a same-line `2>/dev/null`) PERMANENTLY to this shell — that
# would silently blackhole every later stderr in the test (assertion
# diagnostics, -x traces, everything). Wrapping the bare `exec` in a `{ ; }`
# group scopes the group's own `2>/dev/null` to the group only (restored
# after), while the fd the exec opens still escapes the group and persists,
# which is exactly the behavior wanted here.
if { exec {__TEST_LIVE_LOCK_FD}>>"$__TEST_LIVE_LOCK_PATH"; } 2>/dev/null; then
  if ! flock -n "$__TEST_LIVE_LOCK_FD" 2>/dev/null; then
    { exec {__TEST_LIVE_LOCK_FD}>&-; } 2>/dev/null || true
    __TEST_LIVE_LOCK_FD=""
  fi
else
  __TEST_LIVE_LOCK_FD=""
fi

# Short AF_UNIX-safe scratch dir (sun_path <= 108 bytes): tests whose sockets cannot live under
# the long TEST_TMP path allocate under $TEST_SHORT_TMP instead of hard-coding /tmp/<prefix>-.
# `apt.*` is a registered test-lockgated prefix (scripts/lib/tmp-residue-registry.json); it gets
# its OWN .autopilot-live.lock, held by this same shell, so suite-residue-reap.sh recovers it only
# after a kill -9. Allocated under the original TMPDIR when that is short, else /tmp.
# Best-effort like the sidecar above: on failure TEST_SHORT_TMP stays empty.
__TEST_SHORT_BASE="${__TEST_ORIG_TMPDIR:-/tmp}"
[ "${#__TEST_SHORT_BASE}" -le 24 ] && [ -w "$__TEST_SHORT_BASE" ] || __TEST_SHORT_BASE=/tmp
[ -w "$__TEST_SHORT_BASE" ] || __TEST_SHORT_BASE=/dev/shm
# Prefer a short run dir under the test root (keeps the `apt.*` lock-gated
# prefix); fall back to the short base above when the root is unwritable or
# too long. "Test root + /run-apt-XXXXXX" must fit in 40 chars: longer roots
# push sockets toward the 108-byte sun_path cap and listen() fails EINVAL.
__TEST_SHORT_ROOT_PATH="$(autopilot_test_root)"
__TEST_SHORT_ROOT_LEN=$((${#__TEST_SHORT_ROOT_PATH} + 15))
TEST_SHORT_TMP=""
if [ "$__TEST_SHORT_ROOT_LEN" -le 40 ]; then
  TEST_SHORT_TMP="$(alloc_run_tmp apt 2>/dev/null)" || TEST_SHORT_TMP=""
fi
if [ -n "$TEST_SHORT_TMP" ]; then
  case "$(realpath -m -- "$TEST_SHORT_TMP" 2>/dev/null)" in
    "$(realpath -m -- "$(autopilot_test_root)" 2>/dev/null)"/*) ;;
    *) TEST_SHORT_TMP="" ;;
  esac
fi
# Fallback dir (short base): outside the test root, so rm_run_tmp refuses it.
# Record the exact mktemp path so cleanup deletes only that one dir.
__TEST_SHORT_FALLBACK=""
[ -n "$TEST_SHORT_TMP" ] || TEST_SHORT_TMP="$(mktemp -d "$__TEST_SHORT_BASE/apt.XXXXXX" 2>/dev/null)" || TEST_SHORT_TMP=""
if [ -n "$TEST_SHORT_TMP" ]; then
  case "$(realpath -m -- "$TEST_SHORT_TMP" 2>/dev/null)" in
    "$(realpath -m -- "$(autopilot_test_root)" 2>/dev/null)"/*) ;;
    *) __TEST_SHORT_FALLBACK="$TEST_SHORT_TMP" ;;
  esac
fi
__TEST_SHORT_LOCK_FD=""
if [ -n "$TEST_SHORT_TMP" ]; then
  if { exec {__TEST_SHORT_LOCK_FD}>>"$TEST_SHORT_TMP/.autopilot-live.lock"; } 2>/dev/null; then
    flock -n "$__TEST_SHORT_LOCK_FD" 2>/dev/null || { { exec {__TEST_SHORT_LOCK_FD}>&-; } 2>/dev/null || true; __TEST_SHORT_LOCK_FD=""; }
  else
    __TEST_SHORT_LOCK_FD=""
  fi
  export TEST_SHORT_TMP
fi

# bash's EXIT trap is inherited into every subshell forked after it is set —
# including command-substitution subshells like `OUT="$(... bash "$SCRIPT" ...)"`,
# which every test case here uses to invoke the script under test. Each such
# subshell keeps the SAME $$ as the top-level test process (only $BASHPID
# changes per fork), so when the subshell finishes, bash reruns the inherited
# EXIT trap THERE too — and an unguarded `rm -rf "$TEST_TMP"` wipes the whole
# sandbox out from under the still-running top-level test the moment its first
# command substitution returns, well before the test script itself exits. That
# is the root cause of the "TEST_TMP disappears partway through the suite"
# cascade (repo dir gone → MODULE_NOT_FOUND on the node preload, starting at
# whichever test first backgrounds/kills a process inside a subshell). Record
# the top-level BASHPID before any subshell can fork and only clean up when
# the trap fires in that exact process.
__TEST_TOP_BASHPID="$BASHPID"
cleanup_test_tmp() {
  [ "$BASHPID" = "$__TEST_TOP_BASHPID" ] || return 0
  if [ -n "$__TEST_LIVE_LOCK_FD" ]; then
    { exec {__TEST_LIVE_LOCK_FD}>&-; } 2>/dev/null || true
  fi
  if [ -n "$__TEST_SHORT_LOCK_FD" ]; then
    { exec {__TEST_SHORT_LOCK_FD}>&-; } 2>/dev/null || true
  fi
  # TEST_SHORT_TMP under the test root goes through the guarded rm. A
  # short-base fallback dir lives outside the root, so rm_run_tmp refuses
  # it; delete only the exact path recorded at allocation, and only if it
  # is still that same real directory (empty / symlink / changed: keep).
  if [ -n "${__TEST_SHORT_FALLBACK:-}" ] && [ "$__TEST_SHORT_FALLBACK" = "$TEST_SHORT_TMP" ]; then
    if [ -n "$__TEST_SHORT_FALLBACK" ] && [ ! -L "$__TEST_SHORT_FALLBACK" ] && [ -d "$__TEST_SHORT_FALLBACK" ] \
       && [ "$(realpath -m -- "$__TEST_SHORT_FALLBACK" 2>/dev/null)" = "$(realpath -m -- "$TEST_SHORT_TMP" 2>/dev/null)" ]; then
      chmod -R u+w "$__TEST_SHORT_FALLBACK" 2>/dev/null || true
      rm -rf -- "$__TEST_SHORT_FALLBACK"
    fi
  elif [ -n "$TEST_SHORT_TMP" ]; then
    rm_run_tmp "$TEST_SHORT_TMP" || true
  fi
  [ -n "$__TEST_OWN_LIVE_DIR" ] && rm -rf "$__TEST_OWN_LIVE_DIR"
  # TEST_TMP under the test root goes through the guarded rm only (never
  # fall back to an unguarded delete of a root child). A fallback-root
  # TEST_TMP is this process's own mktemp dir and is removed plainly.
  case "$(realpath -m -- "$TEST_TMP" 2>/dev/null)" in
    "$(realpath -m -- "$(autopilot_test_root)" 2>/dev/null)"/*)
      rm_run_tmp "$TEST_TMP" || true ;;
    *)
      chmod -R u+w "$TEST_TMP" 2>/dev/null || true
      rm -rf "$TEST_TMP" ;;
  esac
}
# Worktree parent pin: resolve-repo-placement.js defaults to /fast/<user>/hetero-wt, so a suite that sandboxes the repo but
# not this parent littered the real host root (4990 dirs). Default it under TEST_TMP; the resolver fails when a test marker is
# set and the parent resolves outside these roots. A suite may re-export AUTOPILOT_FAST_ROOT (under TEST_TMP) or "off".
export AUTOPILOT_TEST_TMP_ROOTS="$TEST_TMP${TEST_SHORT_TMP:+:$TEST_SHORT_TMP}"
if [ "${AUTOPILOT_FAST_ROOT:-}" != "off" ]; then mkdir -p "$TEST_TMP/fast-root"; export AUTOPILOT_FAST_ROOT="$TEST_TMP/fast-root"; fi
trap cleanup_test_tmp EXIT

# make_pre_tree <dir>: build a repo-shaped tree under <dir> (inside TEST_TMP) so a pre-change
# script `git show`n into <dir>/scripts/ resolves its __dirname-relative requires (../src,
# ./lib/..., ../hooks) through symlinks back to REPO_ROOT. Keeps the pre file OUT of the real
# scripts/ dir, where check-claude-md-inventory.js (readdirSync) and
# sync-codex-plugin-skills.sh --check (diff -qr) would see it and go red for sibling suites.
make_pre_tree() {
  local dir="$1" e b
  mkdir -p "$dir/scripts"
  for e in "$REPO_ROOT"/* "$REPO_ROOT"/.[!.]*; do
    [ -e "$e" ] || continue
    b="$(basename "$e")"
    case "$b" in scripts|.git) continue ;; esac
    ln -sfn "$e" "$dir/$b"
  done
  for e in "$REPO_ROOT"/scripts/*; do
    [ -e "$e" ] || continue
    ln -sfn "$e" "$dir/scripts/$(basename "$e")"
  done
}

# Some legacy dispatch integration tests exercise behavior after the engine-admission
# precondition. Production now projects every disk scorecard pass as provisional, so
# those tests use a process-local Node preload to preserve their downstream coverage.
# This helper changes only the calling test's NODE_OPTIONS; production exposes no
# bypass flag, environment switch, or serializable authority format.
enable_legacy_scorecard_test_projection() {
  local preload="$TEST_TMP/legacy-scorecard-test-projection.cjs"
  cat > "$preload" <<'NODE'
'use strict';
const path = require('path');
const childProcess = require('child_process');
const originalSpawnSync = childProcess.spawnSync;

childProcess.spawnSync = function projectedSpawnSync(command, args, options) {
  const result = originalSpawnSync.call(this, command, args, options);
  if (!Array.isArray(args) || args.length < 2
      || path.basename(String(args[0])) !== 'engine-scorecard.js'
      || args[1] !== 'current' || result.status !== 0) {
    return result;
  }
  try {
    const rows = JSON.parse(String(result.stdout || ''));
    if (!Array.isArray(rows)) return result;
    const projected = rows.map((row) => (
      row && row.status === 'provisional' && row.observed_status === 'qualified'
        ? { ...row, status: 'qualified' }
        : row
    ));
    return { ...result, stdout: `${JSON.stringify(projected)}\n` };
  } catch {
    return result;
  }
};
NODE
  if [ -n "${NODE_OPTIONS:-}" ]; then
    export NODE_OPTIONS="$NODE_OPTIONS --require=$preload"
  else
    export NODE_OPTIONS="--require=$preload"
  fi
}

# Mutation helpers for negative controls. A mutation whose anchor no longer matches the product text
# leaves the "mutant" identical to the original, and the control built on it silently passes for the
# wrong reason. These fail loudly instead. A miss is also appended to $TEST_TMP/.mutation-miss, which
# finalize_test turns into a failure, so a miss inside $( ) (where fail() only reaches the subshell's
# own list) still fails the suite.
__mutation_miss() {
  fail "$1"
  [ -n "${TEST_TMP:-}" ] && printf '%s\n' "$1" >> "$TEST_TMP/.mutation-miss"
  return 1
}
# One sed command per call. The helpers apply the expression with the real sed, once, so sed's own semantics
# decide what it does; they only refuse anything that is not recognisably ONE command, because a mutation
# made of several commands can hide a missed anchor behind a hit (whole-file comparison). To mutate with
# several commands, call the helper once per command (sed_mutant for the first, sed_mutate on the result for
# the rest). Refused: -f, more than one -e / script argument, a newline in the expression, and any shape other
# than   [ADDR]s<d>RE<d>REPL<d>[flags]   |   ADDR d   |   ADDR p   |   [ADDR]{i|a|c} text
# where ADDR is N, $, /re/, N,M, N,$, 0,/re/ or /re/,/re/ and the s command has exactly three unescaped
# delimiters (so `s/a/b/s/b/c/`, `s/a/b/;d` and `/x/{...}` are all refused rather than guessed).
__sed_one_command() { # <expr>: 0 if it is a single recognisable command
  local e="$1" rest had_addr=0 p
  local RE='/([^/\\]|\\.)*/'
  [[ "$e" != *$'\n'* ]] || return 1
  rest="$e"
  # address: the first of these prefixes that matches (checked in this order, longest forms first)
  for p in "^(0|[0-9]+),${RE}" "^${RE},${RE}" "^[0-9]+,([0-9]+|\\\$)" "^${RE}" "^[0-9]+" '^\$'; do
    if [[ "$e" =~ $p ]]; then rest="${e:${#BASH_REMATCH[0]}}"; had_addr=1; break; fi
  done
  rest="${rest#"${rest%%[![:space:]]*}"}"
  case "$rest" in
    d|p) [ "$had_addr" = 1 ]; return $? ;;
    [iac]\\*|[iac]\ *|[iac]) return 0 ;;
    s?*)
      local d="${rest:1:1}" i n=0 ch last=-1 body="${rest:2}"
      case "$d" in '\'|' ') return 1 ;; esac
      for (( i = 0; i < ${#body}; i++ )); do
        ch="${body:i:1}"
        if [ "$ch" = '\' ]; then i=$((i + 1)); continue; fi
        if [ "$ch" = "$d" ]; then n=$((n + 1)); last=$i; fi
      done
      [ "$n" -eq 2 ] || return 1
      [[ "${body:last+1}" =~ ^[gpIiMm0-9]*$ ]] ;;
    *) return 1 ;;
  esac
}
# __sed_apply <work-file> <label> <sed args...>: validate that the args are ONE command, apply it to the
# work file in place with the real sed, and require sed to succeed and the file to change.
__sed_apply() {
  local f="$1" label="$2" a expr="" nexpr=0 before after rc; shift 2
  local -a opts=()
  while [ "$#" -gt 0 ]; do
    a="$1"; shift
    case "$a" in
      -e) expr="${1-}"; nexpr=$((nexpr + 1)); shift ;;
      -E|-r|-s|--posix|--regexp-extended) opts+=("$a") ;;
      -f|--file) __mutation_miss "$label: sed -f is not supported (one sed command per call)"; return 1 ;;
      -*) __mutation_miss "$label: unsupported sed option '$a'"; return 1 ;;
      *) expr="$a"; nexpr=$((nexpr + 1)) ;;
    esac
  done
  [ "$nexpr" -eq 1 ] || { __mutation_miss "$label: exactly one sed command per call, got $nexpr: split it into separate calls"; return 1; }
  __sed_one_command "$expr" || { __mutation_miss "$label: not a single recognisable sed command (one command per call, split it): $expr"; return 1; }
  before="$(cksum < "$f")"
  sed -i "${opts[@]}" -e "$expr" "$f"; rc=$?
  [ "$rc" -eq 0 ] || { __mutation_miss "$label: sed exited $rc on '$expr'"; return 1; }
  after="$(cksum < "$f")"
  if [ "$before" = "$after" ]; then __mutation_miss "$label: mutation did not hit (anchor drifted): sed -e '$expr'"; return 1; fi
}
# sed_mutate <file> <one sed command>: in-place; fails when the file is missing, the args are not one command,
# sed fails, or the file does not change.
sed_mutate() {
  local f="$1"; shift
  [ -f "$f" ] || { __mutation_miss "mutation target file missing: $f"; return 1; }
  __sed_apply "$f" "sed_mutate $f" "$@"
}
# sed_mutant <src> <dest> <one sed command>: dest = src with the command applied. Refuses (before any rm or
# write) when src is missing or src and dest resolve to the same path; dest must end as a regular file that
# differs from src.
sed_mutant() {
  local src="$1" dest="$2" rs rd; shift 2
  [ -f "$src" ] || { __mutation_miss "mutation source file missing: $src"; return 1; }
  rs="$(realpath -- "$src" 2>/dev/null)" && rd="$(realpath -m -- "$dest" 2>/dev/null)" \
    || { __mutation_miss "sed_mutant: cannot resolve $src / $dest to compare them"; return 1; }
  [ "$rs" != "$rd" ] || { __mutation_miss "sed_mutant: source and destination are the same file ($src)"; return 1; }
  rm -f "$dest"
  cp "$src" "$dest" || { __mutation_miss "sed_mutant: cannot copy $src to $dest"; return 1; }
  __sed_apply "$dest" "sed_mutant $src" "$@" || return 1
  if [ ! -f "$dest" ]; then __mutation_miss "sed_mutant: $dest is not a regular file"; return 1; fi
  if cmp -s "$src" "$dest"; then __mutation_miss "sed_mutant: result identical to $src"; return 1; fi
}

# Assertion bookkeeping for the run.sh summary.
__TEST_PASS_COUNT=0
__TEST_FAIL_MSGS=()

fail() {
  echo "FAIL [$TEST_NAME] $*" >&2
  __TEST_FAIL_MSGS+=("$*")
}

# require_under_test_tmp <path>
# Stop a later `git -C "$path"` from falling through to the current directory
# when setup failed and left the path empty. Exits the process (a subshell
# call must not continue). Does not run git.
require_under_test_tmp() {
  local path="${1-}" real base
  if [ -z "$path" ]; then
    echo "require_under_test_tmp: path is empty" >&2
    exit 1
  fi
  if [ ! -d "$path" ]; then
    echo "require_under_test_tmp: path is not an existing directory: $path" >&2
    exit 1
  fi
  real="$(realpath "$path")" || { echo "require_under_test_tmp: realpath failed for $path" >&2; exit 1; }
  base="$(realpath "$TEST_TMP")" || { echo "require_under_test_tmp: realpath failed for TEST_TMP" >&2; exit 1; }
  case "$real" in
    "$base"/*) ;;
    *)
      echo "require_under_test_tmp: realpath $real is not strictly under TEST_TMP ($base)" >&2
      exit 1
      ;;
  esac
}

assert_eq() {
  # assert_eq <actual> <expected> <msg>
  if [ "$1" = "$2" ]; then
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
  else
    fail "${3:-assert_eq}: expected '$2', got '$1'"
  fi
}

assert_neq() {
  if [ "$1" != "$2" ]; then
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
  else
    fail "${3:-assert_neq}: expected != '$2', got '$1'"
  fi
}

assert_contains() {
  # assert_contains <haystack> <needle> <msg>
  case "$1" in
    *"$2"*) __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)) ;;
    *)      fail "${3:-assert_contains}: '$2' not found in output" ;;
  esac
}

assert_not_contains() {
  case "$1" in
    *"$2"*) fail "${3:-assert_not_contains}: unexpected '$2' in output" ;;
    *)      __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)) ;;
  esac
}

assert_file_exists() {
  if [ -e "$1" ]; then
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
  else
    fail "${2:-assert_file_exists}: $1 does not exist"
  fi
}

assert_file_absent() {
  if [ ! -e "$1" ]; then
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
  else
    fail "${2:-assert_file_absent}: $1 exists but should not"
  fi
}

assert_exit_code() {
  # assert_exit_code <actual> <expected> <msg>
  if [ "$1" = "$2" ]; then
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
  else
    fail "${3:-assert_exit_code}: expected exit $2, got $1"
  fi
}

# JSON-parsing assertions (json_field / assert_json / assert_not_json).
. "$(dirname "${BASH_SOURCE[0]}")/lib/json-assert.sh"

assert_retention_record() {
  # assert_retention_record <worktree> <reason> <lease-hours> <msg>
  # R1: a rail that KEEPS a worktree stamps its schema-2 marker with why + until when, and the
  # stamped marker still passes the ownership validator the reapers use.
  local wt="$1" reason="$2" hours="$3" msg="$4" m exp now
  m="$wt/.autopilot-worktree"
  if grep -qx "retention_reason=$reason" "$m" 2>/dev/null; then
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
  else
    fail "$msg: marker lacks retention_reason=$reason ($(tr '\n' ' ' < "$m" 2>/dev/null))"
  fi
  exp="$(sed -n 's/^retention_expires_at=//p' "$m" 2>/dev/null)"; now="$(date +%s)"
  if [[ "$exp" =~ ^[0-9]+$ ]] && [ "$exp" -ge $((now + hours * 3600 - 900)) ] && [ "$exp" -le $((now + hours * 3600 + 60)) ]; then
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
  else
    fail "$msg: retention_expires_at=$exp not ~now+${hours}h"
  fi
  if bash -c '. "$1"; _wt_read_schema2_marker "$2"' _ "$REPO_ROOT/scripts/lib/worktree-reap.sh" "$m"; then
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
  else
    fail "$msg: stamped marker fails _wt_read_schema2_marker"
  fi
}

# run_hook <hook-relative-path> [<stdin>]
# Captures into __RUN_STDOUT, __RUN_STDERR, __RUN_EXIT. Uses sandboxed HOME.
run_hook() {
  local hook="$1"
  local stdin_content="${2:-}"
  local stdout_file="$TEST_TMP/.stdout.$$"
  local stderr_file="$TEST_TMP/.stderr.$$"
  local cmd_exit

  case "$hook" in
    *.js)
      if [ -n "$stdin_content" ]; then
        HOME="$HOOK_HOME" TMPDIR="$HOOK_TMPDIR" CLAUDE_PLUGIN_ROOT="$REPO_ROOT" \
          node "$HOOKS_DIR/$hook" >"$stdout_file" 2>"$stderr_file" <<< "$stdin_content"
      else
        HOME="$HOOK_HOME" TMPDIR="$HOOK_TMPDIR" CLAUDE_PLUGIN_ROOT="$REPO_ROOT" \
          node "$HOOKS_DIR/$hook" >"$stdout_file" 2>"$stderr_file" </dev/null
      fi
      ;;
    *.sh)
      if [ -n "$stdin_content" ]; then
        HOME="$HOOK_HOME" TMPDIR="$HOOK_TMPDIR" CLAUDE_PLUGIN_ROOT="$REPO_ROOT" \
          bash "$HOOKS_DIR/$hook" >"$stdout_file" 2>"$stderr_file" <<< "$stdin_content"
      else
        HOME="$HOOK_HOME" TMPDIR="$HOOK_TMPDIR" CLAUDE_PLUGIN_ROOT="$REPO_ROOT" \
          bash "$HOOKS_DIR/$hook" >"$stdout_file" 2>"$stderr_file" </dev/null
      fi
      ;;
    *)
      fail "run_hook: unsupported hook extension: $hook"
      __RUN_STDOUT=""; __RUN_STDERR=""; __RUN_EXIT=255
      return
      ;;
  esac
  cmd_exit=$?
  __RUN_STDOUT=$(cat "$stdout_file")
  __RUN_STDERR=$(cat "$stderr_file")
  __RUN_EXIT=$cmd_exit
  rm -f "$stdout_file" "$stderr_file"
}

# setup_sync_version_sandbox <sandbox-dir>
# Materialises a self-contained mini-repo so sync-version.js can be invoked
# WITHOUT touching the live repo's manifest files. sync-version uses
# `path.resolve(__dirname, '..')` to find REPO_ROOT, so by copying the script
# into <sandbox-dir>/scripts/ and the tracked mirrors into the sandbox at the
# same relative paths, the script edits the sandbox copies.
#
# Echoes the sandbox script's full path. Caller can pass it to `node`.
#
# Files mirrored. sync-version's editPlan writes manifest versions and description
# fragments where it owns them; README.md = version badge only. README.md +
# hooks/README.md are still copied so round-trip / dry-run can assert byte-identity
# where appropriate — the hooks badge + hooks/README tier tables are owned by
# check-hook-inventory.js, NOT sync-version, so they must stay untouched:
#   - .claude-plugin/plugin.json   (canonical)
#   - plugin.json                  (root mirror)
#   - .claude-plugin/marketplace.json
#   - platforms/codex/plugin/.codex-plugin/plugin.json
#   - README.md                    (version badge; hooks badge NOT sync-version's)
#   - hooks/README.md              (untouched by sync-version; byte-identity guard)
setup_sync_version_sandbox() {
  local sandbox="$1"
  mkdir -p "$sandbox/.claude-plugin" "$sandbox/scripts" "$sandbox/hooks" "$sandbox/platforms/codex/plugin/.codex-plugin" "$sandbox/platforms/codex/.agents/plugins"
  mkdir -p "$sandbox/scripts/lib"
  cp "$REPO_ROOT/scripts/sync-version.js"        "$sandbox/scripts/sync-version.js"
  cp "$REPO_ROOT/scripts/lib/semver.js"          "$sandbox/scripts/lib/semver.js"
  cp "$REPO_ROOT/.claude-plugin/plugin.json"     "$sandbox/.claude-plugin/plugin.json"
  cp "$REPO_ROOT/.claude-plugin/marketplace.json" "$sandbox/.claude-plugin/marketplace.json"
  cp "$REPO_ROOT/plugin.json"                    "$sandbox/plugin.json"
  cp "$REPO_ROOT/platforms/codex/plugin/.codex-plugin/plugin.json" "$sandbox/platforms/codex/plugin/.codex-plugin/plugin.json"
  cp "$REPO_ROOT/platforms/codex/.agents/plugins/marketplace.json" "$sandbox/platforms/codex/.agents/plugins/marketplace.json"
  cp "$REPO_ROOT/README.md"                      "$sandbox/README.md"
  cp "$REPO_ROOT/hooks/README.md"                "$sandbox/hooks/README.md"
  echo "$sandbox/scripts/sync-version.js"
}

# ---------------------------------------------------------------------------
# Timing helpers (load-sensitive test windows under --parallel contention)
# ---------------------------------------------------------------------------
# AUTOPILOT_TEST_TIMING_FACTOR: positive integer multiplier (default 1).
# factor=1 keeps serial timings byte-identical to the historical suite;
# raise under CPU load to widen upper-bound margins and poll timeouts.
_AUTOPILOT_TEST_TIMING_FACTOR_RAW="${AUTOPILOT_TEST_TIMING_FACTOR:-1}"
case "$_AUTOPILOT_TEST_TIMING_FACTOR_RAW" in
  ''|*[!0-9]*) AUTOPILOT_TEST_TIMING_FACTOR=1 ;;
  0)           AUTOPILOT_TEST_TIMING_FACTOR=1 ;;
  *)           AUTOPILOT_TEST_TIMING_FACTOR="$_AUTOPILOT_TEST_TIMING_FACTOR_RAW" ;;
esac
unset _AUTOPILOT_TEST_TIMING_FACTOR_RAW

# test_timing_scale <base_int>
# Echoes base_int * factor (integer arithmetic). Never smaller than base_int
# (floor is implicit in bash $(( )); overflow / zero-factor clamp to base).
test_timing_scale() {
  local base="${1:?test_timing_scale: base_int required}"
  local factor="${AUTOPILOT_TEST_TIMING_FACTOR:-1}"
  local scaled=$(( base * factor ))
  if [ "$scaled" -lt "$base" ]; then
    scaled=$base
  fi
  printf '%s\n' "$scaled"
}

# poll_until <timeout_secs> <shell-cmd...>
# Re-evaluate the command every ~0.1s until it exits 0 (return 0) or the
# (timing-factor-scaled) timeout elapses (return 1). Dependency-free (bash +
# sleep). Safe under `set -uo pipefail`: a failing command is expected while
# waiting and does not abort the helper.
poll_until() {
  local timeout_base="${1:?poll_until: timeout_secs required}"
  shift
  if [ "$#" -lt 1 ]; then
    echo "poll_until: command required" >&2
    return 1
  fi
  local timeout
  timeout="$(test_timing_scale "$timeout_base")"
  local start now
  start=$(date +%s)
  while true; do
    if "$@"; then
      return 0
    fi
    now=$(date +%s)
    if [ $(( now - start )) -ge "$timeout" ]; then
      return 1
    fi
    sleep 0.1
  done
}

# Hermetic D4 strict-roster fixture (provider-readiness-consumer + autopilot-cli).
# Roster names ONLY the six STRICT_L5_PROVIDER_POLICY tuples. Scorecard rows are
# written via the real engine-scorecard.js record CLI into TEST_TMP — never the
# host capability dir. Caller exports REVIEW_LOOP_CONFIG_OVERRIDE /
# ENGINE_SCORECARD_DIR; the helper only sets HERMETIC_REVIEW_LOOP_CFG and
# HERMETIC_SCORECARD_DIR.
write_d4_strict_roster_fixture() {
  HERMETIC_REVIEW_LOOP_CFG="$TEST_TMP/hermetic-review-loop-config.md"
  HERMETIC_SCORECARD_DIR="$TEST_TMP/hermetic-scorecard"
  mkdir -p "$HERMETIC_SCORECARD_DIR"
  cat > "$HERMETIC_REVIEW_LOOP_CFG" <<'CFG'
- override: reviewer | until 2099-01-01 | test fixture seat
- reviewer_engine: MiniMax-M3
- reviewer_effort: high
- reviewer_runner: cc-shim
- reviewer_endpoint: minimax
- reviewer_limitation: minimax-false-central-claim-5-of-6
- reviewer_limitation_required: true
- override: implementer | until 2099-01-01 | test fixture seat
- implementer_engine: grok-4.7
- implementer_effort: high
- implementer_runner: grok
- override: verification_author | until 2099-01-01 | test fixture seat
- verification_author_present: true
- verification_author_engine: GLM-5.3
- verification_author_runner: cc-shim
- verification_author_effort: high
- verification_author_endpoint: glm
- override: qc_panel | until 2099-01-01 | test fixture seat
- qc_panel: gpt-6.1-sol, GLM-5.3, MiniMax-M3
- qc_panel_runners: codex, cc-shim, cc-shim
- qc_panel_efforts: max, high, high
- qc_panel_endpoints: @none, glm, minimax
- qc_panel_aggregation: union-on-verified-critical
- min_panel_size: 3
- provider_readiness_receipt_ttl_seconds: 300
- provider_readiness_fallback_family_constraint: different
CFG
  _hermetic_scorecard_row() {
    local engine="$1" runner="$2" family="$3" role="$4"
    local rec="$HERMETIC_SCORECARD_DIR/rec-${role}-${engine}.json"
    cat > "$rec" <<JSON
{"engine":"${engine}","runner":"${runner}","family":"${family}","role":"${role}","model_version":"v1","version_source":"manual","corpus_version":"c@1","harness_version":"h@1","runner_version":"rv1","prompt_config_hash":"ph","date":"2026-06-30","quality":{"corpus_pass":"10/10","false_pass_critical":0,"specificity":"3/3"},"capability_score":0.9,"cost":{"source":"manual","usd_per_mtok_input":0.0,"usd_per_mtok_output":0.0},"latency":{"sample_wall_time_s":0},"status":"qualified","qualified_at":"2026-06-30"}
JSON
    ENGINE_SCORECARD_DIR="$HERMETIC_SCORECARD_DIR" node "$REPO_ROOT/scripts/engine-scorecard.js" record --file "$rec" >/dev/null
  }
  _hermetic_scorecard_row grok-4.7 grok xai implementer
  _hermetic_scorecard_row MiniMax-M3 cc-shim minimax reviewer
  _hermetic_scorecard_row GLM-5.3 cc-shim zhipu verification_author
}

# Prefer a node on PATH that can load .ts via native type stripping. A PATH that
# puts a non-TS node first (e.g. /usr/bin ahead of a user install) would otherwise
# turn ERR_UNKNOWN_FILE_EXTENSION into a false "N expectations red" count when a
# suite merges the driver's stderr into stdout. Echoes the absolute path, or
# returns 1 when none on PATH can load TypeScript.
# Probe: process.features.typescript is "strip"/"transform" when built-in stripping
# is available, and false on a node built without it.
pick_ts_node() {
  local p c feat
  local oifs="$IFS"
  IFS=:
  for p in $PATH; do
    IFS="$oifs"
    c="${p}/node"
    [ -x "$c" ] || continue
    feat="$("$c" -p 'process.features.typescript' 2>/dev/null)" || continue
    case "$feat" in
      strip|transform) printf '%s\n' "$c"; return 0 ;;
    esac
  done
  IFS="$oifs"
  return 1
}

# Put pick_ts_node()'s binary first on PATH via a one-entry bin dir under TEST_TMP.
# Suites that import real mods/live/*.ts must call this after sourcing lib.sh.
prefer_ts_node() {
  local n bin
  n="$(pick_ts_node)" || { fail "need a Node that can load .ts (type stripping); none on PATH"; return 1; }
  bin="$TEST_TMP/ts-node-bin"
  mkdir -p "$bin"
  ln -sfn "$n" "$bin/node"
  export PATH="$bin:$PATH"
}

# First PATH entry that holds both node and npm (install-opencode preflights both).
# Echoes the directory, or returns 1.
pick_node_npm_dir() {
  local p
  local oifs="$IFS"
  IFS=:
  for p in $PATH; do
    IFS="$oifs"
    if [ -x "${p}/node" ] && [ -x "${p}/npm" ]; then
      printf '%s\n' "$p"
      return 0
    fi
  done
  IFS="$oifs"
  return 1
}

# Sentinel for real runner CLIs: grok, codex, agy, opencode, kimi found on PATH are replaced by stubs that exit 97 and
# append their name to $CLI_SENTINEL_MARKER. A suite calls install_cli_sentinels once after sourcing this lib; the
# intended stubs are always passed by explicit path (--agy-bin ...), which PATH does not affect. finalize_test then fails
# the suite if the marker exists, so a fixture that forgot to pin its runner goes red instead of spending money.
install_cli_sentinels() {
  local d="$TEST_TMP/cli-sentinel-bin" n
  mkdir -p "$d"
  CLI_SENTINEL_MARKER="$TEST_TMP/real-cli-marker"
  export CLI_SENTINEL_MARKER
  for n in grok codex agy opencode kimi; do
    printf '#!/bin/sh\nprintf "%%s\\n" "%s" >> "%s"\nexit 97\n' "$n" "$CLI_SENTINEL_MARKER" > "$d/$n"
    chmod +x "$d/$n"
  done
  export PATH="$d:$PATH"
}

# Call once at end of each *.test.sh file.
# Terminates the suite — it EXITS, it does not return. Anything appended after
# the finalize_test call never runs, and the suite still reports PASS, so a new
# case parked below it is invisible rather than failing. Insert new cases ABOVE
# the call, and confirm each one can actually go red before trusting it.
finalize_test() {
  if [ -s "${TEST_TMP:-/nonexistent}/.mutation-miss" ]; then
    fail "mutation anchor missed (recorded by sed_mutate/sed_mutant): $(head -c 300 "$TEST_TMP/.mutation-miss" | tr '\n' ' ')"
  fi
  if [ -s "${FLEET_SENTINEL_DIR:-/nonexistent}/outbound" ]; then
    fail "the real fleet courier would have received: $(head -c 300 "$FLEET_SENTINEL_DIR/outbound" | tr '\n' ' ') (point AUTOPILOT_FLEET_BIN at a stub)"
  fi
  if [ -n "${CLI_SENTINEL_MARKER:-}" ] && [ -e "$CLI_SENTINEL_MARKER" ]; then
    fail "a real runner CLI was invoked (sentinel marker): $(tr '\n' ' ' < "$CLI_SENTINEL_MARKER")"
  fi
  if [ "${#__TEST_FAIL_MSGS[@]}" -eq 0 ]; then
    echo "PASS [$TEST_NAME] $__TEST_PASS_COUNT assertions"
    exit 0
  else
    echo "FAIL [$TEST_NAME] $__TEST_PASS_COUNT passed, ${#__TEST_FAIL_MSGS[@]} failed" >&2
    for msg in "${__TEST_FAIL_MSGS[@]}"; do echo "      - $msg" >&2; done
    exit 1
  fi
}

# Hermetic stand-in for the operator's standing pin on the dogfood implementer seat.
# .claude/review-loop-config.md (and hooks/tests/fixtures/review-loop-config.frozen-2026-09-13.md)
# name implementer cursor-grok-4.6-low @ cursor (2026-09-12 operator ruling, paywall), a runner
# with no earned qualification, so the resolver admits it ONLY through a standing pin in the
# capability store. Tests that resolve either config must not depend on the host holding that
# pin: this exports ENGINE_CAPABILITY_DIR to an isolated store (default: lib.sh's per-test
# store) and writes the pin there. The tuple is literal — it must equal the config's
# implementer_* fields, so an unreviewed seat edit still reds the suites that resolve it.
seed_dogfood_implementer_pin() {
  local store="${1:-$HOOK_ENGINE_CAPABILITY_DIR}"
  mkdir -p "$store"
  export ENGINE_CAPABILITY_DIR="$store"
  node "$REPO_ROOT/scripts/engine-capability-state.js" pin-seat \
    --engine cursor-grok-4.6-low --runner cursor --role implementer --effort low \
    --endpoint @none --reason "hermetic stand-in for the 2026-09-12 operator pin (lib.sh)" \
    --operator lib.sh --store "$store" >/dev/null \
    || { echo "seed_dogfood_implementer_pin: pin-seat failed for $store" >&2; return 1; }
}

# repo-residue-sweep keeps a worktree with activity in the last 24h out of every removal path; fixtures here are all brand new, so
# the existing suites turn that guard off and residue-recent-activity.test.sh turns it back on.
export AUTOPILOT_RESIDUE_RECENT_HOURS=0

# make_fake_proc — a complete fake /proc for the sweep's AUTOPILOT_RESIDUE_PROC_ROOT; sets FAKE_PROC.
# A self row and one pid whose ns is the self/ns dir itself (the fake root identifies a namespace by
# the ns directory). Without stat, cmdline, exe, fd/ and maps the rule treats the fake process as
# unreadable (-> needs_root_query), which is the host-dependent outcome fixtures must not rely on;
# mountinfo is a byte copy of the real own table, so the foreign-mount check passes and the rest of
# the rule (private ancestor, root query) decides without depending on this host's process table.
make_fake_proc() {
  FAKE_PROC="${FAKE_PROC:-$TEST_TMP/fake-proc}"
  [ -d "$FAKE_PROC/1" ] && return 0
  mkdir -p "$FAKE_PROC/self/ns" "$FAKE_PROC/1" || return 1
  cp /proc/self/mountinfo "$FAKE_PROC/self/mountinfo" || return 1
  cp /proc/self/mountinfo "$FAKE_PROC/1/mountinfo" || return 1
  local uid; uid="$(id -u)"
  printf 'Name:\tfake\nState:\tS (sleeping)\nUid:\t%s\t%s\t%s\t%s\n' "$uid" "$uid" "$uid" "$uid" > "$FAKE_PROC/1/status"
  printf '123 (fake) S 1 0 0 -1 0 0 100 0 0 0 0 0 0 0 0 20 0 1 0\n' > "$FAKE_PROC/1/stat"
  printf 'node\0fake\0' > "$FAKE_PROC/1/cmdline"
  : > "$FAKE_PROC/1/maps"
  mkdir -p "$FAKE_PROC/1/fd"
  ln -s / "$FAKE_PROC/1/cwd"
  ln -s /bin/true "$FAKE_PROC/1/exe"
  ln -s "$FAKE_PROC/self/ns" "$FAKE_PROC/1/ns"
}

# fake_proc_add_row <pid> <cwd-dir> [pgrp] [session] — one more READABLE row in $FAKE_PROC whose
# cwd points at <cwd-dir>: the fake-process occupancy the residued2-1224 suites judge instead of
# the host's real /proc (a row pointing at a worktree = occupied; the row removed = ended).
# Runs make_fake_proc first, so $FAKE_PROC/self/ns exists for the ns link.
fake_proc_add_row() {
  local pid="$1" dir="$2" pgrp="${3:-0}" sess="${4:-0}"
  make_fake_proc || return 1
  local target="$FAKE_PROC/$pid"
  mkdir -p "$target/fd" || return 1
  local uid; uid="$(id -u)"
  printf 'Name:\tfake\nState:\tS (sleeping)\nUid:\t%s\t%s\t%s\t%s\n' "$uid" "$uid" "$uid" "$uid" > "$target/status"
  printf '123 (fake) S 1 %s %s -1 0 0 100 0 0 0 0 0 0 0 0 20 0 1 0\n' "$pgrp" "$sess" > "$target/stat"
  printf 'node\0fake\0' > "$target/cmdline"
  : > "$target/maps"
  ln -s /bin/true "$target/exe"
  ln -s "$FAKE_PROC/self/ns" "$target/ns"
  ln -s "$dir" "$target/cwd"
}

# fake_proc_add_root_mystery [pid] — the shared counter-case row (residued2-1224 E): an UNREADABLE
# root process. status names uid 0, and every content leg (cwd, exe, cmdline, fd, maps) fails with
# EACCES via the lib's <leg>.err injection, so the rule cannot tell whether it uses the target: the
# worktree must be KEPT with a needs-root reason, on every host, whatever the real table carries.
fake_proc_add_root_mystery() {
  local pid="${1:-4243}"
  make_fake_proc || return 1
  local target="$FAKE_PROC/$pid"
  mkdir -p "$target" || return 1
  printf 'Name:\trootish\nState:\tS (sleeping)\nUid:\t0\t0\t0\t0\n' > "$target/status"
  local leg
  for leg in cwd exe cmdline fd maps; do printf 'EACCES\n' > "$target/$leg.err"; done
}

# require_hippo_or_skip <suite-name>: resolve hippo in the order scripts/lib/hippo.js bin() uses (HIPPO_BIN, hippo on PATH,
# $HOME/.local/bin/hippo) and export HIPPO_BIN as an absolute path. With none found, print the one `SKIP [suite]` line that
# run.sh collect_skips() lists, and exit 0.
require_hippo_or_skip() {
  local _c
  if [ -n "${HIPPO_BIN:-}" ]; then
    # A set HIPPO_BIN is an explicit choice: an unusable one is a failure, never a skip.
    _c="$(command -v "$HIPPO_BIN" 2>/dev/null || true)"
    if [ -z "$_c" ]; then
      echo "FAIL [$1] HIPPO_BIN is set but not executable: $HIPPO_BIN"
      exit 1
    fi
    export HIPPO_BIN="$_c"
    return 0
  fi
  _c="$(command -v hippo 2>/dev/null || true)"
  # lib.sh has already swapped HOME for the sandbox; the uid's real home is AUTOPILOT_TEST_REAL_HOME.
  local _h="${AUTOPILOT_TEST_REAL_HOME:-$HOME}"
  if [ -z "$_c" ] && [ -f "$_h/.local/bin/hippo" ] && [ -x "$_h/.local/bin/hippo" ]; then _c="$_h/.local/bin/hippo"; fi
  if [ -z "$_c" ]; then
    echo "SKIP [$1] no hippo (HIPPO_BIN unset, not on PATH, not at \$HOME/.local/bin/hippo)"
    exit 0
  fi
  export HIPPO_BIN="$_c"
}
