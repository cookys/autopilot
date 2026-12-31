#!/usr/bin/env bash
# sparse-worktree.sh — the .claude/dispatch-config.md sparse_exclude_dirs reader and the
# worktree thinning applier, shared by every rail that opens an implementation worktree
# (dispatch-hetero.sh, dispatch-foreman.sh, lane-pipe/rewt.sh; Fleet-Task
# 01MAEJYZDRT45WT106MRXJZZ9K). Review and test tree creators (dispatch-review.sh,
# review-candidate, test queues) keep full checkouts and do not source this.
#
# Contract:
#   sparse_config_configured <repo_root> <config_rel>
#     → 0 (true) when <repo_root>/<config_rel> is readable and carries a
#       `sparse_exclude_dirs:` key line, else 1. A cheap grep: callers use it to keep
#       unconfigured repos on the legacy path (no node spawn, plain `git worktree add`).
#   sparse_excluded_dirs_parse <repo_root> <brief_file> <need_json> <config_rel> <configured> <label>
#     → the validated exclusion list as a JSON array on stdout. Runs the parser with
#       <repo_root> as its root, so the caller's cwd does not matter. <brief_file> is a
#       brief scanned for `need_dir:` lines (pass /dev/null when the caller has no
#       brief), <need_json> a JSON array of --need-dir values. An invalid config prints
#       one "<label>: warning: invalid sparse_exclude_dirs; using full checkout" line to
#       stderr and yields `[]` — the tree creation proceeds as a full checkout. An
#       invalid need_dir exits 2 (operator input fails closed; the caller dies).
#   sparse_worktree_apply <wt> <excluded_json> <label> [<config_repo>]
#     → thin the NEW worktree <wt> to `/*` minus `!/dir/` per exclusion (git
#       sparse-checkout set --no-cone, then `reset --hard` to populate) and verify the
#       caller's core.sparseCheckout survived the worktreeConfig upgrade untouched.
#       <config_repo> (optional, default: the caller's cwd repo) names the repo whose
#       core.sparseCheckout the guard reads. Returns 1 with one stderr line on failure;
#       the caller decides whether that fails the tree creation (dispatch-hetero.sh: yes).
#   sparse_worktree_disable_inherited <wt> <label> [<config_repo>]
#     → restore a full checkout in a NEW worktree that inherited the source checkout's
#       sparse state (fleet 01MAGKNZE7THCFNBPGSJGBTV01: inherited skip-worktree bits make
#       `git add` silently drop subdirectory edits). Same guard and return contract as
#       sparse_worktree_apply.
#   sparse_worktree_git <excluded_json> <git args…>
#     → run `git <args…>` with FLEET_WT_FULL=1 (that command's environment only, never
#       the caller's shell) when <excluded_json> is `[]` — the tree opens full, so the
#       target repo's tree-collapse post-checkout hook, which honors FLEET_WT_FULL, must
#       leave it alone; plain `git` otherwise. Exit code, stdout and stderr pass through.
#   sparse_fp_stable_accept <before_parts> <after_parts> [<measure_cmd>]
#     → the retry-once judge for the post-sparse-setup main-checkout fingerprint
#       comparison (Fleet-Task 01MB34Q1TBM2AMESSFGDS80A5H item 2). The ONLY relaxation
#       is comparing with `^P cfg ` and `^D ` lines stripped; every other measured
#       component stays byte-exact.
#       - stripped(after) == stripped(before): accept <after_parts> unchanged, rc 0.
#       - otherwise re-measure ONCE with <measure_cmd> (default
#         `MAIN_CHECKOUT_FP_MODE=parts main_checkout_fingerprint`) and compare the FRESH
#         reading with the ORIGINAL <before_parts> stripped: only a reading back at the
#         original baseline (a transient move that reversed) is accepted, printing the
#         fresh parts, rc 0.
#       - otherwise — a reading that stabilized on a CHANGED value (an outside writer
#         moved the checkout and stopped; taking it would re-baseline onto the change),
#         one still moving, or a failing re-measure: rc 1, nothing printed; the caller
#         runs its own failure path (_wt_lock_fail / die_precondition).
#       On rc 0 the caller re-baselines MAIN_CHECKOUT_BEFORE_PARTS / MAIN_CHECKOUT_BEFORE
#       from the printed parts. Test: scripts/lib/sparse-worktree-fp-stable.test.js.

sparse_config_configured() { # <repo_root> <config_rel> → rc 0 when the config carries sparse_exclude_dirs
  local _f="$1/${2:-.claude/dispatch-config.md}"
  [ -r "$_f" ] && grep -q '^sparse_exclude_dirs:' "$_f" 2>/dev/null
}

sparse_excluded_dirs_parse() { # <repo_root> <brief> <need_json> <config_rel> <configured> <label> → JSON array on stdout
  local _root="$1" _brief="$2" _need="$3" _cfg="$4" _configured="$5" _label="$6"
  ( cd "$_root" && node - "$_brief" "$_need" "$_cfg" "$_configured" "$_label" <<'NODE'
const fs=require('fs'), cp=require('child_process'), path=require('path');
const [brief, cli, cfg, configuredFlag, label]=process.argv.slice(2);
const configured = configuredFlag === '1';
const strip=p=>typeof p==='string'?p.replace(/\/+$/,''):p;
const valid=p0=>{
  const p=strip(p0);
  if(typeof p!=='string' || !p || p.startsWith('/') || p.split('/').some(s=>!s || s==='.' || s==='..') || /[\\*?\[\]\n\r]/.test(p) || /\s$/.test(p)) return false;
  try {
    const root=fs.realpathSync('.');
    const resolved=fs.realpathSync(p);
    return resolved.startsWith(root+path.sep) && fs.statSync(resolved).isDirectory();
  } catch {
    try { return cp.execFileSync('git',['cat-file','-t','HEAD:'+p],{stdio:['ignore','pipe','ignore']}).toString().trim()==='tree'; }
    catch { return false; }
  }
};
const cliNeeds=JSON.parse(cli).map(strip);
if(cliNeeds.some(p=>!valid(p))) { console.error(label+': invalid need_dir: expected a relative directory without ..'); process.exit(2); }
if(!configured) { process.stdout.write('[]'); process.exit(0); }
let text=''; try {text=fs.readFileSync(cfg,'utf8')} catch {}
const matches=text.split(/\r?\n/).filter(l=>/^sparse_exclude_dirs:/.test(l));
let dirs=[];
try {
  if(matches.length!==1) throw Error();
  dirs=JSON.parse(matches[0].replace(/^sparse_exclude_dirs:\s*/,''));
  if(!Array.isArray(dirs)||dirs.some(p=>!valid(p))) throw Error();
  dirs=dirs.map(strip);
} catch { console.error(label+': warning: invalid sparse_exclude_dirs; using full checkout'); process.stdout.write('[]'); process.exit(0); }
const briefNeeds=fs.readFileSync(brief,'utf8').split(/\r?\n/).map(l=>/^\s*need_dir:\s*(.*?)\s*$/.exec(l)).filter(Boolean).map(m=>strip(m[1]));
if(briefNeeds.some(p=>!valid(p))) { console.error(label+': warning: invalid need_dir in brief; using full checkout'); process.stdout.write('[]'); process.exit(0); }
const needs=cliNeeds.concat(briefNeeds);
dirs=[...new Set(dirs)].filter(d=>!needs.some(n=>n===d || n.startsWith(d+'/') || d.startsWith(n+'/')));
process.stdout.write(JSON.stringify(dirs));
NODE
  )
}

sparse_worktree_git() { # <excluded_json> <git args…> → git, with FLEET_WT_FULL=1 in the child env on a full checkout
  local _json="$1"; shift
  if [ "$_json" = '[]' ]; then
    FLEET_WT_FULL=1 git "$@"
  else
    git "$@"
  fi
}

sparse_worktree_apply() { # <wt> <excluded_json> <label> [<config_repo>] → thin <wt>; rc 1 + one stderr line on failure
  local _wt="$1" _json="$2" _label="$3" _repo="${4:-}" _before _after _patterns
  if [ -n "$_repo" ]; then
    _before="$(git -C "$_repo" config --get core.sparseCheckout 2>/dev/null || true)"
  else
    _before="$(git config --get core.sparseCheckout 2>/dev/null || true)"
  fi
  _patterns="$(node -e 'for(const d of JSON.parse(process.argv[1])) console.log("!/"+d+"/")' "$_json")" || {
    printf '%s: warning: cannot build sparse patterns; leaving %s full\n' "$_label" "$_wt" >&2
    return 1
  }
  { printf '/*\n'; printf '%s\n' "$_patterns"; } | git -C "$_wt" sparse-checkout set --no-cone --stdin || {
    printf '%s: cannot configure sparse checkout in %s\n' "$_label" "$_wt" >&2
    return 1
  }
  if [ -n "$_repo" ]; then
    _after="$(git -C "$_repo" config --get core.sparseCheckout 2>/dev/null || true)"
  else
    _after="$(git config --get core.sparseCheckout 2>/dev/null || true)"
  fi
  [ "$_after" = "$_before" ] || {
    printf '%s: sparse checkout changed the caller configuration\n' "$_label" >&2
    return 1
  }
  git -C "$_wt" reset --hard --quiet HEAD || {
    printf '%s: cannot populate sparse checkout in %s\n' "$_label" "$_wt" >&2
    return 1
  }
}

sparse_worktree_disable_inherited() { # <wt> <label> [<config_repo>] → full checkout in a tree that inherited sparse state
  local _wt="$1" _label="$2" _repo="${3:-}" _before _after
  if [ -n "$_repo" ]; then
    _before="$(git -C "$_repo" config --get core.sparseCheckout 2>/dev/null || true)"
  else
    _before="$(git config --get core.sparseCheckout 2>/dev/null || true)"
  fi
  git -C "$_wt" sparse-checkout disable || {
    printf '%s: cannot disable the inherited sparse checkout in %s\n' "$_label" "$_wt" >&2
    return 1
  }
  if [ -n "$_repo" ]; then
    _after="$(git -C "$_repo" config --get core.sparseCheckout 2>/dev/null || true)"
  else
    _after="$(git config --get core.sparseCheckout 2>/dev/null || true)"
  fi
  [ "$_after" = "$_before" ] || {
    printf '%s: sparse checkout disable changed the caller configuration\n' "$_label" >&2
    return 1
  }
}

# The fingerprint-parts comparison the two sparse-setup sites share: everything except
# `^P cfg ` and `^D ` lines must be byte-identical. Extracted verbatim from the inline
# sed so the helper, the rails and the test compare the same way.
_sparse_fp_stripped() { printf '%s\n' "$1" | sed '/^P cfg /d; /^D /d'; }

sparse_fp_stable_accept() { # <before_parts> <after_parts> [<measure_cmd>] → accepted parts on stdout; rc 1 when the boundary moved
  local _before="$1" _after="$2" _measure="${3:-MAIN_CHECKOUT_FP_MODE=parts main_checkout_fingerprint}"
  local _fresh
  if [ "$(_sparse_fp_stripped "$_before")" = "$(_sparse_fp_stripped "$_after")" ]; then
    printf '%s\n' "$_after"
    return 0
  fi
  # First reading differs: re-measure ONCE. The retry only answers "did the checkout come
  # back?": the fresh reading must match the ORIGINAL baseline stripped, i.e. any non-cfg/D
  # component is where this dispatch started. A reading that merely agrees with the first
  # one while both differ from the baseline is a stable CHANGE, not a stable checkout —
  # accepting it would re-baseline onto a checkout another process moved during sparse
  # setup. Stable-but-changed, still moving, or a failing re-measure: rc 1, nothing
  # printed; the caller fails closed (_wt_lock_fail / die_precondition).
  _fresh="$(eval "$_measure")" || return 1
  [ "$(_sparse_fp_stripped "$_fresh")" = "$(_sparse_fp_stripped "$_before")" ] || return 1
  printf '%s\n' "$_fresh"
}
