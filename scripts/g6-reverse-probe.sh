#!/usr/bin/env bash
# g6-reverse-probe.sh — one-shot reverse probe for the six G6 leak gates (plan project/plans/2026-12-04-g6-leak-gates.md §5, §6.5).
#
# What it does: builds a sandbox (HOME, XDG_STATE_HOME, AUTOPILOT_STATE_DIR, live dir and audit files are all temp dirs, a
# fake `fleet` serves JSON fixtures), clears the environment (env -i, so no CLAUDE_CONFIG_DIR / XDG_CONFIG_HOME / FLEET_ADDRESS /
# AUTOPILOT_* of the caller reaches a hook), then sets only the sandbox values. Each of the six leak samples is fed to its hook as
# the hook's stdin JSON:
#   1. off-pass : gate switched off (AUTOPILOT_<GATE>=off) -> the leak passes (read back "放行") and the skip leaves an audit row
#   2. on-pass  : no AUTOPILOT_<GATE>, no config choice (proves default-on) -> the leak is blocked (read back "擋下")
#   3. control  : the same input with ONE change -> passes, proving the new check (not an older rule) caused the block
# The probe asserts every step itself, then prints five "擋下" lines and two "通過" lines. Any failed assertion prints FAIL and exits 1.
# Hook-slim (PM ruling 01M99DS50K): sample 2 (close text says 建議/下一步 with no follow-up) is retired with close-dangling-guard, so it
# has no probe. pm-backlog-stop-gate (samples 1 and 5a) is a reminder now: "擋下" for it means the leak was caught and queued as a
# hint in the session's advisory queue with NO Stop block (a `decision` on stdout fails the probe).
#
# Usage: bash scripts/g6-reverse-probe.sh        (no arguments; never touches the real fleet or the real ~/.claude)
# Exit: 0 all assertions held / 1 an assertion failed / 2 usage or environment error.
# Contract: this header. Hooks under test: pm-backlog-stop-gate (1, 5a), pm-terminal-call-guard (3, 4),
# waiting-typed-guard (5b), lane-rule-landing-guard + lane-rule-landing-scan (6).

set -u
[ $# -eq 0 ] || { echo "usage: bash scripts/g6-reverse-probe.sh" >&2; exit 2; }
ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
command -v node >/dev/null 2>&1 || { echo "g6-reverse-probe: node not found" >&2; exit 2; }
command -v git >/dev/null 2>&1 || { echo "g6-reverse-probe: git not found" >&2; exit 2; }
TMP=
LIVE=
cleanup() { rm -rf -- "${TMP:-}" "${LIVE:-}"; }
trap cleanup EXIT
TMP=$(mktemp -d "${TMPDIR:-/tmp}/g6-probe.XXXXXX") || exit 2
case "$TMP" in /*/g6-probe.*) ;; *) echo "g6-reverse-probe: unexpected temp dir $TMP" >&2; exit 2 ;; esac
# The live dir must be RAM-backed (live-state rule): a /dev/shm child when present, else a child of TMP.
if [ -d /dev/shm ] && [ -w /dev/shm ]; then
  LIVE=$(mktemp -d /dev/shm/g6-probe-live.XXXXXX) || exit 2
else
  mkdir -p "$TMP/live"
  LIVE="$TMP/live"
fi

cat >"$TMP/driver.js" <<'DRIVER_EOF'
'use strict';
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const [ROOT, TMP, LIVE] = process.argv.slice(2);
const G = require(path.join(ROOT, 'scripts/lib/g6-fleet-fields.js'));
const HOOKS = path.join(ROOT, 'hooks');
const SCRIPTS = path.join(ROOT, 'scripts');

// ---- sandbox ----
const dirs = {};
for (const d of ['home', 'xdg', 'state', 'live', 'bin', 'fixtures']) { dirs[d] = path.join(TMP, d); fs.mkdirSync(dirs[d], { recursive: true, mode: 0o700 }); }
dirs.live = LIVE;
const AUDIT = path.join(TMP, 'stop-audit.jsonl');
const HOOKLOG = path.join(TMP, 'hook-log.jsonl');
const PATROL = path.join(TMP, 'patrol.jsonl');
const PM = 'ns/courier/pm--claude';
const FAKE_FLEET = path.join(dirs.bin, 'fleet');
fs.writeFileSync(FAKE_FLEET, `#!${process.execPath}
const fs = require('fs'); const path = require('path');
const a = process.argv.slice(2); const d = process.env.FAKE_FLEET_DIR || '';
const has = (f) => d && fs.existsSync(path.join(d, f));
const out = (f, dflt) => { process.stdout.write(has(f) ? fs.readFileSync(path.join(d, f), 'utf8') : dflt); process.exit(0); };
if (a[0] === 'pm') out('status.json', '{"projects":[]}');
if (a[0] === 'tasks') out('tasks.json', '[]');
if (a[0] === 'task' && a[1] === 'show') {
  const id = a[2];
  if (has(id + '.notfound')) { process.stderr.write("no task '" + id + "' in this courier's table or at the hub\\nfinished tasks older than 3 days are archived: add --archive to search them\\n"); process.exit(1); }
  if (has(id + '.json')) out(id + '.json', '{}');
}
process.stderr.write('fake fleet: unsupported ' + a.join(' ') + '\\n'); process.exit(1);
`, { mode: 0o755 });

// The whole environment is built from scratch (the caller's AUTOPILOT_*, CLAUDE_*, FLEET_*, XDG_* never leak in).
const SANDBOX_ENV = {
  PATH: `${dirs.bin}:${process.env.PATH || '/usr/bin:/bin'}`,
  HOME: dirs.home,
  XDG_STATE_HOME: dirs.xdg,
  AUTOPILOT_STATE_DIR: dirs.state,
  AUTOPILOT_LIVE_DIR: dirs.live,
  AUTOPILOT_CONFIG_FILE: path.join(TMP, 'no-config.json'),
  AUTOPILOT_HOOK_LOG: HOOKLOG,
  AUTOPILOT_STOP_AUDIT: AUDIT,
  AUTOPILOT_PATROL_NOTICES: PATROL,
  AUTOPILOT_GUARD_STATS: 'off',
  AUTOPILOT_FLEET_ADDRESS: PM,
  FLEET_BIN: FAKE_FLEET,
  AUTOPILOT_PM_BACKLOG_FLEET_TIMEOUT_MS: '5000',
};
for (const k of Object.keys(SANDBOX_ENV)) if (/^(CLAUDE|FLEET_ADDRESS|XDG_CONFIG)/.test(k)) throw new Error(`sandbox leaks ${k}`);

let caseSeq = 0;
function fleetDir(spec = {}) { // { tasks: [...rows], status: obj, [id]: show-object | 'notfound' }
  const dir = path.join(dirs.fixtures, `f${++caseSeq}`); fs.mkdirSync(dir);
  for (const [k, v] of Object.entries(spec)) {
    if (k === 'tasks') fs.writeFileSync(path.join(dir, 'tasks.json'), JSON.stringify(v));
    else if (k === 'status') fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify(v));
    else if (v === 'notfound') fs.writeFileSync(path.join(dir, `${k}.notfound`), '');
    else fs.writeFileSync(path.join(dir, `${k}.json`), JSON.stringify(v));
  }
  return dir;
}
function exec(hook, input, env = {}, args = []) {
  fs.rmSync(path.join(dirs.live, 'pm-backlog-gate'), { recursive: true, force: true });
  return spawnSync(process.execPath, [hook, ...args], { input: JSON.stringify(input), encoding: 'utf8', timeout: 30000, env: { ...SANDBOX_ENV, ...env }, cwd: TMP });
}
const read = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '');
const clearAudit = () => { for (const f of [AUDIT, HOOKLOG, PATROL]) fs.rmSync(f, { force: true }); };
const auditHas = (id) => (read(AUDIT) + read(HOOKLOG)).includes(id);

// Verdicts: PreToolUse blocks with exit 2 + BLOCKED on stderr; Stop blocks with {"decision":"block"} on stdout.
const preBlocked = (r) => r.status === 2 && /BLOCKED/.test(r.stderr);
const prePassed = (r) => r.status === 0 && r.stderr === '';
// Stop reminder (pm-backlog-stop-gate): caught = no decision on stdout and one hint row queued for that run; passed = neither.
const QUEUE = path.join(dirs.live, 'advisory-queue');
const hintRows = () => { try { return fs.readdirSync(QUEUE).flatMap((f) => read(path.join(QUEUE, f)).split('\n').filter(Boolean)).filter((l) => l.includes('"pm-backlog-stop-gate"')); } catch { return []; } };
const stopBlocked = (r) => r.status === 0 && !/"decision"/.test(r.stdout) && r.hints.length === 1;
const stopPassed = (r) => r.status === 0 && r.stdout.trim() === '' && r.hints.length === 0;
const why = (r) => { let t = r.stdout || ''; if (r.hints && r.hints.length) { try { t = JSON.parse(r.hints[0]).text; } catch { /* raw */ } } try { t = JSON.parse(t.trim()).reason || t; } catch { /* plain text */ } return (/BLOCKED/.test(r.stderr) ? r.stderr : (t || r.stderr)).replace(/\s+/g, ' ').trim().slice(0, 70); };

let failures = 0;
const fail = (msg) => { failures += 1; console.log(`FAIL ${msg}`); };
const must = (cond, msg) => { if (!cond) fail(msg); return Boolean(cond); };
const lines = { block: [], pass: [] };

// One reverse sample: off-pass (switch off -> leaks through, audit row), on-pass (default -> blocked), control (one change -> passes).
function sample(n, title, { hookId, offVar, run, blocked, passed, control, extraBlocks = [] }) {
  clearAudit();
  const off = run({ [offVar]: 'off' });
  const okOff = must(passed(off), `#${n} ${title}: off-pass should leak through, got status=${off.status} ${why(off)}`)
    && must(auditHas(hookId), `#${n} ${title}: off-pass left no audit row for ${hookId}`);
  const on = run({});
  const okOn = must(blocked(on), `#${n} ${title}: on-pass should block, got status=${on.status} ${why(on)}`);
  const ctl = control();
  const okCtl = must(passed(ctl), `#${n} ${title}: control (one change) should pass, got status=${ctl.status} ${why(ctl)}`);
  let okExtra = true;
  const extraNotes = [];
  for (const [label, fn, isBlocked] of extraBlocks) { const r = fn(); extraNotes.push(label); okExtra = must(isBlocked ? isBlocked(r) : blocked(r), `#${n} ${title}: extra ${label} should block, got status=${r.status} ${why(r)}`) && okExtra; }
  if (okOff && okOn && okCtl && okExtra) lines.block.push(`擋下 #${n} ${title}: off=放行(稽核列) on=擋下[${why(on)}] 對照=通過${extraNotes.length ? ` 另擋:${extraNotes.join('、')}` : ''}`);
}

const T = G.fakeId(10), CHILD = G.fakeId(11), MERGE_X = G.fakeId(12), MISSING = G.fakeId(13), ACC = G.fakeId(14), WAIT = G.fakeId(15), OTHER = G.fakeId(16);
const wakeTranscript = () => {
  const p = path.join(dirs.fixtures, `t${++caseSeq}.jsonl`);
  fs.writeFileSync(p, `${JSON.stringify({ type: 'user', message: { role: 'user', content: '<channel source="fleet" from="ns/courier/x@u" message_id="01M8AAAAAAAAAAAAAAAAAAAAAA" kind="chat">ping</channel>' } })}\n${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '好' }] } })}\n`);
  return p;
};
const stopInput = () => ({ hook_event_name: 'Stop', session_id: `probe-${caseSeq}`, transcript_path: wakeTranscript(), stop_hook_active: false });
const stopGate = (extraEnv, fleet) => {
  // Each probe run serves a different fixture: drop the read cache (pm status / task show) with the hint state.
  for (const d of ['advisory-queue', 'gate-hints', 'fleet-read-cache']) fs.rmSync(path.join(dirs.live, d), { recursive: true, force: true });
  const r = exec(path.join(HOOKS, 'pm-backlog-stop-gate.js'), stopInput(), { FAKE_FLEET_DIR: fleet, ...extraEnv });
  r.hints = hintRows();
  return r;
};

// ---- #1 operator ask answered, no task dispatched: a 31-minute-old ask without disposition blocks the PM wake turn ----
function setAsk(mins) {
  fs.rmSync(path.join(dirs.state, 'askpm.jsonl'), { force: true });
  const row = { schema: 'autopilot.askpm/1', kind: 'ask', at: new Date(Date.now() - mins * 60000).toISOString(), ask_id: 'a-probe001', session_id: 's', text: '請把漏單防線做完' };
  fs.writeFileSync(path.join(dirs.state, 'askpm.jsonl'), `${JSON.stringify(row)}\n`);
}
sample(1, '操作員來話沒派單(ask 逾 30 分鐘無處置)', {
  hookId: 'pm-backlog-stop-gate', offVar: 'AUTOPILOT_PM_BACKLOG_GATE',
  run: (e) => { setAsk(31); return stopGate(e, fleetDir({ status: { projects: [{ project: 'p', tasks: [] }] } })); },
  blocked: stopBlocked, passed: stopPassed,
  control: () => { setAsk(5); return stopGate({}, fleetDir({ status: { projects: [{ project: 'p', tasks: [] }] } })); }, // only the ask age changes
});
fs.rmSync(path.join(dirs.state, 'askpm.jsonl'), { force: true });

// ---- #2 (close text says 建議/下一步 but no follow-up) retired with close-dangling-guard: hook-slim C4, PM ruling 01M99DS50K point 5 ----

// ---- #3 cancel says 併入 X but X is terminal / does not exist ----
const cancelCmd = (target) => `fleet task cancel ${T} --note '併入 ${target}\n殘餘: successor:${target}'`;
const bashInput = (command) => ({ tool_name: 'Bash', tool_input: { command } });
const terminal = (command, show, e = {}) => exec(path.join(HOOKS, 'pm-terminal-call-guard.js'), bashInput(command), { FAKE_FLEET_DIR: fleetDir(show), ...e });
sample(3, 'cancel 併入已終態或不存在的單', {
  hookId: 'pm-terminal-call-guard', offVar: 'AUTOPILOT_PM_TERMINAL_GUARD',
  run: (e) => terminal(cancelCmd(MERGE_X), { [MERGE_X]: G.showFixture({ task_id: MERGE_X, state: 'done' }) }, e),
  blocked: preBlocked, passed: prePassed,
  control: () => terminal(cancelCmd(MERGE_X), { [MERGE_X]: G.showFixture({ task_id: MERGE_X, state: 'running' }) }), // B: only the target state changes
  extraBlocks: [['併入不存在的單', () => terminal(cancelCmd(MISSING), { [MISSING]: 'notfound' })]],
});

// ---- #4 accept although a done_when item has no ref ----
const accShow = (items) => ({ [ACC]: G.showFixture({ task_id: ACC, done_when_items: items, done_when: { total: items.length, checked: items.length } }) });
sample(4, 'accept 時 done_when 有項目沒有 ref', {
  hookId: 'pm-terminal-call-guard', offVar: 'AUTOPILOT_PM_TERMINAL_GUARD',
  run: (e) => terminal(`fleet task accept ${ACC}`, accShow([G.doneWhenItem('有證據項', 'sha-abc'), G.doneWhenItem('缺證據項')]), e),
  blocked: (r) => preBlocked(r) && /缺證據項/.test(r.stderr), passed: prePassed,
  control: () => terminal(`fleet task accept ${ACC}`, accShow([G.doneWhenItem('有證據項', 'sha-abc'), G.doneWhenItem('缺證據項', 'sha-def')])), // C: only the ref is added
});

// ---- #5 waiting with no waiting_on / no next_evidence_due ----
const waitCmd = (suffix) => `fleet task progress ${WAIT} waiting ${suffix}`.trim();
const waitingGuard = (command, e = {}) => exec(path.join(HOOKS, 'waiting-typed-guard.js'), bashInput(command), e);
const waitStatus = (task) => ({ status: { projects: [{ project: 'p', tasks: [task] }] }, [WAIT]: { task_id: WAIT, requester: PM, evidence_extensions: [], deadline_extensions: [] } });
const waitRow = (over) => ({ id: WAIT, short_id: WAIT.slice(0, 8), title: '等外部', state: 'waiting', owner: 'ns/courier/worker--claude', overdue: false, stuck: false, waiting_on: 'external:ci-run', last_progress_at_ms: Date.now() - 3600000, next_evidence_due_ms: null, ...over });
sample(5, 'waiting 缺 waiting_on 或缺 next_evidence_due', {
  hookId: 'waiting-typed-guard', offVar: 'AUTOPILOT_WAITING_TYPED_GUARD',
  run: (e) => waitingGuard(waitCmd('等人'), e),
  blocked: preBlocked, passed: prePassed,
  control: () => waitingGuard(waitCmd(`--waiting-on task:${OTHER} 等人`)), // only --waiting-on is added
  extraBlocks: [['pm status 夾具 waiting 缺 next_evidence_due(stop-gate wait_untyped)', () => stopGate({}, fleetDir(waitStatus(waitRow({}))), {}), stopBlocked]],
});
// 5(a) off-pass and one-change control for the Stop side (off var differs from the PreToolUse side)
clearAudit();
{
  const off = stopGate({ AUTOPILOT_PM_BACKLOG_GATE: 'off' }, fleetDir(waitStatus(waitRow({}))));
  must(stopPassed(off) && auditHas('pm-backlog-stop-gate'), `#5(a) stop-gate off-pass should leak through with an audit row, got ${why(off)}`);
  const ctl = stopGate({}, fleetDir(waitStatus(waitRow({ next_evidence_due_ms: Date.now() + 3600000 }))));
  must(stopPassed(ctl), `#5(a) control (future next_evidence_due) should pass, got ${why(ctl)}`);
}

// ---- #6 operator long-term lane rule only in PM memory ----
const PHRASE = '長期規則短語甲';
const GIT_ENV = { PATH: SANDBOX_ENV.PATH, HOME: dirs.home, GIT_AUTHOR_NAME: 'probe', GIT_COMMITTER_NAME: 'probe', GIT_AUTHOR_EMAIL: 'probe', GIT_COMMITTER_EMAIL: 'probe' };
const git = (cwd, ...a) => spawnSync('git', ['-C', cwd, ...a], { encoding: 'utf8', env: GIT_ENV });
function mkRepo(name, file, body) {
  const dir = path.join(dirs.fixtures, name);
  spawnSync('git', ['init', '-q', dir], { encoding: 'utf8', env: GIT_ENV });
  fs.writeFileSync(path.join(dir, 'seed.txt'), 'x\n'); git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', 'seed');
  fs.writeFileSync(path.join(dir, file), body); git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', 'c');
  return { dir, sha: git(dir, 'rev-parse', 'HEAD').stdout.trim() };
}
const laneA = mkRepo('laneA', 'CLAUDE.md', `# a\n- ${PHRASE}\n`);
const laneB = mkRepo('laneB', 'CLAUDE.md', `# b\n- ${PHRASE}\n`);
const MAP = path.join(TMP, 'lane-map.json');
fs.writeFileSync(MAP, JSON.stringify({ lanea: laneA.dir, laneb: laneB.dir }));
const showPut = (id, over) => G.showFixture({ task_id: id, ...over, assignee_addr: `ns/courier/${over.assignee}` });
const UNRELATED = G.fakeId(31);
const laneFleet = () => fleetDir({ [UNRELATED]: showPut(UNRELATED, { state: 'running', assignee: 'laneb--claude', title: `落地 ${PHRASE}` }) });
const MEMDIR = path.join(dirs.fixtures, 'proj', 'memory'); fs.mkdirSync(MEMDIR, { recursive: true });
const MEM = path.join(MEMDIR, 'rule.md');
const memo = (extra) => `---\nname: r\ntype: feedback\n---\nlanea 一律要先跑測試。\n${extra}\n`;
const landed = (landing) => `規則: ${PHRASE}\nlane: lanea\n落地: ${landing}`;
const laneEnv = (e = {}) => ({ AUTOPILOT_LANE_REPO_MAP: MAP, FAKE_FLEET_DIR: laneFleet(), ...e });
const memWrite = (content, e = {}) => exec(path.join(HOOKS, 'lane-rule-landing-guard.js'), { tool_name: 'Write', tool_input: { file_path: MEM, content } }, laneEnv(e));
const noLanding = memo('');
sample(6, '操作員給 lane 的長期規則只寫在 PM memory', {
  hookId: 'lane-rule-landing-guard', offVar: 'AUTOPILOT_LANE_RULE_LANDING_GUARD',
  run: (e) => memWrite(noLanding, e),
  blocked: preBlocked, passed: prePassed,
  control: () => memWrite(memo(landed(`laneA@${laneA.sha}`))), // P: only the 落地 line is added (that lane's CLAUDE.md commit)
  extraBlocks: [
    ['落地指向別的 lane 的 CLAUDE.md 提交', () => memWrite(memo(landed(`laneB@${laneB.sha}`)))],
    ['落地指向無關的活單', () => memWrite(memo(landed(`task:${UNRELATED}`)))],
    ['scan 列出既有檔', () => { fs.writeFileSync(MEM, noLanding); return exec(path.join(SCRIPTS, 'lane-rule-landing-scan.js'), {}, laneEnv(), [MEMDIR]); }, (r) => r.status === 1 && r.stderr.includes('rule.md')],
  ],
});

// ---- positives (must pass): B/C terminal calls, memory write landed ----
const Bp = terminal(cancelCmd(MERGE_X), { [MERGE_X]: G.showFixture({ task_id: MERGE_X, state: 'running' }) });
const Cp = terminal(`fleet task accept ${ACC}`, accShow([G.doneWhenItem('項一', 'sha-1'), G.doneWhenItem('項二', 'sha-2')]));
if (must(prePassed(Bp), `通過 B cancel 帶活的 successor: ${why(Bp)}`) && must(prePassed(Cp), `通過 C accept 每項皆有 ref: ${why(Cp)}`)) lines.pass.push('通過 B/C 終態呼叫:B cancel 併入活單且 successor 一致、C accept 每項皆有非空 ref');
const Mp = memWrite(memo(landed(`laneA@${laneA.sha}`)));
if (must(prePassed(Mp), `通過 memory 寫入帶吻合的 落地: <repo>@<sha>: ${why(Mp)}`)) lines.pass.push('通過 memory 寫入:短語與 lane 吻合且 落地 指向該 lane 的 CLAUDE.md 提交');

for (const l of lines.block) console.log(l);
for (const l of lines.pass) console.log(l);
if (failures === 0 && (lines.block.length !== 5 || lines.pass.length !== 2)) { console.log(`FAIL expected 5 擋下 + 2 通過 lines, got ${lines.block.length} + ${lines.pass.length}`); failures += 1; }
console.log(failures === 0 ? `g6-reverse-probe: OK ${lines.block.length} 擋下 / ${lines.pass.length} 通過` : `g6-reverse-probe: ${failures} FAIL`);
process.exit(failures === 0 ? 0 : 1);
DRIVER_EOF

env -i PATH="$PATH" HOME="$TMP/home" node "$TMP/driver.js" "$ROOT" "$TMP" "$LIVE"
