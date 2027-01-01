#!/usr/bin/env bash
# scripts/hookq-parity.sh [--samples <dir>]... [--max-per-hook N] [--jobs N] [--require-native] [hook ...]
# Parity check for the hooks routed through fleet-hookq (hooks/fleet-hook-run.sh): feeds every sample through
# `node hooks/<hook>.js` and through the fleet-hookq binary (FLEET_HOOKQ_BIN, default
# ~/.local/share/fleet/current/bin/fleet-hookq), each in a fresh sandbox HOME / XDG_RUNTIME_DIR / git-repo cwd.
# hookq still reaches the real guard daemon: the socket path is resolved from the caller's environment
# (FLEET_GUARDD_SOCKET, else $XDG_RUNTIME_DIR/fleet/guardd.sock, else /run/user/<uid>/fleet/guardd.sock, else
# $HOME/.local/state/fleet/guardd.sock) and passed explicitly. Compares exit code + stdout + stderr (minus the
# last marker line). One line per sample: hook sample node_exit native_exit native_decided(yes|no) match|DIFF.
# native_decided=no means the Rust side punted the run back to node, so its agreement is not parity evidence.
# The native side runs with FLEET_HOOKQ_MARKER=1 (both modes) — only with it does the binary print the
# `fleet-hook-ok v1 <hook> <verdict>` marker line the script reads native_decided from; the node side gets
# the variable unset instead, so neither the sample env nor, in legacy fixture mode, the caller can leak it
# there.
#
# Sample sources (with none of them nothing runs and the exit code is 1):
#   Default: repo fixtures hooks/tests/fixtures/hookq-parity/<hook>/*.json; positional args select hooks,
#   defaulting to reload-watch. A fixture may carry a `_setup` shell snippet (run in the
#   sandbox before each side; stripped from the payload).
#   --samples <dir> (repeatable): external corpus <dir>/samples-<hook>/<id-and-name>.in.json. The corpus lives
#   in another repo and is read in place, never copied into this public one. Positional args, when given, filter
#   the hooks read from the corpus. Each .in.json is an object supporting ONLY these keys; an object carrying
#   any other key (now_ms, git, steps, tasks, ...) is recorded as unsupported and NOT run — the key is never
#   silently ignored, because the run would mean nothing:
#       payload  object  hook stdin, serialized as JSON (payload and raw are mutually exclusive; one required)
#       raw      string  hook stdin, verbatim
#       env      object  extra env vars for the hook process (applied after the sandbox base, overriding it;
#                        a HOME/XDG_RUNTIME_DIR value that resolves outside the sandbox rejects the sample)
#       files    object  path -> content, written into the sandbox before the run
#       dirs     array   directories created before the run
#       links    object  path -> symlink target
#   Every {{SB}} inside any string of the sample (keys and values alike) becomes that side's sandbox root.
#   files/dirs/links paths — relative ones anchor at the sandbox root — must resolve inside the sandbox after
#   that expansion; anything else records the sample as rejected (exit 1) and it is not run: neither side ever
#   touches files outside its sandbox (checked lexically before anything is created; symlink targets are not
#   followed here). A hook whose hooks/<hook>.js is missing records its whole group as no_node_hook; nothing
#   runs for it.
#   Companion files: files sharing the sample's base name are part of the recorded input — <base>.in.json is
#   the input, and any other <base>.* file that does not itself end in .in.json / .node.json is a companion
#   input (a longer-named sample like 01-a.v2.in.json is its own input, never 01-a's companion). A companion
#   whose content is not an empty object/array — decided by parsing the JSON, so `{ }` and a newline inside
#   the brackets are still empty, a parse failure is content — means the .in.json alone is not the whole
#   input: the sample is
#   recorded unsupported with detail `companion: <files>` and does not run — it never runs half-fed. A
#   <base>.node.json is ignored entirely: it holds the node exit recorded at capture time, and the native side
#   was written to match that recorded behavior — so when node's behavior has since changed and the native side
#   did not follow, that is exactly a real difference and must surface as a DIFF, never be explained away.
#   --max-per-hook N  run at most N samples per hook, spread evenly over the filename sort, not the first N
#                     (default 40).
#   --jobs N          run up to N samples concurrently, clamped to 1..8 (default 4). Output order is fixed:
#                     hooks by name, samples by file name, independent of the concurrency.
#   --require-native  count only native_decided=yes samples into total; the rest are reported as fallback=<n>.
#                     Zero native-decided samples then fails the run (exit 1): an all-fallback run is not a pass.
# After the sample lines one subtotal per hook:
#   hook=<hook> ran=<n> diff=<n> native_decided=<n> blocked=<n> unsupported=<n>   (or)  hook=<hook> no_node_hook
# Last line: total=<n> diff=<n> native_decided=<n> blocked=<n> unsupported=<n> rejected=<n> [fallback=<n>]
# blocked=<n> counts ran samples the node side blocked: hook exit code 2, or stdout a JSON object with
# decision=block or hookSpecificOutput.permissionDecision=deny (with --require-native only the native-decided
# ones). Sample mode is hermetic: the hook subshell drops every caller FLEET_*/AUTOPILOT_*/CLAUDE_* variable
# before the sandbox base env and the sample env are applied, so results do not depend on who runs the script.
# Exit 1 on any DIFF, any rejected sample, zero samples run, or --require-native with zero native-decided;
# 2 on usage or environment errors; else 0.
set -u
root=$(cd "$(dirname "$0")/.." && pwd)
hookq=${FLEET_HOOKQ_BIN:-$HOME/.local/share/fleet/current/bin/fleet-hookq}
[ -x "$hookq" ] || { echo "hookq-parity: no hookq binary at $hookq" >&2; exit 2; }
case "$hookq" in */*) hookq=$(cd "$(dirname "$hookq")" && pwd)/$(basename "$hookq") ;; esac # runner cd's later

sock=${FLEET_GUARDD_SOCKET:-}
if [ -z "$sock" ]; then
  if [ -n "${XDG_RUNTIME_DIR:-}" ]; then sock=$XDG_RUNTIME_DIR/fleet/guardd.sock
  elif [ -S "/run/user/$(id -u)/fleet/guardd.sock" ]; then sock=/run/user/$(id -u)/fleet/guardd.sock
  else sock=$HOME/.local/state/fleet/guardd.sock; fi
fi
[ -S "$sock" ] || { echo "hookq-parity: no guard daemon socket at $sock" >&2; exit 2; }

samples_dirs=()
max_per_hook=40
jobs_n=4
require_native=0
hooks=()
while [ $# -gt 0 ]; do
  case $1 in
    --samples) [ $# -ge 2 ] || { echo "hookq-parity: --samples needs a directory" >&2; exit 2; }; samples_dirs+=("$2"); shift 2 ;;
    --max-per-hook) [ $# -ge 2 ] || { echo "hookq-parity: --max-per-hook needs a number" >&2; exit 2; }; max_per_hook=$2; shift 2 ;;
    --jobs) [ $# -ge 2 ] || { echo "hookq-parity: --jobs needs a number" >&2; exit 2; }; jobs_n=$2; shift 2 ;;
    --require-native) require_native=1; shift ;;
    -*) echo "hookq-parity: unknown option $1" >&2; exit 2 ;;
    *) hooks+=("$1"); shift ;;
  esac
done
case "$max_per_hook" in ''|*[!0-9]*) echo "hookq-parity: --max-per-hook wants a non-negative integer" >&2; exit 2 ;; esac
case "$jobs_n" in ''|*[!0-9]*) echo "hookq-parity: --jobs wants a positive integer" >&2; exit 2 ;; esac
[ "$jobs_n" -ge 1 ] || jobs_n=1
[ "$jobs_n" -le 8 ] || jobs_n=8

# Unset TMPDIR defaults to the fast data disk when the host has one (never the small root fs; lib/fast-tmp.sh).
[ -r "$root/scripts/lib/fast-tmp.sh" ] && . "$root/scripts/lib/fast-tmp.sh" && autopilot_fast_tmp_default || true

work=
trap '[ -z "$work" ] || rm -rf "$work"' EXIT
# absolutize: the runner cd's into sandbox repos, so a relative mktemp result (relative TMPDIR) would break
work=$(mktemp -d "${TMPDIR:-/tmp}/hookq-parity.XXXXXX") && work=$(cd "$work" && pwd)
mkdir -p "$work/res"

cat >"$work/prep.js" <<'PREP_JS'
// prep.js — helper for scripts/hookq-parity.sh. Modes:
//   validate <sample.json> <plan.json>                   schema-check a .in.json sample, check its companion
//                                                        files, write a plan (rc 0 ok; 3 unsupported)
//   materialize <plan.json> <sb> <stdin> <env0> [setup]  substitute {{SB}} with <sb>, create dirs/files/links
//                                                        inside <sb>, write stdin + NUL-separated env
//                                                        (rc 0 ok; 4 rejected: path outside <sb>)
//   fixture2plan <fixture.json> <plan.json>              legacy fixture -> plan (payload = fixture minus _setup)
//   blocked <code-file> <stdout-file>                    exit 0 when the hook run blocked: exit code 2, or stdout
//                                                        a JSON object with decision=block or
//                                                        hookSpecificOutput.permissionDecision=deny (rc 1 = not)
const fs = require('fs');
const path = require('path');
const SB = '{{SB}}';
const ALLOWED = ['payload', 'raw', 'env', 'files', 'dirs', 'links'];
const [mode, ...args] = process.argv.slice(2);
const plain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const unsupported = (m) => { process.stderr.write('unsupported: ' + m + '\n'); process.exit(3); };
const rejected = (m) => { process.stderr.write('rejected: ' + m + '\n'); process.exit(4); };

function deepSub(v, sbRoot) {
  if (typeof v === 'string') return v.split(SB).join(sbRoot);
  if (Array.isArray(v)) return v.map((x) => deepSub(x, sbRoot));
  if (plain(v)) { const o = {}; for (const k of Object.keys(v)) o[deepSub(k, sbRoot)] = deepSub(v[k], sbRoot); return o; }
  return v;
}

// jsonEmpty <string> — true when the text parses as JSON to an empty object or empty array (`{ }` with
// whitespace and a newline inside the brackets included); a parse failure is content, not empty.
function jsonEmpty(s) {
  let j;
  try { j = JSON.parse(s); } catch (e) { return false; }
  if (Array.isArray(j)) return j.length === 0;
  if (j !== null && typeof j === 'object') return Object.keys(j).length === 0;
  return false;
}

// companionDetail <in.json path> — files sharing the sample's base name are part of the recorded input:
// <base>.in.json is the input, <base>.node.json holds the node result recorded at capture time, and any other
// <base>.* file is a companion input. Every <base>.* name ending in .in.json or .node.json is excluded
// outright — a longer-named sample (01-a.v2.in.json) is its own input, never 01-a's companion. Returns the
// space-separated companion file names whose content is not an empty object/array (decided by jsonEmpty, so
// `{ }` and `[\n]` are still empty; a parse failure is content) — non-empty means the .in.json alone is not
// the whole input and the sample must not run half-fed; empty string means no non-empty companion, the sample
// runs.
function companionDetail(src) {
  if (!src.endsWith('.in.json')) return '';
  const stem = path.basename(src).slice(0, -'.in.json'.length);
  const dir = path.dirname(src);
  const names = fs.readdirSync(dir)
    .filter((n) => n.startsWith(stem + '.') && !n.endsWith('.in.json') && !n.endsWith('.node.json'))
    .sort();
  const bad = [];
  for (const n of names) {
    let t = '';
    try { t = fs.readFileSync(path.join(dir, n), 'utf8'); } catch (e) {}
    const empty = jsonEmpty(t); // NEGCTRL-EMPTY: the previous round's trim test goes red on `{ }` companions
    if (!empty) bad.push(n);
  }
  return bad.join(' ');
}

if (mode === 'validate') {
  const [src, dst] = args;
  const comp = companionDetail(src); if (comp) unsupported('companion: ' + comp); // NEGCTRL-COMPANION
  let s;
  try { s = JSON.parse(fs.readFileSync(src, 'utf8')); } catch (e) { unsupported('not parseable JSON: ' + e.message); }
  if (!plain(s)) unsupported('sample is not a JSON object');
  const extra = Object.keys(s).filter((k) => !ALLOWED.includes(k));
  if (extra.length) unsupported('unsupported keys: ' + extra.join(', '));
  const hasP = Object.prototype.hasOwnProperty.call(s, 'payload');
  const hasR = Object.prototype.hasOwnProperty.call(s, 'raw');
  if (hasP && hasR) unsupported('payload and raw are mutually exclusive');
  if (!hasP && !hasR) unsupported('needs payload or raw');
  if (hasP && !plain(s.payload)) unsupported('payload must be an object');
  if (hasR && typeof s.raw !== 'string') unsupported('raw must be a string');
  if (s.env !== undefined) {
    if (!plain(s.env)) unsupported('env must be an object');
    for (const k of Object.keys(s.env)) if (typeof s.env[k] !== 'string') unsupported('env values must be strings');
  }
  if (s.files !== undefined) {
    if (!plain(s.files)) unsupported('files must be an object');
    for (const k of Object.keys(s.files)) if (typeof s.files[k] !== 'string') unsupported('files values must be strings');
  }
  if (s.dirs !== undefined) {
    if (!Array.isArray(s.dirs)) unsupported('dirs must be an array');
    for (const d of s.dirs) if (typeof d !== 'string') unsupported('dirs entries must be strings');
  }
  if (s.links !== undefined) {
    if (!plain(s.links)) unsupported('links must be an object');
    for (const k of Object.keys(s.links)) if (typeof s.links[k] !== 'string') unsupported('links values must be strings');
  }
  fs.writeFileSync(dst, JSON.stringify({
    stdin: hasP ? { type: 'payload', val: s.payload } : { type: 'raw', val: s.raw },
    env: s.env || {}, files: s.files || {}, dirs: s.dirs || [], links: s.links || {}, setup: '',
  }));
  process.exit(0);
}

if (mode === 'materialize') {
  const [planPath, sbRoot, stdinOut, env0, setupOut] = args;
  const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'));
  const sub = deepSub(plan, sbRoot);
  const resolveIn = (p) => path.resolve(sbRoot, p); // also normalizes, so {{SB}}/../.. escapes are caught
  // validate every files/dirs/links path before creating anything, so a rejected sample leaves
  // nothing behind inside or outside the sandbox
  const bad = [];
  for (const d of sub.dirs) if (!insideRoot(resolveIn(d), sbRoot)) bad.push(d);
  for (const f of Object.keys(sub.files)) if (!insideRoot(resolveIn(f), sbRoot)) bad.push(f);
  for (const l of Object.keys(sub.links)) if (!insideRoot(resolveIn(l), sbRoot)) bad.push(l);
  // sample env HOME/XDG_RUNTIME_DIR must resolve inside the sandbox after {{SB}} expansion — same rule as the
  // files paths, checked before anything is created
  for (const k of ['HOME', 'XDG_RUNTIME_DIR']) {
    const v = (sub.env || {})[k];
    if (typeof v === 'string' && !insideRoot(path.resolve(sbRoot, v), sbRoot)) bad.push(k + '=' + v);
  }
  if (bad.length) rejected('paths outside the sandbox: ' + bad.join(', '));
  for (const d of sub.dirs) fs.mkdirSync(resolveIn(d), { recursive: true });
  for (const [f, content] of Object.entries(sub.files)) {
    fs.mkdirSync(path.dirname(resolveIn(f)), { recursive: true });
    fs.writeFileSync(resolveIn(f), content);
  }
  for (const [l, target] of Object.entries(sub.links)) {
    fs.mkdirSync(path.dirname(resolveIn(l)), { recursive: true });
    try { fs.unlinkSync(resolveIn(l)); } catch (e) {}
    fs.symlinkSync(target, resolveIn(l));
  }
  if (sub.stdin.type === 'raw') fs.writeFileSync(stdinOut, Buffer.from(sub.stdin.val, 'utf8'));
  else fs.writeFileSync(stdinOut, Buffer.from(JSON.stringify(sub.stdin.val), 'utf8'));
  fs.writeFileSync(env0, Buffer.from(Object.entries(sub.env || {}).map(([k, v]) => k + '=' + v + '\0').join(''), 'utf8'));
  if (setupOut && sub.setup) fs.writeFileSync(setupOut, sub.setup);
  process.exit(0);
}

if (mode === 'fixture2plan') {
  const [src, dst] = args;
  const fx = JSON.parse(fs.readFileSync(src, 'utf8'));
  const setup = typeof fx._setup === 'string' ? fx._setup : '';
  if (fx._setup !== undefined) delete fx._setup;
  fs.writeFileSync(dst, JSON.stringify({ stdin: { type: 'payload', val: fx }, env: {}, files: {}, dirs: [], links: {}, setup }));
  process.exit(0);
}

if (mode === 'blocked') {
  const [codeFile, outFile] = args;
  let code = 0;
  try { code = parseInt(fs.readFileSync(codeFile, 'utf8').trim(), 10) || 0; } catch (e) {}
  if (code === 2) process.exit(0);
  let j;
  try { j = JSON.parse(fs.readFileSync(outFile, 'utf8')); } catch (e) { process.exit(1); }
  if (j && typeof j === 'object' && !Array.isArray(j)) {
    if (j.decision === 'block') process.exit(0);
    if (j.hookSpecificOutput && typeof j.hookSpecificOutput === 'object' &&
        j.hookSpecificOutput.permissionDecision === 'deny') process.exit(0);
  }
  process.exit(1);
}

process.stderr.write('prep.js: unknown mode ' + mode + '\n');
process.exit(2);

function insideRoot(norm, root) {
  return norm === root || norm.startsWith(root + path.sep);
}
PREP_JS

# add_job <kind> <hook> <sample> <path> — appends one runnable sample and keeps the per-hook subtotal order
declare -a summary_order=()
declare -A summary_pushed=()
add_job() {
  local kind=$1 hook=$2 sample=$3 fx=$4
  idx=$((idx + 1))
  printf '%s\t%s\t%s\t%s\t%s\n' "$idx" "$hook" "$sample" "$fx" "$kind" >>"$work/jobs.tsv"
  if [ -z "${summary_pushed[$hook]:-}" ]; then
    summary_pushed[$hook]=1
    summary_order+=("H:$hook")
  fi
}
idx=0

# hook_selected <hook> — positional args act as the hook list (default mode) or filter (samples mode);
# with no positional args every hook is selected
hook_selected() {
  local h=$1 x
  [ ${#hooks[@]} -gt 0 ] || return 0
  for x in "${hooks[@]}"; do [ "$x" = "$h" ] && return 0; done
  return 1
}

if [ ${#samples_dirs[@]} -eq 0 ]; then
  # legacy fixture mode: hooks/tests/fixtures/hookq-parity/<hook>/*.json, same schema and behavior as before
  [ ${#hooks[@]} -gt 0 ] || hooks=(reload-watch)
  for hook in "${hooks[@]}"; do
    pool=()
    for fx in "$root/hooks/tests/fixtures/hookq-parity/$hook/"*.json; do
      [ -f "$fx" ] || continue
      pool+=("$fx")
    done
    n=${#pool[@]}
    if [ "$n" -gt "$max_per_hook" ]; then
      for ((i = 0; i < max_per_hook; i++)); do
        fx=${pool[$((i * n / max_per_hook))]}
        add_job fixture "$hook" "$(basename "$fx" .json)" "$fx"
      done
    else
      for fx in "${pool[@]+"${pool[@]}"}"; do
        add_job fixture "$hook" "$(basename "$fx" .json)" "$fx"
      done
    fi
  done
else
  # external corpus mode: <dir>/samples-<hook>/<id-and-name>.in.json, hooks read from the directory names
  declare -A hook_dirs=()
  for d in "${samples_dirs[@]}"; do
    [ -d "$d" ] || { echo "hookq-parity: samples directory not found: $d" >&2; exit 2; }
    for hd in "$d"/samples-*/; do
      [ -d "$hd" ] || continue
      h=$(basename "$hd"); h=${h#samples-}
      hook_selected "$h" || continue
      hook_dirs[$h]="${hook_dirs[$h]:-} $hd"
    done
  done
  for h in $(printf '%s\n' "${!hook_dirs[@]}" | sort); do
    if [ ! -f "$root/hooks/$h.js" ]; then
      summary_pushed[$h]=1
      summary_order+=("N:$h")
      continue
    fi
    all=()
    for hd in ${hook_dirs[$h]}; do
      for f in "$hd"*.in.json; do
        [ -f "$f" ] || continue
        all+=("$f")
      done
    done
    sorted=()
    while IFS= read -r f; do sorted+=("$f"); done < <(printf '%s\n' "${all[@]+"${all[@]}"}" | awk -F/ '{print $NF "\t" $0}' | sort | cut -f2-)
    n=${#sorted[@]}
    if [ "$n" -gt "$max_per_hook" ]; then
      for ((i = 0; i < max_per_hook; i++)); do
        fx=${sorted[$((i * n / max_per_hook))]}
        add_job sample "$h" "$(basename "$fx" .in.json)" "$fx"
      done
    else
      for fx in "${sorted[@]}"; do
        add_job sample "$h" "$(basename "$fx" .in.json)" "$fx"
      done
    fi
  done
fi

# drop_caller_env — unset every caller FLEET_*/AUTOPILOT_*/CLAUDE_* variable so --samples runs are hermetic:
# results must not depend on who runs the script, and hooks must not reach a real fleet with caller identity.
# Runs inside the hook subshell (same on both sides), before the sandbox base env and the sample env are set;
# the sandbox's own FLEET_/AUTOPILOT_/CLAUDE_ vars are re-exported right after.
drop_caller_env() {
  local v
  for v in $(compgen -v | grep -E '^(FLEET_|AUTOPILOT_|CLAUDE_)' || true); do unset "$v"; done
}

# run_one_sample <idx> <hook> <sample> <path> <kind> — one job: validate, materialize both sandboxes, run both
# sides, compare. Writes <work>/res/<idx> (display line), <work>/res/<idx>.meta (counter line) and, for DIFF /
# unsupported / rejected, <work>/res/<idx>.detail (verbatim to stderr at aggregation time).
run_one_sample() {
  local idx=$1 hook=$2 sample=$3 fx=$4 kind=$5
  local res="$work/res/$idx"
  local plan="$work/plan.$idx"
  local sbn="$work/sb.node.$idx" sbq="$work/sb.native.$idx"
  local sb side mrc
  if [ "$kind" = sample ]; then
    node "$work/prep.js" validate "$fx" "$plan" >"$res.val" 2>&1
    if [ $? -ne 0 ]; then
      printf '%s %s unsupported\n' "$hook" "$sample" >"$res"
      printf 'unsupported\n' >"$res.meta"
      { echo "--- unsupported $hook/$sample"; cat "$res.val"; } >"$res.detail"
      return 0
    fi
  else
    node "$work/prep.js" fixture2plan "$fx" "$plan" >"$res.val" 2>&1
    if [ $? -ne 0 ]; then
      printf '%s %s unsupported\n' "$hook" "$sample" >"$res"
      printf 'unsupported\n' >"$res.meta"
      { echo "--- unsupported $hook/$sample"; cat "$res.val"; } >"$res.detail"
      return 0
    fi
  fi
  for side in node native; do
    sb=$work/sb.$side.$idx
    rm -rf "$sb"; mkdir -p "$sb/home" "$sb/xdg" "$sb/repo"
    ( cd "$sb/repo" && git init -q && git -c user.name=t -c user.email=t@t commit -q --allow-empty -m init ) </dev/null >/dev/null 2>&1
    node "$work/prep.js" materialize "$plan" "$sb" "$sb/in" "$sb/env0" "$sb/setup" 2>"$res.mat"
    mrc=$?
    if [ "$mrc" -ne 0 ]; then
      printf '%s %s rejected\n' "$hook" "$sample" >"$res"
      printf 'rejected\n' >"$res.meta"
      { echo "--- rejected $hook/$sample"; cat "$res.mat"; } >"$res.detail"
      return 0
    fi
  done
  local nout="$work/r.$idx.node" qout="$work/r.$idx.native"
  for side in node native; do
    sb=$work/sb.$side.$idx
    local cmd
    if [ "$side" = node ]; then cmd=(node "$root/hooks/$hook.js"); else cmd=("$hookq" "$hook"); fi
    (
      cd "$sb/repo" || exit 99
      if [ "$kind" = sample ]; then drop_caller_env; fi
      export HOME="$sb/home" XDG_RUNTIME_DIR="$sb/xdg" FLEET_GUARDD_SOCKET="$sock" CLAUDE_PLUGIN_ROOT="$root"
      export AUTOPILOT_GUARD_STATS=off
      if [ -s "$sb/env0" ]; then
        while IFS= read -r -d '' kv; do export "${kv%%=*}=${kv#*=}"; done <"$sb/env0"
      fi
      # the real binary prints its fleet-hook-ok marker line only with FLEET_HOOKQ_MARKER=1, set after the
      # sample env so a sample cannot drop it; the node side gets the variable unset instead, so neither the
      # sample env (samples mode) nor the caller (legacy fixture mode) can bias it
      if [ "$side" = native ]; then export FLEET_HOOKQ_MARKER=1; else unset FLEET_HOOKQ_MARKER; fi # NEGCTRL-MARKER, NEGCTRL-UNSET
      if [ -s "$sb/setup" ]; then ( HOME="$sb/home" sh "$sb/setup" ) </dev/null >/dev/null 2>&1; fi
      timeout 20 "${cmd[@]}" <"$sb/in" >"$nout.$side.out" 2>"$nout.$side.err"
    )
    echo $? >"$nout.$side.code"
  done
  local nexit qexit decided verdict
  nexit=$(cat "$nout.node.code"); qexit=$(cat "$nout.native.code")
  decided=no
  if tail -n 1 "$nout.native.err" | grep -q "^fleet-hook-ok v1 $hook "; then
    decided=yes; sed -i '$d' "$nout.native.err"
  fi
  # sandbox paths differ per side; mask them before comparing
  for side in node native; do
    sed -i "s|$work/sb\.node\.$idx|<SB>|g; s|$work/sb\.native\.$idx|<SB>|g" "$nout.$side.out" "$nout.$side.err"
  done
  verdict=match
  if [ "$nexit" != "$qexit" ] || ! cmp -s "$nout.node.out" "$nout.native.out" || ! cmp -s "$nout.node.err" "$nout.native.err"; then
    verdict=DIFF
  fi
  # blocked, as the node side decided it: exit 2, or stdout a JSON object with decision=block or
  # hookSpecificOutput.permissionDecision=deny (JSON parsed by prep.js, never by grep)
  local blocked=no
  node "$work/prep.js" blocked "$nout.node.code" "$nout.node.out" 2>/dev/null && blocked=yes
  printf '%s %s %s %s %s %s\n' "$hook" "$sample" "$nexit" "$qexit" "$decided" "$verdict" >"$res"
  printf 'run decided=%s verdict=%s blocked=%s\n' "$decided" "$verdict" "$blocked" >"$res.meta"
  if [ "$verdict" = DIFF ]; then
    { echo "--- DIFF $hook/$sample"; diff <(cat "$nout.node.out" "$nout.node.err") <(cat "$nout.native.out" "$nout.native.err") | head -10; } >"$res.detail"
  fi
  return 0
}

# job pool: at most $jobs_n samples run concurrently; results land in per-idx files, so the printed order
# below is fixed regardless of the concurrency
pids=()
while IFS=$'\t' read -r jidx jhook jsample jfx jkind; do
  [ -n "${jidx:-}" ] || continue
  run_one_sample "$jidx" "$jhook" "$jsample" "$jfx" "$jkind" &
  pids+=($!)
  if [ "${#pids[@]}" -ge "$jobs_n" ]; then
    wait "${pids[0]}" 2>/dev/null || true
    pids=("${pids[@]:1}")
  fi
done <"$work/jobs.tsv"
for p in "${pids[@]+"${pids[@]}"}"; do wait "$p" 2>/dev/null || true; done

# aggregation: per-sample lines in collection order (hook name, then sample name), DIFF details to stderr,
# then one subtotal per hook, then the total line
total=0; diffs=0; native_yes=0; unsupported_n=0; rejected_n=0; ran_n=0; blocked_n=0
declare -A H_ran=() H_diff=() H_native=() H_unsup=() H_blocked=()
while IFS=$'\t' read -r jidx jhook jsample jfx jkind; do
  [ -n "${jidx:-}" ] || continue
  res="$work/res/$jidx"
  if [ -f "$res" ]; then
    head -n 1 "$res"
    [ ! -s "$res.detail" ] || cat "$res.detail" >&2
    meta=$(cat "$res.meta" 2>/dev/null || printf 'missing')
  else
    printf '%s %s crashed\n' "$jhook" "$jsample"
    meta='missing'
  fi
  case "${meta%% *}" in
    run)
      ran_n=$((ran_n + 1)); H_ran[$jhook]=$(( ${H_ran[$jhook]:-0} + 1 ))
      case "$meta" in *decided=yes*) native_yes=$((native_yes + 1)); H_native[$jhook]=$(( ${H_native[$jhook]:-0} + 1 )) ;; esac
      case "$meta" in *verdict=DIFF*) diffs=$((diffs + 1)); H_diff[$jhook]=$(( ${H_diff[$jhook]:-0} + 1 )) ;; esac
      case "$meta" in
        *blocked=yes*)
          # blocked counts every ran sample; under --require-native only native-decided evidence counts
          dec=no; case "$meta" in *decided=yes*) dec=yes ;; esac
          if [ "$require_native" = 0 ] || [ "$dec" = yes ]; then
            blocked_n=$((blocked_n + 1)); H_blocked[$jhook]=$(( ${H_blocked[$jhook]:-0} + 1 ))
          fi
          ;;
      esac
      ;;
    unsupported)
      unsupported_n=$((unsupported_n + 1)); H_unsup[$jhook]=$(( ${H_unsup[$jhook]:-0} + 1 ))
      ;;
    *)
      rejected_n=$((rejected_n + 1))
      ;;
  esac
done <"$work/jobs.tsv"

for entry in "${summary_order[@]+"${summary_order[@]}"}"; do
  case "$entry" in
    N:*) printf 'hook=%s no_node_hook\n' "${entry#N:}" ;;
    H:*)
      h=${entry#H:}
      printf 'hook=%s ran=%s diff=%s native_decided=%s blocked=%s unsupported=%s\n' \
        "$h" "${H_ran[$h]:-0}" "${H_diff[$h]:-0}" "${H_native[$h]:-0}" "${H_blocked[$h]:-0}" "${H_unsup[$h]:-0}"
      ;;
  esac
done

if [ "$require_native" = 1 ]; then
  total=$native_yes
  fallback_n=$((ran_n - native_yes))
  printf 'total=%s diff=%s native_decided=%s blocked=%s unsupported=%s rejected=%s fallback=%s\n' \
    "$total" "$diffs" "$native_yes" "$blocked_n" "$unsupported_n" "$rejected_n" "$fallback_n"
else
  total=$ran_n
  printf 'total=%s diff=%s native_decided=%s blocked=%s unsupported=%s rejected=%s\n' \
    "$total" "$diffs" "$native_yes" "$blocked_n" "$unsupported_n" "$rejected_n"
fi

rc=0
{ [ "$diffs" -eq 0 ] && [ "$rejected_n" -eq 0 ] && [ "$ran_n" -gt 0 ]; } || rc=1
[ "$require_native" = 1 ] && [ "$native_yes" -eq 0 ] && rc=1 # NEGCTRL-REQNATIVE: delete this line and an all-fallback run passes
exit "$rc"
