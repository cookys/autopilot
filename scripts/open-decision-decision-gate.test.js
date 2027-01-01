'use strict';
process.env.AUTOPILOT_CARD_PREGATE = 'off'; // unrelated to the pre-open gate (scripts/lib/card-overreach.js); the gate is on by default
require('./lib/test-git-env.js');
/**
 * close --item registers with the external decision gate before any card change.
 * Run: node --test scripts/open-decision-decision-gate.test.js
 */
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { mkTestTmp } = require('./lib/test-tmp');

const SCRIPT = path.join(__dirname, 'open-decision.js');

function makeTemp(prefix) {
  return mkTestTmp(prefix);
}

function writeExe(file, body) {
  fs.writeFileSync(file, body, { mode: 0o755 });
}

function setup() {
  const home = makeTemp('odg-home-');
  const repo = makeTemp('odg-repo-');
  const init = spawnSync('git', ['init', '-q'], { cwd: repo, env: childEnv(home), encoding: 'utf8' });
  assert.equal(init.status, 0, init.stderr);
  const gate = path.join(home, 'decision_gate.py');
  writeExe(gate, `#!/usr/bin/env python3
import json, os, sys
log = os.environ.get('GATE_LOG')
rec = {'argv': sys.argv[1:], 'stdin': sys.stdin.read()}
if log:
    with open(log, 'a', encoding='utf-8') as fh:
        fh.write(json.dumps(rec) + '\\n')
err = os.environ.get('GATE_STDERR') or ''
if err:
    sys.stderr.write(err)
sys.exit(int(os.environ.get('GATE_EXIT') or '0'))
`);
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  // fleet without `fleet decision`: probe says unsupported, so a withdraw closes locally (exit 0) and never claims.
  writeExe(path.join(bin, 'fleet'), '#!/bin/sh\necho unexpected-fleet >> "$HOME/fleet-calls"\nprintf \'usage:\\n  fleet send x\\n\'\nexit 1\n');
  return { home, repo, gate, bin };
}

function childEnv(home, extra) {
  const env = Object.assign({}, process.env, {
    HOME: home,
    XDG_STATE_HOME: path.join(home, 'state'),
    XDG_CONFIG_HOME: path.join(home, 'config'),
    PATH: `${path.join(home, 'bin')}:${process.env.PATH}`,
    AUTOPILOT_CARD_NOTIFY: 'off',
    AUTOPILOT_RUNS_WATCH_AUTOSTART: '0',
    AUTOPILOT_DECISION_RECALL: 'off',
    AUTOPILOT_ALLOW_SCRATCH_CARD: '1',
    PM_DECISION_GATE: '',
    PM_DECISION_OPS_LOG: '',
    GATE_LOG: path.join(home, 'gate.jsonl'),
    GATE_EXIT: '0',
    GATE_STDERR: '',
  }, extra || {});
  for (const key of Object.keys(env)) {
    if (key.toUpperCase().includes('SESSION')) delete env[key];
  }
  return env;
}

function run(args, box, extra) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: box.repo,
    env: childEnv(box.home, extra),
    encoding: 'utf8',
  });
}

function gateRows(box) {
  const file = path.join(box.home, 'gate.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function cards(box) {
  const dir = path.join(box.repo, '.git', 'autopilot', 'decisions');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((n) => n.endsWith('.json')).flatMap((n) => {
    const file = path.join(dir, n);
    return JSON.parse(fs.readFileSync(file, 'utf8')).decisions.map((e) => ({ file, e }));
  });
}

function snapshot(box) {
  return cards(box).map(({ file, e }) => ({ file, raw: fs.readFileSync(file, 'utf8'), e }));
}

function openStep(box) {
  const r = run(['open', '--cwd', box.repo, '--category', 'authority', '--kind', 'step', '--executor', 'ns/courier/member', '--question', '打開閘門並確認結果', '--operator-step', '在本機執行 echo ok 並看到 ok'], box);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const row = cards(box)[0];
  assert.ok(row, r.stdout);
  return row.e.id;
}

test('D5 refusal leaves the card unchanged', () => {
  const box = setup();
  const id = openStep(box);
  const before = snapshot(box);
  const r = run(['close', '--cwd', box.repo, '--id', id, '--withdraw', 'stop', '--by', 'tester', '--item', 'item-a'], box, {
    PM_DECISION_GATE: box.gate,
    GATE_EXIT: '3',
    GATE_STDERR: 'not this item\n',
  });
  assert.equal(r.status, 2, r.stdout);
  assert.match(r.stderr, /decision gate refused/);
  assert.match(r.stderr, /not this item/);
  assert.deepEqual(snapshot(box).map((s) => s.raw), before.map((s) => s.raw));
  const row = gateRows(box)[0];
  assert.equal(row.argv[0], 'register');
  assert.ok(row.argv.includes(`card:${id}#item-a`));
  assert.ok(row.argv.includes('execute'));
});

test('negative control: the same close without --item does not call the gate and does close', () => {
  const box = setup();
  const id = openStep(box);
  const r = run(['close', '--cwd', box.repo, '--id', id, '--withdraw', 'stop', '--by', 'tester'], box, {
    PM_DECISION_GATE: box.gate,
    GATE_EXIT: '3',
    GATE_STDERR: 'not this item\n',
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`withdrawn ${id}`));
  assert.equal(gateRows(box).length, 0);
  assert.equal(cards(box)[0].e.status, 'closed');
});

test('D5 pass closes, then a second item on the closed card only registers', () => {
  const box = setup();
  const id = openStep(box);
  const ops = path.join(box.home, 'ops.log');
  const first = run(['close', '--cwd', box.repo, '--id', id, '--withdraw', 'stop', '--by', 'tester', '--item', 'item-a', '--disposition', 'execute', '--ref', 'r1', '--evidence', 'e1'], box, {
    PM_DECISION_GATE: box.gate,
    PM_DECISION_OPS_LOG: ops,
    GATE_EXIT: '0',
  });
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, new RegExp(`withdrawn ${id}`));
  assert.equal(cards(box)[0].e.status, 'closed');
  const argv = gateRows(box)[0].argv;
  assert.deepEqual(argv.slice(0, 5), ['register', '--key', `card:${id}#item-a`, '--disposition', 'execute']);
  assert.ok(argv.includes('--ref') && argv.includes('r1'));
  assert.ok(argv.includes('--evidence') && argv.includes('e1'));
  assert.ok(argv.includes('--ops-log') && argv.includes(ops));
  const closedRaw = fs.readFileSync(cards(box)[0].file, 'utf8');
  const second = run(['close', '--cwd', box.repo, '--id', id, '--item', 'item-b', '--ref', 'r2'], box, {
    PM_DECISION_GATE: box.gate,
    GATE_EXIT: '0',
  });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(second.stdout, `registered card:${id}#item-b\n`);
  assert.equal(fs.readFileSync(cards(box)[0].file, 'utf8'), closedRaw);
  assert.ok(gateRows(box)[1].argv.includes(`card:${id}#item-b`));
});

test('negative control: a second close without --item does not print registered', () => {
  const box = setup();
  const id = openStep(box);
  assert.equal(run(['close', '--cwd', box.repo, '--id', id, '--withdraw', 'stop', '--by', 'tester'], box).status, 0);
  const again = run(['close', '--cwd', box.repo, '--id', id, '--withdraw', 'stop', '--by', 'tester'], box, {
    PM_DECISION_GATE: box.gate,
    GATE_EXIT: '3',
    GATE_STDERR: 'not this item\n',
  });
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /not open|already closed|withdrawn/);
  assert.equal(again.stdout.includes('registered '), false);
  assert.equal(gateRows(box).length, 0);
});

test('flags without --item are a usage error and do not call the gate', () => {
  const box = setup();
  const id = openStep(box);
  const before = snapshot(box);
  const r = run(['close', '--cwd', box.repo, '--id', id, '--disposition', 'execute', '--ref', 'r1', '--evidence', 'e1'], box, {
    PM_DECISION_GATE: box.gate,
    GATE_EXIT: '0',
  });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /--disposition, --ref and --evidence need --item/);
  assert.equal(gateRows(box).length, 0);
  assert.deepEqual(snapshot(box).map((s) => s.raw), before.map((s) => s.raw));
  const show = run(['show', '--cwd', box.repo, '--item', 'item-a'], box, { PM_DECISION_GATE: box.gate });
  assert.equal(show.status, 2);
  assert.match(show.stderr, /--item is only a close argument/);
});

test('negative control: the same flags with --item are accepted and register', () => {
  const box = setup();
  const id = openStep(box);
  const r = run(['close', '--cwd', box.repo, '--id', id, '--withdraw', 'stop', '--by', 'tester', '--item', 'item-a', '--disposition', 'hold'], box, {
    PM_DECISION_GATE: box.gate,
    GATE_EXIT: '0',
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`withdrawn ${id}`));
  assert.equal(r.stderr.includes('need --item'), false);
  assert.ok(gateRows(box)[0].argv.includes('hold'));
  assert.equal(cards(box)[0].e.status, 'closed');
});

test('PM_DECISION_GATE unset refuses --item and leaves the card unchanged', () => {
  const box = setup();
  const id = openStep(box);
  const before = snapshot(box);
  const r = run(['close', '--cwd', box.repo, '--id', id, '--withdraw', 'stop', '--by', 'tester', '--item', 'item-a'], box, {
    PM_DECISION_GATE: '',
  });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /PM_DECISION_GATE is unset/);
  assert.deepEqual(snapshot(box).map((s) => s.raw), before.map((s) => s.raw));
});

test('help names --item', () => {
  const box = setup();
  const r = run(['close', '--help'], box);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /--item <answer item id>/);
  assert.match(r.stdout, /--disposition/);
});
