// hooks/askpm-log.test.js — PM-session ask/reply log. The hook must stay silent and fail open.
// Negative control: a real operator prompt is an ask; an injected prompt is a turn marker, not an ask.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HOOK = path.join(__dirname, 'askpm-log.js');
const PM = 'ns/host-a/pm--claude';
const CONSOLE_OK = '{"schema":"autopilot.console/1","mode":"program"}';

function run(payload, env, files) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'askpm-home-'));
  const state = path.join(home, 'state');
  fs.mkdirSync(state, { recursive: true });
  for (const [rel, body] of Object.entries(files || {})) {
    const abs = path.join(home, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body);
  }
  const input = { ...payload };
  if (typeof input.cwd !== 'string' || input.cwd === '') input.cwd = home;
  const r = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify(input),
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      HOME: home,
      TMPDIR: home,
      AUTOPILOT_STATE_DIR: state,
      AUTOPILOT_HOOK_ASKPM_LOG: '1',
      ...env,
    },
  });
  const file = path.join(state, 'askpm.jsonl');
  const lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
  fs.rmSync(home, { recursive: true, force: true });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, lines };
}

test('injected message is a turn marker, not an ask; a real operator prompt is', () => {
  const pm = { '.claude/console.json': CONSOLE_OK };
  const real = run({ hook_event_name: 'UserPromptSubmit', session_id: 's', prompt: '記憶線要不要合併？' }, {}, pm);
  assert.equal(real.status, 0, real.stderr);
  assert.equal(real.stdout, '');
  assert.equal(real.lines.length, 1, 'real prompt recorded');
  assert.equal(JSON.parse(real.lines[0]).kind, 'ask');
  for (const prompt of [
    '[待決回覆]\n甲',
    '[待決回覆·更正] d-00000000 → 甲',
    '<system-reminder>do not record</system-reminder>',
    '<task-notification>done</task-notification>',
    'hello <channel source="fleet" from="ns/host-a/pm--claude@1" message_id="m" kind="chat">body</channel>',
    '{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"advisory"}}',
  ]) {
    const inj = run({ hook_event_name: 'UserPromptSubmit', session_id: 's', prompt }, {}, pm);
    assert.equal(inj.status, 0, inj.stderr);
    assert.equal(inj.stdout, '');
    assert.equal(inj.lines.length, 1, 'injected turn marker missing: ' + prompt.slice(0, 40));
    const row = JSON.parse(inj.lines[0]);
    assert.equal(row.kind, 'turn', 'injected recorded as an ask: ' + prompt.slice(0, 40));
    assert.equal(row.injected, true);
    assert.equal(row.schema, 'autopilot.askpm/1');
    assert.equal(row.text, undefined);
  }
});

test('a scheduled prompt (loop/cron wake, ScheduleWakeup wake, sentinel, fleet-watch wake) is a turn marker with no ask_id; a real operator prompt still gets one', () => {
  // Reverse case: every scheduled form goes through onPrompt and must append kind:'turn', never an ask row.
  // The Stop gate then has no open ask, so it demands no disposition. Negative control: deleting the
  // isScheduledPrompt branch from onPrompt() makes each of these an ask row and this test red.
  const scheduled = [
    { prompt: '/loop 5m 檢查 fleet watch 進度' },
    { prompt: '繼續', turnOrigin: 'scheduled' },
    { prompt: '繼續', wakeupSource: 'schedule_wakeup' },
    { prompt: '<<autonomous-loop>>\n下一輪：檢查 MR !42 的狀態' },
    { prompt: '[fleet watch wake] task 01M8YECCBY1D3TY3K26JRCZN6H 有新進度' },
    { prompt: '[fleet courier wake] task 01M8YECCBY1D3TY3K26JRCZN6H 到期' },
  ];
  for (const extra of scheduled) {
    const s = pmSession();
    try {
      const payload = { hook_event_name: 'UserPromptSubmit', session_id: 's', ...extra };
      const r = s.send(payload);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout, '', `scheduled prompt must stay silent: ${JSON.stringify(extra).slice(0, 60)}`);
      const rows = s.rows();
      assert.equal(rows.length, 1, `one row expected: ${JSON.stringify(extra).slice(0, 60)}`);
      assert.equal(rows[0].kind, 'turn', `scheduled prompt recorded as an ask: ${JSON.stringify(extra).slice(0, 60)}`);
      assert.equal(rows[0].ask_id, undefined, `scheduled prompt must not carry an ask_id: ${JSON.stringify(extra).slice(0, 60)}`);
      assert.equal(rows[0].scheduled, true);
      assert.equal(rows[0].schema, 'autopilot.askpm/1');
      assert.equal(rows[0].text, undefined);
      // The Stop gate sees a closed log (a turn row, no open ask): no reply, no disposition demanded.
      const stop = s.send({ hook_event_name: 'Stop', last_assistant_message: 'x' });
      assert.equal(stop.status, 0, stop.stderr);
      const after = s.rows();
      assert.equal(after.filter((r) => r.kind === 'reply').length, 0);
      assert.equal(after.filter((r) => r.kind === 'ask').length, 0);
    } finally {
      s.cleanup();
    }
  }
  // Positive case: an ordinary operator prompt on the PM seat still gets an ask_id. The PM gate in
  // onPrompt is the shared pm-console walk, which reads console.json only at a dir with a git marker,
  // so the fixture carries one (same shape as the child-git-repo test's pmDir).
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'askpm-sched-'));
  try {
    const pmDir = path.join(root, 'pm');
    const state = path.join(root, 'state');
    fs.mkdirSync(path.join(pmDir, '.git'), { recursive: true });
    fs.writeFileSync(path.join(pmDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    fs.mkdirSync(path.join(pmDir, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(pmDir, '.claude', 'console.json'), CONSOLE_OK);
    fs.mkdirSync(state, { recursive: true });
    const send = (payload) => spawnSync(process.execPath, [HOOK], {
      input: JSON.stringify({ cwd: pmDir, session_id: 's', ...payload }),
      encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: root, TMPDIR: root, AUTOPILOT_STATE_DIR: state, AUTOPILOT_HOOK_ASKPM_LOG: '1' },
    });
    const real = send({ hook_event_name: 'UserPromptSubmit', prompt: '記憶線要不要合併？' });
    assert.equal(real.status, 0, real.stderr);
    const rows = fs.readFileSync(path.join(state, 'askpm.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].kind, 'ask');
    assert.match(rows[0].ask_id, /^a-[0-9a-f]{8}$/);
    assert.equal(rows[0].scheduled, undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a non-PM session records nothing', () => {
  const r = run(
    { hook_event_name: 'UserPromptSubmit', session_id: 's', prompt: '這題給 PM' },
    { FLEET_ADDRESS: 'ns/host-a/game-lead--claude' },
  );
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
  assert.equal(r.lines.length, 0);
  const missing = run(
    { hook_event_name: 'UserPromptSubmit', session_id: 's', prompt: '沒有位址' },
    { FLEET_ADDRESS: '' },
  );
  assert.equal(missing.lines.length, 0);
});

test('the hook writes nothing to stdout', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'askpm-home-'));
  const state = path.join(home, 'state');
  const transcript = path.join(home, 't.jsonl');
  fs.mkdirSync(state, { recursive: true });
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'console.json'), CONSOLE_OK);
  fs.writeFileSync(transcript, [
    JSON.stringify({ type: 'user', message: { role: 'user', content: '進度？' } }),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '等回報：遊戲線\n明天再看' }] } }),
  ].join('\n') + '\n');
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    TMPDIR: home,
    AUTOPILOT_STATE_DIR: state,
    AUTOPILOT_HOOK_ASKPM_LOG: '1',
  };
  const ask = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: 's', prompt: '進度？', cwd: home }),
    encoding: 'utf8',
    env,
  });
  const stop = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ hook_event_name: 'Stop', session_id: 's', transcript_path: transcript, cwd: home }),
    encoding: 'utf8',
    env,
  });
  const again = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ hook_event_name: 'Stop', session_id: 's', transcript_path: transcript, stop_hook_active: true, cwd: home }),
    encoding: 'utf8',
    env,
  });
  const lines = fs.readFileSync(path.join(state, 'askpm.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  fs.rmSync(home, { recursive: true, force: true });
  assert.equal(ask.status, 0, ask.stderr);
  assert.equal(ask.stdout, '');
  assert.equal(stop.status, 0, stop.stderr);
  assert.equal(stop.stdout, '');
  assert.equal(stop.stderr, '');
  assert.equal(again.stdout, '');
  assert.equal(lines.length, 2, 'ask plus one reply; stop_hook_active does not append again');
  assert.deepEqual(lines[1].lines, ['等回報：遊戲線', '明天再看']);
});

// Isolated from run(): no FLEET_ADDRESS unless the case sets it. The PM gate is console.json only.
function gateRun(extra, env, files) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'askpm-gate-'));
  const state = path.join(home, 'state');
  const tree = path.join(home, 'tree');
  fs.mkdirSync(state, { recursive: true });
  fs.mkdirSync(tree, { recursive: true });
  for (const [rel, body] of Object.entries(files || {})) {
    const abs = path.join(tree, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body);
  }
  const cwd = extra && extra.cwdRel ? path.join(tree, extra.cwdRel) : tree;
  fs.mkdirSync(cwd, { recursive: true });
  const payload = {
    hook_event_name: 'UserPromptSubmit',
    session_id: 's',
    prompt: '記憶線要不要合併？',
    cwd,
  };
  const r = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      HOME: home,
      TMPDIR: home,
      AUTOPILOT_STATE_DIR: state,
      AUTOPILOT_HOOK_ASKPM_LOG: '1',
      ...env,
    },
  });
  const file = path.join(state, 'askpm.jsonl');
  const lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
  fs.rmSync(home, { recursive: true, force: true });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, lines };
}

test('console.json in cwd records', () => {
  const r = gateRun(null, { FLEET_ADDRESS: '' }, { '.claude/console.json': CONSOLE_OK });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
  assert.equal(r.lines.length, 1, 'cwd console.json did not record');
  assert.equal(JSON.parse(r.lines[0]).kind, 'ask');
});

test('console.json in an ancestor records', () => {
  const r = gateRun({ cwdRel: 'a/b' }, { FLEET_ADDRESS: '' }, { '.claude/console.json': CONSOLE_OK });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.lines.length, 1, 'ancestor console.json did not record');
});

test('absent console.json records nothing', () => {
  const r = gateRun(null, { FLEET_ADDRESS: PM, FLEET_MEMBER: 'pm--claude' }, {});
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
  assert.equal(r.lines.length, 0, 'absent console.json recorded');
});

test('opt-in on but no console.json records nothing', () => {
  const r = gateRun(null, { FLEET_ADDRESS: '' }, {});
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
  assert.equal(r.lines.length, 0, 'opt-in without console.json recorded');
});

test('AUTOPILOT_ASKPM=1 alone records nothing', () => {
  const r = gateRun(null, { AUTOPILOT_ASKPM: '1', FLEET_ADDRESS: '' }, {});
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
  assert.equal(r.lines.length, 0, 'old env alone recorded');
});

test('malformed console.json records nothing', () => {
  const r = gateRun(null, { FLEET_ADDRESS: PM }, { '.claude/console.json': '{not json' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.lines.length, 0, 'malformed console.json recorded');
});

test('other schema records nothing', () => {
  const r = gateRun(null, { FLEET_ADDRESS: PM }, { '.claude/console.json': '{"schema":"other/1","mode":"program"}' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.lines.length, 0, 'other schema recorded');
});

test('FLEET_ADDRESS pm--claude alone records nothing', () => {
  const r = gateRun(null, { FLEET_ADDRESS: PM }, {});
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
  assert.equal(r.lines.length, 0, 'FLEET_ADDRESS alone recorded');
});

// Host Stop entry is the opt-in multiplexer (hooks.json). owner-question-guard is a
// later Stop command: it can block the first Stop, and the turn then ends on a second
// Stop with stop_hook_active true, delivered to the same entry.
const MUX = path.join(__dirname, 'opt-in-multiplexer.js');
const GUARD = path.join(__dirname, 'owner-question-guard.js');
const ROOT = path.join(__dirname, '..');

function hostStop(home, state, payload) {
  return spawnSync(process.execPath, [MUX, 'Stop'], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      HOME: home,
      TMPDIR: home,
      AUTOPILOT_STATE_DIR: state,
      AUTOPILOT_HOOK_ASKPM_LOG: '1',
      CLAUDE_PLUGIN_ROOT: ROOT,
    },
  });
}

function readRows(state) {
  const file = path.join(state, 'askpm.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

test('first Stop blocked by another hook, second Stop with stop_hook_active records one reply', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'askpm-block-'));
  const state = path.join(home, 'state');
  const transcript = path.join(home, 't.jsonl');
  fs.mkdirSync(state, { recursive: true });
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'console.json'), CONSOLE_OK);
  const user = JSON.stringify({ type: 'user', message: { role: 'user', content: '剛剛我還沒改，現在改好了' } });
  const assistant = JSON.stringify({
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'text', text: '要我合併嗎\n好了' }] },
  });
  // The multiplexer runs before owner-question-guard. The reply is not in the
  // transcript yet, so this Stop records nothing. The guard then sees the reply and blocks.
  fs.writeFileSync(transcript, user + '\n');
  const ask = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: 's', prompt: '剛剛我還沒改，現在改好了', cwd: home }),
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      HOME: home,
      TMPDIR: home,
      AUTOPILOT_STATE_DIR: state,
      AUTOPILOT_HOOK_ASKPM_LOG: '1',
    },
  });
  const first = hostStop(home, state, { hook_event_name: 'Stop', session_id: 's', transcript_path: transcript, cwd: home, stop_hook_active: false });
  fs.appendFileSync(transcript, assistant + '\n');
  const guard = spawnSync(process.execPath, [GUARD], {
    input: JSON.stringify({ hook_event_name: 'Stop', session_id: 's', transcript_path: transcript, cwd: home, stop_hook_active: false }),
    encoding: 'utf8',
    // The gate-modes table ships owner-question-guard as "log" (it records, never blocks); this test
    // asserts the BLOCK shape, so the table is pointed at a file that does not exist: an unlisted id
    // stays block (hooks/lib/gate-mode.js). Without it the guard records and exits 0 with empty stdout.
    env: { PATH: process.env.PATH, HOME: home, TMPDIR: home, AUTOPILOT_GATE_MODES_FILE: path.join(home, 'no-gate-table.json') },
  });
  const second = hostStop(home, state, { hook_event_name: 'Stop', session_id: 's', transcript_path: transcript, cwd: home, stop_hook_active: true });
  const rows = readRows(state);
  fs.rmSync(home, { recursive: true, force: true });
  assert.equal(ask.status, 0, ask.stderr);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(JSON.parse(guard.stdout).decision, 'block');
  assert.equal(second.status, 0, second.stderr);
  assert.equal(second.stdout, '');
  const replies = rows.filter((r) => r.kind === 'reply');
  assert.equal(replies.length, 1, 'the stop_hook_active Stop must record the reply the blocked Stop missed');
  assert.deepEqual(replies[0].lines, ['要我合併嗎', '好了']);
  assert.equal(rows.filter((r) => r.kind === 'ask').length, 1);
});

test('stop_hook_active uses last_assistant_message when the transcript has no reply yet', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'askpm-direct-'));
  const state = path.join(home, 'state');
  const transcript = path.join(home, 't.jsonl');
  fs.mkdirSync(state, { recursive: true });
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'console.json'), CONSOLE_OK);
  fs.writeFileSync(transcript, JSON.stringify({ type: 'user', message: { role: 'user', content: '剛剛我還沒改，現在改好了' } }) + '\n');
  const payload = {
    hook_event_name: 'Stop',
    session_id: 's',
    transcript_path: transcript,
    cwd: home,
    stop_hook_active: true,
    last_assistant_message: '要我合併嗎\n好了',
  };
  const first = hostStop(home, state, payload);
  const second = hostStop(home, state, payload);
  const replies = readRows(state).filter((r) => r.kind === 'reply');
  fs.rmSync(home, { recursive: true, force: true });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(replies.length, 1);
  assert.deepEqual(replies[0].lines, ['要我合併嗎', '好了']);
});

test('last_assistant_message wins when the transcript still ends on a previous turn', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'askpm-lag-'));
  const state = path.join(home, 'state');
  const transcript = path.join(home, 't.jsonl');
  fs.mkdirSync(state, { recursive: true });
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'console.json'), CONSOLE_OK);
  // Newest assistant entry is the previous turn. No user line after it, so the
  // transcript looks complete while the current reply is only on the payload.
  fs.writeFileSync(transcript, [
    JSON.stringify({ type: 'user', message: { role: 'user', content: '上一題' } }),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '上一輪回覆\n舊的' }] } }),
  ].join('\n') + '\n');
  const stop = hostStop(home, state, {
    hook_event_name: 'Stop',
    session_id: 's',
    transcript_path: transcript,
    cwd: home,
    last_assistant_message: '這一輪回覆\n現在的',
  });
  const replies = readRows(state).filter((r) => r.kind === 'reply');
  fs.rmSync(home, { recursive: true, force: true });
  assert.equal(stop.status, 0, stop.stderr);
  assert.equal(replies.length, 1);
  assert.deepEqual(replies[0].lines, ['這一輪回覆', '現在的']);
});

function pmSession() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'askpm-own-'));
  const state = path.join(home, 'state');
  fs.mkdirSync(state, { recursive: true });
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'console.json'), CONSOLE_OK);
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    TMPDIR: home,
    AUTOPILOT_STATE_DIR: state,
    AUTOPILOT_HOOK_ASKPM_LOG: '1',
  };
  function send(payload) {
    return spawnSync(process.execPath, [HOOK], {
      input: JSON.stringify({ cwd: home, session_id: 's', ...payload }),
      encoding: 'utf8',
      env,
    });
  }
  function transcript(entries) {
    const p = path.join(home, 't.jsonl');
    fs.writeFileSync(p, entries.join('\n') + '\n');
    return p;
  }
  function rows() {
    const file = path.join(state, 'askpm.jsonl');
    if (!fs.existsSync(file)) return [];
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  }
  return { home, send, transcript, rows, cleanup: () => fs.rmSync(home, { recursive: true, force: true }) };
}

function entry(role, content) {
  return JSON.stringify({ type: role, message: { role, content } });
}

test('transcript fallback records the last assistant text of the turn, not an earlier one', () => {
  const s = pmSession();
  try {
    const ask = '問題甲';
    const tp = s.transcript([
      entry('user', ask),
      entry('assistant', [{ type: 'text', text: 'mid' }]),
      entry('assistant', [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }]),
      entry('user', [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }]),
      entry('assistant', [{ type: 'text', text: 'final' }]),
    ]);
    const prompted = s.send({ hook_event_name: 'UserPromptSubmit', prompt: ask });
    const stop = s.send({ hook_event_name: 'Stop', transcript_path: tp });
    const replies = s.rows().filter((r) => r.kind === 'reply');
    assert.equal(prompted.status, 0, prompted.stderr);
    assert.equal(stop.status, 0, stop.stderr);
    assert.equal(stop.stdout, '');
    assert.equal(replies.length, 1);
    assert.equal(replies[0].text, 'final');
    assert.deepEqual(replies[0].lines, ['final']);
  } finally {
    s.cleanup();
  }
});

test('an injected prompt closes the open ask, so its Stop records no reply', () => {
  const s = pmSession();
  try {
    const prompted = s.send({ hook_event_name: 'UserPromptSubmit', prompt: '記憶線要不要合併？' });
    const injected = s.send({ hook_event_name: 'UserPromptSubmit', prompt: '[待決回覆]\n甲' });
    const stop = s.send({ hook_event_name: 'Stop', last_assistant_message: 'x' });
    const rows = s.rows();
    assert.equal(prompted.status, 0, prompted.stderr);
    assert.equal(injected.status, 0, injected.stderr);
    assert.equal(stop.status, 0, stop.stderr);
    assert.equal(stop.stdout, '');
    assert.equal(rows.filter((r) => r.kind === 'reply').length, 0);
    assert.equal(rows.filter((r) => r.kind === 'ask').length, 1);
    const turn = rows.find((r) => r.kind === 'turn');
    assert.ok(turn, 'injected prompt must append a turn row');
    assert.equal(turn.injected, true);
    assert.equal(turn.schema, 'autopilot.askpm/1');
    assert.equal(typeof turn.at, 'string');
  } finally {
    s.cleanup();
  }
});

test('a channel turn whose last real user is not the ask records no reply', () => {
  const s = pmSession();
  try {
    const ask = '記憶線要不要合併？';
    const channel = '<channel source="fleet" from="ns/host-a/other@1" message_id="m" kind="chat">請看這則</channel>';
    const tp = s.transcript([
      entry('user', ask),
      entry('assistant', [{ type: 'text', text: '上一輪的回覆' }]),
      entry('user', channel),
      entry('assistant', [{ type: 'text', text: 'Now a card for the operator to listen.' }]),
    ]);
    const prompted = s.send({ hook_event_name: 'UserPromptSubmit', prompt: ask });
    const stop = s.send({ hook_event_name: 'Stop', transcript_path: tp, last_assistant_message: 'y' });
    const rows = s.rows();
    assert.equal(prompted.status, 0, prompted.stderr);
    assert.equal(stop.status, 0, stop.stderr);
    assert.equal(stop.stdout, '');
    assert.equal(rows.filter((r) => r.kind === 'reply').length, 0);
    assert.equal(rows.filter((r) => r.kind === 'ask').length, 1);
    assert.equal(rows.some((r) => r.kind === 'turn'), false);
  } finally {
    s.cleanup();
  }
});

test('an unreadable transcript still records the reply for the open ask', () => {
  const s = pmSession();
  try {
    const prompted = s.send({ hook_event_name: 'UserPromptSubmit', prompt: '記憶線要不要合併？' });
    const stop = s.send({
      hook_event_name: 'Stop',
      transcript_path: path.join(s.home, 'missing.jsonl'),
      last_assistant_message: '還在',
    });
    const replies = s.rows().filter((r) => r.kind === 'reply');
    assert.equal(prompted.status, 0, prompted.stderr);
    assert.equal(stop.status, 0, stop.stderr);
    assert.equal(replies.length, 1);
    assert.equal(replies[0].text, '還在');
  } finally {
    s.cleanup();
  }
});

test('ask then its own Stop still records the reply', () => {
  const s = pmSession();
  try {
    const prompt = '問\r\n題';
    const tp = s.transcript([
      entry('user', '問\n題'),
      entry('assistant', [{ type: 'text', text: '舊的' }]),
    ]);
    const prompted = s.send({ hook_event_name: 'UserPromptSubmit', prompt });
    const stop = s.send({ hook_event_name: 'Stop', transcript_path: tp, last_assistant_message: '新的回覆\n第二行' });
    const rows = s.rows();
    const replies = rows.filter((r) => r.kind === 'reply');
    assert.equal(prompted.status, 0, prompted.stderr);
    assert.equal(stop.status, 0, stop.stderr);
    assert.equal(stop.stdout, '');
    assert.equal(rows.filter((r) => r.kind === 'ask').length, 1);
    assert.equal(rows.find((r) => r.kind === 'ask').text, '問\n題');
    assert.equal(replies.length, 1);
    assert.equal(replies[0].text, '新的回覆\n第二行');
    assert.deepEqual(replies[0].lines, ['新的回覆', '第二行']);
  } finally {
    s.cleanup();
  }
});

test('two Stops in one turn record one reply', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'askpm-twice-'));
  const state = path.join(home, 'state');
  const transcript = path.join(home, 't.jsonl');
  fs.mkdirSync(state, { recursive: true });
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'console.json'), CONSOLE_OK);
  fs.writeFileSync(transcript, [
    JSON.stringify({ type: 'user', message: { role: 'user', content: '剛剛我還沒改，現在改好了' } }),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '要我合併嗎\n好了' }] } }),
  ].join('\n') + '\n');
  const base = { hook_event_name: 'Stop', session_id: 's', transcript_path: transcript, cwd: home };
  const first = hostStop(home, state, { ...base, stop_hook_active: false });
  const second = hostStop(home, state, { ...base, stop_hook_active: true });
  const replies = readRows(state).filter((r) => r.kind === 'reply');
  fs.rmSync(home, { recursive: true, force: true });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(first.stdout, '');
  assert.equal(second.stdout, '');
  assert.equal(replies.length, 1);
  assert.deepEqual(replies[0].lines, ['要我合併嗎', '好了']);
});

test('wiring: askpm-log is default-on via the relay, not a per-prompt spawn', () => {
  const hooks = JSON.parse(fs.readFileSync(path.join(__dirname, 'hooks.json'), 'utf8'));
  const commands = (event) => (hooks.hooks[event] || []).flatMap((g) => (g.hooks || []).map((h) => h.command));
  assert.equal(commands('UserPromptSubmit').some((c) => c.includes('/hooks/askpm-log.js')), false, 'UserPromptSubmit must not spawn askpm-log');
  assert.equal(commands('Stop').some((c) => c.includes('/hooks/askpm-log.js')), false, 'Stop must not spawn askpm-log directly');
  assert.ok(commands('Stop').some((c) => c.includes('/hooks/opt-in-multiplexer-stop.sh')), 'Stop multiplexer unwired');
  assert.ok(fs.readFileSync(path.join(__dirname, 'opt-in-multiplexer-stop.sh'), 'utf8').includes('hooks/opt-in-multiplexer.js" Stop'), 'Stop multiplexer unwired');
  const ups = commands('UserPromptSubmit');
  assert.ok(ups.some((c) => c.includes('/hooks/advisory-relay.js')), 'advisory-relay stays on UserPromptSubmit');
  assert.ok(ups.some((c) => c.includes('/hooks/past-reference-recall.js')), 'past-reference-recall stays on UserPromptSubmit');
  assert.ok(!ups.some((c) => c.includes('/hooks/opt-in-multiplexer.js')), 'UserPromptSubmit multiplexer registration removed (empty EVENT_TABLE column)');
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, 'opt-in-manifest.json'), 'utf8'));
  assert.equal((manifest.opt_in || []).includes('askpm-log'), false, 'askpm-log is default-on (G6 P3), not in the opt-in manifest');
  const mux = fs.readFileSync(path.join(__dirname, 'opt-in-multiplexer.js'), 'utf8');
  assert.match(mux, /stem: 'askpm-log'/);
  const host = fs.readFileSync(path.join(__dirname, 'advisory-relay.js'), 'utf8');
  assert.match(host, /askpm-log'\)\.isOn\(/);
  assert.match(host, /askpm-log'\)\.handle|askpm-log\.js'\)|require\('\.\/askpm-log'\)\.handle/);
  const classes = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'profiles', 'hook-classes.json'), 'utf8'));
  const row = classes.hooks.find((h) => h.stem === 'askpm-log');
  assert.equal(row && row.class, 'invariant_effect');
  const off = run(
    { hook_event_name: 'UserPromptSubmit', session_id: 's', prompt: 'opt-in off records nothing' },
    { AUTOPILOT_HOOK_ASKPM_LOG: '0' },
    { '.claude/console.json': CONSOLE_OK },
  );
  assert.equal(off.status, 0, off.stderr);
  assert.equal(off.stdout, '');
  assert.equal(off.lines.length, 0, 'explicitly-off still recorded');
});

test('child git repo under PM workspace writes passive ask without ask_id or session_id', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'askpm-child-'));
  const pmDir = path.join(root, 'pm');
  const childDir = path.join(pmDir, 'child-repo');
  const state = path.join(root, 'state');
  try {
    fs.mkdirSync(path.join(pmDir, '.git'), { recursive: true });
    fs.writeFileSync(path.join(pmDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    fs.mkdirSync(path.join(pmDir, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(pmDir, '.claude', 'console.json'), CONSOLE_OK);
    fs.mkdirSync(path.join(childDir, '.git'), { recursive: true });
    fs.writeFileSync(path.join(childDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    fs.mkdirSync(state, { recursive: true });

    const childRes = spawnSync(process.execPath, [HOOK], {
      input: JSON.stringify({
        hook_event_name: 'UserPromptSubmit',
        session_id: 's-child',
        prompt: 'prompt inside child repo',
        cwd: childDir,
      }),
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        HOME: root,
        TMPDIR: root,
        AUTOPILOT_STATE_DIR: state,
        AUTOPILOT_HOOK_ASKPM_LOG: '1',
      },
    });
    assert.equal(childRes.status, 0, childRes.stderr);
    assert.equal(childRes.stdout, '');

    const pmRes = spawnSync(process.execPath, [HOOK], {
      input: JSON.stringify({
        hook_event_name: 'UserPromptSubmit',
        session_id: 's-pm',
        prompt: 'prompt inside pm repo',
        cwd: pmDir,
      }),
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        HOME: root,
        TMPDIR: root,
        AUTOPILOT_STATE_DIR: state,
        AUTOPILOT_HOOK_ASKPM_LOG: '1',
      },
    });
    assert.equal(pmRes.status, 0, pmRes.stderr);
    assert.equal(pmRes.stdout, '');

    const rows = readRows(state);
    assert.equal(rows.length, 2);
    assert.equal(rows[0].kind, 'ask');
    assert.equal(rows[0].text, 'prompt inside child repo');
    assert.equal(rows[0].ask_id, undefined);
    assert.equal(rows[0].session_id, undefined);

    assert.equal(rows[1].kind, 'ask');
    assert.equal(rows[1].text, 'prompt inside pm repo');
    assert.equal(rows[1].session_id, 's-pm');
    assert.match(rows[1].ask_id, /^a-[0-9a-f]{8}$/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('typedText and isInjected filter fleet, pasted_content, and system tags; normal Chinese kept', () => {
  const pm = { '.claude/console.json': CONSOLE_OK };
  for (const prompt of [
    '[fleet] from ns/host-a/dev--claude: done',
    '<pasted_content id="1">only pasted</pasted_content id="1">',
    '<pasted_content>unclosed paste',
    '<previous_occurrence>old</previous_occurrence>',
  ]) {
    const r = run({ hook_event_name: 'UserPromptSubmit', session_id: 's', prompt }, {}, pm);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.lines.length, 1);
    assert.equal(JSON.parse(r.lines[0]).kind, 'turn', `should not record ask for: ${prompt}`);
  }
  const zh = run({ hook_event_name: 'UserPromptSubmit', session_id: 's', prompt: '這題要怎麼解？' }, {}, pm);
  assert.equal(zh.status, 0, zh.stderr);
  assert.equal(JSON.parse(zh.lines[0]).kind, 'ask');
  assert.equal(JSON.parse(zh.lines[0]).text, '這題要怎麼解？');
});

test('typed words + pasted_content records only typed words and Stop reply still pairs', () => {
  const s = pmSession();
  try {
    const fullPrompt = '請看這段\n<pasted_content id="p1">lots of pasted\nlines</pasted_content id="p1">';
    const tp = s.transcript([
      entry('user', fullPrompt),
      entry('assistant', [{ type: 'text', text: '看完了\n沒問題' }]),
    ]);
    const p = s.send({ hook_event_name: 'UserPromptSubmit', prompt: fullPrompt });
    assert.equal(p.status, 0, p.stderr);
    const stop = s.send({ hook_event_name: 'Stop', transcript_path: tp });
    assert.equal(stop.status, 0, stop.stderr);
    const rows = s.rows();
    assert.equal(rows.length, 2);
    assert.equal(rows[0].kind, 'ask');
    assert.equal(rows[0].text, '請看這段');
    assert.equal(rows[1].kind, 'reply');
    assert.equal(rows[1].ask_id ?? null, rows[0].ask_id ?? null);
  } finally {
    s.cleanup();
  }
});

test('Stop voids ask when transcript user entry has non-human origin, isMeta, or non-typed promptSource; human+typed keeps it', () => {
  for (const extra of [
    { origin: { kind: 'channel' } },
    { isMeta: true },
    { promptSource: 'system' },
  ]) {
    const s = pmSession();
    try {
      const prompt = '看起來像人類但其實不是';
      const tp = s.transcript([
        JSON.stringify({ type: 'user', ...extra, message: { role: 'user', content: prompt } }),
        entry('assistant', [{ type: 'text', text: '不該存這行回覆' }]),
      ]);
      s.send({ hook_event_name: 'UserPromptSubmit', prompt });
      s.send({ hook_event_name: 'Stop', transcript_path: tp });
      const rows = s.rows();
      assert.equal(rows.length, 2);
      assert.equal(rows[0].kind, 'ask');
      assert.equal(rows[1].kind, 'void');
      assert.equal(rows[1].ask_id ?? null, rows[0].ask_id ?? null);
      assert.equal(rows.filter((r) => r.kind === 'reply').length, 0);
    } finally {
      s.cleanup();
    }
  }

  const sOk = pmSession();
  try {
    const prompt = '真正人類輸入';
    const tp = sOk.transcript([
      JSON.stringify({ type: 'user', origin: { kind: 'human' }, promptSource: 'typed', message: { role: 'user', content: prompt } }),
      entry('assistant', [{ type: 'text', text: '收到' }]),
    ]);
    sOk.send({ hook_event_name: 'UserPromptSubmit', prompt });
    sOk.send({ hook_event_name: 'Stop', transcript_path: tp });
    const rows = sOk.rows();
    assert.equal(rows.filter((r) => r.kind === 'void').length, 0);
    assert.equal(rows.filter((r) => r.kind === 'reply').length, 1);
  } finally {
    sOk.cleanup();
  }
});

test('G6 P3: askpm-log / askpm-remind are default-on; only an explicit off (env or config) switches them off', () => {
  const { isOn } = require('./askpm-log.js');
  const cfg = path.join(os.tmpdir(), `askpm-cfg-${process.pid}.json`);
  const saved = { c: process.env.AUTOPILOT_CONFIG_FILE, l: process.env.AUTOPILOT_HOOK_ASKPM_LOG, r: process.env.AUTOPILOT_HOOK_ASKPM_REMIND };
  try {
    delete process.env.AUTOPILOT_HOOK_ASKPM_LOG; delete process.env.AUTOPILOT_HOOK_ASKPM_REMIND;
    process.env.AUTOPILOT_CONFIG_FILE = path.join(os.tmpdir(), `askpm-none-${process.pid}.json`);
    assert.equal(isOn('askpm-log'), true, 'nothing set -> on');
    assert.equal(isOn('askpm-remind'), true);
    for (const off of ['0', 'off', 'false', 'no']) { process.env.AUTOPILOT_HOOK_ASKPM_LOG = off; assert.equal(isOn('askpm-log'), false, `env ${off}`); }
    process.env.AUTOPILOT_HOOK_ASKPM_LOG = '1'; assert.equal(isOn('askpm-log'), true);
    delete process.env.AUTOPILOT_HOOK_ASKPM_LOG;
    process.env.AUTOPILOT_CONFIG_FILE = cfg;
    fs.writeFileSync(cfg, JSON.stringify({ hooks: { 'askpm-log': false } }));
    assert.equal(isOn('askpm-log'), false, 'config false');
    assert.equal(isOn('askpm-remind'), true, 'other stem unaffected');
    fs.writeFileSync(cfg, '{not json');
    assert.equal(isOn('askpm-log'), true, 'unreadable config keeps the default');
  } finally {
    fs.rmSync(cfg, { force: true });
    for (const [k, v] of [['AUTOPILOT_CONFIG_FILE', saved.c], ['AUTOPILOT_HOOK_ASKPM_LOG', saved.l], ['AUTOPILOT_HOOK_ASKPM_REMIND', saved.r]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});

test('transcriptMatchesAsk: a prompt outside the transcript tail window reads as unreadable (keep recording), not as no ask', () => {
  const lib = require('./askpm-log.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'askpm-tail-'));
  const tp = path.join(dir, 't.jsonl');
  const user = JSON.stringify({ type: 'user', message: { content: 'ask text' } });
  const tool = JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: 'x'.repeat(4096) }] } });
  fs.writeFileSync(tp, [user, tool, tool].join('\n') + '\n');
  const saved = process.env.AUTOPILOT_STOP_TRANSCRIPT_TAIL_BYTES;
  process.env.AUTOPILOT_STOP_TRANSCRIPT_TAIL_BYTES = '5000';
  try {
    assert.equal(lib.transcriptMatchesAsk({ transcript_path: tp }, 'other ask'), true);
  } finally {
    if (saved === undefined) delete process.env.AUTOPILOT_STOP_TRANSCRIPT_TAIL_BYTES; else process.env.AUTOPILOT_STOP_TRANSCRIPT_TAIL_BYTES = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
