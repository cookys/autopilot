'use strict';
require('../scripts/lib/test-tmp').isolateTmp('scr-');

require('../scripts/lib/test-git-env');
/**
 * PreCompact transcript realpath check: a HOME whose ~/.claude/projects or ~/projects is a symlink
 * to another volume must still pass; any other path resolving outside HOME must still be rejected.
 * Run: node --test hooks/state-checkpoint-realpath.test.js
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const CHECKPOINT = path.join(__dirname, 'state-checkpoint.js');
const MARK = 'transcript path resolves outside HOME';

function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ckrp-'));
  const home = path.join(root, 'home'); fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  const data = path.join(root, 'data'); fs.mkdirSync(path.join(data, 'cp'), { recursive: true });
  const bin = path.join(root, 'bin'); fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'fleet'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  return { root, home, data, bin };
}

function run(sb, transcript) {
  const env = { PATH: `${sb.bin}:${process.env.PATH}`, HOME: sb.home, AUTOPILOT_HANDOFF_ROOT: path.join(sb.home, 'handoff'), FLEET_ADDRESS: 'ns/host/sbx--claude', AUTOPILOT_HANDOFF_SOURCE_TIMEOUT_MS: '1000' };
  const r = spawnSync(process.execPath, [CHECKPOINT], { env, cwd: sb.home, encoding: 'utf8', timeout: 30000,
    input: JSON.stringify({ hook_event_name: 'PreCompact', session_id: 'sbx-rp', cwd: sb.home, trigger: 'auto', transcript_path: transcript }) });
  assert.strictEqual(r.status, 0, r.stderr);
  const files = [];
  (function walk(d) { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); e.isDirectory() ? walk(p) : files.push(p); } })(sb.home);
  const all = r.stdout + r.stderr + files.filter((f) => f.includes('handoff')).map((f) => fs.readFileSync(f, 'utf8')).join('\n');
  return all;
}

const LINE = JSON.stringify({ type: 'user', message: { role: 'user', content: 'hello' } }) + '\n';

test('HOME/.claude/projects symlinked to another volume is accepted', () => {
  const sb = sandbox();
  fs.symlinkSync(path.join(sb.data, 'cp'), path.join(sb.home, '.claude', 'projects'));
  fs.writeFileSync(path.join(sb.data, 'cp', 't.jsonl'), LINE);
  assert.ok(!run(sb, path.join(sb.home, '.claude', 'projects', 't.jsonl')).includes(MARK));
});

test('HOME/projects symlinked to another volume is accepted', () => {
  const sb = sandbox();
  fs.symlinkSync(path.join(sb.data, 'cp'), path.join(sb.home, 'projects'));
  fs.writeFileSync(path.join(sb.data, 'cp', 't.jsonl'), LINE);
  assert.ok(!run(sb, path.join(sb.home, 'projects', 't.jsonl')).includes(MARK));
});

test('an unrelated symlink out of HOME is still rejected', () => {
  const sb = sandbox();
  fs.symlinkSync(path.join(sb.data, 'cp'), path.join(sb.home, 'evil'));
  fs.writeFileSync(path.join(sb.data, 'cp', 't.jsonl'), LINE);
  assert.ok(run(sb, path.join(sb.home, 'evil', 't.jsonl')).includes(MARK));
});

test('a sibling dir sharing the HOME prefix is rejected', () => {
  const sb = sandbox();
  const sib = sb.home + '-other'; fs.mkdirSync(sib);
  fs.writeFileSync(path.join(sib, 't.jsonl'), LINE);
  assert.ok(run(sb, path.join(sib, 't.jsonl')).includes(MARK));
});
