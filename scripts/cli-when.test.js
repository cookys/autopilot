'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { mkTestTmp } = require('./lib/test-tmp');

const BIN = path.join(__dirname, '..', 'bin', 'autopilot.js');
function tmp() { return mkTestTmp('when-test-'); }
function run(args, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, 'when', ...args], {
      env: { ...process.env, AUTOPILOT_WHEN_POLL_MS: '50', ...opts.env },
      stdio: ['inherit', 'pipe', 'pipe'],
    });
    let out = '', err = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('timeout')); }, opts.timeoutMs || 20000);
    child.on('error', reject);
    child.on('close', (code, signal) => { clearTimeout(timer); resolve({ code, signal, stdout: out, stderr: err, child }); });
  });
}
const lastLine = (r) => r.stderr.trim().split('\n').pop();
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('conditions met: command runs, stdout verbatim, rc 0', async () => {
  const r = await run(['--', 'node', '-e', 'console.log("hello")']);
  assert.equal(r.code, 0); assert.equal(r.stdout, 'hello\n');
  assert.match(r.stderr, /when: started /); assert.match(lastLine(r), /^when: exit 0$/);
});
test('command exit 7 propagates', async () => {
  const r = await run(['--', 'node', '-e', 'process.exit(7)']);
  assert.equal(r.code, 7); assert.match(lastLine(r), /^when: exit 7$/);
});
test('command exit 75 is exit 75, not not-started (no lock)', async () => {
  const r = await run(['--', 'node', '-e', 'process.exit(75)']);
  assert.equal(r.code, 75); assert.match(lastLine(r), /^when: exit 75$/);
});
test('command exit 75 is exit 75, not not-started (with lock)', async (t) => {
  const d = tmp(); const lock = path.join(d, 'l.lock');
  const r = await run(['--lock', lock, '--', 'node', '-e', 'process.exit(75)']);
  assert.equal(r.code, 75); assert.match(lastLine(r), /^when: exit 75$/);
  assert.ok(fs.existsSync(lock), 'lock file is left in place');
});
test('disk unmet: rc 75, not-started, command not run', async () => {
  const d = tmp(); const marker = path.join(d, 'ran');
  const r = await run(['--disk', `${d}:999999999`, '--wait', '1s', '--', 'node', '-e', `require('fs').writeFileSync(${JSON.stringify(marker)},'x')`]);
  assert.equal(r.code, 75); assert.match(lastLine(r), /^when: not-started:/);
  assert.match(r.stderr, /when: waiting:/); assert.ok(!fs.existsSync(marker));
});
test('lock held: waits, then starts after release', async () => {
  const d = tmp(); const lock = path.join(d, 'l.lock'); const marker = path.join(d, 'ran');
  const holder = spawn('flock', [lock, 'sleep', '2'], { stdio: 'ignore' });
  await new Promise(r => setTimeout(r, 200));
  const p = run(['--lock', lock, '--wait', '10s', '--', 'node', '-e', `require('fs').writeFileSync(${JSON.stringify(marker)},'x')`]);
  await new Promise(r => setTimeout(r, 400));
  assert.ok(!fs.existsSync(marker), 'not run while lock held');
  const r = await p; holder.kill('SIGKILL');
  assert.equal(r.code, 0); assert.ok(fs.existsSync(marker));
  assert.match(r.stderr, /when: waiting:/); assert.match(r.stderr, /when: started /);
});
test('lock never released: rc 75, command not run', async () => {
  const d = tmp(); const lock = path.join(d, 'l.lock'); const marker = path.join(d, 'ran');
  const holder = spawn('flock', [lock, 'sleep', '30'], { stdio: 'ignore' });
  await new Promise(r => setTimeout(r, 200));
  const r = await run(['--lock', lock, '--wait', '1s', '--', 'node', '-e', `require('fs').writeFileSync(${JSON.stringify(marker)},'x')`]);
  holder.kill('SIGKILL');
  assert.equal(r.code, 75); assert.match(lastLine(r), /^when: not-started:/); assert.ok(!fs.existsSync(marker));
});
test('--max kills whole group, lock immediately reacquirable', async () => {
  const d = tmp(); const lock = path.join(d, 'l.lock'); const pidfile = path.join(d, 'pids');
  const script = path.join(d, 'parent.js');
  fs.writeFileSync(script, `const fs=require('fs');const {spawn}=require('child_process');const c=spawn('sleep',['30']);fs.writeFileSync(${JSON.stringify(pidfile)}, JSON.stringify([process.pid,c.pid]));setTimeout(()=>{},30000);`);
  const r = await run(['--lock', lock, '--max', '1s', '--grace', '1s', '--', 'node', script]);
  assert.equal(r.code, 124); assert.match(lastLine(r), /^when: timed-out after /);
  const [pp, cp] = JSON.parse(fs.readFileSync(pidfile, 'utf8'));
  assert.ok(!alive(pp), 'parent dead'); assert.ok(!alive(cp), 'child dead');
  execFileSync('flock', ['-n', lock, 'true']); // lock free
});
test('SIGTERM while waiting: 143, command not run', async () => {
  const d = tmp(); const marker = path.join(d, 'ran');
  const child = spawn(process.execPath, [BIN, 'when', '--disk', `${d}:999999999`, '--wait', '10h', '--', 'node', '-e', `require('fs').writeFileSync(${JSON.stringify(marker)},'x')`], { env: { ...process.env, AUTOPILOT_WHEN_POLL_MS: '50' }, stdio: 'ignore' });
  await new Promise(r => setTimeout(r, 300));
  child.kill('SIGTERM');
  const code = await new Promise(r => child.on('close', r));
  assert.equal(code, 143); assert.ok(!fs.existsSync(marker));
});
test('SIGTERM while running forwards to the command group', async () => {
  const d = tmp(); const pidfile = path.join(d, 'pid');
  const script = path.join(d, 's.js');
  fs.writeFileSync(script, `require('fs').writeFileSync(${JSON.stringify(pidfile)}, String(process.pid)); setTimeout(()=>{},30000);`);
  const child = spawn(process.execPath, [BIN, 'when', '--', 'node', script], { env: { ...process.env, AUTOPILOT_WHEN_POLL_MS: '50' }, stdio: ['inherit', 'pipe', 'pipe'] });
  let err = ''; child.stderr.on('data', d2 => { err += d2; });
  await new Promise((res, rej) => { const iv = setInterval(() => { if (fs.existsSync(pidfile)) { clearInterval(iv); res(); } }, 25); setTimeout(() => { clearInterval(iv); rej(new Error('no pidfile')); }, 10000); });
  child.kill('SIGTERM');
  const code = await new Promise(r => child.on('close', r));
  assert.equal(code, 143);
  assert.ok(!alive(Number(fs.readFileSync(pidfile, 'utf8'))), 'command dead');
});
test('args with spaces, quotes, $HOME, ; pass verbatim, no shell expansion', async () => {
  const args = ['a b', '"quoted"', '$HOME', '; rm -rf /'];
  const r = await run(['--', 'node', '-e', 'console.log(JSON.stringify(process.argv.slice(1)))', ...args]);
  assert.equal(r.code, 0); assert.deepEqual(JSON.parse(r.stdout.trim()), args);
});
test('usage errors are rc 2 and command not run', async () => {
  const d = tmp(); const marker = path.join(d, 'ran');
  const mk = `require('fs').writeFileSync(${JSON.stringify(marker)},'x')`;
  for (const args of [
    ['node', '-e', mk],
    ['--wait', 'abc', '--', 'node', '-e', mk],
    ['--disk', 'nocolon', '--', 'node', '-e', mk],
    ['--disk', `${path.join(d, 'missing')}:1`, '--', 'node', '-e', mk],
  ]) {
    const r = await run(args);
    assert.equal(r.code, 2, JSON.stringify(args)); assert.ok(!fs.existsSync(marker), JSON.stringify(args));
  }
});
test('missing command (no --) is rc 2', async () => {
  const r = await run([]);
  assert.equal(r.code, 2);
});
test('--help fits in 32 lines', async () => {
  const r = await run(['--help']);
  assert.equal(r.code, 0);
  assert.ok(r.stderr.trim().split('\n').length <= 32, r.stderr);
  assert.match(r.stderr, /heavy-run -m 8G -- <command>/);
  assert.match(r.stderr, /--detach/); assert.match(r.stderr, /76/); assert.match(r.stderr, /124/);
});
async function waitFor(fn, ms = 10000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (fn()) return; await new Promise(r => setTimeout(r, 50)); }
  throw new Error('waitFor timeout');
}
test('--until becomes true then runs', async () => {
  const d = tmp(); const flag = path.join(d, 'flag'); const marker = path.join(d, 'ran');
  setTimeout(() => fs.writeFileSync(flag, 'x'), 300);
  const r = await run(['--until', `test -f ${flag}`, '--wait', '5s', '--', 'node', '-e', `require('fs').writeFileSync(${JSON.stringify(marker)},'x')`]);
  assert.equal(r.code, 0); assert.ok(fs.existsSync(marker));
});
test('--until hanging check is killed at timeout, not stuck', async () => {
  const d = tmp(); const marker = path.join(d, 'ran');
  const t0 = Date.now();
  const r = await run(['--until', 'sleep 30', '--wait', '1s', '--', 'node', '-e', `require('fs').writeFileSync(${JSON.stringify(marker)},'x')`], { env: { AUTOPILOT_WHEN_UNTIL_TIMEOUT_MS: '200' } });
  assert.equal(r.code, 75); assert.ok(Date.now() - t0 < 5000); assert.ok(!fs.existsSync(marker));
});
test('--before already past: 75, command not run', async () => {
  const d = tmp(); const marker = path.join(d, 'ran');
  const past = new Date(Date.now() - 3600000).toISOString();
  const r = await run(['--before', past, '--', 'node', '-e', `require('fs').writeFileSync(${JSON.stringify(marker)},'x')`]);
  assert.equal(r.code, 75); assert.equal(lastLine(r), `when: not-started: past --before ${past}`); assert.ok(!fs.existsSync(marker));
});
test('--floor stops running command, 76, descendants dead', async () => {
  const d = tmp(); const pidfile = path.join(d, 'pids');
  const script = path.join(d, 's.js');
  fs.writeFileSync(script, `const fs=require('fs');const {spawn}=require('child_process');const c=spawn('sleep',['30']);fs.writeFileSync(${JSON.stringify(pidfile)},JSON.stringify([process.pid,c.pid]));setTimeout(()=>{},30000);`);
  const r = await run(['--floor', `${d}:999999999`, '--grace', '1s', '--', 'node', script]);
  assert.equal(r.code, 76); assert.equal(lastLine(r), `when: stopped: ${d} below 999999999 GiB`);
  const [pp, cp] = JSON.parse(fs.readFileSync(pidfile, 'utf8'));
  assert.ok(!alive(pp)); assert.ok(!alive(cp));
});
test('--grace: TERM-cleanup file is removed on --max', async () => {
  const d = tmp(); const cleaned = path.join(d, 'cleaned');
  const script = path.join(d, 's.js');
  fs.writeFileSync(script, `const fs=require('fs');fs.writeFileSync(${JSON.stringify(cleaned)},'x');process.on('SIGTERM',()=>{fs.unlinkSync(${JSON.stringify(cleaned)});process.exit(0);});setTimeout(()=>{},30000);`);
  const r = await run(['--max', '1s', '--grace', '2s', '--', 'node', script]);
  assert.equal(r.code, 124); assert.ok(!fs.existsSync(cleaned));
});
test('--grace: TERM-ignoring command is KILLed after grace', async () => {
  const d = tmp(); const pidfile = path.join(d, 'pid');
  const script = path.join(d, 's.js');
  fs.writeFileSync(script, `require('fs').writeFileSync(${JSON.stringify(pidfile)},String(process.pid));process.on('SIGTERM',()=>{});setTimeout(()=>{},30000);`);
  const t0 = Date.now();
  const r = await run(['--max', '1s', '--grace', '1s', '--', 'node', script]);
  assert.equal(r.code, 124); assert.ok(Date.now() - t0 >= 1900); assert.ok(!alive(Number(fs.readFileSync(pidfile, 'utf8'))));
});
test('--detach via setsid survives caller exit, writes result JSON', async () => {
  const d = tmp(); const result = path.join(d, 'job.json'); const marker = path.join(d, 'ran');
  const r = await run(['--detach', result, '--wait', '10s', '--', 'node', '-e', `setTimeout(()=>require('fs').writeFileSync(${JSON.stringify(marker)},'x'),500)`], { env: { AUTOPILOT_WHEN_DETACH_MODE: 'setsid' } });
  assert.equal(r.code, 0); assert.match(r.stderr, /when: detached via setsid pid\/unit \d+ result /);
  await waitFor(() => fs.existsSync(result));
  const j = JSON.parse(fs.readFileSync(result, 'utf8'));
  assert.equal(j.state, 'exit'); assert.equal(j.code, 0); assert.ok(j.started_at); assert.ok(j.ended_at); assert.ok(fs.existsSync(marker));
  assert.ok(fs.existsSync(`${result}.log`));
});
test('--detach: command exit 75 has state exit', async () => {
  const d = tmp(); const result = path.join(d, 'job.json');
  const r = await run(['--detach', result, '--', 'node', '-e', 'process.exit(75)'], { env: { AUTOPILOT_WHEN_DETACH_MODE: 'setsid' } });
  assert.equal(r.code, 0);
  await waitFor(() => fs.existsSync(result));
  const j = JSON.parse(fs.readFileSync(result, 'utf8'));
  assert.equal(j.state, 'exit'); assert.equal(j.code, 75);
});
test('--detach: existing result file is rc 2, command not run', async () => {
  const d = tmp(); const result = path.join(d, 'job.json'); const marker = path.join(d, 'ran');
  fs.writeFileSync(result, 'keep');
  const r = await run(['--detach', result, '--', 'node', '-e', `require('fs').writeFileSync(${JSON.stringify(marker)},'x')`], { env: { AUTOPILOT_WHEN_DETACH_MODE: 'setsid' } });
  assert.equal(r.code, 2); assert.equal(fs.readFileSync(result, 'utf8'), 'keep'); assert.ok(!fs.existsSync(marker));
});
test('--result distinguishes command exit 75 from not-started', async () => {
  const d = tmp(); const result = path.join(d, 'r.json');
  const r = await run(['--result', result, '--', 'node', '-e', 'process.exit(75)']);
  assert.equal(r.code, 75);
  const j = JSON.parse(fs.readFileSync(result, 'utf8'));
  assert.equal(j.state, 'exit'); assert.equal(j.code, 75);
});
test('post-lock recheck: --until gone after lock held, command not run, lock released', async () => {
  const d = tmp(); const lock = path.join(d, 'l.lock'); const flag = path.join(d, 'flag'); const marker = path.join(d, 'ran');
  fs.writeFileSync(flag, 'x');
  const holder = spawn('flock', [lock, 'sh', '-c', `sleep 0.5; rm ${flag}; sleep 1`], { stdio: 'ignore' });
  await new Promise(r => setTimeout(r, 200));
  const r = await run(['--lock', lock, '--until', `test -f ${flag}`, '--wait', '5s', '--', 'node', '-e', `require('fs').writeFileSync(${JSON.stringify(marker)},'x')`]);
  assert.equal(r.code, 75); assert.ok(!fs.existsSync(marker));
  execFileSync('flock', ['-n', lock, 'true']);
});
test('--detach with unreadable --disk writes result file, not-started code 2', async () => {
  const d = tmp(); const result = path.join(d, 'job.json');
  const r = await run(['--detach', result, '--disk', '/不存在的路徑:1', '--', 'node', '-e', 'process.exit(0)'], { env: { AUTOPILOT_WHEN_DETACH_MODE: 'setsid' } });
  assert.equal(r.code, 0);
  await waitFor(() => fs.existsSync(result));
  const j = JSON.parse(fs.readFileSync(result, 'utf8'));
  assert.equal(j.state, 'not-started'); assert.equal(j.code, 2); assert.equal(j.started_at, null);
});
test('--max kills TERM-ignoring descendant left after leader exits', async (t) => {
  const d = tmp(); const pidfile = path.join(d, 'child.pid');
  let childPid = null;
  try {
    const cmd = `(trap '' TERM; exec sleep 30) & echo $! > ${JSON.stringify(pidfile)}; wait`;
    const r = await run(['--max', '1s', '--grace', '1s', '--', 'sh', '-c', cmd]);
    assert.equal(r.code, 124);
    await waitFor(() => fs.existsSync(pidfile));
    childPid = Number(fs.readFileSync(pidfile, 'utf8'));
    assert.ok(childPid > 0);
    assert.ok(!alive(childPid), 'TERM-ignoring descendant dead');
  } finally {
    if (childPid && alive(childPid)) { try { process.kill(childPid, 'SIGKILL'); } catch {} }
  }
});
test('recheck after lock: stderr names the --until check, not lock held', async () => {
  const d = tmp(); const counter = path.join(d, 'count');
  const check = `n=$(cat ${counter} 2>/dev/null || echo 0); n=$((n+1)); echo $n > ${counter}; [ $n -eq 1 ]`;
  const r = await run(['--until', check, '--lock', path.join(d, 'l.lock'), '--wait', '2s', '--', 'node', '-e', 'process.exit(0)']);
  assert.equal(r.code, 75);
  assert.match(r.stderr, /until check not satisfied: /);
  assert.doesNotMatch(r.stderr, /held by another process/);
  assert.doesNotMatch(r.stderr, /lock .* still held/);
});
test('docker run without --memory warns, with --memory does not', async () => {
  const d = tmp(); const bindir = path.join(d, 'bin'); fs.mkdirSync(bindir);
  fs.writeFileSync(path.join(bindir, 'docker'), '#!/bin/sh\nexit 0\n'); fs.chmodSync(path.join(bindir, 'docker'), 0o755);
  const env = { PATH: `${bindir}:${process.env.PATH}` };
  const no = await run(['--', 'docker', 'run', 'img'], { env });
  assert.equal(no.code, 0); assert.match(no.stderr, /when: warning: container memory is not limited by heavy-run; add --memory/);
  const yes = await run(['--', 'docker', 'run', '--memory', '1g', 'img'], { env });
  assert.equal(yes.code, 0); assert.doesNotMatch(yes.stderr, /container memory is not limited/);
  const heavy = await run(['--', 'heavy-run', '2G', '--', 'docker', 'run', 'img'], { env });
  assert.match(heavy.stderr, /container memory is not limited/);
});
test('--detach preserves command args --detach x and --result y verbatim', async () => {
  const d = tmp(); const result = path.join(d, 'job.json'); const script = path.join(d, 'print.js');
  fs.writeFileSync(script, 'console.log(JSON.stringify(process.argv.slice(2)));\n');
  const r = await run(['--detach', result, '--', 'node', script, '--detach', 'alpine', '--result', 'y'], { env: { AUTOPILOT_WHEN_DETACH_MODE: 'setsid' } });
  assert.equal(r.code, 0);
  await waitFor(() => fs.existsSync(result));
  const log = fs.readFileSync(`${result}.log`, 'utf8');
  const line = log.trim().split('\n').find(l => l.trim().startsWith('['));
  assert.ok(line, `no argv line in log: ${log}`);
  assert.deepEqual(JSON.parse(line), ['--detach', 'alpine', '--result', 'y']);
});
test('recheck fails past deadline: 75 within 5s, names check, command not run', async () => {
  const d = tmp(); const counter = path.join(d, 'count'); const marker = path.join(d, 'ran');
  const check = `n=$(cat ${counter} 2>/dev/null || echo 0); n=$((n+1)); echo $n > ${counter}; [ $n -eq 1 ]`;
  const t0 = Date.now();
  const r = await run(['--lock', path.join(d, 'l.lock'), '--until', check, '--wait', '1s', '--', 'node', '-e', `require('fs').writeFileSync(${JSON.stringify(marker)},'x')`]);
  assert.ok(Date.now() - t0 < 5000);
  assert.equal(r.code, 75); assert.match(r.stderr, /until check not satisfied: /); assert.ok(!fs.existsSync(marker));
});
test('SIGTERM during post-lock recheck: 143, not run, no held/EPIPE', async () => {
  const d = tmp(); const counter = path.join(d, 'count'); const marker = path.join(d, 'ran');
  const check = `n=$(cat ${counter} 2>/dev/null || echo 0); n=$((n+1)); echo $n > ${counter}; if [ $n -eq 1 ]; then exit 0; fi; sleep 3; exit 1`;
  const child = spawn(process.execPath, [BIN, 'when', '--lock', path.join(d, 'l.lock'), '--until', check, '--wait', '10s', '--', 'node', '-e', `require('fs').writeFileSync(${JSON.stringify(marker)},'x')`], { env: { ...process.env, AUTOPILOT_WHEN_POLL_MS: '50' }, stdio: ['inherit', 'pipe', 'pipe'] });
  let err = ''; child.stderr.on('data', x => { err += x; });
  let code;
  try {
    await waitFor(() => { try { return Number(fs.readFileSync(counter, 'utf8').trim()) >= 2; } catch { return false; } }, 10000);
    child.kill('SIGTERM');
    code = await new Promise((res) => child.on('close', (c) => res(c)));
  } finally {
    if (child.exitCode === null && child.signalCode === null) { try { child.kill('SIGKILL'); } catch {} await new Promise(r => child.on('close', r)).catch(() => {}); }
  }
  assert.equal(code, 143); assert.ok(!fs.existsSync(marker));
  assert.doesNotMatch(err, /held by another process/); assert.doesNotMatch(err, /EPIPE/);
});
test('SIGTERM during slow post-lock recheck: 143, one not-started line, command not run', async () => {
  const d = tmp(); const lock = path.join(d, 'l.lock'); const count = path.join(d, 'count');
  const slow = path.join(d, 'slow'); const ran = path.join(d, 'ran'); const check = path.join(d, 'check.js');
  fs.writeFileSync(check, `const fs=require('fs');const [c,m]=process.argv.slice(2);let n=0;try{n=Number(fs.readFileSync(c,'utf8'))||0}catch{};n+=1;fs.writeFileSync(c,String(n));if(n===1)process.exit(0);fs.writeFileSync(m,'x');setTimeout(()=>process.exit(1),5000);`);
  const child = spawn(process.execPath, [BIN, 'when', '--lock', lock, '--until', `node ${JSON.stringify(check)} ${JSON.stringify(count)} ${JSON.stringify(slow)}`, '--wait', '10s', '--', 'node', '-e', `require('fs').writeFileSync(${JSON.stringify(ran)},'x')`], { env: { ...process.env, AUTOPILOT_WHEN_POLL_MS: '50' }, stdio: ['inherit', 'pipe', 'pipe'] });
  let err = ''; child.stderr.on('data', x => { err += x; });
  let code;
  try {
    await waitFor(() => fs.existsSync(slow), 10000);
    child.kill('SIGTERM');
    code = await new Promise(r => child.on('close', r));
  } finally {
    if (child.exitCode === null && child.signalCode === null) { try { child.kill('SIGKILL'); } catch {} await new Promise(r => child.on('close', r)).catch(() => {}); }
    fs.rmSync(d, { recursive: true, force: true });
  }
  const line = 'when: not-started: interrupted by SIGTERM';
  assert.equal(code, 143);
  assert.equal(lastLine({ stderr: err }), line);
  assert.equal(err.split('\n').filter(l => l === line).length, 1, err);
  assert.ok(!fs.existsSync(ran), 'command not run');
});
test('SIGTERM during --until check: 143, not-started, command not run', async () => {
  const d = tmp(); const marker = path.join(d, 'ran');
  const child = spawn(process.execPath, [BIN, 'when', '--until', 'sleep 1; exit 0', '--wait', '10s', '--', 'node', '-e', `require('fs').writeFileSync(${JSON.stringify(marker)},'x')`], { env: { ...process.env, AUTOPILOT_WHEN_POLL_MS: '50' }, stdio: ['inherit', 'pipe', 'pipe'] });
  let err = ''; child.stderr.on('data', x => { err += x; });
  setTimeout(() => child.kill('SIGTERM'), 200);
  const code = await new Promise(r => child.on('close', r));
  assert.equal(code, 143); assert.match(err, /when: not-started: interrupted by SIGTERM/); assert.ok(!fs.existsSync(marker));
});
test('SIGTERM during 5s poll sleep: ends within 1.5s, 143', async () => {
  const d = tmp(); const marker = path.join(d, 'ran');
  const child = spawn(process.execPath, [BIN, 'when', '--disk', `${d}:999999999`, '--wait', '10h', '--', 'node', '-e', `require('fs').writeFileSync(${JSON.stringify(marker)},'x')`], { env: { ...process.env, AUTOPILOT_WHEN_POLL_MS: '5000' }, stdio: ['inherit', 'pipe', 'pipe'] });
  let err = ''; child.stderr.on('data', x => { err += x; });
  await waitFor(() => err.includes('when: waiting:'), 10000);
  const t0 = Date.now(); child.kill('SIGTERM');
  const code = await new Promise(r => child.on('close', r));
  assert.ok(Date.now() - t0 < 1500, `took ${Date.now() - t0}ms`);
  assert.equal(code, 143); assert.ok(!fs.existsSync(marker));
});
test('--lock command leaving background sleep returns within 3s, rc 0', async () => {
  const d = tmp(); const t0 = Date.now();
  const r = await run(['--lock', path.join(d, 'l.lock'), '--', 'sh', '-c', 'sleep 5 >/dev/null 2>&1 &']);
  assert.ok(Date.now() - t0 < 3000, `took ${Date.now() - t0}ms`);
  assert.equal(r.code, 0);
});
test('--detach with relative path (setsid) writes result and .log in cwd', async () => {
  const d = tmp(); fs.mkdirSync(path.join(d, 'rel'));
  const child = spawn(process.execPath, [BIN, 'when', '--detach', 'rel/job.json', '--', 'node', '-e', 'process.exit(0)'], { cwd: d, env: { ...process.env, AUTOPILOT_WHEN_POLL_MS: '50', AUTOPILOT_WHEN_DETACH_MODE: 'setsid' }, stdio: ['inherit', 'pipe', 'pipe'] });
  let err = ''; child.stderr.on('data', x => { err += x; });
  const code = await new Promise(r => child.on('close', r));
  assert.equal(code, 0);
  assert.match(err, new RegExp(`result ${path.resolve(d, 'rel/job.json').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  await waitFor(() => fs.existsSync(path.join(d, 'rel/job.json')));
  assert.ok(fs.existsSync(path.join(d, 'rel/job.json.log')));
  assert.equal(JSON.parse(fs.readFileSync(path.join(d, 'rel/job.json'), 'utf8')).code, 0);
});
test('--detach into nonexistent directory: rc 2, no child started', async () => {
  const d = tmp(); const marker = path.join(d, 'ran');
  const r = await run(['--detach', path.join(d, 'nope', 'job.json'), '--', 'node', '-e', `require('fs').writeFileSync(${JSON.stringify(marker)},'x')`], { env: { AUTOPILOT_WHEN_DETACH_MODE: 'setsid' } });
  assert.equal(r.code, 2); assert.match(r.stderr, /nope/); assert.ok(!fs.existsSync(marker));
});
