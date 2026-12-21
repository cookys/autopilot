'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { classifyProc, removalHold } = require('./worktree-removal-log');

function writePid(root, pid, name, uid, gid, code) {
  const dir = path.join(root, String(pid));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'status'), `Name:\t${name}\nState:\tS (sleeping)\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\nGid:\t${gid}\t${gid}\t${gid}\t${gid}\n`);
  fs.writeFileSync(path.join(dir, 'cwd.err'), `${code}\n`);
}

test('same-uid systemd with EACCES cwd is counted, not unknown', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrl-systemd-'));
  try {
    writePid(root, 7, 'systemd', process.getuid(), process.getgid(), 'EACCES');
    const { meta } = classifyProc(root);
    assert.equal(meta.unknown, false);
    assert.equal(meta.proc_unreadable_system, 1);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('same-uid agy with a different gid and EACCES cwd holds the worktree', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrl-agy-'));
  try {
    const otherGid = process.getgid() === 65534 ? 1 : 65534;
    writePid(root, 8, 'agy', process.getuid(), otherGid, 'EACCES');
    const { meta } = classifyProc(root);
    assert.equal(meta.unknown, true);
    const wt = path.join(root, 'wt');
    fs.mkdirSync(wt);
    const hold = removalHold(wt, { procRoot: root, seats: { ok: true, members: [] } });
    assert.equal(hold.hold, true);
    assert.equal(hold.why, 'proc_unavailable');
    assert.equal(fs.existsSync(wt), true);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('Name systemd-foo is not the systemd helper and stays unknown', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrl-prefix-'));
  try {
    writePid(root, 9, 'systemd-foo', process.getuid(), process.getgid(), 'EACCES');
    const { meta } = classifyProc(root);
    assert.equal(meta.unknown, true);
    assert.equal(meta.proc_unreadable_system, 0);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
