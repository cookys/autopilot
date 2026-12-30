'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const hook = path.join(__dirname, 'redo-on-reject.js');
const task = '01M9QYW4XSG9YYVZ8RDM9Q79Y0';

// Structured reopen notice helpers. The ONLY accepted trigger (ticket
// 01MAENGGG0APPDYKH2Y2QA0P0P item 1) is the courier's notice: a fleet channel block
// whose message_id is "reopen-<TASK>-<ms>" AND whose body starts
// "[fleet task <TASK>] reopened by the requester:". Real notices carry a leading "\n"
// in the body (transcript escaping); the hook tolerates it with ^\s*.
const TASK_ID = '[0-9A-HJKMNP-TV-Z]{26}';
const noticeBody = (t, note = 'please redo this task') => `\n[fleet task ${t}] reopened by the requester: ${note}.\nThe task is running again; report with task_result when done.\nobserved_at: 2026-12-21T22:59:52.472Z\nsource: courier_notice`;
const noticeAttrs = (t, ms = Date.now()) => `message_id="reopen-${t}-${ms}"`;
const noticeRow = (t, extra = {}) => JSON.stringify({
  type: 'user',
  ...(extra.ts === false ? {} : { timestamp: new Date().toISOString() }),
  message: { content: `<channel source="fleet" ${noticeAttrs(t)}>${noticeBody(t, extra.note)}</channel>` },
  ...(extra.row || {}),
}) + '\n';

// The hook spawns the dispatch with --detach: the stub target runs synchronously, but a real
// redo-dispatch.js detaches its child and returns before the child writes. Any test that
// observes the dispatch target must wait with a bounded deadline instead of reading the file
// the instant the hook exits (the detached child can still be starting).
function sleepSync(ms) {
  // A real blocking sleep; spawnSync('sleep') keeps the event loop free for the child to run.
  spawnSync('sleep', [String(ms / 1000)]);
}
function waitFor(predicate, { timeoutMs = 5000, intervalMs = 50 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return true;
    if (Date.now() >= deadline) return false;
    sleepSync(intervalMs);
  }
}

// Common fixture: transcript + fleet stub (assignee from the ASSIGNEE env the test sets,
// state "running", a non-JSON warning line printed first) + dispatch stub that appends one
// line to CALLS. Returns {dir, transcript, calls, env, run, count}. The config path points
// at a nonexistent file in the temp dir: tests never read the host's config.
function fixture(extraFleet = '') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'redo-hook-'));
  const transcript = path.join(dir, 'transcript');
  const calls = path.join(dir, 'calls');
  const fleet = path.join(dir, 'fleet');
  const redo = path.join(dir, 'redo.js');
  const defaultFleet = [
    '#!/bin/sh',
    "printf 'warning: fleet stub diagnostic\\n'",
    'printf \'{"task":{"assignee":"%s","state":"running"}}\\n\' "$ASSIGNEE"',
  ].join('\n') + '\n';
  fs.writeFileSync(fleet, extraFleet || defaultFleet, { mode: 0o755 });
  // The stub prints the same JSON shape as scripts/redo-dispatch.js: the hook parses the
  // dispatch stdout for the pid, and the recorded arg list is the only observation point
  // for which ticket the dispatch ran on.
  fs.writeFileSync(redo, "require('fs').appendFileSync(process.env.CALLS, JSON.stringify(process.argv.slice(2))+'\\n'); console.log(JSON.stringify({pid:123}));\n");
  fs.writeFileSync(transcript, '');
  const env = { ...process.env, AUTOPILOT_STATE_DIR: dir, AUTOPILOT_FLEET_ADDRESS: 'team/host/seat', FLEET_BIN: fleet, REDO_DISPATCH: redo, CALLS: calls, ASSIGNEE: 'team/host/seat', AUTOPILOT_CONFIG_FILE: path.join(dir, 'no-such-config.json') };
  delete env.AUTOPILOT_REDO_ON_REJECT;
  const run = (extra = {}, runEnv = env) => { const r = spawnSync(process.execPath, [hook], { input: JSON.stringify({ transcript_path: transcript, cwd: dir, ...extra }), env: runEnv, encoding: 'utf8' }); assert.equal(r.status, 0); assert.equal(r.stdout, ''); };
  const count = () => fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean).length : 0;
  return { dir, transcript, calls, fleet, redo, env, run, count };
}

test('genuine structured reopen notice dispatches once per ten minutes', () => {
  const f = fixture();
  try {
    const { transcript, env, run, count } = f;
    // Ordinary chat with 退回 and ticket ids in the body: the old hook fired here; the new
    // one must not (the 12-22 replay had 8 such false triggers).
    const append = (text, source = 'fleet', type = 'user') => fs.appendFileSync(transcript, JSON.stringify({ timestamp: new Date().toISOString(), type, message: { content: `<channel source="${source}">${text}</channel>` } }) + '\n');
    append(`ordinary update ${task}`); run(); assert.equal(count(), 0);
    env.AUTOPILOT_FLEET_ADDRESS = 'team/host/other'; run();
    env.AUTOPILOT_FLEET_ADDRESS = 'team/host/seat';
    env.ASSIGNEE = 'team/host/other';
    append(`退回 ${task}，請重新處理`); run(); assert.equal(count(), 0);
    env.AUTOPILOT_FLEET_ADDRESS = 'team/host/other';
    run(); assert.equal(count(), 0, 'ordinary chat triggered the new hook');
    // The structured notice for this assignee dispatches.
    env.AUTOPILOT_FLEET_ADDRESS = 'team/host/seat';
    env.ASSIGNEE = 'team/host/seat';
    fs.appendFileSync(transcript, noticeRow(task));
    run(); assert.equal(count(), 1);
    // The recorded arg list is the only observation point for the dispatched ticket.
    const args = JSON.parse(fs.readFileSync(f.calls, 'utf8').trim().split('\n')[0]);
    assert.ok(args.includes(task)); assert.ok(args.includes('--detach')); assert.equal(args[args.indexOf('--repo-root') + 1], f.dir);
    const audit = path.join(f.dir, 'redo-on-reject-audit.jsonl');
    const rows = fs.readFileSync(audit, 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(rows.length, 1); assert.equal(rows[0].task, task); assert.equal(rows[0].marker, 'reopen_notice'); assert.equal(rows[0].pid, 123);
    // Ten-minute dedup: a SECOND genuine notice (fresh message id, same ticket) within
    // ten minutes must not dispatch again. Ordinary chat never reaches dedup, so the
    // second notice has to be a real one; the first run's skipped-set was cleared when
    // the scan offset advanced, so only the stamp can block it.
    fs.appendFileSync(transcript, noticeRow(task, { note: 'still reopened' }));
    run(); assert.equal(count(), 1, 'second genuine notice within ten minutes dispatched');
    const seatHash = crypto.createHash('sha256').update('seat').digest('hex').slice(0, 12);
    const stamp = path.join(f.dir, `redo-on-reject-${seatHash}-${task}.stamp`);
    assert.ok(fs.existsSync(stamp), 'dispatch left no dedup stamp');
    const old = new Date(Date.now() - 601000); fs.utimesSync(stamp, old, old);
    run(); assert.equal(count(), 1, 'aging the stamp alone dispatched without a new notice');
    fs.appendFileSync(transcript, noticeRow(task, { note: 'reopened again after the window' })); run(); assert.equal(count(), 2);
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});

test('negative controls: near-notice text does not trigger the hook', () => {
  const f = fixture();
  try {
    const { dir, transcript, env, run, count } = f;
    const appendRow = (row) => fs.appendFileSync(transcript, row);
    // Each case is a real false-trigger shape from the 12-22 replay; the hook must
    // dispatch nothing AND leave no audit reason behind (it never even sees a notice).
    const cases = [
      // body mentions 退回 and an id but no message_id tag
      JSON.stringify({ timestamp: new Date().toISOString(), type: 'user', message: { content: `<channel source="fleet">審查退回一處 ${task}，請修正後重送</channel>` } }),
      // reopen word in body, no tag
      JSON.stringify({ timestamp: new Date().toISOString(), type: 'user', message: { content: `<channel source="fleet">reopen ${task} 之後再說</channel>` } }),
      // tag present but body is not the notice header
      JSON.stringify({ timestamp: new Date().toISOString(), type: 'user', message: { content: `<channel source="fleet" message_id="reopen-${task}-1797893992375">退回 ${task} 請重做</channel>` } }),
      // header present but tag is not a reopen message id
      JSON.stringify({ timestamp: new Date().toISOString(), type: 'user', message: { content: `<channel source="fleet" message_id="msg-${task}">${noticeBody(task)}</channel>` } }),
      // both slots present but they name DIFFERENT tickets (quoted/forwarded body)
      JSON.stringify({ timestamp: new Date().toISOString(), type: 'user', message: { content: `<channel source="fleet" message_id="reopen-${task}-1797893992375">${noticeBody('01M9QYW4XSG9YYVZ8RDM9Q79Y1')}</channel>` } }),
      // exact notice body but under a non-fleet source
      JSON.stringify({ timestamp: new Date().toISOString(), type: 'user', message: { content: `<channel source="other" message_id="reopen-${task}-1797893992375">${noticeBody(task)}</channel>` } }),
      // exact notice but as an assistant row
      JSON.stringify({ timestamp: new Date().toISOString(), type: 'assistant', message: { content: `<channel source="fleet" message_id="reopen-${task}-1797893992375">${noticeBody(task)}</channel>` } }),
      // lead-in text before a complete quoted notice: the envelope is not the whole text
      JSON.stringify({ timestamp: new Date().toISOString(), type: 'user', message: { content: `轉貼一下剛剛的通知：\n<channel source="fleet" message_id="reopen-${task}-1797893992375">${noticeBody(task)}</channel>` } }),
      // a genuine-looking notice followed by trailing chat
      JSON.stringify({ timestamp: new Date().toISOString(), type: 'user', message: { content: `<channel source="fleet" message_id="reopen-${task}-1797893992375">${noticeBody(task)}</channel>\n上面那則我先看了` } }),
      // two quoted notices inside one chat message: neither is the whole text
      JSON.stringify({ timestamp: new Date().toISOString(), type: 'user', message: { content: `對照兩則通知：\n<channel source="fleet" message_id="reopen-${task}-1797893992375">${noticeBody(task)}</channel>\n<channel source="fleet" message_id="reopen-${task}-1797893992999">${noticeBody(task)}</channel>` } }),
      // one envelope whose body embeds a second channel marker (opening or closing)
      JSON.stringify({ timestamp: new Date().toISOString(), type: 'user', message: { content: `<channel source="fleet" message_id="reopen-${task}-1797893992375">${noticeBody(task, 'see <channel source="fleet"> nested')}</channel>` } }),
    ];
    for (const row of cases) {
      const d = fs.mkdtempSync(path.join(os.tmpdir(), 'redo-neg-'));
      try {
        const t = path.join(d, 'transcript');
        fs.writeFileSync(t, row + '\n');
        fs.rmSync(f.calls, { force: true });
        const r = spawnSync(process.execPath, [hook], { input: JSON.stringify({ transcript_path: t, cwd: f.dir }), env: { ...env, AUTOPILOT_STATE_DIR: d }, encoding: 'utf8' });
        assert.equal(r.status, 0);
        assert.equal(fs.existsSync(f.calls), false, `false trigger dispatched: ${row.slice(0, 120)}`);
        assert.equal(fs.existsSync(path.join(d, 'redo-on-reject-audit.jsonl')), false, `unexpected audit row for near-notice: ${row.slice(0, 120)}`);
      } finally { fs.rmSync(d, { recursive: true, force: true }); }
    }
    // The SAME fixture with one genuine notice still dispatches (the guard did not
    // over-block): proves the cases above are rejected by shape, not by breakage.
    appendRow(noticeRow(task));
    run();
    assert.equal(count(), 1);
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});

test('negative control: reverting to marker+id scanning re-triggers ordinary chat', () => {
  // The discriminating control (scripts/CLAUDE.md negative-control rule): a copy of the
  // hook reverted to the OLD trigger (scan any channel body for rejection words plus any
  // 26-char id) must dispatch on the ordinary messages the real hook rejects. If the copy
  // does NOT dispatch, the test cannot discriminate and fails.
  const src = fs.readFileSync(hook, 'utf8');
  // Revert the trigger: replace the whole anchored-envelope block (from the envelope
  // match through the pending.push line) with the pre-fix unanchored marker+id body scan.
  // Anchors are the hook's own literal lines; a miss fails loudly.
  const from = "      const envelope = /^<channel\\b([^>]*)>([\\s\\S]*)<\\/channel>$/.exec(text.trim());";
  const endAnchor = "      if (!seen.has(redoKey)) { seen.add(redoKey); pending.push({ task, marker: 'reopen_notice' }); }";
  assert.ok(src.includes(from), 'envelope anchor not found in hook source');
  assert.ok(src.includes(endAnchor), 'pending.push anchor not found in hook source');
  const start = src.indexOf(from);
  const end = src.indexOf(endAnchor, start) + endAnchor.length;
  assert.ok(start >= 0 && end > start, 'trigger block boundaries not found');
  const to = "      for (const block of text.matchAll(/<channel\\b([^>]*)>([\\s\\S]*?)<\\/channel>/g)) {\n" +
    "        const low = block[2].toLowerCase();\n" +
    "        if (!OLD_MARKERS.some((m) => low.includes(m)) || !OLD_TASK.test(block[2])) continue;\n" +
    "        const found = block[2].match(OLD_TASK)[0].toUpperCase();\n" +
    "        if (!seen.has(found)) { seen.add(found); pending.push({ task: found, marker: 'reopen_notice' }); }\n" +
    "      }";
  // NOTE: the .replace must apply to the WHOLE rebuilt source, not just the tail slice
  // (method chaining binds tighter than +). Build first, then replace.
  const rebuilt = src.slice(0, start) + to + src.slice(end);
  const mutated = rebuilt.replace("const TASK_ID = '[0-9A-HJKMNP-TV-Z]{26}';",
    "const TASK_ID = '[0-9A-HJKMNP-TV-Z]{26}';\nconst OLD_MARKERS = ['result_rejected','accept=false','reopened','reopen','退回','未收'];\nconst OLD_TASK = new RegExp(TASK_ID);");
  assert.notEqual(mutated, rebuilt, 'structured-trigger block was not found to revert');
  const copy = path.join(path.dirname(hook), `.redo-on-reject-neg-${process.pid}.js`);
  fs.writeFileSync(copy, mutated);
  const f = fixture();
  try {
    const { dir } = f;
    const t = path.join(dir, 'transcript');
    fs.writeFileSync(t, '');
    // The exact ordinary messages that caused the 12-22 false dispatches.
    fs.appendFileSync(t, JSON.stringify({ timestamp: new Date().toISOString(), type: 'user', message: { content: `<channel source="fleet">審查退回一處 ${task}，請修正後重送</channel>` } }) + '\n');
    const oldDir = fs.mkdtempSync(path.join(os.tmpdir(), 'redo-neg-old-'));
    try {
      const oldRun = spawnSync(process.execPath, [copy], { input: JSON.stringify({ transcript_path: t, cwd: dir }), env: { ...f.env, AUTOPILOT_STATE_DIR: oldDir }, encoding: 'utf8' });
      assert.equal(oldRun.status, 0);
      assert.equal(fs.existsSync(f.calls), true, 'reverted copy did not re-trigger on ordinary chat: test cannot discriminate');
    } finally { fs.rmSync(oldDir, { recursive: true, force: true }); }
    // And the real hook on the SAME transcript dispatches nothing.
    fs.rmSync(f.calls, { force: true });
    fs.writeFileSync(t, '');
    const realDir = fs.mkdtempSync(path.join(os.tmpdir(), 'redo-neg-real-'));
    try {
      fs.appendFileSync(t, JSON.stringify({ timestamp: new Date().toISOString(), type: 'user', message: { content: `<channel source="fleet">審查退回一處 ${task}，請修正後重送</channel>` } }) + '\n');
      const realRun = spawnSync(process.execPath, [hook], { input: JSON.stringify({ transcript_path: t, cwd: dir }), env: { ...f.env, AUTOPILOT_STATE_DIR: realDir }, encoding: 'utf8' });
      assert.equal(realRun.status, 0);
      assert.equal(fs.existsSync(f.calls), false, 'real hook dispatched on ordinary chat');
    } finally { fs.rmSync(realDir, { recursive: true, force: true }); }
  } finally {
    fs.rmSync(f.calls, { force: true });
    fs.rmSync(f.dir, { recursive: true, force: true });
    fs.rmSync(copy, { force: true });
  }
});

test('ticket id comes only from the notice slots: a body mentioning another ticket never redoes it', () => {
  const f = fixture();
  try {
    const other = '01M9QYW4XSG9YYVZ8RDM9Q79Y1';
    // Genuine notice for `task` whose body quotes a DIFFERENT ticket id.
    fs.appendFileSync(f.transcript, noticeRow(task, { note: `see also ${other} 已結案，不用重做` }));
    f.run();
    assert.equal(f.count(), 1);
    const args = JSON.parse(fs.readFileSync(f.calls, 'utf8').trim().split('\n')[0]);
    assert.ok(args.includes(task), 'notice task not dispatched');
    assert.ok(!args.includes(other), `body-scanned id dispatched: ${other}`);
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});

test('waiting state is not re-dispatched (audit reason waiting)', () => {
  const fleet = `#!/bin/sh\nprintf '{"task":{"assignee":"seat","state":"waiting"}}\\n'\n`;
  const f = fixture(fleet);
  try {
    fs.appendFileSync(f.transcript, noticeRow(task));
    f.run();
    assert.equal(f.count(), 0);
    const audit = path.join(f.dir, 'redo-on-reject-audit.jsonl');
    const rows = fs.readFileSync(audit, 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].reason, 'waiting');
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});

test('a running redo dispatch holds the notice (audit reason dispatch-running)', () => {
  const f = fixture();
  try {
    // A live child: a redo-dispatch log for this ticket WITHOUT an ended_at_ms line.
    const redoDir = path.join(f.dir, 'redo-dispatch');
    fs.mkdirSync(redoDir, { recursive: true });
    fs.writeFileSync(path.join(redoDir, `${task}-1797893992375.log`), '{"started_at_ms":1797893992375}\n');
    fs.appendFileSync(f.transcript, noticeRow(task));
    f.run();
    assert.equal(f.count(), 0);
    const audit = path.join(f.dir, 'redo-on-reject-audit.jsonl');
    const rows = fs.readFileSync(audit, 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].reason, 'dispatch-running');
    // A FINISHED log (with ended_at_ms) does not hold the ticket it names. Fresh state dir
    // so the finished log is the only one seen for this ticket.
    fs.rmSync(f.calls, { force: true });
    const doneDir = fs.mkdtempSync(path.join(os.tmpdir(), 'redo-dispatch-done-'));
    try {
      const doneRedoDir = path.join(doneDir, 'redo-dispatch');
      fs.mkdirSync(doneRedoDir, { recursive: true });
      fs.writeFileSync(path.join(doneRedoDir, `${task}-1797893992375.log`), '{"started_at_ms":1797893992375,"ended_at_ms":1797893999999,"exit_code":0}\n');
      fs.appendFileSync(f.transcript, noticeRow(task));
      const r = spawnSync(process.execPath, [hook], { input: JSON.stringify({ transcript_path: f.transcript, cwd: f.dir }), env: { ...f.env, AUTOPILOT_STATE_DIR: doneDir }, encoding: 'utf8' });
      assert.equal(r.status, 0);
      assert.equal(f.count(), 1, 'finished redo-dispatch log still held the ticket');
    } finally { fs.rmSync(doneDir, { recursive: true, force: true }); }
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});

test('an unfinished dependency predecessor holds the redo; done releases it', () => {
  // queue.after predecessor not done -> hold with dep-not-done; unreadable -> dep-unreadable;
  // done -> dispatch. The stub answers the dep ids explicitly: Y2 running (hold), Y3 missing
  // (hold), Y4 done (release); every other id is the task itself.
  const fleet = `#!/bin/sh\nif [ "$3" = "01M9QYW4XSG9YYVZ8RDM9Q79Y2" ]; then printf '{"task":{"state":"running"}}\\n'; elif [ "$3" = "01M9QYW4XSG9YYVZ8RDM9Q79Y3" ]; then exit 1; elif [ "$3" = "01M9QYW4XSG9YYVZ8RDM9Q79Y4" ]; then printf '{"task":{"state":"done"}}\\n'; else printf '{"task":{"assignee":"seat","state":"running","queue":{"after":["%s"]}}}\\n' "$DEP"; fi\n`;
  const f = fixture(fleet);
  try {
    const depRunning = '01M9QYW4XSG9YYVZ8RDM9Q79Y2';
    const depMissing = '01M9QYW4XSG9YYVZ8RDM9Q79Y3';
    const depDone = '01M9QYW4XSG9YYVZ8RDM9Q79Y4';
    const runDep = (dep) => {
      const d = fs.mkdtempSync(path.join(os.tmpdir(), 'redo-dep-'));
      try {
        fs.appendFileSync(f.transcript, noticeRow(task));
        const r = spawnSync(process.execPath, [hook], { input: JSON.stringify({ transcript_path: f.transcript, cwd: f.dir }), env: { ...f.env, AUTOPILOT_STATE_DIR: d, DEP: dep }, encoding: 'utf8' });
        assert.equal(r.status, 0);
        const auditPath = path.join(d, 'redo-on-reject-audit.jsonl');
        const reason = fs.existsSync(auditPath) ? JSON.parse(fs.readFileSync(auditPath, 'utf8').trim().split('\n').pop()).reason : null;
        return reason;
      } finally { fs.rmSync(d, { recursive: true, force: true }); }
    };
    assert.equal(runDep(depRunning), `dep-not-done:${depRunning}:running`);
    assert.equal(f.count(), 0);
    assert.equal(runDep(depMissing), `dep-unreadable:${depMissing}`);
    assert.equal(f.count(), 0);
    // done predecessor: dispatch proceeds (the stub answers done for the dep id). The
    // success audit row carries no reason key.
    fs.rmSync(f.calls, { force: true });
    const doneReason = runDep(depDone);
    assert.equal(doneReason, undefined);
    assert.equal(f.count(), 1);
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});

test('off switch: env and config.json disable the whole hook', () => {
  // env AUTOPILOT_REDO_ON_REJECT=off|0|false|no and config hooks["redo-on-reject"]=false
  // both silence the hook; a genuine notice dispatches nothing and writes no audit.
  const f = fixture();
  try {
    fs.appendFileSync(f.transcript, noticeRow(task));
    for (const v of ['off', '0', 'false', 'no', 'OFF', ' false ']) {
      const d = fs.mkdtempSync(path.join(os.tmpdir(), 'redo-off-env-'));
      try {
        fs.rmSync(f.calls, { force: true });
        const r = spawnSync(process.execPath, [hook], { input: JSON.stringify({ transcript_path: f.transcript, cwd: f.dir }), env: { ...f.env, AUTOPILOT_STATE_DIR: d, AUTOPILOT_REDO_ON_REJECT: v }, encoding: 'utf8' });
        assert.equal(r.status, 0);
        assert.equal(r.stdout, '');
        assert.equal(fs.existsSync(f.calls), false, `env off value dispatched: ${v}`);
        assert.equal(fs.existsSync(path.join(d, 'redo-on-reject-audit.jsonl')), false, `env off value wrote audit: ${v}`);
      } finally { fs.rmSync(d, { recursive: true, force: true }); }
    }
    // config.json: hooks["redo-on-reject"] = false / "off" / "0" / "false" / "no"
    for (const v of [false, 'off', '0', 'false', 'no']) {
      const d = fs.mkdtempSync(path.join(os.tmpdir(), 'redo-off-cfg-'));
      try {
        const cfgFile = path.join(d, 'config.json');
        fs.writeFileSync(cfgFile, JSON.stringify({ hooks: { 'redo-on-reject': v } }));
        fs.rmSync(f.calls, { force: true });
        const r = spawnSync(process.execPath, [hook], { input: JSON.stringify({ transcript_path: f.transcript, cwd: f.dir }), env: { ...f.env, AUTOPILOT_STATE_DIR: d, AUTOPILOT_CONFIG_FILE: cfgFile }, encoding: 'utf8' });
        assert.equal(r.status, 0);
        assert.equal(fs.existsSync(f.calls), false, `config off value dispatched: ${JSON.stringify(v)}`);
      } finally { fs.rmSync(d, { recursive: true, force: true }); }
    }
    // A config value of true must NOT disable.
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'redo-off-on-'));
    try {
      const cfgFile = path.join(d, 'config.json');
      fs.rmSync(f.calls, { force: true });
      fs.writeFileSync(cfgFile, JSON.stringify({ hooks: { 'redo-on-reject': true } }));
      const r = spawnSync(process.execPath, [hook], { input: JSON.stringify({ transcript_path: f.transcript, cwd: f.dir }), env: { ...f.env, AUTOPILOT_STATE_DIR: d, AUTOPILOT_CONFIG_FILE: cfgFile }, encoding: 'utf8' });
      assert.equal(r.status, 0);
      assert.equal(fs.existsSync(f.calls), true, 'config true value disabled the hook');
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
    // Malformed config file: fail-open (hook still runs).
    const d2 = fs.mkdtempSync(path.join(os.tmpdir(), 'redo-off-bad-'));
    try {
      const cfgFile = path.join(d2, 'config.json');
      fs.rmSync(f.calls, { force: true });
      fs.writeFileSync(cfgFile, '{ not json');
      const r = spawnSync(process.execPath, [hook], { input: JSON.stringify({ transcript_path: f.transcript, cwd: f.dir }), env: { ...f.env, AUTOPILOT_STATE_DIR: d2, AUTOPILOT_CONFIG_FILE: cfgFile }, encoding: 'utf8' });
      assert.equal(r.status, 0);
      assert.equal(fs.existsSync(f.calls), true, 'malformed config disabled the hook');
    } finally { fs.rmSync(d2, { recursive: true, force: true }); }
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});

test('failed task lookup does not block a later assigned task', () => {
  const missing = '01M9QYW4XSG9YYVZ8RDM9Q79Y1';
  const fleet = `#!/bin/sh\n[ "$3" = "${missing}" ] && exit 1\nprintf '{"task":{"assignee":"seat","state":"running"}}\\n'\n`;
  const f = fixture(fleet);
  try {
    const { transcript, calls, env } = f;
    fs.appendFileSync(transcript, noticeRow(missing));
    for (let i = 0; i < 3; i++) {
      const result = spawnSync(process.execPath, [hook], { input: JSON.stringify({ transcript_path: transcript, cwd: f.dir }), env, encoding: 'utf8' });
      assert.equal(result.status, 0);
    }
    // The failed lookup is audited once and the transcript offset still advances, so a
    // LATER notice for a resolvable task dispatches normally.
    const hash = crypto.createHash('sha256').update(transcript).digest('hex');
    const seatHash = crypto.createHash('sha256').update('seat').digest('hex').slice(0, 12);
    assert.equal(Number(fs.readFileSync(path.join(f.dir, `redo-on-reject-${hash}-${seatHash}.offset`), 'utf8')), fs.statSync(transcript).size);
    const audit = fs.readFileSync(path.join(f.dir, 'redo-on-reject-audit.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(audit[0].reason, 'fleet-task-show-failed');
    fs.appendFileSync(transcript, noticeRow(task));
    const later = spawnSync(process.execPath, [hook], { input: JSON.stringify({ transcript_path: transcript, cwd: f.dir }), env, encoding: 'utf8' });
    assert.equal(later.status, 0);
    assert.equal(JSON.parse(fs.readFileSync(calls, 'utf8').trim().split('\n')[0])[1], task);
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});

test('FLEET_SEAT alone identifies the assigned seat', () => {
  const fleet = `#!/bin/sh\nprintf '{"task":{"assignee":"team/host/seat","state":"running"}}\\n'\n`;
  const f = fixture(fleet);
  try {
    fs.appendFileSync(f.transcript, noticeRow(task));
    const env = { ...f.env, FLEET_SEAT: 'team/host/seat', FLEET_BIN: f.fleet, REDO_DISPATCH: f.redo, CALLS: f.calls, AUTOPILOT_STATE_DIR: f.dir };
    delete env.AUTOPILOT_FLEET_ADDRESS; delete env.FLEET_ADDRESS; delete env.FLEET_MEMBER;
    const result = spawnSync(process.execPath, [hook], { input: JSON.stringify({ transcript_path: f.transcript, cwd: f.dir }), env, encoding: 'utf8' });
    assert.equal(result.status, 0);
    assert.equal(fs.readFileSync(f.calls, 'utf8').split('\n')[0].includes(task), true);
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});

test('assignee is not this seat: a real notice does not dispatch, and each seat keeps its own read position', () => {
  const f = fixture();
  try {
    const { dir, transcript, env, run, count } = f;
    const offsetFor = (seat) => {
      const hash = crypto.createHash('sha256').update(transcript).digest('hex');
      const seatHash = crypto.createHash('sha256').update(seat).digest('hex').slice(0, 12);
      return path.join(dir, `redo-on-reject-${hash}-${seatHash}.offset`);
    };
    // The notice is for seatA. Run as seatA: dispatches, and seatA's own offset advances.
    fs.appendFileSync(transcript, noticeRow(task));
    env.AUTOPILOT_FLEET_ADDRESS = 'team/host/seatA';
    env.ASSIGNEE = 'team/host/seatA';
    run();
    assert.equal(count(), 1, 'owning seat did not dispatch');
    assert.equal(Number(fs.readFileSync(offsetFor('seatA'), 'utf8')), fs.statSync(transcript).size);
    // The same notice, read as seatB (assignee is still seatA): no dispatch, and seatB's
    // own offset advances past the notice it just consumed — without touching seatA's.
    fs.rmSync(f.calls, { force: true });
    env.AUTOPILOT_FLEET_ADDRESS = 'team/host/seatB';
    run();
    assert.equal(count(), 0, 'notice for another seat dispatched');
    assert.equal(Number(fs.readFileSync(offsetFor('seatB'), 'utf8')), fs.statSync(transcript).size);
    assert.equal(Number(fs.readFileSync(offsetFor('seatA'), 'utf8')), fs.statSync(transcript).size);
    // seatB re-runs with no new notice: its offset is already past it, nothing re-dispatches.
    run();
    assert.equal(count(), 0, 'seatB re-read the notice it already consumed');
    // Task reassigned to seatB and a fresh notice arrives: seatB dispatches from its own
    // read position.
    env.ASSIGNEE = 'team/host/seatB';
    fs.appendFileSync(transcript, noticeRow(task, { note: 'reassigned to seatB' }));
    run();
    assert.equal(count(), 1, 'reassigned seat did not dispatch');
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});

test('subagent trigger is ignored; the same notice dispatches for the main seat', () => {
  const f = fixture();
  try {
    const { transcript, env, count } = f;
    fs.appendFileSync(transcript, noticeRow(task));
    // Subagent (agent_id present) reads the same transcript first: the hook must return
    // before any scan or dispatch — no calls, and no offset file, so the main seat's
    // later read still sees the notice.
    const sub = spawnSync(process.execPath, [hook], {
      input: JSON.stringify({ transcript_path: transcript, cwd: f.dir, agent_id: 'agent-123' }),
      env, encoding: 'utf8',
    });
    assert.equal(sub.status, 0);
    assert.equal(count(), 0, 'subagent trigger dispatched');
    assert.equal(fs.readdirSync(f.dir).filter((n) => n.endsWith('.offset')).length, 0,
      'subagent trigger advanced the scan offset');
    // Main seat, no agent_id: the same notice now dispatches exactly once.
    f.run();
    assert.equal(count(), 1, 'main seat did not dispatch the notice the subagent ignored');
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});

test('queued fleet attachment dispatches once and ignores queue removal', () => {
  const f = fixture();
  try {
    const prompt = `<channel source="fleet" ${noticeAttrs(task)}>${noticeBody(task)}</channel>`;
    // The old test ran the hook on the EMPTY transcript first (recording the offset), then
    // appended the row and ran again — the second run is a non-first scan, so the row's
    // missing timestamp does not matter. Keep that shape.
    f.run();
    const row = [JSON.stringify({ type: 'attachment', attachment: { type: 'queued_command', prompt } }), JSON.stringify({ type: 'queue-operation', operation: 'remove', content: prompt })].join('\n') + '\n';
    fs.appendFileSync(f.transcript, row);
    const result = spawnSync(process.execPath, [hook], { input: JSON.stringify({ transcript_path: f.transcript, cwd: f.dir }), env: f.env, encoding: 'utf8' });
    assert.equal(result.status, 0);
    // Total dispatches, not just the first line: the queue-operation remove must not
    // re-arm the queued notice, and the queued_command itself dispatches exactly once.
    assert.equal(f.count(), 1, 'queued notice dispatched other than once');
    assert.ok(JSON.parse(fs.readFileSync(f.calls, 'utf8').trim().split('\n')[0]).includes(task));
    const hash = crypto.createHash('sha256').update(f.transcript).digest('hex');
    const seatHash = crypto.createHash('sha256').update('seat').digest('hex').slice(0, 12);
    assert.equal(Number(fs.readFileSync(path.join(f.dir, `redo-on-reject-${hash}-${seatHash}.offset`), 'utf8')), fs.statSync(f.transcript).size);
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});

test('first stop records the transcript end and dispatches only a later reopen', () => {
  const f = fixture();
  try {
    // First scan with an OLD notice (outside the first-window cutoff): the offset is
    // recorded but nothing dispatches. A LATER recent notice dispatches.
    const oldRow = JSON.stringify({ timestamp: new Date(Date.now() - 7200000).toISOString(), type: 'user', message: { content: `<channel source="fleet" ${noticeAttrs(task)}>${noticeBody(task)}</channel>` } }) + '\n';
    fs.writeFileSync(f.transcript, oldRow);
    f.run();
    const hash = crypto.createHash('sha256').update(f.transcript).digest('hex');
    const seatHash = crypto.createHash('sha256').update('seat').digest('hex').slice(0, 12);
    assert.equal(Number(fs.readFileSync(path.join(f.dir, `redo-on-reject-${hash}-${seatHash}.offset`), 'utf8')), fs.statSync(f.transcript).size);
    assert.equal(fs.existsSync(f.calls), false);
    fs.appendFileSync(f.transcript, noticeRow(task)); f.run();
    assert.equal(fs.readFileSync(f.calls, 'utf8').split('\n')[0].includes(task), true);
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});

test('done task is skipped and audited', () => {
  const fleet = `#!/bin/sh\nprintf '{"task":{"assignee":"seat","state":"done"}}\\n'\n`;
  const f = fixture(fleet);
  try {
    f.run();
    fs.appendFileSync(f.transcript, noticeRow(task));
    f.run();
    assert.equal(fs.existsSync(f.calls), false);
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.dir, 'redo-on-reject-audit.jsonl'), 'utf8')).reason, 'not-open:done');
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});

test('negative control: the exact three-state whitelist keeps widened/case-variant states out of the queue', () => {
  // 01M9SR06SA6PV9V5EFM8JR9RHA review fix, narrowed by 01MAENGGG0APPDYKH2Y2QA0P0P item 3:
  // the gate is the ORIGINAL exact three states (open/running/queued, no trim/lowercase
  // normalization). task_accepted, blocked_human and waiting were never admitted; widening
  // them (or admitting case/whitespace variants) must stay rejected — this test is red if
  // either happens.
  const states = ['task_accepted', 'blocked_human', 'waiting', 'RUNNING', ' running', 'running ', 'brand_new_state'];
  const f = fixture();
  // The fixture's fleet stub always answers state "running"; the three-state test needs a
  // stub whose state is parameterized, so it installs its own state-aware stub.
  const stateFleet = `#!/bin/sh\nprintf '{"task":{"assignee":"seat","state":"%s"}}\\n' "$STATE"\n`;
  fs.writeFileSync(f.fleet, stateFleet, { mode: 0o755 });
  try {
    const { dir, transcript, env, calls } = f;
    // Both runs (real hook and reverted copy) go through the SAME stub dispatch target: a
    // regression in the guard run can never launch the real dispatcher.
    fs.writeFileSync(f.redo, "require('fs').appendFileSync(process.env.CALLS, 'dispatch\\n');\n");
    // An asynchronous stub (detached child writes after a delay) for the positive leg: proves
    // the bounded wait catches a record that is not yet on disk when the hook exits.
    fs.writeFileSync(f.redo + '-async', "require('child_process').spawn('/bin/sh', ['-c', 'sleep 0.2; printf dispatch >> ' + JSON.stringify(process.env.CALLS)], { detached: true, stdio: 'ignore' }).unref();\n");
    const runState = (state, hookPath, t) => {
      fs.appendFileSync(transcript, noticeRow(t || task));
      const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'redo-neg-state-'));
      try {
        const r = spawnSync(process.execPath, [hookPath], { input: JSON.stringify({ transcript_path: transcript, cwd: dir }), env: { ...env, STATE: state, AUTOPILOT_STATE_DIR: stateDir }, encoding: 'utf8' });
        assert.equal(r.status, 0);
        return stateDir;
      } catch (e) { fs.rmSync(stateDir, { recursive: true, force: true }); throw e; }
    };
    // Guard: the exact-match whitelist keeps every widened/variant state out of the queue and
    // audits it as not-open; the shared stub dispatch target is never touched.
    for (const state of states) {
      fs.rmSync(calls, { force: true });
      const stateDir = runState(state, hook);
      try {
        assert.equal(fs.existsSync(calls), false, `whitelist let a widened state dispatch: ${state}`);
        const audit = fs.readFileSync(path.join(stateDir, 'redo-on-reject-audit.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
        assert.equal(audit.length, 1, `no audit row for state ${state}`);
        assert.equal(audit[0].reason, state === 'waiting' ? 'waiting' : `not-open:${state}`);
      } finally { fs.rmSync(stateDir, { recursive: true, force: true }); }
    }
    // Negative control: revert the fix — restore the pre-narrowing gate (exact four states,
    // no normalization) in a copy. The real hook already IS the narrowed gate, so the
    // control must show the reverted gate admits `waiting` (the state item 3 excludes).
    const src = fs.readFileSync(hook, 'utf8');
    const mutated = src.replace(
      "const REDO_STATES = ['open', 'running', 'queued'];",
      "const REDO_STATES = ['open', 'running', 'queued', 'waiting'];",
    );
    assert.notEqual(mutated, src, 'REDO_STATES gate was not found to revert');
    const copy = path.join(path.dirname(hook), `.redo-on-reject-neg-${process.pid}.js`);
    fs.writeFileSync(copy, mutated);
    try {
      // Discriminating leg: the reverted copy admits `waiting`; the real hook rejects it.
      const admitState = 'waiting';
      const admitTranscript = path.join(dir, 'transcript-admit');
      fs.writeFileSync(admitTranscript, '');
      fs.appendFileSync(admitTranscript, noticeRow(task));
      const admitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'redo-neg-admit-'));
      try {
        fs.rmSync(calls, { force: true });
        const r = spawnSync(process.execPath, [copy], { input: JSON.stringify({ transcript_path: admitTranscript, cwd: dir }), env: { ...env, STATE: admitState, AUTOPILOT_STATE_DIR: admitDir }, encoding: 'utf8' });
        assert.equal(r.status, 0);
        assert.equal(fs.existsSync(calls), true, `reverted gate did not dispatch the admitted state: ${admitState} (test cannot discriminate)`);
      } finally { fs.rmSync(admitDir, { recursive: true, force: true }); }
      fs.rmSync(calls, { force: true });
      // Positive leg (race proof): the SAME dispatch through the async stub (detached child
      // writes after a delay) must be caught by the bounded wait instead of an immediate read.
      // No empty calls file is recreated here: the wait must observe real content, not the
      // mere existence of a file the previous leg left behind.
      const admit2Transcript = path.join(dir, 'transcript-admit2');
      fs.writeFileSync(admit2Transcript, '');
      fs.appendFileSync(admit2Transcript, noticeRow(task));
      const admit2Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'redo-neg-admit2-'));
      try {
        const r = spawnSync(process.execPath, [copy], { input: JSON.stringify({ transcript_path: admit2Transcript, cwd: dir }), env: { ...env, STATE: admitState, AUTOPILOT_STATE_DIR: admit2Dir, REDO_DISPATCH: path.join(dir, 'redo.js-async') }, encoding: 'utf8' });
        assert.equal(r.status, 0);
        const sawDispatch = waitFor(() => fs.existsSync(calls) && fs.readFileSync(calls, 'utf8').includes('dispatch'), { timeoutMs: 3000 });
        assert.equal(sawDispatch, true, 'bounded wait did not catch the async dispatch record');
      } finally { fs.rmSync(admit2Dir, { recursive: true, force: true }); }
    } finally { fs.rmSync(copy, { force: true }); }
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});

test('first stop dispatches a recent rejection', () => {
  const f = fixture();
  try {
    fs.writeFileSync(f.transcript, noticeRow(task));
    const result = spawnSync(process.execPath, [hook], { input: JSON.stringify({ transcript_path: f.transcript, cwd: f.dir }), env: f.env, encoding: 'utf8' });
    assert.equal(result.status, 0);
    assert.equal(JSON.parse(fs.readFileSync(f.calls, 'utf8').trim().split('\n')[0])[1], task);
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});

test('first stop ignores a rejection from two hours ago', () => {
  const f = fixture();
  try {
    const row = JSON.stringify({ timestamp: new Date(Date.now() - 7200000).toISOString(), type: 'user', message: { content: `<channel source="fleet" ${noticeAttrs(task)}>${noticeBody(task)}</channel>` } }) + '\n';
    fs.writeFileSync(f.transcript, row);
    const env = { ...f.env };
    delete env.REDO_ON_REJECT_FIRST_WINDOW_S;
    const result = spawnSync(process.execPath, [hook], { input: JSON.stringify({ transcript_path: f.transcript, cwd: f.dir }), env, encoding: 'utf8' });
    assert.equal(result.status, 0);
    assert.equal(fs.existsSync(f.calls), false);
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});

// --- 01MAPPK3: auto-continue on dispatch failure and review FIX-THEN-SHIP ---

test('a verify_failed dispatch line with a ULID triggers dispatch_failed with --trigger', () => {
  const f = fixture();
  try {
    const { transcript, run, count, calls, dir } = f;
    // A dispatch result line (not a channel envelope): failure status + fleet_task ULID.
    fs.appendFileSync(transcript, JSON.stringify({ timestamp: new Date().toISOString(), type: 'result', status: 'verify_failed', fleet_task: task, output: 'tests failed' }) + '\n');
    run();
    assert.equal(count(), 1, 'dispatch_failed did not dispatch');
    const args = JSON.parse(fs.readFileSync(calls, 'utf8').trim().split('\n')[0]);
    assert.ok(args.includes(task));
    assert.ok(args.includes('--trigger'), 'no --trigger passed');
    assert.equal(args[args.indexOf('--trigger') + 1], 'dispatch_failed');
    const rows = fs.readFileSync(path.join(dir, 'redo-on-reject-audit.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].marker, 'dispatch_failed');
    assert.equal(rows[0].trigger, 'dispatch_failed');
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});

test('PM 01MB204Z item 3: env rejects never trigger dispatch_failed; test verify_failed does', () => {
  // 環境退件（target_precommit_failed / boundary_rejected / precondition_failed）與
  // verify_failed 帶環境原因者：不觸發。無環境 token 的 verify_failed（測試失敗）照常觸發。
  const envStatuses = ['target_precommit_failed', 'boundary_rejected', 'precondition_failed'];
  for (const status of envStatuses) {
    const f = fixture();
    try {
      fs.appendFileSync(f.transcript, JSON.stringify({ timestamp: new Date().toISOString(), type: 'result', status, fleet_task: task, output: 'dispatch result' }) + '\n');
      f.run();
      assert.equal(f.count(), 0, `env reject ${status} triggered dispatch_failed`);
    } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
  }
  // verify_failed + 環境原因 token：環境 token 優先，不觸發。參數化全部七個 token
  // （審查 FIX-THEN-SHIP：只測三個 status 會漏掉清單其餘 token 的迴歸）。
  for (const token of ['target_precommit_failed', 'boundary_rejected', 'precondition_failed', 'verify_env_error', 'verify_inconclusive', 'verify_timeout', 'engine_unavailable']) {
    const f = fixture();
    try {
      fs.appendFileSync(f.transcript, JSON.stringify({ timestamp: new Date().toISOString(), type: 'result', status: 'verify_failed', fleet_task: task, output: `verification stopped: ${token}` }) + '\n');
      f.run();
      assert.equal(f.count(), 0, `verify_failed carrying env token ${token} triggered dispatch_failed`);
    } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
  }
  // JSON escape 寫法的環境 token（_）解碼後仍排除（審查 FIX-THEN-SHIP）。
  const escaped = fixture();
  try {
    fs.appendFileSync(escaped.transcript, `{"timestamp":"${new Date().toISOString()}","type":"result","status":"verify_failed","fleet_task":"${task}","output":"target\\u005fprecommit\\u005ffailed"}\n`);
    escaped.run();
    assert.equal(escaped.count(), 0, 'JSON-escaped env token triggered dispatch_failed');
  } finally { fs.rmSync(escaped.dir, { recursive: true, force: true }); }
  // 測試失敗：verify_failed 無環境 token 觸發（與既有 verify_failed 測試互補，鎖住分流兩邊）。
  const testFail = fixture();
  try {
    fs.appendFileSync(testFail.transcript, JSON.stringify({ timestamp: new Date().toISOString(), type: 'result', status: 'verify_failed', fleet_task: task, output: 'tests failed: 2 failing' }) + '\n');
    testFail.run();
    assert.equal(testFail.count(), 1, 'test-failure verify_failed did not trigger');
  } finally { fs.rmSync(testFail.dir, { recursive: true, force: true }); }
});

test('negative control: dropping the env-reject list re-triggers the three env rejects', () => {
  // 反向對照：把 ENV_REJECT_REASONS 清空的副本必須派三種環境退件，證明判據真的在擋。
  const src = fs.readFileSync(hook, 'utf8');
  const mutated = src.replace(/const ENV_REJECT_REASONS = \[[^\]]*\];/, 'const ENV_REJECT_REASONS = [];');
  assert.notEqual(mutated, src, 'ENV_REJECT_REASONS list was not found to revert');
  const copy = path.join(path.dirname(hook), `.redo-on-reject-envneg-${process.pid}.js`);
  fs.writeFileSync(copy, mutated);
  try {
    for (const status of ['target_precommit_failed', 'boundary_rejected', 'precondition_failed']) {
      const f = fixture();
      try {
        fs.appendFileSync(f.transcript, JSON.stringify({ timestamp: new Date().toISOString(), type: 'result', status, fleet_task: task, output: 'dispatch result' }) + '\n');
        const r = spawnSync(process.execPath, [copy], { input: JSON.stringify({ transcript_path: f.transcript, cwd: f.dir }), env: f.env, encoding: 'utf8' });
        assert.equal(r.status, 0);
        assert.equal(f.count(), 1, `reverted copy did not dispatch on env reject ${status}: test cannot discriminate`);
      } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
    }
  } finally { fs.rmSync(copy, { force: true }); }
});

test('a FIX-THEN-SHIP channel line with a ULID triggers review_fix', () => {
  const f = fixture();
  try {
    const { transcript, run, count, calls, dir } = f;
    fs.appendFileSync(transcript, JSON.stringify({ timestamp: new Date().toISOString(), type: 'user', message: { content: `<channel source="fleet">REVIEW: FIX-THEN-SHIP ${task} 請修正後重送</channel>` } }) + '\n');
    run();
    assert.equal(count(), 1, 'review_fix did not dispatch');
    const args = JSON.parse(fs.readFileSync(calls, 'utf8').trim().split('\n')[0]);
    assert.ok(args.includes(task));
    assert.equal(args[args.indexOf('--trigger') + 1], 'review_fix');
    const rows = fs.readFileSync(path.join(dir, 'redo-on-reject-audit.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].marker, 'review_fix');
    assert.equal(rows[0].trigger, 'review_fix');
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});

// Negative control: the dispatch_failed detector requires a ULID on the same line; a bare
// verify_failed with no ticket id must not dispatch anything.
test('a verify_failed line without a ULID does not trigger', () => {
  const f = fixture();
  try {
    const { transcript, run, count } = f;
    fs.appendFileSync(transcript, JSON.stringify({ timestamp: new Date().toISOString(), type: 'result', status: 'verify_failed', output: 'tests failed with no ticket id' }) + '\n');
    run();
    assert.equal(count(), 0, 'a verify_failed without a ULID dispatched');
    assert.equal(fs.existsSync(path.join(f.dir, 'redo-on-reject-audit.jsonl')), false, 'audit written without a trigger');
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});

test('the off switch disables the new triggers too', () => {
  const f = fixture();
  try {
    const { transcript, count, dir } = f;
    fs.appendFileSync(transcript, JSON.stringify({ timestamp: new Date().toISOString(), type: 'result', status: 'verify_failed', fleet_task: task }) + '\n');
    fs.appendFileSync(transcript, JSON.stringify({ timestamp: new Date().toISOString(), type: 'user', message: { content: `<channel source="fleet">FIX-THEN-SHIP ${task}</channel>` } }) + '\n');
    const offDir = fs.mkdtempSync(path.join(os.tmpdir(), 'redo-off-new-'));
    try {
      const r = spawnSync(process.execPath, [hook], { input: JSON.stringify({ transcript_path: transcript, cwd: dir }), env: { ...f.env, AUTOPILOT_STATE_DIR: offDir, AUTOPILOT_REDO_ON_REJECT: 'off' }, encoding: 'utf8' });
      assert.equal(r.status, 0);
      assert.equal(count(), 0, 'the off switch dispatched a new trigger');
      assert.equal(fs.existsSync(path.join(offDir, 'redo-on-reject-audit.jsonl')), false, 'the off switch wrote an audit row');
    } finally { fs.rmSync(offDir, { recursive: true, force: true }); }
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});

// --- 01MAPPK3 review fixes (fix-then-ship round) ---

// Item 3: the raw-line dispatch_failed detector runs BEFORE the channel rows' JSON parse, so
// on the FIRST scan it must apply the same timestamp gate as the channel rows. Red before the
// fix: a two-hour-old verify_failed line dispatched on the first scan.
test('first scan: dispatch_failed honours the first-window timestamp gate', () => {
  const f = fixture();
  try {
    const { transcript, count, env, dir } = f;
    const row = (msAgo) => JSON.stringify({ timestamp: new Date(Date.now() - msAgo).toISOString(), type: 'result', status: 'verify_failed', fleet_task: task, output: 'failure' }) + '\n';
    // Each leg is a TRUE first scan: a fresh state dir per run (the fixture's own dir already
    // carries an offset after the first run).
    const firstScanCount = (line, tag) => {
      fs.writeFileSync(transcript, line);
      fs.rmSync(f.calls, { force: true });
      const d = fs.mkdtempSync(path.join(os.tmpdir(), `redo-fs-${tag}-`));
      try {
        const r = spawnSync(process.execPath, [hook], { input: JSON.stringify({ transcript_path: transcript, cwd: dir }), env: { ...env, AUTOPILOT_STATE_DIR: d }, encoding: 'utf8' });
        assert.equal(r.status, 0);
        return count();
      } finally { fs.rmSync(d, { recursive: true, force: true }); }
    };
    // A stale line (outside the default 900 s window) does not trigger on the first scan.
    assert.equal(firstScanCount(row(7200000), 'stale'), 0, 'a stale verify_failed dispatched on the first scan');
    // An in-window line still triggers (the gate did not over-block).
    assert.equal(firstScanCount(row(1000), 'fresh'), 1, 'an in-window verify_failed did not dispatch on the first scan');
    // A non-JSON line carrying the failure shape never triggers on the first scan.
    assert.equal(firstScanCount(`garbage {"status": "verify_failed", "fleet_task": "${task}"}\n`, 'junk'), 0, 'a non-JSON line triggered on the first scan');
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});

// Item 1: the triggering text rides to the redo dispatch as a context file (the brief's
// 觸發內容 section), written under the state dir with mode 0600.
test('dispatch_failed passes --context-file holding the trigger line', () => {
  const f = fixture();
  try {
    const { transcript, run, count, calls, dir } = f;
    fs.appendFileSync(transcript, JSON.stringify({ timestamp: new Date().toISOString(), type: 'result', status: 'verify_failed', fleet_task: task, output: 'tests failed: expected green' }) + '\n');
    run();
    assert.equal(count(), 1);
    const args = JSON.parse(fs.readFileSync(calls, 'utf8').trim().split('\n')[0]);
    assert.ok(args.includes('--context-file'), 'dispatch_failed carried no --context-file');
    const ctxFile = args[args.indexOf('--context-file') + 1];
    assert.ok(path.isAbsolute(ctxFile), `context file path is not absolute: ${ctxFile}`);
    assert.ok(ctxFile.startsWith(path.join(dir, 'redo-trigger-context')), `context file outside the state dir: ${ctxFile}`);
    assert.equal(fs.statSync(ctxFile).mode & 0o777, 0o600, 'context file mode is not 0600');
    const text = fs.readFileSync(ctxFile, 'utf8');
    assert.ok(text.includes('verify_failed'), `context lacks the status: ${text}`);
    assert.ok(text.includes('tests failed: expected green'), `context lacks the output: ${text}`);
    assert.ok(text.includes(task), `context lacks the ticket id: ${text}`);
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});

test('review_fix passes --context-file holding the channel body; reopen passes none', () => {
  const f = fixture();
  try {
    const { transcript, run, count, calls } = f;
    fs.appendFileSync(transcript, JSON.stringify({ timestamp: new Date().toISOString(), type: 'user', message: { content: `<channel source="fleet">REVIEW: FIX-THEN-SHIP ${task} 請把測試補回來</channel>` } }) + '\n');
    run();
    assert.equal(count(), 1);
    const args = JSON.parse(fs.readFileSync(calls, 'utf8').trim().split('\n')[0]);
    assert.ok(args.includes('--context-file'), 'review_fix carried no --context-file');
    const text = fs.readFileSync(args[args.indexOf('--context-file') + 1], 'utf8');
    assert.ok(text.includes('FIX-THEN-SHIP') && text.includes('請把測試補回來'), `context lacks the review body: ${text}`);
    assert.ok(!text.includes('<channel'), `context is the whole envelope, not the body: ${text}`);
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
  // A reopen notice keeps the original shape: no context file, no context dir.
  const g = fixture();
  try {
    fs.appendFileSync(g.transcript, noticeRow(task));
    g.run();
    assert.equal(g.count(), 1);
    const args = JSON.parse(fs.readFileSync(g.calls, 'utf8').trim().split('\n')[0]);
    assert.equal(args.includes('--context-file'), false, 'reopen dispatch gained a --context-file');
    assert.equal(fs.existsSync(path.join(g.dir, 'redo-trigger-context')), false, 'reopen created a context dir');
  } finally { fs.rmSync(g.dir, { recursive: true, force: true }); }
});

test('context-write failure blocks dispatch, writes no stamp, and stays retryable', () => {
  const f = fixture();
  try {
    const { transcript, dir, count } = f;
    // Make the context dir unwritable by turning it into a file: mkdir/write throws.
    fs.writeFileSync(path.join(dir, 'redo-trigger-context'), 'not a directory');
    fs.appendFileSync(transcript, JSON.stringify({ timestamp: new Date().toISOString(), type: 'result', status: 'verify_failed', fleet_task: task, output: 'x' }) + '\n');
    f.run();
    assert.equal(count(), 0, 'redo-dispatch spawned despite the context-write failure');
    assert.equal(fs.readdirSync(dir).filter(x => x.endsWith('.stamp')).length, 0, 'a stamp was written');
    const audit = fs.readFileSync(path.join(dir, 'redo-on-reject-audit.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.ok(audit.some(a => a.reason === 'context-write-failed' && a.task === task && a.marker === 'dispatch_failed'), JSON.stringify(audit));
    for (const x of fs.readdirSync(dir).filter(x => x.endsWith('.skipped'))) {
      assert.ok(!fs.readFileSync(path.join(dir, x), 'utf8').includes(`${task}:dispatch_failed`), `skipped file ${x} contains the key`);
    }
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});

test('a failed spawn leaves no context file behind', () => {
  const f = fixture();
  try {
    const { transcript, dir } = f;
    fs.writeFileSync(f.redo, 'process.exit(1);\n');
    fs.appendFileSync(transcript, JSON.stringify({ timestamp: new Date().toISOString(), type: 'result', status: 'verify_failed', fleet_task: task, output: 'x' }) + '\n');
    f.run();
    const ctxDir = path.join(dir, 'redo-trigger-context');
    const left = fs.existsSync(ctxDir) ? fs.readdirSync(ctxDir) : [];
    assert.deepEqual(left, [], 'a context file survived a failed spawn');
    const audit = fs.readFileSync(path.join(dir, 'redo-on-reject-audit.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(audit[0].reason, 'redo-dispatch-failed');
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});