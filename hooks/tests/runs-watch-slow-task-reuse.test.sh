#!/usr/bin/env bash
# hooks/tests/runs-watch-slow-task-reuse.test.sh — a status-task poll that took >= 2s is reused for 60s
# after it finished, while the task input file is unchanged. Fast polls are not reused.
# Cost is injected through createWatcher's elapsed clock (the fake bin writes a pending delta); nothing sleeps.
# Isolation: fake HOME / CLAUDE_CONFIG_DIR / XDG_RUNTIME_DIR, AUTOPILOT_LIVE_DIR (/dev/shm mktemp).
. "$(dirname "$0")/lib.sh"

eq() { assert_eq "$2" "$1" "$3"; }
NODE="$(command -v node)"
SB="$TEST_TMP/rwslow"
FAKE_HOME="$SB/home"; FAKE_CLAUDE="$SB/claude"; FAKE_XDG="$SB/xdg"; RUNS="$SB/runs"; REPO="$SB/repo"; D="$SB/world"
AH="$FAKE_HOME/.autopilot"
mkdir -p "$AH" "$FAKE_CLAUDE/metrics" "$FAKE_XDG" "$RUNS" "$REPO" "$D/taskin"
LIVE="$(mktemp -d -p /dev/shm autopilot-test-rwslow-XXXXXX)"; chmod 700 "$LIVE"; mkdir -p "$LIVE/tmp"
cleanup_rwslow() { rm -rf "$LIVE"; }
trap 'cleanup_rwslow; cleanup_test_tmp' EXIT
git -C "$REPO" init -q
git -C "$REPO" -c user.name=t -c user.email=t@t commit -q --allow-empty -m init
KEY="$(cd "$REPO" && node -e 'process.stdout.write(require(process.argv[1]).scopeFromCwd(process.cwd()).project_key)' "$REPO_ROOT/src/status/project-key.js")"
IDENT="$(cd "$REPO" && node -e 'process.stdout.write(require(process.argv[1]).scopeFromCwd(process.cwd()).repo_identity)' "$REPO_ROOT/src/status/project-key.js")"
wenv() {
  env -u AUTOPILOT_SESSION_ID -u CLAUDE_CODE_SESSION_ID \
    HOME="$FAKE_HOME" CLAUDE_CONFIG_DIR="$FAKE_CLAUDE" XDG_RUNTIME_DIR="$FAKE_XDG" \
    AUTOPILOT_LIVE_DIR="$LIVE" AUTOPILOT_SESSION_MODE_DIR="$AH/session-mode" AUTOPILOT_COSTS_FILE="$SB/costs.jsonl" \
    AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS" ENGINE_CAPABILITY_DIR="$SB/cap" \
    AUTOPILOT_TASK_STATUS_DIR="$D/taskin" TMPDIR="$LIVE/tmp" "$@"
}
cat > "$SB/task-bin.sh" <<SH
#!/bin/sh
root=""
prev=""
for a in "\$@"; do
  if [ "\$prev" = "--root-run-id" ]; then root="\$a"; fi
  prev="\$a"
done
echo x >> "$D/calls-\$root"
cost=\$(cat "$D/cost-\$root" 2>/dev/null || echo 0)
printf '%s' "\$cost" > "$D/cost.pending"
mode=\$(cat "$D/mode-\$root" 2>/dev/null || echo ok)
if [ "\$mode" = fail ]; then echo "TASK_STATUS_INPUT_UNAVAILABLE: timed out" >&2; exit 1; fi
if [ -f "$D/stable-\$root" ]; then
  n=stable
else
  n=0
  if [ -f "$D/n-\$root" ]; then n=\$(cat "$D/n-\$root"); fi
  n=\$((n + 1))
  echo "\$n" > "$D/n-\$root"
fi
verdict=\$(cat "$D/verdict-\$root" 2>/dev/null || echo accepted)
printf '%s\n' "{\"schema_version\":1,\"artifact_type\":\"task_status_receipt\",\"root_run_id\":\"\$root\",\"receipt_digest\":\"\$n\",\"acceptance_verdict\":\"\$verdict\",\"goal\":\"g\",\"phase\":\"p\",\"candidate_commit\":\"c\",\"can_merge\":true,\"can_close\":true,\"failed_predicates\":[],\"accepted_blockers\":[],\"deferred_count\":0}"
SH
chmod +x "$SB/task-bin.sh"

cat > "$SB/driver.js" <<'JS'
const fs = require('fs'); const path = require('path');
const [, , repoRoot, key, ident, D, outRoot, logFile] = process.argv;
const { createWatcher, flockProbe } = require(path.join(repoRoot, 'src/status/runs-watch.js'));
// This sandbox's stat reports parent directories as uid 65534, so ensureTmpdir refuses every
// TMPDIR and publish never starts. The reuse behavior under test is the poll, not that check.
if (!flockProbe(process.env).ok) {
  const runtimePaths = require(path.join(repoRoot, 'scripts/lib/runtime-paths'));
  runtimePaths.ensureTmpdir = (env) => ({ ok: true, path: env.TMPDIR || require('os').tmpdir(), reason: null });
}
const out = (k, v) => process.stdout.write(`${k}=${v}\n`);
const W = (p, v) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, v); };
let mono = 0;
let T = Date.parse('2026-10-04T01:30:00.000Z');
const elapsed = () => {
  const p = path.join(D, 'cost.pending');
  try {
    const add = Number(fs.readFileSync(p, 'utf8'));
    fs.unlinkSync(p);
    if (Number.isFinite(add) && add > 0) {
      mono += add;
      // The tick already sampled now() into a local nowMs. Later samples must see finished query time.
      T += add;
    }
  } catch (_e) { /* no in-flight cost */ }
  return mono;
};
const callsOf = (root) => {
  try { return fs.readFileSync(path.join(D, `calls-${root}`), 'utf8').split('\n').filter(Boolean).length; } catch (_e) { return 0; }
};
const resetCalls = () => {
  for (const name of fs.readdirSync(D)) if (name.startsWith('calls-') || name.startsWith('n-')) fs.unlinkSync(path.join(D, name));
  try { fs.unlinkSync(path.join(D, 'cost.pending')); } catch (_e) { /* none */ }
};
const row = (root) => {
  const mf = path.join(D, 'manifests', `${root}.manifest.json`);
  W(mf, JSON.stringify({ run_id: root, root_run_id: root, ledger: path.join(D, 'ledger.jsonl'), branch: 'x' }));
  return { run_id: root, role: 'hand', runner: 'claude', model: 'sonnet', started_at: '2026-10-04T01:00:00.000Z', ended_at: null, parent_run_id: null, root_run_id: root, depth: 1, manifest: mf,
    project: ident, source: { manifest: mf, status_probe: null, exit_file: path.join(D, `${root}.exit`) }, fact_at: '2026-10-04T01:00:00.000Z', observed_at: '2026-10-04T01:00:00.000Z', probe_age_s: null, rc: null, final_status: null, elapsed_s: 5, alive: null, phase: 'running' };
};
W(path.join(D, 'ledger.jsonl'), '');
const versions = (job, rootDir = outRoot) => {
  const day = new Date(T).toISOString().slice(0, 10);
  try { return fs.readdirSync(path.join(rootDir, day, job)).filter((n) => /^v-\d{8}T\d{6}\.\d{3}Z$/.test(n)).length; } catch (_e) { return 0; }
};
const page = (job, rootDir = outRoot) => {
  const day = new Date(T).toISOString().slice(0, 10);
  try { return fs.readFileSync(path.join(rootDir, day, job, 'current', 'index.html'), 'utf8'); } catch (_e) { return ''; }
};
const failLines = () => {
  try { return fs.readFileSync(logFile, 'utf8').split('\n').filter((l) => /status task unavailable/.test(l)).length; } catch (_e) { return 0; }
};
function boot(rows, renderOut = outRoot) {
  mono = 0;
  T = Date.parse('2026-10-04T01:30:00.000Z');
  resetCalls();
  // Earlier cases leave root envelopes on the live dir; a new watcher would adopt them and poll them too.
  const live = process.env.AUTOPILOT_LIVE_DIR;
  if (live) fs.rmSync(path.join(live, 'runs'), { recursive: true, force: true });
  const w = createWatcher({
    key, env: process.env, cwd: path.join(D, '..', 'repo'), collect: () => rows, now: () => T, elapsed, interval: 10, enrichCap: 8, render: { outRoot: renderOut },
  });
  w.start();
  return w;
}
// Advance the tick clock and the monotonic clock together, the way the watcher loop waits out nextDelay after a tick.
// A finished poll's cost is added to both clocks inside elapsed(), after this tick's now() sample. That sample is a
// number, so the round's nowMs does not move; the next now() includes the query that already finished.
function run(w, limitMs) {
  const start = mono;
  let guard = 0;
  while (mono - start < limitMs && guard++ < 5000) {
    try { w.tick(); } catch (e) { out('tick_threw', e.message); }
    if (mono - start >= limitMs) break;
    const delay = Math.min(w.nextDelayMs(), limitMs - (mono - start));
    if (!(delay > 0)) break;
    mono += delay;
    T += delay;
  }
}
function step(w, ms) {
  mono += ms;
  T += ms;
  try { w.tick(); } catch (e) { out('tick_threw', e.message); }
}

// 1. One live root, each real poll costs 24s and returns a new digest. 10 min of monotonic time.
W(path.join(D, 'cost-SLOW'), '24000');
W(path.join(D, 'mode-SLOW'), 'ok');
W(path.join(D, 'verdict-SLOW'), 'accepted');
const w1 = boot([row('SLOW')]);
run(w1, 600000);
out('c1_calls', callsOf('SLOW'));
out('c1_calls_le_8', callsOf('SLOW') <= 8 && callsOf('SLOW') >= 1 ? 'yes' : 'no');
// 5. Own root and own out dir, so a publish left by case 1 cannot satisfy this. The bin would return a new digest every poll.
const OUT5 = path.join(D, 'out-hold');
W(path.join(D, 'cost-HOLD'), '24000');
W(path.join(D, 'mode-HOLD'), 'ok');
W(path.join(D, 'verdict-HOLD'), 'accepted');
const w5 = boot([row('HOLD')], OUT5);
w5.tick();
mono += 5000; T += 5000; w5.tick();
const vAfter = versions('HOLD', OUT5);
const callsBeforeHold = callsOf('HOLD');
out('c5_published', vAfter >= 1 ? 'yes' : 'no');
out('c5_page_has_verdict', page('HOLD', OUT5).includes('驗收結論：accepted') ? 'yes' : 'no');
if (vAfter >= 1) {
  step(w5, 10000); step(w5, 10000); step(w5, 10000);
  out('c5_hold_calls', callsOf('HOLD') - callsBeforeHold);
  out('c5_hold_versions', versions('HOLD', OUT5) - vAfter);
} else {
  out('c5_hold_calls', 'unpublished');
  out('c5_hold_versions', 'unpublished');
}

// 2. Rewrite the task input during the reuse window: the next tick polls again and the page shows the new verdict.
W(path.join(D, 'cost-IN'), '24000');
W(path.join(D, 'mode-IN'), 'ok');
W(path.join(D, 'verdict-IN'), 'accepted');
W(path.join(D, 'taskin', 'IN.json'), '{"root_run_id":"IN","n":1}\n');
const w2 = boot([row('IN')]);
w2.tick();
mono += 5000; T += 5000; w2.tick(); // debounce publish, still inside the reuse window
out('c2_page_before', page('IN').includes('驗收結論：accepted') ? 'yes' : 'no');
const c2before = callsOf('IN');
W(path.join(D, 'verdict-IN'), 'rejected');
W(path.join(D, 'taskin', 'IN.json'), '{"root_run_id":"IN","n":2,"changed":true}\n');
mono += 10000; T += 10000; w2.tick();
mono += 5000; T += 5000; w2.tick();
out('c2_repolled', callsOf('IN') > c2before ? 'yes' : 'no');
out('c2_page_after', page('IN').includes('驗收結論：rejected') ? 'yes' : 'no');

// 3. A 0.2s poll is never reused: six 10s ticks of a live root, plus the one publish re-poll. 7 calls, same as before.
W(path.join(D, 'cost-FAST'), '200');
W(path.join(D, 'mode-FAST'), 'ok');
W(path.join(D, 'verdict-FAST'), 'accepted');
W(path.join(D, 'stable-FAST'), '1');
const w3 = boot([row('FAST')]);
w3.tick();
for (let i = 0; i < 5; i += 1) { mono += 10000; T += 10000; w3.tick(); }
out('c3_calls', callsOf('FAST'));

// 4. A failing poll that cost 30s is not repeated for 60s; then a success restores the page. One failure log line.
W(path.join(D, 'cost-TO'), '30000');
W(path.join(D, 'mode-TO'), 'fail');
W(path.join(D, 'verdict-TO'), 'accepted');
const linesBefore = failLines();
const w4 = boot([row('TO')]);
w4.tick();
out('c4_calls_after_fail', callsOf('TO'));
out('c4_log_delta_fail', failLines() - linesBefore);
mono += 5000; T += 5000; w4.tick(); // publish re-poll must reuse
mono += 54000; T += 54000; w4.tick(); // 59s after the poll finished (5s + 54s)
out('c4_calls_inside_60', callsOf('TO'));
out('c4_log_still_one', failLines() - linesBefore);
W(path.join(D, 'mode-TO'), 'ok');
mono += 2000; T += 2000; w4.tick(); // 61s after doneAt
mono += 5000; T += 5000; w4.tick();
out('c4_calls_after_window', callsOf('TO'));
out('c4_page_recovered', page('TO').includes('驗收結論：accepted') ? 'yes' : 'no');
out('c4_log_still_one_end', failLines() - linesBefore);

// 4b. A fast success does not itself reuse. The next poll times out at 30s and must record that cost:
// 59s after the failure there is no third poll; 61s after it, there is.
W(path.join(D, 'cost-QF'), '200');
W(path.join(D, 'mode-QF'), 'ok');
W(path.join(D, 'verdict-QF'), 'accepted');
const w4b = boot([row('QF')]);
w4b.tick();
out('c4b_calls_fast', callsOf('QF'));
W(path.join(D, 'cost-QF'), '30000');
W(path.join(D, 'mode-QF'), 'fail');
mono += 10000; T += 10000; w4b.tick();
out('c4b_calls_after_fail', callsOf('QF'));
mono += 59000; T += 59000; w4b.tick();
out('c4b_calls_inside_59', callsOf('QF'));
mono += 2000; T += 2000; w4b.tick();
out('c4b_calls_after_61', callsOf('QF'));

// 6. One slow root and one fast root in the same watcher: only the slow one is reused.
W(path.join(D, 'cost-SL'), '24000');
W(path.join(D, 'mode-SL'), 'ok');
W(path.join(D, 'verdict-SL'), 'accepted');
W(path.join(D, 'stable-SL'), '1');
W(path.join(D, 'cost-FA'), '200');
W(path.join(D, 'mode-FA'), 'ok');
W(path.join(D, 'verdict-FA'), 'rejected');
W(path.join(D, 'stable-FA'), '1');
const w6 = boot([row('SL'), row('FA')]);
w6.tick();
for (let i = 0; i < 4; i += 1) { mono += 10000; T += 10000; w6.tick(); }
out('c6_slow', callsOf('SL'));
out('c6_fast', callsOf('FA'));
JS
export AUTOPILOT_RENDER_TASK_STATUS_BIN="$SB/task-bin.sh"
export AUTOPILOT_REVIEW_RETAIN_MS=999999999
LOGF="$AH/review/$KEY/live/watcher.log"
DRV="$(wenv "$NODE" "$SB/driver.js" "$REPO_ROOT" "$KEY" "$IDENT" "$D" "$AH/review/$KEY" "$LOGF" 2> "$SB/driver.err" < /dev/null)"; DRC=$?
eq 0 "$DRC" "driver exits 0 (stderr: $(head -c 400 "$SB/driver.err"))"
dv() { printf '%s\n' "$DRV" | sed -n "s/^$1=//p" | head -1; }
eq yes "$(dv c1_calls_le_8)" "24s poll, 10 min monotonic: query count is 1..8 (got $(dv c1_calls); old code polls every round)"
eq yes "$(dv c5_published)" "the first slow poll is published"
eq yes "$(dv c5_page_has_verdict)" "the page shows the task verdict"
eq 0 "$(dv c5_hold_calls)" "reuse window: three more rounds do not poll again"
eq 0 "$(dv c5_hold_versions)" "reuse window: the signature stays put, so the page is not republished"
eq yes "$(dv c2_page_before)" "before the input rewrite the page shows accepted"
eq yes "$(dv c2_repolled)" "rewriting the task input during reuse polls again on the next round"
eq yes "$(dv c2_page_after)" "the page shows the new rejected verdict"
eq 7 "$(dv c3_calls)" "a 0.2s poll is not reused: 6 ticks plus the publish re-poll is 7, same as before"
eq 1 "$(dv c4_calls_after_fail)" "the 30s failure polls once"
eq 1 "$(dv c4_log_delta_fail)" "the failure is logged once"
eq 1 "$(dv c4_calls_inside_60)" "59s after the slow failure there is still no second poll"
eq 1 "$(dv c4_log_still_one)" "the reuse of a failure does not log again"
eq 2 "$(dv c4_calls_after_window)" "past 60s the poll runs again and succeeds"
eq yes "$(dv c4_page_recovered)" "after the later success the page shows accepted"
eq 1 "$(dv c4_log_still_one_end)" "the log still has only the one transition into failure"
eq 1 "$(dv c4b_calls_fast)" "the 0.2s success polls once"
eq 2 "$(dv c4b_calls_after_fail)" "the following 30s timeout polls a second time"
eq 2 "$(dv c4b_calls_inside_59)" "59s after that slow failure there is still no third poll"
eq 3 "$(dv c4b_calls_after_61)" "61s after that slow failure the poll runs again"
eq 1 "$(dv c6_slow)" "the slow root is reused across the fast root's ticks (got $(dv c6_slow))"
eq 6 "$(dv c6_fast)" "the fast root still polls every tick plus the publish (got $(dv c6_fast))"

finalize_test
