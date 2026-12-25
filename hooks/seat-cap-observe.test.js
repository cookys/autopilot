'use strict';
require('./tests/isolate-self.js');
// seat-cap observe-only mode in the post-tool-chain (Fleet-Task 01M9V94HT5PSXH5PH9X1P428SF).
//
// In the chain a foundation-seat guard's capSelf child read an empty stdin and the guard judged
// nothing. The chain now runs its members in-process (the member-cap marker), the guards judge
// again, and — until the mode constant flips — only RECORD what they would do:
//   A. the member-cap marker makes capSelf return without spawning a child;
//   B. depth0-delegate-gate and decision-recall-guard write {at, seat, hook, rule, would, sub}
//      rows to autopilot/seat-cap-observe.jsonl instead of blocking, printing or logging;
//   C. standalone runs and non-foundation seats keep blocking exactly as before.
// Sandbox HOME/state per run; the real ~/.claude is never touched.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, spawn } = require('child_process');

const HOOKS = __dirname;
const ENTRY = path.join(HOOKS, 'post-tool-chain.js');
const CAP = path.join(HOOKS, '_shared', 'seat-cap.js');
const { PRE_MEMBERS } = require('./post-tool-chain-lib.js');

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-cap-observe-'));
test.after(() => fs.rmSync(sandbox, { recursive: true, force: true }));

// The decision-recall stub fleet: one answered card the test question repeats.
const CARDS = { cards: [
  { state: 'answered', card: { card_id: 'd-3f8dd50f', question: '搬遷後權限表要把 PM 地址換成哪個？', options: null }, answer: { answer_id: 'a-0001', free_text: '換成 cookys/<host>/pm--claude' } },
] };
const recallDir = path.join(sandbox, 'recall');
fs.mkdirSync(recallDir, { recursive: true });
const cardsFile = path.join(recallDir, 'cards.json');
fs.writeFileSync(cardsFile, JSON.stringify(CARDS));
const fleetStub = path.join(recallDir, 'fleet');
fs.writeFileSync(fleetStub, `#!/usr/bin/env node\nprocess.stdout.write(require('fs').readFileSync(${JSON.stringify(cardsFile)},'utf8'));\n`, { mode: 0o755 });
const RECALL_ENV = {
  AUTOPILOT_DECISION_RECALL_FLEET_BIN: fleetStub,
  AUTOPILOT_RECALL_RECORDS_DIR: '/nonexistent-sco',
  AUTOPILOT_DECISION_RECALL_EMBED: 'off',
  AUTOPILOT_CONFIG_FILE: '/nonexistent-sco.json',
};

let runs = 0;
function env(extra = {}, stateDir = null) {
  const h = path.join(sandbox, `h${runs++}`);
  const state = stateDir || path.join(h, 'state');
  fs.mkdirSync(path.join(state, 'autopilot'), { recursive: true });
  const e = { ...process.env, HOME: h, USERPROFILE: h, TMPDIR: path.join(h, 'tmp'), CLAUDE_PLUGIN_ROOT: path.dirname(HOOKS), XDG_STATE_HOME: state, ...extra };
  for (const k of Object.keys(e)) if (/^(AUTOPILOT_|FLEET_)/.test(k) && !(k in extra)) delete e[k];
  fs.mkdirSync(path.join(h, 'tmp'), { recursive: true });
  return { h, e, state };
}

function observeFile(state) {
  return path.join(state, 'autopilot', 'seat-cap-observe.jsonl');
}

function observeRows(state) {
  const text = fs.readFileSync(observeFile(state), 'utf8');
  return text.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function runChain(payload, extra = {}, stateDir = null) {
  const { h, e, state } = env(extra, stateDir);
  const r = spawnSync(process.execPath, [ENTRY, '--pre'], {
    input: typeof payload === 'string' ? payload : JSON.stringify(payload), env: e, cwd: h, encoding: 'utf8',
  });
  return { code: r.status, out: r.stdout, err: r.stderr, h, e, state };
}

const bash = (command, extra = {}) => ({
  hook_event_name: 'PreToolUse', tool_name: 'Bash', session_id: 'sess-sco', cwd: sandbox, ...extra,
  tool_input: { command },
});
// 秘密字樣執行時才組出來，測試本文不留完整的可觸發字樣。
const SECRET_CMD = 'cat .en' + 'v';
const RECALL_BODY = '[操作員決定]\nquestion: PM 新地址換授權表';
const RECALL_CMD = `fleet send ns/c/pm--claude '${RECALL_BODY}'`;
// [name, payload, the observe rule the case records (null: records nothing)]
const CASES = [
  ['tmux', bash('tmux ' + 'kill-server'), 'default-server-kill'],
  ['secret', bash(SECRET_CMD), 'secret-print'],
  ['recall', bash(RECALL_CMD), 'decision-recall'],
  ['harmless', bash('ls -la'), null],
];
const FOUNDATION = ['ns/host/pm--claude', 'ns/host/hangar--claude'];
const LANE = 'ns/host/autopilot--claude';

test('A: with the member-cap marker set, capSelf returns and the member keeps running in-process', () => {
  const h = fs.mkdtempSync(path.join(sandbox, 'cap-'));
  const file = path.join(h, 'member.js');
  fs.writeFileSync(file, `'use strict';
const { capSelf } = require(${JSON.stringify(CAP)});
globalThis[Symbol.for('autopilot.post-tool-chain.member-cap')] = () => {};
capSelf(__filename);
setInterval(() => {}, 1000000);
`);
  const envp = { ...process.env, FLEET_ADDRESS: 'ns/host/pm--claude', AUTOPILOT_SEAT_CAP_MS: '200' };
  const child = spawn(process.execPath, [file], { env: envp });
  // Without the marker capSelf caps its child and this process fail-open exits 0 in ~200ms.
  // With it, capSelf returns and the member body keeps the process alive.
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, arg) => { if (!settled) { settled = true; clearTimeout(timer); fn(arg); } };
    const timer = setTimeout(() => {
      const alive = child.exitCode === null && child.signalCode === null;
      child.kill('SIGKILL');
      done(alive ? resolve : reject, alive ? undefined : new Error('member already gone'));
    }, 700);
    child.on('close', (code) => done(reject, new Error(`member exited ${code}; capSelf did not return on the marker`)));
  });
});

test('observe mode: lane blocks three and passes one; pm and hangar pass all four with empty output and three rows each', () => {
  for (const seat of [LANE, ...FOUNDATION]) {
    const foundation = seat !== LANE;
    const state = path.join(sandbox, `state-${seat.replace(/\//g, '-')}observe`);
    const rows = [];
    for (const [name, payload, rule] of CASES) {
      const r = runChain(payload, { FLEET_ADDRESS: seat, ...RECALL_ENV }, state);
      if (!foundation) {
        if (name === 'harmless') {
          assert.strictEqual(r.code, 0, `${seat}/${name} exit`);
          assert.strictEqual(r.out, '', `${seat}/${name} stdout`);
        } else if (name === 'recall') {
          assert.strictEqual(r.code, 2, `${seat}/${name} exit`);
        } else {
          assert.strictEqual(r.code, 0, `${seat}/${name} exit`);
          assert.match(r.out, /"permissionDecision":"deny"/, `${seat}/${name} deny`);
        }
        continue;
      }
      assert.strictEqual(r.code, 0, `${seat}/${name} exit ${r.code} stderr ${r.err}`);
      assert.strictEqual(r.out, '', `${seat}/${name} stdout`);
      assert.strictEqual(r.err, '', `${seat}/${name} stderr`);
      if (rule) rows.push({ name, rule });
    }
    if (!foundation) continue;
    const file = observeFile(state);
    const parsed = observeRows(state);
    assert.strictEqual(parsed.length, 3, `${seat} observe rows`);
    assert.deepStrictEqual(parsed.map((x) => x.rule), rows.map((x) => x.rule), `${seat} rules`);
    for (const row of parsed) {
      assert.strictEqual(row.would, 'deny');
      assert.strictEqual(row.hook, row.rule === 'decision-recall' ? 'decision-recall-guard' : 'depth0-delegate-gate');
      assert.strictEqual(row.seat, seat.split('/').pop());
      assert.strictEqual(row.sub, false);
      assert.ok(row.at, 'row has at');
      assert.deepStrictEqual(Object.keys(row).sort(), ['at', 'hook', 'rule', 'seat', 'sub', 'would'], 'row fields');
    }
    const text = fs.readFileSync(file, 'utf8');
    for (const needle of ['$BUILD_DIR', '.en' + 'v', RECALL_BODY, 'fleet send']) {
      assert.ok(!text.includes(needle), `${seat} observe file must not carry command text: ${needle}`);
    }
  }
});

// A delete whose path may be empty, or that names home or root, blocks on every seat (PM ruling 2026-12-25).
const DELETES = [
  ['rm -rf $BUILD_DIR', 'rm-var-target'], ['rm -rf ""', 'rm-var-target'], ['rm -rf ~', 'rm-home-root'], ['rm -rf /', 'rm-home-root'],
  ["sh -c 'rm -rf \"$X\"'", 'rm-wrapped'], ['for d in a; do rm -rf "$X/$d"; done', 'rm-wrapped'], ['cat l | xargs rm -rf', 'rm-wrapped'],
  ['find "$X" -exec rm -rf {} +', 'rm-wrapped'],
];
test('foundation seats block a dangerous delete in the chain, main line and subagent, and still record it', () => {
  for (const seat of ['pm', 'ops', 'hangar', 'updater', 'capacity'].map((s) => `ns/host/${s}--claude`)) {
    for (const [cmd, rule] of seat.includes('/pm-') ? DELETES : DELETES.slice(0, 3)) {
      for (const extra of [{}, { agent_id: 'sub-1' }]) {
        const r = runChain(bash(cmd, extra), { FLEET_ADDRESS: seat });
        assert.strictEqual(r.code, 0, `${seat} ${cmd}: ${r.err}`);
        assert.match(r.out, /"permissionDecision":"deny"/, `${seat} ${cmd}`);
        assert.ok(r.out.includes(`(${rule})`), `${seat} ${cmd} names ${rule}`);
        assert.deepStrictEqual(observeRows(r.state).map((x) => [x.rule, x.would, x.sub]), [[`bash-launch-guard:${rule}`, 'deny', !!extra.agent_id]]);
      }
    }
    const ok = runChain(bash('rm -rf /srv/x/build'), { FLEET_ADDRESS: seat });
    assert.strictEqual(ok.out, '', `${seat} written-out path`);
    assert.strictEqual(fs.existsSync(observeFile(ok.state)), false);
  }
});

test('enforce mode: pm and hangar block all three, no observe file', () => {
  for (const seat of [LANE, ...FOUNDATION]) {
    for (const [name, payload] of CASES) {
      const r = runChain(payload, { FLEET_ADDRESS: seat, AUTOPILOT_SEAT_CAP_MODE: 'enforce', ...RECALL_ENV });
      if (name === 'harmless') {
        assert.strictEqual(r.code, 0, `${seat}/${name} exit`);
        assert.strictEqual(r.out, '', `${seat}/${name} stdout`);
      } else if (name === 'recall') {
        assert.strictEqual(r.code, 2, `${seat}/${name} exit`);
      } else {
        assert.strictEqual(r.code, 0, `${seat}/${name} exit`);
        assert.match(r.out, /"permissionDecision":"deny"/, `${seat}/${name} deny`);
      }
      assert.strictEqual(fs.existsSync(observeFile(r.state)), false, `${seat}/${name} observe file`);
    }
  }
});

test('standalone: all three seats block as before', () => {
  for (const seat of [LANE, ...FOUNDATION]) {
    const { h, e } = env({ FLEET_ADDRESS: seat });
    const rmvar = spawnSync(process.execPath, [path.join(HOOKS, 'depth0-delegate-gate.js')], {
      input: JSON.stringify(bash('rm -rf $BUILD_DIR')), env: e, cwd: h, encoding: 'utf8',
    });
    assert.strictEqual(rmvar.status, 0, `${seat} depth0 exit`);
    assert.match(rmvar.stdout, /"permissionDecision":"deny"/, `${seat} depth0 deny`);

    const recall = spawnSync(process.execPath, [path.join(HOOKS, 'decision-recall-guard.js')], {
      input: JSON.stringify({ tool_name: 'mcp__fleet__send', tool_input: { to: 'x/y/z', content: RECALL_BODY } }),
      env: { ...e, ...RECALL_ENV }, cwd: h, encoding: 'utf8',
    });
    assert.strictEqual(recall.status, 2, `${seat} recall exit`);
    assert.match(recall.stderr, /^BLOCKED: /m, `${seat} recall stderr`);
  }
});

test('observe file unwritable: pm still passes a record-only rule, no error', () => {
  const h = path.join(sandbox, `ro${runs++}`);
  const state = path.join(h, 'state');
  fs.mkdirSync(path.join(h, 'tmp'), { recursive: true });
  fs.mkdirSync(state, { recursive: true });
  fs.chmodSync(state, 0o500);
  try {
    const e = { ...process.env, HOME: h, USERPROFILE: h, TMPDIR: path.join(h, 'tmp'), CLAUDE_PLUGIN_ROOT: path.dirname(HOOKS), XDG_STATE_HOME: state, FLEET_ADDRESS: 'ns/host/pm--claude' };
    for (const k of Object.keys(e)) if (/^(AUTOPILOT_|FLEET_)/.test(k) && !(k in { FLEET_ADDRESS: e.FLEET_ADDRESS })) delete e[k];
    const r = spawnSync(process.execPath, [ENTRY, '--pre'], { input: JSON.stringify(bash(SECRET_CMD)), env: e, cwd: h, encoding: 'utf8' });
    assert.strictEqual(r.status, 0, `exit ${r.status}: ${r.stderr}`);
    assert.strictEqual(r.stdout, '', 'stdout');
    assert.strictEqual(r.stderr, '', 'stderr');
  } finally {
    fs.chmodSync(state, 0o700);
  }
});

test('observe mode does not leak: another guard in the chain still blocks on a pm seat', () => {
  // pm-terminal-call-guard: a terminal call inside a loop is refused on every seat, observe mode or not.
  const cmd = 'for i in 1 2; do fleet task cancel 01M9V94HT5PSXH5PH9X1P428SF; done';
  const r = runChain(bash(cmd), { FLEET_ADDRESS: 'ns/host/pm--claude' });
  assert.strictEqual(r.code, 2, `exit ${r.code}: ${r.err}`);
  assert.match(r.err, /BLOCKED: |終態呼叫/, 'the other guard names the block');
});

test('an unfinished observe guard records rule incomplete and does not block', () => {
  const dir = path.join(sandbox, 'stub-hang');
  fs.mkdirSync(dir, { recursive: true });
  const hang = `'use strict';
const deadline = Date.now() + 5000;
while (Date.now() < deadline) {}
`;
  for (const stem of PRE_MEMBERS) {
    const stub = stem === 'opt-in-multiplexer' ? 'module.exports = { hasEnabled: () => false };' : '';
    fs.writeFileSync(path.join(dir, `${stem}.js`), stem === 'depth0-delegate-gate' || stem === 'decision-recall-guard' ? hang : stub);
  }
  const base = { AUTOPILOT_PTC_DIR: dir, AUTOPILOT_PTC_TIMEOUT_MS: '300' };
  // A command the prefilter lets through to BOTH observe guards (fleet + send for decision-recall).
  const pm = runChain(bash('fleet send ns/c/x hello'), { ...base, FLEET_ADDRESS: 'ns/host/pm--claude' });
  assert.strictEqual(pm.code, 0, `pm must not block: ${pm.err}`);
  assert.doesNotMatch(pm.out, /permissionDecision/, 'no deny reaches the seat');
  const rows = observeRows(pm.state);
  assert.deepStrictEqual(rows.map((x) => [x.hook, x.rule, x.would]).sort(), [
    ['decision-recall-guard', 'incomplete', 'deny'],
    ['depth0-delegate-gate', 'incomplete', 'deny'],
  ]);

  const lane = runChain(bash('fleet send ns/c/x hello'), { ...base, FLEET_ADDRESS: LANE });
  assert.match(lane.out, /"permissionDecision":"deny"/, 'a lane seat keeps the unfinished-guard deny');
  assert.strictEqual(fs.existsSync(observeFile(lane.state)), false, 'no observe rows for a lane seat');
});

// ---- counting accuracy (Fleet-Task 01M9V94HT5PSXH5PH9X1P428SF) ----
// A stub dir replaces every PRE member: opt-in-multiplexer is disabled, the guard under test
// crashes or hangs, everything else is an empty pass-through.

function stubDir(name, guardStem, body) {
  const dir = path.join(sandbox, name);
  fs.mkdirSync(dir, { recursive: true });
  for (const stem of PRE_MEMBERS) {
    const stub = stem === 'opt-in-multiplexer' ? 'module.exports = { hasEnabled: () => false };' : '';
    fs.writeFileSync(path.join(dir, `${stem}.js`), stem === guardStem ? body : stub);
  }
  return dir;
}

const PM_BASE = { AUTOPILOT_PTC_TIMEOUT_MS: '300' };

test('a pm-seat guard crashing with a code that is neither 0 nor 2 passes, prints nothing and records exactly one incomplete row', () => {
  const dir = stubDir('stub-crash', 'depth0-delegate-gate', 'process.exitCode = 1;');
  const pm = runChain(bash('ls -la'), { ...PM_BASE, AUTOPILOT_PTC_DIR: dir, FLEET_ADDRESS: 'ns/host/pm--claude' });
  assert.strictEqual(pm.code, 0, `pm must not block: ${pm.err}`);
  assert.strictEqual(pm.out, '', 'stdout empty');
  assert.strictEqual(pm.err, '', 'stderr empty');
  const rows = observeRows(pm.state);
  assert.strictEqual(rows.length, 1, `exactly one row: ${JSON.stringify(rows)}`);
  assert.deepStrictEqual([rows[0].hook, rows[0].rule, rows[0].would], ['depth0-delegate-gate', 'incomplete', 'deny']);
});

test('a timed-out pm-seat guard records exactly one incomplete row', () => {
  const hang = `'use strict';
const deadline = Date.now() + 5000;
while (Date.now() < deadline) {}
`;
  const dir = stubDir('stub-timeout', 'depth0-delegate-gate', hang);
  const pm = runChain(bash('ls -la'), { ...PM_BASE, AUTOPILOT_PTC_DIR: dir, FLEET_ADDRESS: 'ns/host/pm--claude' });
  assert.strictEqual(pm.code, 0, `pm must not block: ${pm.err}`);
  assert.strictEqual(pm.out, '', 'stdout empty');
  const rows = observeRows(pm.state);
  assert.strictEqual(rows.length, 1, `exactly one row: ${JSON.stringify(rows)}`);
  assert.deepStrictEqual([rows[0].hook, rows[0].rule, rows[0].would], ['depth0-delegate-gate', 'incomplete', 'deny']);
});

test('two bodies that would both block record exactly one deny row', () => {
  const cmd = `fleet send ns/c/pm--claude '${RECALL_BODY}' ; fleet send ns/c/pm--claude '${RECALL_BODY}'`;
  const pm = runChain(bash(cmd), { FLEET_ADDRESS: 'ns/host/pm--claude', ...RECALL_ENV });
  assert.strictEqual(pm.code, 0, `pm must not block: ${pm.err}`);
  assert.strictEqual(pm.out, '', 'stdout empty');
  assert.strictEqual(pm.err, '', 'stderr empty');
  const rows = observeRows(pm.state);
  assert.strictEqual(rows.length, 1, `exactly one row: ${JSON.stringify(rows)}`);
  assert.deepStrictEqual([rows[0].hook, rows[0].rule, rows[0].would], ['decision-recall-guard', 'decision-recall', 'deny']);
});

test('warnings only: exactly one warn row, stderr stays empty', () => {
  const failBin = path.join(recallDir, 'fleet-fail');
  fs.writeFileSync(failBin, '#!/usr/bin/env node\nprocess.exit(1);\n', { mode: 0o755 });
  const pm = runChain(bash(`fleet send ns/c/pm--claude '${RECALL_BODY}'`), {
    FLEET_ADDRESS: 'ns/host/pm--claude',
    ...RECALL_ENV,
    AUTOPILOT_DECISION_RECALL_FLEET_BIN: failBin,
  });
  assert.strictEqual(pm.code, 0, `exit ${pm.code}: ${pm.err}`);
  assert.strictEqual(pm.out, '', 'stdout empty');
  assert.strictEqual(pm.err, '', 'stderr must stay empty in observe mode');
  const rows = observeRows(pm.state);
  assert.strictEqual(rows.length, 1, `exactly one row: ${JSON.stringify(rows)}`);
  assert.deepStrictEqual([rows[0].hook, rows[0].rule, rows[0].would], ['decision-recall-guard', 'decision-recall', 'warn']);
});
