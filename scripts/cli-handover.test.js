'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'autopilot.js');
let work, store, tmpdir, fakeFleet, seq = 0;
const envBase = () => ({ ...process.env, AUTOPILOT_FLEET_BIN: fakeFleet, FLEET_STORE: store, TMPDIR: tmpdir });

function git(cwd, ...args) {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}
function handover(cwd, args, extraEnv = {}) {
  return spawnSync(process.execPath, [CLI, 'handover', ...args], { cwd, encoding: 'utf8', env: { ...envBase(), ...extraEnv } });
}
function commitFile(cwd, name, content, msg) {
  fs.writeFileSync(path.join(cwd, name), content);
  git(cwd, 'add', name); git(cwd, 'commit', '-m', msg);
  return git(cwd, 'rev-parse', 'HEAD');
}
function makeRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-b', 'main');
  git(dir, 'config', 'user.email', 't@example.invalid'); git(dir, 'config', 'user.name', 'Test');
  return dir;
}
function makeSource() {
  const src = makeRepo(path.join(work, `source-${++seq}`));
  const base = commitFile(src, 'a.txt', 'base\n', 'base');
  git(src, 'checkout', '-b', 'feat/work');
  const head = commitFile(src, 'b.txt', 'work\n', 'work');
  return { src, base, head };
}
function makeRecipient(base, srcDir, name = `recipient-${++seq}`) {
  const rec = makeRepo(path.join(work, name));
  git(rec, 'fetch', srcDir, base);
  git(rec, 'checkout', '-q', base); git(rec, 'branch', '-f', 'main', base); git(rec, 'checkout', '-q', 'main');
  return rec;
}
function parseSend(out) {
  const id = out.match(/^handover: ([0-9a-f]{32})$/m)?.[1];
  const head = out.match(/^head: ([0-9a-f]{40})$/m)?.[1];
  const base = out.match(/^base: ([0-9a-f]{12})$/m)?.[1];
  assert.ok(id && head && base, `send output missing fields:\n${out}`);
  return { id, head, base };
}
function tmpEntries() { return fs.readdirSync(tmpdir).filter((e) => e.startsWith('autopilot-handover-')).sort(); }

before(() => {
  const scratch = path.join(ROOT, '.scratch');
  fs.mkdirSync(scratch, { recursive: true });
  work = fs.mkdtempSync(path.join(scratch, 'handover-test-'));
  store = path.join(work, 'store'); fs.mkdirSync(store);
  tmpdir = path.join(work, 'tmp'); fs.mkdirSync(tmpdir);
  fakeFleet = path.join(work, 'fake-fleet.js');
  fs.writeFileSync(fakeFleet, `#!/usr/bin/env node
'use strict';
const fs = require('fs'), crypto = require('crypto'), path = require('path');
const [cmd, ...a] = process.argv.slice(2);
const store = process.env.FLEET_STORE;
if (cmd === 'upload') {
  const file = a[0]; const data = fs.readFileSync(file);
  const id = crypto.createHash('sha256').update(data).digest('hex');
  fs.writeFileSync(path.join(store, id), data);
  if (process.env.FLEET_PARTS === '1') console.log('uploaded in --parts 2/2'); else console.log(id);
} else if (cmd === 'fetch') {
  const id = a[0]; const out = a[a.indexOf('--out') + 1];
  const name = fs.readdirSync(store).find((n) => n.startsWith(id));
  if (!name) { console.error('not found'); process.exit(1); }
  const data = fs.readFileSync(path.join(store, name));
  if (process.env.FLEET_TAMPER_FETCH === '1') data[0] ^= 1;
  fs.writeFileSync(out, data);
} else if (cmd === 'send') {
  fs.appendFileSync(path.join(store, 'sent.log'), a.join(' ') + '\\n');
  if (process.env.FLEET_SEND_FAIL === '1') { console.error('send failed'); process.exit(1); }
} else process.exit(2);
`);
  fs.chmodSync(fakeFleet, 0o755);
});
after(() => { if (work) fs.rmSync(work, { recursive: true, force: true }); });

test('1: send then take imports head, leaves HEAD/branches/worktree and source refs unchanged', () => {
  const { src, base, head } = makeSource();
  const srcRefs = git(src, 'for-each-ref');
  const send = handover(src, ['send', 'feat/work', '--base', base, '--task', '01TEST']);
  assert.equal(send.status, 0, send.stderr);
  assert.match(send.stdout, /task_id: 01TEST/);
  const { id } = parseSend(send.stdout);
  const rec = makeRecipient(base, src);
  fs.writeFileSync(path.join(rec, 'dirty.txt'), 'uncommitted\n');
  const before = { head: git(rec, 'rev-parse', 'HEAD'), refs: git(rec, 'for-each-ref') };
  const take = handover(rec, ['take', id, '--head', head, '--base', base]);
  assert.equal(take.status, 0, take.stderr);
  assert.equal(git(rec, 'rev-parse', `refs/autopilot/handover/${head.slice(0, 12)}`), head);
  assert.equal(git(rec, 'cat-file', '-t', head), 'commit');
  assert.equal(git(rec, 'rev-parse', 'HEAD'), before.head);
  assert.equal(git(rec, 'for-each-ref').split('\n').filter((l) => !l.includes('autopilot/handover')).join('\n'), before.refs);
  assert.equal(fs.readFileSync(path.join(rec, 'dirty.txt'), 'utf8'), 'uncommitted\n');
  assert.match(take.stdout, new RegExp(`git switch -c handover/${head.slice(0, 12)} ${head}`));
  assert.match(take.stdout, /還沒合併/);
  assert.equal(git(src, 'for-each-ref'), srcRefs);
});

test('2: tampered fetched byte -> take 1, no new ref', () => {
  const { src, base, head } = makeSource();
  const send = handover(src, ['send', 'feat/work', '--base', base]);
  assert.equal(send.status, 0, send.stderr);
  const { id } = parseSend(send.stdout);
  const rec = makeRecipient(base, src, 'recipient-tamper');
  const take = handover(rec, ['take', id, '--head', head, '--base', base], { FLEET_TAMPER_FETCH: '1' });
  assert.equal(take.status, 1);
  assert.doesNotMatch(git(rec, 'for-each-ref'), /autopilot\/handover/);
});

test('3: bundle head differs from --head -> 1, no new ref', () => {
  const { src, base, head } = makeSource();
  const send = handover(src, ['send', 'feat/work', '--base', base]);
  const { id } = parseSend(send.stdout);
  const rec = makeRecipient(base, src, 'recipient-wronghead');
  const take = handover(rec, ['take', id, '--head', base, '--base', base]);
  assert.equal(take.status, 1);
  assert.doesNotMatch(git(rec, 'for-each-ref'), /autopilot\/handover/);
});

test('4: recipient without base -> 1, message mentions git fetch and the missing prerequisite sha', () => {
  const { src, base, head } = makeSource();
  const send = handover(src, ['send', 'feat/work', '--base', base]);
  const { id } = parseSend(send.stdout);
  const empty = makeRepo(path.join(work, 'recipient-nobase'));
  const take = handover(empty, ['take', id, '--head', head, '--base', base]);
  assert.equal(take.status, 1);
  assert.match(take.stderr, /git fetch/);
  assert.match(take.stderr, new RegExp(`missing prerequisite: ${base}`), `stderr lacks full base sha:\n${take.stderr}`);
});

test('5: ref already points elsewhere -> 1, ref unchanged', () => {
  const { src, base, head } = makeSource();
  const send = handover(src, ['send', 'feat/work', '--base', base]);
  const { id } = parseSend(send.stdout);
  const rec = makeRecipient(base, src, 'recipient-conflict');
  const ref = `refs/autopilot/handover/${head.slice(0, 12)}`;
  git(rec, 'update-ref', ref, base);
  const take = handover(rec, ['take', id, '--head', head, '--base', base]);
  assert.equal(take.status, 1);
  assert.equal(git(rec, 'rev-parse', ref), base);
});

test('6: usage errors exit 2', () => {
  const { src, base, head } = makeSource();
  assert.equal(handover(src, ['send', 'main', '--base', base]).status, 2, 'no new commits');
  git(src, 'checkout', '--orphan', 'orphan'); git(src, 'rm', '-rf', '.'); commitFile(src, 'o.txt', 'o\n', 'orphan');
  const orphan = git(src, 'rev-parse', 'HEAD');
  assert.equal(handover(src, ['send', 'feat/work', '--base', orphan]).status, 2, 'base not ancestor');
  assert.equal(handover(src, ['take', 'not-hex', '--head', head]).status, 2, 'bad id');
  assert.equal(handover(src, ['take', '0123456789abcdef', '--head', 'abc123']).status, 2, 'short head');
});

test('7: fleet send failure -> 1, stdout still has full take command', () => {
  const { src, base, head } = makeSource();
  const r = handover(src, ['send', 'feat/work', '--base', base, '--to', 'ns/host-a/seat-b'], { FLEET_SEND_FAIL: '1' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /檔案已上傳，訊息沒送出/);
  assert.match(r.stdout, new RegExp(`autopilot handover take [0-9a-f]{32} --head ${head} --base ${base}`));
});

test('8: branch names with ; and $ are not shell-executed', () => {
  const src = makeRepo(path.join(work, 'source-weird'));
  const base = commitFile(src, 'a.txt', 'base\n', 'base');
  for (const name of ['feat/a;b', 'feat/$x']) {
    git(src, 'checkout', '-q', '-b', name);
    commitFile(src, `f-${name.replace(/[^a-z]/gi, '_')}.txt`, 'x\n', name);
    const head = git(src, 'rev-parse', 'HEAD');
    const r = handover(src, ['send', name, '--base', base]);
    assert.equal(r.status, 0, `${name}: ${r.stderr}`);
    const { id } = parseSend(r.stdout);
    const rec = makeRepo(path.join(work, `recipient-${name.replace(/[^a-z]/gi, '_')}`));
    git(rec, 'fetch', src, base); git(rec, 'checkout', '-q', base);
    const take = handover(rec, ['take', id, '--head', head, '--base', base]);
    assert.equal(take.status, 0, `${name}: ${take.stderr}`);
  }
});

test('9: send output contains no 64-hex string', () => {
  const { src, base } = makeSource();
  const r = handover(src, ['send', 'feat/work', '--base', base]);
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /[0-9a-f]{64}/);
});

test('10: temp dir removed after success and failure', () => {
  const { src, base } = makeSource();
  const before = tmpEntries();
  assert.equal(handover(src, ['send', 'feat/work', '--base', base]).status, 0);
  assert.deepEqual(tmpEntries(), before);
  assert.equal(handover(src, ['send', 'no-such-branch']).status, 2);
  assert.deepEqual(tmpEntries(), before);
});

test('11: send failure with --to prints the take line exactly once (non-json)', () => {
  const { src, base } = makeSource();
  const r = handover(src, ['send', 'feat/work', '--base', base, '--to', 'ns/host-a/seat-b'], { FLEET_SEND_FAIL: '1' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /檔案已上傳，訊息沒送出/);
  const takeLines = r.stdout.split('\n').filter((l) => l.startsWith('autopilot handover take '));
  assert.equal(takeLines.length, 1, `take line printed ${takeLines.length} times:\n${r.stdout}`);
});

test('12: values starting with "-" (branch, --base, --to) are usage errors, exit 2', () => {
  const { src, base } = makeSource();
  assert.equal(handover(src, ['send', '-x']).status, 2, 'branch -x');
  assert.equal(handover(src, ['send', 'feat/work', '--base', '-x']).status, 2, '--base -x');
  assert.equal(handover(src, ['send', 'feat/work', '--base', base, '--to', '-x']).status, 2, '--to -x');
});
