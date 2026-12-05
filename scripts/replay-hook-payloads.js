#!/usr/bin/env node
'use strict';
// Replays hook-payload fixtures against a hook command inside a sandbox (rust-hotpath P0).
// Fixture JSON: { "name", "event", "payload": {hook stdin object}, "transcript_tail": [object|string, ...] }.
// Before each replay transcript_path, cwd and session_id in the payload are rewritten into a fresh temp dir
// and transcript_tail is materialised as the transcript file at that path, so transcript-reading guards do
// not fall through on ENOENT (which would make decision-diff = 0 a false green). HOME, XDG_* and the
// AUTOPILOT_* state paths all point into the same temp dir; nothing live is touched.
// Usage: replay-hook-payloads.js --fixture <file|dir> --cmd "<hook command>" [--cmd "<second command>"] [--json]
//        replay-hook-payloads.js --selftest
// With two --cmd (old, new) the decisions are diffed; exit 1 on any difference.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

function sandboxEnv(dir) {
  const env = { PATH: process.env.PATH, LANG: 'C' };
  Object.assign(env, {
    HOME: dir,
    XDG_STATE_HOME: path.join(dir, 'state'),
    XDG_CONFIG_HOME: path.join(dir, 'config'),
    XDG_RUNTIME_DIR: path.join(dir, 'run'),
    AUTOPILOT_STOP_AUDIT: path.join(dir, 'stop-audit.jsonl'),
    AUTOPILOT_PATROL_NOTICES: path.join(dir, 'patrol-notices.jsonl'),
    AUTOPILOT_PATROL_ROLLUP_STATE: path.join(dir, 'patrol-rollup.json'),
    AUTOPILOT_GUARD_STATS: 'off',
  });
  for (const k of ['state', 'config', 'run']) fs.mkdirSync(path.join(dir, k), { recursive: true, mode: 0o700 });
  return env;
}

function materialise(fixture, dir) {
  if (!Array.isArray(fixture.transcript_tail) || !fixture.transcript_tail.length) {
    throw new Error(`fixture ${fixture.name || '?'}: transcript_tail is required (a missing transcript makes guards fail open)`);
  }
  const sessionId = `replay-${String(fixture.name || 'fx')}`;
  const cwd = path.join(dir, 'work');
  fs.mkdirSync(cwd, { recursive: true });
  const transcript = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(transcript, fixture.transcript_tail.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n');
  return { ...fixture.payload, transcript_path: transcript, cwd, session_id: sessionId };
}

function replayOne(fixture, cmd, baseCwd) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-hook-'));
  try {
    const payload = materialise(fixture, dir);
    // The child runs in the sandbox cwd (payload.cwd), never the caller's: a hook writing relative state must not touch the live tree.
    // Hook commands must therefore use absolute paths.
    const r = spawnSync('bash', ['-c', cmd], { input: JSON.stringify(payload), encoding: 'utf8', env: sandboxEnv(dir), cwd: payload.cwd, timeout: 60000 });
    if (r.error || r.signal || r.status === null) throw new Error(`fixture ${fixture.name || '?'}: hook command did not run to completion (${r.error ? r.error.message : `signal ${r.signal}`})`);
    return { name: fixture.name, event: fixture.event, exit: r.status, signal: r.signal, stdout: (r.stdout || '').split(dir).join('<TMP>'), stderr_nonempty: Boolean(r.stderr) };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function loadFixtures(p) {
  const st = fs.statSync(p);
  const files = st.isDirectory() ? fs.readdirSync(p).filter((n) => n.endsWith('.json')).sort().map((n) => path.join(p, n)) : [p];
  if (!files.length) throw new Error(`no fixtures found in ${p} (an empty set would replay nothing and look green)`);
  return files.map((f) => JSON.parse(fs.readFileSync(f, 'utf8')));
}

function decisions(fixtures, cmd, cwd) {
  return fixtures.map((f) => { const r = replayOne(f, cmd, cwd); return { name: r.name, exit: r.exit, stdout: r.stdout }; });
}

function selftest() {
  const assert = require('assert');
  const hook = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'replay-self-')), 'guard.js');
  // guard: blocks when the transcript tail contains BLOCKME; fails OPEN when the transcript is missing
  fs.writeFileSync(hook, `const fs=require('fs');const p=JSON.parse(fs.readFileSync(0,'utf8'));let t='';try{t=fs.readFileSync(p.transcript_path,'utf8')}catch{process.exit(0)}if(t.includes('BLOCKME')){process.stdout.write(JSON.stringify({decision:'block'}));}`);
  const cmd = `node ${hook}`;
  const fx = (name, line) => ({ name, event: 'Stop', payload: { hook_event_name: 'Stop', transcript_path: '/nonexistent/x.jsonl', cwd: '/nonexistent', session_id: 'orig' }, transcript_tail: [{ role: 'assistant', content: line }] });
  const d = decisions([fx('blocks', 'BLOCKME'), fx('allows', 'fine')], cmd, process.cwd());
  assert.match(d[0].stdout, /"decision":"block"/, 'rewritten transcript must reach the guard');
  assert.strictEqual(d[1].stdout, '');
  // negative control 1: fixture without transcript_tail is rejected (would be a false-green fail-open)
  assert.throws(() => replayOne({ name: 'bad', event: 'Stop', payload: {} }, cmd, process.cwd()), /transcript_tail is required/);
  // negative control 2: two commands that decide differently must diff red
  const allowAll = 'cat >/dev/null';
  assert.notDeepStrictEqual(decisions([fx('blocks', 'BLOCKME')], cmd, process.cwd()), decisions([fx('blocks', 'BLOCKME')], allowAll, process.cwd()));
  // negative control 3: a command killed by a signal must throw, not compare as exit:null
  assert.throws(() => replayOne(fx('k', 'x'), 'kill -9 $$', process.cwd()), /did not run to completion/);
  // negative control 4: empty fixture dir is rejected
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-self-'));
  assert.throws(() => loadFixtures(empty), /no fixtures found/);
  fs.rmSync(empty, { recursive: true, force: true });
  // negative control 5: relative writes land in the sandbox, not the caller's cwd
  const callerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-self-'));
  const here = process.cwd(); process.chdir(callerDir);
  replayOne(fx('w', 'x'), 'cat >/dev/null; echo leak > leak.txt', callerDir);
  process.chdir(here);
  assert.ok(!fs.existsSync(path.join(callerDir, 'leak.txt')), 'child must not write into the caller cwd');
  fs.rmSync(callerDir, { recursive: true, force: true });
  // identical commands echoing session_id must compare equal across the pair
  const echoSid = `node -e "const p=JSON.parse(require('fs').readFileSync(0,'utf8'));process.stdout.write(p.session_id)"`;
  assert.deepStrictEqual(decisions([fx('s', 'x')], echoSid, process.cwd()), decisions([fx('s', 'x')], echoSid, process.cwd()));
  fs.rmSync(path.dirname(hook), { recursive: true, force: true });
  process.stdout.write('ok replay-hook-payloads selftest\n');
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  if (argv.includes('--selftest')) { selftest(); process.exit(0); }
  const cmds = []; let fixture = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--cmd') cmds.push(argv[++i]);
    else if (argv[i] === '--fixture') fixture = argv[++i];
  }
  if (!fixture || !cmds.length) { process.stderr.write('usage: replay-hook-payloads.js --fixture <file|dir> --cmd "<cmd>" [--cmd "<cmd2>"] | --selftest\n'); process.exit(64); }
  if (cmds.length > 2) { process.stderr.write('at most two --cmd (old, new)\n'); process.exit(64); }
  const fx = loadFixtures(fixture);
  const outs = cmds.map((c) => decisions(fx, c, process.cwd()));
  process.stdout.write(`${JSON.stringify(outs.length === 1 ? outs[0] : outs, null, 2)}\n`);
  if (outs.length === 2 && JSON.stringify(outs[0]) !== JSON.stringify(outs[1])) { process.stderr.write('decision diff != 0\n'); process.exit(1); }
}
module.exports = { replayOne, decisions, sandboxEnv, materialise };
