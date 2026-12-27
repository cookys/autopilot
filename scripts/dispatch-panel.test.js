#!/usr/bin/env node
// isolation-exempt: 會起派工沙箱，隔離裡開不了第二層 bwrap
// fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
'use strict';
require('../hooks/tests/isolate-self.js');

/**
 * Tests for scripts/dispatch-panel.js (P2 — parallel consultant barrier with de-identification).
 * Run: node --test scripts/dispatch-panel.test.js
 *
 * Uses stub fleet CLI (via PATH) and stub dispatch-author runners (via --author-cmd /
 * AUTOPILOT_DISPATCH_AUTHOR_BIN). Synthetic sensitive strings are constructed at runtime
 * so leak-guard never flags this test file.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

require('./lib/test-git-env');

const REPO_ROOT = path.resolve(__dirname, '..');
const PANEL_JS = path.join(__dirname, 'dispatch-panel.js');

test('findSameFamilyVote identifies the first known family pair', () => {
  const { findSameFamilyVote } = require('./lib/review-family-gate');
  const seats = [
    { name: 'unknown1', family: 'unknown' }, { name: 'unknown2', family: 'unknown' },
    { name: 'empty', family: '' }, { name: 'gpt', family: 'openai' },
    { name: 'grok', family: 'xai' }, { name: 'gpt2', family: 'openai' },
  ];
  assert.equal(findSameFamilyVote(seats.slice(0, 5), (seat) => seat.family), null);
  assert.deepEqual(findSameFamilyVote(seats, (seat) => seat.family), {
    family: 'openai', first: seats[3], second: seats[5],
  });
});

function makeSandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dp-test-'));
  const binDir = path.join(dir, 'bin');
  const logDir = path.join(dir, 'logs');
  const runsDir = path.join(dir, 'runs');
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(logDir, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });

  const fleetBin = path.join(binDir, 'fleet');
  const fleetPayload = JSON.stringify({
    members: [
      { namespace: 'ns', courier: 'courier-zulu-7', member: 'lane-omega--seat99', host: 'gpu-node-44' },
    ],
  });
  fs.writeFileSync(
    fleetBin,
    `#!/usr/bin/env node
'use strict';
if (process.argv[2] === 'directory') {
  process.stdout.write(${JSON.stringify(fleetPayload)} + '\\n');
  process.exit(0);
}
process.exit(1);
`,
    { mode: 0o755 },
  );

  const authorStub = path.join(binDir, 'stub-author.js');
  fs.writeFileSync(
    authorStub,
    `#!/usr/bin/env node
'use strict';
const fs = require('fs');
const path = require('path');

const argv = process.argv.slice(2);
const val = (flag) => {
  const idx = argv.indexOf(flag);
  return idx >= 0 ? argv[idx + 1] : '';
};
const runner = val('--runner');
const model = val('--model');
if (process.env.DP_TEST_REJECT_AGY_ENDPOINT && runner === 'agy' && val('--endpoint')) {
  process.stderr.write('unexpected agy endpoint\\n');
  process.exit(2);
}
const promptFile = val('--prompt-file');
const logDir = process.env.DP_TEST_LOG_DIR;
const seq = process.pid + '-' + Date.now() + '-' + Math.random().toString(16).slice(2, 8);
const rec = {
  runner,
  model,
  effort: val('--effort'),
  endpoint: val('--endpoint'),
  promptFile,
  cwd: process.cwd(),
  cwdMode: fs.statSync(process.cwd()).mode & 0o777,
  promptMode: fs.statSync(promptFile).mode & 0o777,
  cwdEntries: fs.readdirSync(process.cwd()),
  envKeys: Object.keys(process.env),
  startedAt: Date.now(),
};
fs.writeFileSync(path.join(logDir, 'call-' + seq + '.json'), JSON.stringify(rec));

let delayMs = 20;
try {
  const delays = JSON.parse(process.env.DP_TEST_DELAYS || '{}');
  if (typeof delays[model] === 'number') delayMs = delays[model];
  else if (typeof delays[runner] === 'number') delayMs = delays[runner];
} catch {}

let failSet = {};
try {
  failSet = JSON.parse(process.env.DP_TEST_FAILS || '{}');
} catch {}

setTimeout(() => {
  if (Object.prototype.hasOwnProperty.call(failSet, model)) {
    process.stderr.write('simulated runner failure\\n');
    process.exit(failSet[model]);
  }
  let replyByModel = {};
  try { replyByModel = JSON.parse(process.env.DP_TEST_REPLY_BY_MODEL || '{}'); } catch {}
  if (typeof replyByModel[model] === 'string') {
    process.stdout.write(replyByModel[model]);
    process.exit(0);
  }
  if (process.env.DP_TEST_ENVELOPE === '1') {
    const rawLog = path.join(logDir, 'raw-' + seq + '.txt');
    fs.writeFileSync(rawLog, 'authored-via-envelope:' + runner + ':' + model + '\\n');
    process.stdout.write(JSON.stringify({ runner, model, status: 'authored', raw_log: rawLog, error: null }) + '\\n');
    process.exit(0);
  }
  process.stdout.write('response-from:' + runner + ':' + model + '\\n');
  process.exit(0);
}, delayMs);
`,
    { mode: 0o755 },
  );

  const hostsFile = path.join(dir, 'hosts.json');
  fs.writeFileSync(
    hostsFile,
    JSON.stringify({ strong: ['testhost-panel-a'], contextual: ['testpanelctx'] }) + '\n',
    'utf8',
  );

  return {
    dir,
    binDir,
    logDir,
    runsDir,
    fleetBin,
    authorStub,
    hostsFile,
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function readCalls(logDir) {
  return fs
    .readdirSync(logDir)
    .filter((f) => f.startsWith('call-') && f.endsWith('.json'))
    .map((f) => JSON.parse(fs.readFileSync(path.join(logDir, f), 'utf8')));
}

function runPanel(sb, args, extraEnv = {}, scriptPath = PANEL_JS) {
  const env = {
    ...process.env,
    PATH: `${sb.binDir}:${process.env.PATH || '/usr/bin:/bin'}`,
    DP_TEST_LOG_DIR: sb.logDir,
    AUTOPILOT_DISPATCH_RUNS_DIR: sb.runsDir,
    AUTOPILOT_LEAK_GUARD_HOSTS: sb.hostsFile,
    CLAUDECODE: '',
    ...extraEnv,
  };
  return spawnSync(process.execPath, [scriptPath, ...args], {
    encoding: 'utf8',
    env,
    timeout: 30000,
  });
}

function writePrompt(sb, name, content) {
  const p = path.join(sb.dir, name);
  fs.writeFileSync(p, content, 'utf8');
  return p;
}

test('agy seat does not pass a synthetic endpoint', () => {
  const sb = makeSandbox();
  try {
    const promptFile = writePrompt(sb, 'clean.txt', 'Reply OK.\n');
    const outDir = path.join(sb.dir, 'out');
    const res = runPanel(sb, ['--prompt-file', promptFile, '--seat', 'agy:gemini-4-neon-high',
      '--out-dir', outDir, '--author-cmd', sb.authorStub], { DP_TEST_REJECT_AGY_ENDPOINT: '1' });
    assert.equal(res.status, 0, res.stderr);
    const panel = JSON.parse(fs.readFileSync(path.join(outDir, 'panel.json'), 'utf8'));
    assert.equal(panel.seats[0].status, 'ok');
  } finally { sb.cleanup(); }
});

test('same family vote is refused before any output or seat', () => {
  const sb = makeSandbox();
  try {
    const promptFile = writePrompt(sb, 'clean.txt', 'Compare these proposals.\n');
    const outDir = path.join(sb.dir, 'out');
    const res = runPanel(sb, ['--prompt-file', promptFile, '--seat', 'codex:gpt-6-astra',
      '--seat', 'codex:gpt-6.1-sol', '--out-dir', outDir, '--author-cmd', sb.authorStub]);
    assert.equal(res.status, 4, `expected refusal; actual status ${res.status}, stderr: ${res.stderr}`);
    assert.match(res.stderr, /same_family_vote.*codex:gpt-6-astra.*codex:gpt-6\.1-sol/);
    assert.equal(fs.existsSync(outDir), false);
    assert.equal(readCalls(sb.logDir).length, 0);
  } finally { sb.cleanup(); }
});

test('same family override warns and runs both seats', () => {
  const sb = makeSandbox();
  try {
    const promptFile = writePrompt(sb, 'clean.txt', 'Compare these proposals.\n');
    const outDir = path.join(sb.dir, 'out');
    const res = runPanel(sb, ['--prompt-file', promptFile, '--seat', 'codex:gpt-6-astra',
      '--seat', 'codex:gpt-6.1-sol', '--out-dir', outDir, '--author-cmd', sb.authorStub,
      '--allow-same-family']);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stderr, /warning: same_family_vote.*codex:gpt-6-astra.*codex:gpt-6\.1-sol/);
    assert.equal(readCalls(sb.logDir).length, 2);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(outDir, 'panel.json'))).seats.map(s => s.status), ['ok', 'ok']);
  } finally { sb.cleanup(); }
});

test('neon, codex and claude seats run as distinct families', () => {
  const sb = makeSandbox();
  try {
    const promptFile = writePrompt(sb, 'clean.txt', 'Compare these proposals.\n');
    const outDir = path.join(sb.dir, 'out');
    const res = runPanel(sb, ['--prompt-file', promptFile, '--seat', 'agy:gemini-4-neon-high',
      '--seat', 'codex:gpt-6-astra', '--seat', 'claude-native:opus',
      '--out-dir', outDir, '--author-cmd', sb.authorStub]);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(readCalls(sb.logDir).length, 3);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(outDir, 'panel.json'))).seats.map(s => s.status), ['ok', 'ok', 'ok']);
  } finally { sb.cleanup(); }
});

test('3 allowed seats run concurrently, wait for slowest, write 0700 D / 0600 prompt & panel.json', () => {
  const sb = makeSandbox();
  try {
    const promptFile = writePrompt(sb, 'clean.txt', 'Compare two caching designs: write-through vs write-behind.\n');
    const outDir = path.join(sb.dir, 'out-3');
    const t0 = Date.now();
    const res = runPanel(
      sb,
      [
        '--prompt-file', promptFile,
        '--seat', 'codex:gpt-6.1-sol:high',
        '--seat', 'agy:gemini-4-carbon-high',
        '--seat', 'grok:grok-4.7:low',
        '--out-dir', outDir,
        '--author-cmd', sb.authorStub,
      ],
      {
        DP_TEST_DELAYS: JSON.stringify({ 'gpt-6.1-sol': 50, 'gemini-4-carbon-high': 250, 'grok-4.7': 100 }),
      },
    );
    const elapsed = Date.now() - t0;
    assert.equal(res.status, 0, res.stderr);
    assert.ok(elapsed >= 220, `expected exit after slowest seat (250ms), elapsed=${elapsed}ms`);

    const panelPath = path.join(outDir, 'panel.json');
    assert.equal(fs.existsSync(panelPath), true);
    const panel = JSON.parse(fs.readFileSync(panelPath, 'utf8'));
    assert.equal(panel.schema, 'autopilot.panel/1');
    assert.equal(panel.complete, true);
    assert.equal(panel.seats.length, 3);

    for (const s of panel.seats) {
      assert.equal(s.status, 'ok');
      assert.equal(s.rc, 0);
      assert.ok(s.bytes > 0);
      assert.ok(fs.existsSync(s.out_path));
      assert.equal(path.relative(outDir, s.out_path).startsWith('..'), false);
    }

    assert.equal(fs.statSync(outDir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(outDir, 'prompt.txt')).mode & 0o777, 0o600);

    const calls = readCalls(sb.logDir);
    assert.equal(calls.length, 3);
    for (const c of calls) {
      assert.equal(c.cwdMode, 0o700);
      assert.equal(c.promptFile, path.join(c.cwd, 'brief.md'));
      assert.equal(c.promptMode, 0o600);
      assert.deepEqual(c.cwdEntries, ['brief.md']);
      assert.notEqual(c.cwd, outDir);
      assert.equal(fs.existsSync(c.cwd), false, 'temp seat cwd should be cleaned up');
    }
  } finally {
    sb.cleanup();
  }
});

test('dispatch-author JSON envelope extracts raw_log bytes and AUTOPILOT_DISPATCH_AUTHOR_BIN works', () => {
  const sb = makeSandbox();
  try {
    const promptFile = writePrompt(sb, 'clean.txt', 'Evaluate index layout tradeoffs.\n');
    const outDir = path.join(sb.dir, 'out-env');
    const res = runPanel(
      sb,
      ['--prompt-file', promptFile, '--seat', 'grok:grok-4.7', '--out-dir', outDir],
      {
        AUTOPILOT_DISPATCH_AUTHOR_BIN: sb.authorStub,
        DP_TEST_ENVELOPE: '1',
      },
    );
    assert.equal(res.status, 0, res.stderr);
    const panel = JSON.parse(fs.readFileSync(path.join(outDir, 'panel.json'), 'utf8'));
    assert.equal(panel.complete, true);
    assert.equal(panel.seats[0].status, 'ok');
    assert.equal(fs.readFileSync(panel.seats[0].out_path, 'utf8'), 'authored-via-envelope:grok:grok-4.7\n');
  } finally {
    sb.cleanup();
  }
});

test('one timeout produces complete:false and status:timeout for the slow seat', () => {
  const sb = makeSandbox();
  try {
    const promptFile = writePrompt(sb, 'clean.txt', 'Check retry backoff strategies.\n');
    const outDir = path.join(sb.dir, 'out-timeout');
    const res = runPanel(
      sb,
      [
        '--prompt-file', promptFile,
        '--seat', 'grok:grok-4.7',
        '--seat', 'codex:gpt-6.1-sol',
        '--out-dir', outDir,
        '--timeout', '1s',
        '--author-cmd', sb.authorStub,
      ],
      {
        DP_TEST_DELAYS: JSON.stringify({ 'grok-4.7': 40, 'gpt-6.1-sol': 8000 }),
      },
    );
    assert.equal(res.status, 0, res.stderr);
    const panel = JSON.parse(fs.readFileSync(path.join(outDir, 'panel.json'), 'utf8'));
    assert.equal(panel.complete, false);
    assert.equal(panel.seats[0].status, 'ok');
    assert.equal(panel.seats[1].status, 'timeout');
    assert.equal(panel.seats[1].rc, null);
    assert.equal(panel.seats[1].out_path, null);
    assert.equal(panel.seats[1].bytes, 0);
  } finally {
    sb.cleanup();
  }
});

test('de-identification blocks fake email, private IP, fleet names, and secrets with exit 4 and zero writes/spawns', () => {
  const fakeEmail = ['alice', '@', 'internal-corp', '.testing'].join('');
  const fakeLanIp = ['192', '168', '42', '17'].join('.');
  const fakeSecret = ['sk', 'ant', 'api03', 'AbCdEfGhIjKlMnOpQrStUv'].join('-');
  const cases = [
    { label: 'email', text: `Contact ${fakeEmail} for approval.\n`, needle: fakeEmail },
    { label: 'private_ip', text: `Server is at ${fakeLanIp} port 8080.\n`, needle: fakeLanIp },
    { label: 'courier', text: 'Routed through courier-zulu-7 yesterday.\n', needle: 'courier-zulu-7' },
    { label: 'secret', text: `Use token ${fakeSecret} here.\n`, needle: fakeSecret },
  ];

  for (const c of cases) {
    const sb = makeSandbox();
    try {
      const promptFile = writePrompt(sb, `${c.label}.txt`, c.text);
      const outDir = path.join(sb.dir, `out-${c.label}`);
      const res = runPanel(sb, [
        '--prompt-file', promptFile,
        '--seat', 'grok:grok-4.7',
        '--out-dir', outDir,
        '--author-cmd', sb.authorStub,
      ]);
      assert.equal(res.status, 4, `${c.label}: expected exit 4, got ${res.status} (${res.stderr})`);
      assert.equal(readCalls(sb.logDir).length, 0, `${c.label}: expected 0 invocations`);
      assert.equal(fs.existsSync(outDir), false, `${c.label}: nothing may be written under --out-dir`);
      assert.equal(res.stderr.includes(c.needle), false, `${c.label}: stderr must print rule ids only, never matched value`);
    } finally {
      sb.cleanup();
    }
  }
});

test('empty or unreadable prompt file exits 4 with zero writes and zero spawns', () => {
  const sb = makeSandbox();
  try {
    const emptyFile = writePrompt(sb, 'empty.txt', '   \n  \n');
    const missingFile = path.join(sb.dir, 'does-not-exist.txt');
    for (const [label, f] of [['empty', emptyFile], ['missing', missingFile]]) {
      const outDir = path.join(sb.dir, `out-${label}`);
      const res = runPanel(sb, [
        '--prompt-file', f,
        '--seat', 'grok:grok-4.7',
        '--out-dir', outDir,
        '--author-cmd', sb.authorStub,
      ]);
      assert.equal(res.status, 4, `${label}: expected exit 4`);
      assert.equal(readCalls(sb.logDir).length, 0);
      assert.equal(fs.existsSync(outDir), false);
    }
  } finally {
    sb.cleanup();
  }
});

test('missing scanner rule file fails closed with exit 4 and zero spawns', () => {
  const sb = makeSandbox();
  try {
    const shadowRoot = path.join(sb.dir, 'shadow-repo');
    const shadowScripts = path.join(shadowRoot, 'scripts');
    const shadowLib = path.join(shadowScripts, 'lib');
    const shadowHooksShared = path.join(shadowRoot, 'hooks', '_shared');
    fs.mkdirSync(shadowLib, { recursive: true });
    fs.mkdirSync(shadowHooksShared, { recursive: true });

    for (const f of ['dispatch-panel.js', 'ar-redact.js', 'wait-dispatch-results.js']) {
      fs.copyFileSync(path.join(REPO_ROOT, 'scripts', f), path.join(shadowScripts, f));
    }
    fs.copyFileSync(
      path.join(REPO_ROOT, 'hooks', '_shared', 'secret-patterns.js'),
      path.join(shadowHooksShared, 'secret-patterns.js'),
    );
    for (const f of fs.readdirSync(path.join(REPO_ROOT, 'scripts', 'lib'))) {
      if (f === 'ar-redact-rules.js') continue; // omit rule file intentionally
      const src = path.join(REPO_ROOT, 'scripts', 'lib', f);
      if (fs.statSync(src).isFile()) {
        fs.copyFileSync(src, path.join(shadowLib, f));
      }
    }

    const promptFile = writePrompt(sb, 'clean.txt', 'Clean prompt text.\n');
    const outDir = path.join(sb.dir, 'out-missing-rule');
    const res = runPanel(
      sb,
      [
        '--prompt-file', promptFile,
        '--seat', 'grok:grok-4.7',
        '--out-dir', outDir,
        '--author-cmd', sb.authorStub,
      ],
      {},
      path.join(shadowScripts, 'dispatch-panel.js'),
    );
    assert.equal(res.status, 4, res.stderr);
    assert.equal(readCalls(sb.logDir).length, 0);
    assert.equal(fs.existsSync(outDir), false);

    // Corrupt AUTOPILOT_LEAK_GUARD_HOSTS also fails closed with exit 4 and zero spawns.
    const badHosts = path.join(sb.dir, 'bad-hosts.json');
    fs.writeFileSync(badHosts, '{not-json\n', 'utf8');
    const outBad = path.join(sb.dir, 'out-bad-hosts');
    const resBad = runPanel(
      sb,
      [
        '--prompt-file', promptFile,
        '--seat', 'grok:grok-4.7',
        '--out-dir', outBad,
        '--author-cmd', sb.authorStub,
      ],
      { AUTOPILOT_LEAK_GUARD_HOSTS: badHosts },
    );
    assert.equal(resBad.status, 4, resBad.stderr);
    assert.equal(readCalls(sb.logDir).length, 0);
    assert.equal(fs.existsSync(outBad), false);

    // Fake host from AUTOPILOT_LEAK_GUARD_HOSTS blocks prompt with exit 4.
    const hostPrompt = writePrompt(sb, 'host-hit.txt', 'Check node testhost-panel-a status.\n');
    const outHost = path.join(sb.dir, 'out-host-hit');
    const resHost = runPanel(
      sb,
      [
        '--prompt-file', hostPrompt,
        '--seat', 'grok:grok-4.7',
        '--out-dir', outHost,
        '--author-cmd', sb.authorStub,
      ],
    );
    assert.equal(resHost.status, 4, resHost.stderr);
    assert.equal(readCalls(sb.logDir).length, 0);
    assert.equal(fs.existsSync(outHost), false);
  } finally {
    sb.cleanup();
  }
});

test('failing, unparseable, or empty fleet directory exits 4 with zero spawns and zero writes', () => {
  for (const [label, scriptBody] of [
    ['failing', '#!/bin/sh\nexit 1\n'],
    ['bad_json', '#!/bin/sh\necho "not json"\nexit 0\n'],
    ['empty', '#!/bin/sh\necho \'{"members":[]}\'\nexit 0\n'],
  ]) {
    const sb = makeSandbox();
    try {
      fs.writeFileSync(sb.fleetBin, scriptBody, { mode: 0o755 });
      const promptFile = writePrompt(sb, 'clean.txt', 'Clean architecture question.\n');
      const outDir = path.join(sb.dir, `out-fleet-${label}`);
      const res = runPanel(sb, [
        '--prompt-file', promptFile,
        '--seat', 'grok:grok-4.7',
        '--out-dir', outDir,
        '--author-cmd', sb.authorStub,
      ]);
      assert.equal(res.status, 4, `${label}: expected exit 4, got ${res.status} (${res.stderr})`);
      assert.equal(readCalls(sb.logDir).length, 0);
      assert.equal(fs.existsSync(outDir), false);
    } finally {
      sb.cleanup();
    }
  }
});

test('glm seat, other CN seats, unknown runner, and unknown model are barred and never spawned; aliases resolve', () => {
  const sb = makeSandbox();
  try {
    const promptFile = writePrompt(sb, 'clean.txt', 'Compare lock strategies.\n');
    const outDir = path.join(sb.dir, 'out-barred');
    const res = runPanel(sb, [
      '--prompt-file', promptFile,
      '--seat', 'glm:glm-5.3',
      '--seat', 'kimi:kimi-code/k3',
      '--seat', 'bogus-runner:gpt-6.1-sol',
      '--seat', 'grok:unknown-mystery-model',
      '--seat', 'codex-cli:gpt-6.1-sol',
      '--seat', 'agy:carbon',
      '--out-dir', outDir,
      '--author-cmd', sb.authorStub,
    ]);
    assert.equal(res.status, 0, res.stderr);
    const panel = JSON.parse(fs.readFileSync(path.join(outDir, 'panel.json'), 'utf8'));
    assert.equal(panel.complete, true);
    assert.equal(panel.seats.length, 6);

    assert.equal(panel.seats[0].status, 'barred');
    assert.equal(panel.seats[1].status, 'barred');
    assert.equal(panel.seats[2].status, 'barred');
    assert.equal(panel.seats[3].status, 'barred');
    assert.equal(panel.seats[4].status, 'ok');
    assert.equal(panel.seats[5].status, 'ok');

    const calls = readCalls(sb.logDir);
    assert.equal(calls.length, 2);
    const pairs = calls.map((c) => `${c.runner}:${c.model}`).sort();
    assert.deepEqual(pairs, ['agy:gemini-4-neon-high', 'codex:gpt-6.1-sol']);
  } finally {
    sb.cleanup();
  }
});

test('child env removes §2.5 base-url and model override vars set in parent', () => {
  const sb = makeSandbox();
  try {
    const promptFile = writePrompt(sb, 'clean.txt', 'Compare queue designs.\n');
    const outDir = path.join(sb.dir, 'out-scrub');
    const res = runPanel(
      sb,
      [
        '--prompt-file', promptFile,
        '--seat', 'grok:grok-4.7',
        '--out-dir', outDir,
        '--author-cmd', sb.authorStub,
      ],
      {
        ANTHROPIC_BASE_URL: 'https://parent.invalid/anthropic',
        ANTHROPIC_MODEL: 'claude-override',
        ANTHROPIC_DEFAULT_SONNET_MODEL: 'override-sonnet',
        ANTHROPIC_DEFAULT_HAIKU_MODEL: 'override-haiku',
        OPENAI_BASE_URL: 'https://parent.invalid/openai',
        OPENAI_API_BASE: 'https://parent.invalid/openai-api',
      },
    );
    assert.equal(res.status, 0, res.stderr);
    const calls = readCalls(sb.logDir);
    assert.equal(calls.length, 1);
    const keys = new Set(calls[0].envKeys);
    for (const forbidden of [
      'ANTHROPIC_BASE_URL',
      'ANTHROPIC_MODEL',
      'ANTHROPIC_DEFAULT_SONNET_MODEL',
      'ANTHROPIC_DEFAULT_HAIKU_MODEL',
      'OPENAI_BASE_URL',
      'OPENAI_API_BASE',
    ]) {
      assert.equal(keys.has(forbidden), false, `child env must not contain ${forbidden}`);
    }
  } finally {
    sb.cleanup();
  }
});

test('symlinked --out-dir is refused (with or without trailing slash)', () => {
  const sb = makeSandbox();
  try {
    const promptFile = writePrompt(sb, 'clean.txt', 'Clean prompt.\n');
    const realTarget = path.join(sb.dir, 'real-target');
    const linkDir = path.join(sb.dir, 'link-out');
    fs.mkdirSync(realTarget, { mode: 0o700 });
    fs.symlinkSync(realTarget, linkDir);

    for (const candidate of [linkDir, `${linkDir}/`]) {
      const res = runPanel(sb, [
        '--prompt-file', promptFile,
        '--seat', 'grok:grok-4.7',
        '--out-dir', candidate,
        '--author-cmd', sb.authorStub,
      ]);
      assert.notEqual(res.status, 0, 'symlinked out-dir must be refused');
      assert.equal(readCalls(sb.logDir).length, 0);
      assert.equal(fs.existsSync(path.join(realTarget, 'prompt.txt')), false);
    }
  } finally {
    sb.cleanup();
  }
});

test('path traversal ../x in a model name stays inside --out-dir and failed seat records rc', () => {
  const { safeOutPath } = require('./dispatch-panel');
  const sb = makeSandbox();
  try {
    const promptFile = writePrompt(sb, 'clean.txt', 'Clean prompt.\n');
    const outDir = path.join(sb.dir, 'nested', 'out-trav');
    const travOut = safeOutPath(outDir, 0, 'grok-4.7/../x');
    assert.equal(path.dirname(travOut), outDir);
    assert.equal(path.relative(outDir, travOut).startsWith('..'), false);
    assert.equal(path.isAbsolute(path.relative(outDir, travOut)), false);

    const res = runPanel(
      sb,
      [
        '--prompt-file', promptFile,
        '--seat', 'grok:grok-4.7/../x',
        '--seat', 'codex:gpt-6.1-sol',
        '--out-dir', outDir,
        '--author-cmd', sb.authorStub,
      ],
      {
        DP_TEST_FAILS: JSON.stringify({ 'gpt-6.1-sol': 3 }),
      },
    );
    assert.equal(res.status, 0, res.stderr);
    const panel = JSON.parse(fs.readFileSync(path.join(outDir, 'panel.json'), 'utf8'));
    assert.equal(panel.complete, true);
    assert.equal(panel.seats[0].status, 'barred');
    assert.equal(panel.seats[0].rc, null);
    assert.equal(panel.seats[0].out_path, null);
    assert.equal(panel.seats[0].bytes, 0);
    assert.equal(fs.existsSync(path.join(sb.dir, 'nested', 'x')), false);
    assert.equal(fs.existsSync(path.join(sb.dir, 'nested', 'x.out')), false);
    assert.equal(panel.seats[1].status, 'failed');
    assert.equal(panel.seats[1].error, 'simulated runner failure');
    assert.equal(panel.seats[1].rc, 3);
    assert.equal(panel.seats[1].out_path, null);
    assert.equal(panel.seats[1].bytes, 0);
  } finally {
    sb.cleanup();
  }
});

test('cross-runner model mismatch and unknown models on known runners are barred; valid runner models pass', () => {
  const sb = makeSandbox();
  try {
    const promptFile = writePrompt(sb, 'clean.txt', 'Compare model routing.\n');
    const outDir = path.join(sb.dir, 'out-runner-models');
    const res = runPanel(sb, [
      '--prompt-file', promptFile,
      '--seat', 'grok:gpt-6.1-sol',
      '--seat', 'codex:unknown-codex-model',
      '--seat', 'agy:unknown-agy-model',
      '--seat', 'claude-native:unknown-claude-model',
      '--seat', 'claude-native:opus',
      '--seat', 'agy:hydrogen',
      '--out-dir', outDir,
      '--author-cmd', sb.authorStub,
    ]);
    assert.equal(res.status, 0, res.stderr);
    const panel = JSON.parse(fs.readFileSync(path.join(outDir, 'panel.json'), 'utf8'));
    assert.equal(panel.complete, true);
    assert.equal(panel.seats.length, 6);
    assert.equal(panel.seats[0].status, 'barred');
    assert.equal(panel.seats[1].status, 'barred');
    assert.equal(panel.seats[2].status, 'barred');
    assert.equal(panel.seats[3].status, 'barred');
    assert.equal(panel.seats[4].status, 'ok');
    assert.equal(panel.seats[5].status, 'ok');

    const calls = readCalls(sb.logDir);
    assert.equal(calls.length, 2);
    const pairs = calls.map((c) => `${c.runner}:${c.model}`).sort();
    assert.deepEqual(pairs, ['agy:gemini-helium-low', 'claude-native:opus']);
  } finally {
    sb.cleanup();
  }
});

test('non-ID string arrays in fleet host metadata do not become identifiers', () => {
  const { extractDirectoryIdentifiers } = require('./dispatch-panel');
  const directory = {
    hosts: [{
      info: {
        declared: { hostname: 'box-01', runners: ['claude', 'codex'], roles: ['worker'] },
        observed: { runners: ['claude', 'codex'], roles: ['worker'], details: [{ hostname: 'box-02' }] },
      },
    }],
  };
  // 01MA9TWV05DSHPEXW4SCC672YY: host names are recorded but no longer blocking
  // (kind 'name'); only true identifiers block.
  const names = extractDirectoryIdentifiers(directory).map((e) => e.name);
  assert.deepEqual([...names].sort(), ['box-01', 'box-02']);
  for (const e of extractDirectoryIdentifiers(directory)) {
    assert.equal(e.kind, 'name', `host name must not carry a blocking kind: ${e.name}`);
  }

  for (const allowed of [
    ['box-01'],
    { hostname: ['box-01'] },
    { hosts: ['box-01'] },
  ]) {
    assert.deepEqual(extractDirectoryIdentifiers(allowed).map((e) => e.name), ['box-01']);
  }
  for (const nested of [
    { details: ['worker', { hostname: 'box-01' }] },
    [['worker'], { hostname: 'box-01' }],
    { hostname: [['worker'], { hostname: 'box-01' }] },
    { hosts: [['worker'], { hostname: 'box-01' }] },
  ]) {
    assert.deepEqual(extractDirectoryIdentifiers(nested).map((e) => e.name), ['box-01']);
  }

  const sb = makeSandbox();
  try {
    fs.writeFileSync(sb.fleetBin, `#!/usr/bin/env node
if (process.argv[2] === 'directory') {
  process.stdout.write(${JSON.stringify(JSON.stringify(directory))} + '\\n');
  process.exit(0);
}
process.exit(1);
`, { mode: 0o755 });
    const cleanPrompt = writePrompt(sb, 'clean.txt', 'Compare claude and codex runners for the worker role.\n');
    const clean = runPanel(sb, [
      '--prompt-file', cleanPrompt,
      '--seat', 'grok:grok-4.7',
      '--out-dir', path.join(sb.dir, 'out-clean'),
      '--author-cmd', sb.authorStub,
    ]);
    assert.equal(clean.status, 0, clean.stderr);
    assert.equal(readCalls(sb.logDir).length, 1);

    // 01MA9TWV05DSHPEXW4SCC672YY: a bare hostname in the prompt no longer
    // blocks (hostnames keep their own leak-guard rules; this directory has
    // none registered for box-01, so the prompt passes).
    const hostnamePrompt = writePrompt(sb, 'hostname.txt', 'Check box-01 status.\n');
    const outHostname = path.join(sb.dir, 'out-hostname');
    const hostname = runPanel(sb, [
      '--prompt-file', hostnamePrompt,
      '--seat', 'grok:grok-4.7',
      '--out-dir', outHostname,
      '--author-cmd', sb.authorStub,
    ]);
    assert.equal(hostname.status, 0, hostname.stderr);
    assert.equal(readCalls(sb.logDir).length, 2);
  } finally {
    sb.cleanup();
  }
});

test('real fleet directory --json shape extracts identifiers recursively, splits @, excludes structural keys, handles empty & --json fallback', () => {
  const { extractDirectoryIdentifiers } = require('./dispatch-panel');

  const realDirectory = {
    members: [
      {
        member: 'member-delta@courier-bravo',
        courier: 'courier-bravo',
        namespace: 'ns-ops',
        state: 'online',
        channels: ['ops-chat'],
        message_kinds: ['chat', 'dispatch'],
      },
    ],
    hosts: [
      {
        namespace: 'ns-ops',
        courier: 'courier-bravo',
        info: {
          declared: { hostname: 'declared-box-01', host: 'declared-host-01' },
          observed: { name: 'observed-node-01' },
          labels: { tier: 'compute' },
        },
        courier_online: true,
        liveness: 'alive',
        tasks: false,
      },
    ],
  };

  // 01MA9TWV05DSHPEXW4SCC672YY: every directory name is still recorded, but only
  // true identifiers carry a blocking kind ('address' | 'courier' | 'net');
  // single-segment member/namespace/host names are recorded as 'name'.
  const ids = extractDirectoryIdentifiers(realDirectory);
  const kindOf = (name) => (ids.find((e) => e.name === name) || {}).kind;
  for (const expected of ['member-delta@courier-bravo', 'member-delta', 'courier-bravo', 'ns-ops',
    'declared-box-01', 'declared-host-01', 'observed-node-01']) {
    assert.ok(kindOf(expected), `missing identifier: ${expected}`);
  }
  assert.equal(kindOf('courier-bravo'), 'courier');
  for (const bare of ['member-delta@courier-bravo', 'member-delta', 'ns-ops', 'declared-box-01',
    'declared-host-01', 'observed-node-01']) {
    assert.equal(kindOf(bare), 'name', `non-identifier must not block: ${bare}`);
  }
  for (const forbidden of [
    'members', 'hosts', 'couriers', 'entries', 'directory', 'peers', 'nodes',
    'schema', 'info', 'declared', 'observed', 'labels', 'channels', 'message_kinds', 'state',
    'online', 'alive', 'ops-chat', 'chat', 'dispatch', 'compute',
  ]) {
    assert.equal(ids.some((e) => e.name === forbidden), false, `structural/non-id key leaked as identifier: ${forbidden}`);
  }
  assert.deepEqual(extractDirectoryIdentifiers({ members: [], hosts: [] }), []);

  // End-to-end: clean prompt with structural words passes; identifier prompt and empty dir exit 4
  const sb = makeSandbox();
  try {
    fs.writeFileSync(
      sb.fleetBin,
      `#!/usr/bin/env node
'use strict';
if (process.argv[2] === 'directory' && process.argv.includes('--json')) {
  process.stderr.write("unknown option '--json'\\n");
  process.exit(1);
}
if (process.argv[2] === 'directory') {
  const mode = process.env.DP_TEST_DIR_MODE || 'real';
  if (mode === 'empty') {
    process.stdout.write(JSON.stringify({ members: [], hosts: [] }) + '\\n');
  } else {
    process.stdout.write(${JSON.stringify(JSON.stringify(realDirectory))} + '\\n');
  }
  process.exit(0);
}
process.exit(1);
`,
      { mode: 0o755 },
    );

    const structuralPrompt = writePrompt(
      sb,
      'structural.txt',
      'Compare members, hosts, info, declared, observed, labels, channels, message_kinds, state, schema.\n',
    );
    const outClean = path.join(sb.dir, 'out-real-dir');
    const rClean = runPanel(sb, [
      '--prompt-file', structuralPrompt,
      '--seat', 'grok:grok-4.7',
      '--out-dir', outClean,
      '--author-cmd', sb.authorStub,
    ]);
    assert.equal(rClean.status, 0, rClean.stderr);
    assert.equal(JSON.parse(fs.readFileSync(path.join(outClean, 'panel.json'), 'utf8')).seats[0].status, 'ok');

    // A bare host name no longer blocks (01MA9TWV05DSHPEXW4SCC672YY); the leak
    // case is the courier name, which still blocks.
    const leakedPrompt = writePrompt(sb, 'leaked.txt', 'Check courier-bravo status.\n');
    const outLeak = path.join(sb.dir, 'out-leak-dir');
    const rLeak = runPanel(sb, [
      '--prompt-file', leakedPrompt,
      '--seat', 'grok:grok-4.7',
      '--out-dir', outLeak,
      '--author-cmd', sb.authorStub,
    ]);
    assert.equal(rLeak.status, 4, rLeak.stderr);
    assert.match(rLeak.stderr, /fleet_directory_identifier/);
    assert.equal(fs.existsSync(path.join(outLeak, 'prompt.txt')), false);
    assert.equal(readCalls(sb.logDir).length, 1, 'only the clean prompt may spawn a seat');

    const outEmpty = path.join(sb.dir, 'out-empty-dir');
    const rEmpty = runPanel(
      sb,
      [
        '--prompt-file', structuralPrompt,
        '--seat', 'grok:grok-4.7',
        '--out-dir', outEmpty,
        '--author-cmd', sb.authorStub,
      ],
      { DP_TEST_DIR_MODE: 'empty' },
    );
    assert.equal(rEmpty.status, 4);
    assert.equal(fs.existsSync(path.join(outEmpty, 'prompt.txt')), false);
    assert.equal(readCalls(sb.logDir).length, 1, 'empty directory must not spawn a seat');
  } finally {
    sb.cleanup();
  }
});

test('extractSeatOutput marks status "authored" failed when raw_log is missing, empty, unreadable, or non-regular file', () => {
  const { extractSeatOutput } = require('./dispatch-panel');
  const sb = makeSandbox();
  try {
    const emptyFile = path.join(sb.dir, 'empty.txt');
    fs.writeFileSync(emptyFile, '');
    const subDir = path.join(sb.dir, 'subdir');
    fs.mkdirSync(subDir);
    const validFile = path.join(sb.dir, 'valid.txt');
    fs.writeFileSync(validFile, 'valid output\n');

    for (const payload of [
      JSON.stringify({ status: 'authored' }),
      JSON.stringify({ status: 'authored', raw_log: '' }),
      JSON.stringify({ status: 'authored', raw_log: null }),
      JSON.stringify({ status: 'authored', raw_log: path.join(sb.dir, 'does-not-exist.txt') }),
      JSON.stringify({ status: 'authored', raw_log: subDir }),
      JSON.stringify({ status: 'authored', raw_log: emptyFile }),
    ]) {
      const res = extractSeatOutput(Buffer.from(payload, 'utf8'));
      assert.equal(res.envelopeOk, false, `expected envelopeOk=false for ${payload}`);
      assert.equal(res.bytesBuf.length, 0);
    }

    const good = extractSeatOutput(Buffer.from(JSON.stringify({ status: 'authored', raw_log: validFile }), 'utf8'));
    assert.equal(good.envelopeOk, true);
    assert.equal(good.bytesBuf.toString('utf8'), 'valid output\n');

    // End-to-end panel: stub author prints authored envelope with missing raw_log
    const badAuthor = path.join(sb.binDir, 'bad-raw-log-author.js');
    fs.writeFileSync(
      badAuthor,
      `#!/usr/bin/env node
process.stdout.write(JSON.stringify({ status: 'authored', raw_log: '' }) + '\\n');
process.exit(0);
`,
      { mode: 0o755 },
    );
    const promptFile = writePrompt(sb, 'clean-env.txt', 'Check envelope error handling.\n');
    const outDir = path.join(sb.dir, 'out-bad-env');
    const rPanel = runPanel(sb, [
      '--prompt-file', promptFile,
      '--seat', 'grok:grok-4.7',
      '--out-dir', outDir,
      '--author-cmd', badAuthor,
    ]);
    assert.equal(rPanel.status, 0, rPanel.stderr);
    const panel = JSON.parse(fs.readFileSync(path.join(outDir, 'panel.json'), 'utf8'));
    assert.equal(panel.seats[0].status, 'failed');
    assert.equal(panel.seats[0].bytes, 0);
    assert.equal(panel.seats[0].out_path, null);
  } finally {
    sb.cleanup();
  }
});

test('codex:astra resolves to gpt-6.3-astra and explicit codex:gpt-6-astra remains allowed', () => {
  const { resolveSeat } = require('./dispatch-panel');
  const sb = makeSandbox();
  try {
    const promptFile = writePrompt(sb, 'clean.txt', 'Compare panel seat alias routing.\n');

    const aliasSeat = resolveSeat(
      { raw: 'codex:astra', runner: 'codex', model: 'astra', effort: '' },
      promptFile,
    );
    assert.equal(aliasSeat.allowed, true);
    assert.equal(aliasSeat.runner, 'codex');
    assert.equal(aliasSeat.model, 'gpt-6.3-astra');

    const explicitRollbackSeat = resolveSeat(
      { raw: 'codex:gpt-6-astra', runner: 'codex', model: 'gpt-6-astra', effort: '' },
      promptFile,
    );
    assert.equal(explicitRollbackSeat.allowed, true);
    assert.equal(explicitRollbackSeat.runner, 'codex');
    assert.equal(explicitRollbackSeat.model, 'gpt-6-astra');

    const outDir = path.join(sb.dir, 'out-astra-alias');
    const res = runPanel(sb, [
      '--prompt-file', promptFile,
      '--seat', 'codex:astra',
      '--seat', 'codex:gpt-6-astra',
      '--allow-same-family',
      '--out-dir', outDir,
      '--author-cmd', sb.authorStub,
    ]);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stderr, /warning: same_family_vote.*codex:astra.*codex:gpt-6-astra/);
    const panel = JSON.parse(fs.readFileSync(path.join(outDir, 'panel.json'), 'utf8'));
    assert.equal(panel.complete, true);
    assert.equal(panel.seats.length, 2);
    assert.equal(panel.seats[0].seat, 'codex:astra');
    assert.equal(panel.seats[0].status, 'ok');
    assert.equal(Object.hasOwn(panel.seats[0], 'error'), false);
    assert.equal(fs.readFileSync(panel.seats[0].out_path, 'utf8'), 'response-from:codex:gpt-6.3-astra\n');
    assert.equal(panel.seats[1].seat, 'codex:gpt-6-astra');
    assert.equal(panel.seats[1].status, 'ok');
    assert.equal(fs.readFileSync(panel.seats[1].out_path, 'utf8'), 'response-from:codex:gpt-6-astra\n');

    const calls = readCalls(sb.logDir);
    assert.equal(calls.length, 2);
    const pairs = calls.map((c) => `${c.runner}:${c.model}`).sort();
    assert.deepEqual(pairs, ['codex:gpt-6-astra', 'codex:gpt-6.3-astra']);
  } finally {
    sb.cleanup();
  }
});

test('failed seat records last error-marker stderr line in panel.json', () => {
  const sb = makeSandbox();
  try {
    const badAuthor = path.join(sb.binDir, 'rc2-error-author.js');
    fs.writeFileSync(
      badAuthor,
      `#!/usr/bin/env node
process.stderr.write('some diagnostic preamble\\n');
process.stderr.write('error: missing Fleet-Task\\n');
process.exit(2);
`,
      { mode: 0o755 },
    );
    const promptFile = writePrompt(sb, 'clean-rc2.txt', 'Check rc=2 error line capture.\n');
    const outDir = path.join(sb.dir, 'out-rc2-err');
    const res = runPanel(sb, [
      '--prompt-file', promptFile,
      '--seat', 'grok:grok-4.7',
      '--out-dir', outDir,
      '--author-cmd', badAuthor,
    ]);
    assert.equal(res.status, 0, res.stderr);
    const panel = JSON.parse(fs.readFileSync(path.join(outDir, 'panel.json'), 'utf8'));
    assert.equal(panel.seats[0].status, 'failed');
    assert.equal(panel.seats[0].rc, 2);
    assert.match(panel.seats[0].error || '', /error: missing Fleet-Task/);
    assert.ok(panel.seats[0].stderr_path, JSON.stringify(panel.seats[0]));
    assert.equal(fs.statSync(panel.seats[0].stderr_path).mode & 0o777, 0o600);
    assert.equal(fs.readFileSync(panel.seats[0].stderr_path, 'utf8'), 'some diagnostic preamble\nerror: missing Fleet-Task\n');
  } finally {
    sb.cleanup();
  }
});

// Real dispatch-author.sh, stub claude/agy/grok CLIs, sandbox HOME: one command, three saved outputs.
// Same probe as the sibling dispatch tests (dispatch-hetero-outbound-scan.test.js): the deny
// sandbox wraps non-Claude workers in bwrap; a host that cannot create namespaces fails closed
// with nonclaude_home_deny_bwrap_unavailable, and these tests assert panel seat behaviour, not
// the wrapper, so the knob is disabled only when bwrap cannot run.
const BWRAP_WORKS = (() => {
  const r = spawnSync('bwrap', ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', 'true'], { stdio: 'ignore', timeout: 5000 });
  return !r.error && r.status === 0;
})();
function runRealRail(sb, { noFrame = [], args = [], hang = null, timeout = '90s', extraSeats = [], env: envExtra = {} } = {}) {
  const home = path.join(sb.dir, 'home');
  fs.mkdirSync(path.join(home, '.gemini', 'antigravity-cli'), { recursive: true });
  // The seeder has no default tier: $HOME/.claude/.credentials.json is never consulted and a seat
  // with no pool config dir fails closed (scripts/lib/seed-claude-config.js header, fleet
  // 01MA8P5YX9SNJ1BM7VSCN50GKZ; refusal at scripts/dispatch-author.sh:2636). The claude-native
  // seat's credentials now come from the CLAUDE_CONFIG_DIR env tier — fixture shape copied from
  // hooks/tests/dispatch-hetero-claude-native.test.sh (stub token, +3d expiry passes the
  // hard-deadline login-copy gate; expiresAt is ms).
  const cfgDir = path.join(sb.dir, 'claude-cfg');
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(path.join(cfgDir, '.credentials.json'),
    `{"claudeAiOauth":{"accessToken":"stub","expiresAt":${Date.now() + 3 * 86400000}}}\n`, { mode: 0o600 });
  const stub = `#!/usr/bin/env node
'use strict';
const fs = require('fs');
const path = require('path');
const kind = path.basename(process.argv[1]);
const a = process.argv.slice(2);
if (a[0] === 'models') { process.stdout.write('gemini-4-neon-high\\n'); process.exit(0); }
if (a.includes('--help') || a.includes('--version')) process.exit(0);
if (kind === 'codex' && !a.includes('exec')) process.exit(0);
const i = a.indexOf('--prompt-file');
let p = fs.readFileSync(i >= 0 ? a[i + 1] : 0, 'utf8');
if (kind === 'agy') p = JSON.parse(p).message.content;
const answer = 'answer-from-' + kind + ' ' + a[a.indexOf('--model') + 1];
if (kind === ${JSON.stringify(hang)} && (kind === 'codex' || i >= 0)) {
  fs.writeSync(kind === 'codex' ? 2 : 1, 'partial-from-' + kind + '\\n');
  setTimeout(() => {}, 20000);
  return;
}
let out = answer + '\\n';
if (!${JSON.stringify(noFrame)}.includes(kind)) {
  out = p.match(/<<<AUTOPILOT-AUTHOR-[^>]*>>>/)[0] + '\\n' + out + p.match(/<<<AUTOPILOT-END-[^>]*>>>/)[0] + '\\n';
}
process.stdout.write(kind === 'agy'
  ? JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: out } }) + '\\n' : out);
`;
  for (const name of ['claude', 'agy', 'grok', 'codex']) fs.writeFileSync(path.join(sb.binDir, name), stub, { mode: 0o755 });
  const outDir = path.join(sb.dir, 'out');
  const promptFile = writePrompt(sb, 'clean.txt', 'Reply OK.\n');
  const env = {
    PATH: `${sb.binDir}:${process.env.PATH}`,
    HOME: home,
    CLAUDE_CONFIG_DIR: cfgDir,
    AUTOPILOT_DISPATCH_RUNS_DIR: sb.runsDir,
    AUTOPILOT_LEAK_GUARD_HOSTS: sb.hostsFile,
    AUTOPILOT_SETTLE_MS: '200',
    ...envExtra,
  };
  if (!BWRAP_WORKS) env.AUTOPILOT_NONCLAUDE_HOME_DENY = '0';
  const seatArgs = ['--seat', 'claude-native:fable', '--seat', 'agy:carbon', '--seat', 'grok:grok-4.7'];
  for (const seat of extraSeats) seatArgs.push('--seat', seat);
  const res = spawnSync(process.execPath, [PANEL_JS, '--prompt-file', promptFile,
    ...seatArgs,
    '--out-dir', outDir, '--timeout', timeout, ...args], { encoding: 'utf8', env, timeout: 120000 });
  assert.equal(res.status, 0, res.stderr);
  return JSON.parse(fs.readFileSync(path.join(outDir, 'panel.json'), 'utf8'));
}

const FLEET_TASK_ARGS = ['--fleet-task', '01ARZ3NDEKTSV4RRFFQ69G5FAV'];

// The agy seat hard-requires working bwrap: the agy rail wraps the engine in an
// unconditional bwrap containment (scripts/dispatch-author.sh, the RUN_SH `bwrap --ro-bind / / …
// --unshare-pid` line) with no override knob, unlike the non-Claude deny sandbox (knob
// AUTOPILOT_NONCLAUDE_HOME_DENY=0, used below via BWRAP_WORKS). On a host that cannot create
// namespaces the agy seat always exits runner_failed, so this test SKIPs there — a SKIP is not a
// pass; the other real-rail tests below still run (their agy seat is not asserted).
test('real rail: fable/agy/grok run in one command and save three outputs', {
  skip: BWRAP_WORKS ? false : 'host cannot create namespaces: the agy rail requires bwrap containment (dispatch-author.sh agy wrapper); SKIP is not a pass',
}, () => {
  const sb = makeSandbox();
  try {
    const panel = runRealRail(sb, { args: FLEET_TASK_ARGS });
    assert.deepEqual(panel.seats.map((s) => s.status), ['ok', 'ok', 'ok'], JSON.stringify(panel));
    assert.deepEqual(panel.seats.map((s) => fs.readFileSync(s.out_path, 'utf8').trim()), [
      'answer-from-claude fable', 'answer-from-agy gemini-4-neon-high', 'answer-from-grok grok-4.7',
    ]);
  } finally { sb.cleanup(); }
});

test('real rail: a seat that fails the output frame still keeps its raw output', () => {
  const sb = makeSandbox();
  try {
    const panel = runRealRail(sb, { noFrame: ['grok'], args: FLEET_TASK_ARGS });
    const grok = panel.seats[2];
    assert.equal(grok.status, 'failed');
    assert.equal(grok.out_path, null);
    assert.ok(grok.raw_path, JSON.stringify(grok));
    assert.match(fs.readFileSync(grok.raw_path, 'utf8'), /answer-from-grok/);
  } finally { sb.cleanup(); }
});

test('real rail: a timed-out seat keeps partial raw engine output', () => {
  const sb = makeSandbox();
  try {
    const panel = runRealRail(sb, { hang: 'grok', timeout: '8s', args: FLEET_TASK_ARGS });
    const grok = panel.seats[2];
    assert.equal(grok.status, 'timeout');
    assert.ok(grok.raw_path, JSON.stringify(grok));
    assert.match(fs.readFileSync(grok.raw_path, 'utf8'), /partial-from-grok/);
    assert.equal(fs.statSync(grok.raw_path).mode & 0o777, 0o600);
  } finally { sb.cleanup(); }
});

test('real rail: DISPATCH_QUIET=1 still saves partial raw output on timeout', () => {
  const sb = makeSandbox();
  try {
    const panel = runRealRail(sb, {
      hang: 'grok', timeout: '8s', args: FLEET_TASK_ARGS, env: { DISPATCH_QUIET: '1' },
    });
    const grok = panel.seats[2];
    assert.equal(grok.status, 'timeout');
    assert.ok(grok.raw_path, JSON.stringify(grok));
    assert.match(fs.readFileSync(grok.raw_path, 'utf8'), /partial-from-grok/);
  } finally { sb.cleanup(); }
});

test('real rail: a timed-out codex seat keeps partial stderr raw output', () => {
  const sb = makeSandbox();
  try {
    const panel = runRealRail(sb, {
      hang: 'codex', timeout: '8s', args: FLEET_TASK_ARGS, extraSeats: ['codex:gpt-5.5'],
    });
    const codex = panel.seats[3];
    assert.equal(codex.status, 'timeout');
    assert.ok(codex.raw_path, JSON.stringify(codex));
    assert.match(fs.readFileSync(codex.raw_path, 'utf8'), /partial-from-codex/);
    assert.equal(fs.statSync(codex.raw_path).mode & 0o777, 0o600);
  } finally { sb.cleanup(); }
});

// Identifier categories (outbound list): one blocked case each for the kinds
// that still block (courier, net), plus a large generic-word prompt that passes.
// Email is built at runtime: a literal address trips leak-guard, and the `<email>`
// placeholder does not match DIRECTORY_NET_RE (owner_contact is not an id key).
const categoryEmail = ['pat.quill', '@', 'example', '.invalid'].join('');
const CATEGORY_DIRECTORY = {
  members: [
    { member: 'lane-sigma--seat', courier: 'rig-tango-3', namespace: 'opsname-zed', channels: ['fleet'], message_kinds: ['chat'] },
    ...['fleet', 'live', 'api', 'claude', 'codex', 'grok', 'scoreboard'].map((member) => ({ member, courier: 'rig-tango-3', namespace: 'opsname-zed' })),
  ],
  hosts: [
    {
      namespace: 'opsname-zed',
      courier: 'meadow',
      info: {
        lane_goals: [{ member: 'api', name: 'live' }],
        harness_quotas: [{ name: 'claude' }, { name: 'codex' }],
        seat_quotas: [{ member: 'grok', account: 'acct-qq77', gateway: 'http://203.0.113.77:8080', owner_contact: categoryEmail }],
        labels: { note: 'bridge 198.51.100.23' },
      },
    },
  ],
};

function runCategory(sb, label, text) {
  fs.writeFileSync(
    sb.fleetBin,
    `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(JSON.stringify(CATEGORY_DIRECTORY))} + '\\n');\n`,
    { mode: 0o755 },
  );
  const outDir = path.join(sb.dir, `out-${label}`);
  const res = runPanel(sb, [
    '--prompt-file', writePrompt(sb, `${label}.txt`, text),
    '--seat', 'grok:grok-4.7',
    '--out-dir', outDir,
    '--author-cmd', sb.authorStub,
  ]);
  return { res, outDir };
}

// 01MA9TWV05DSHPEXW4SCC672YY: only true identifiers block — courier names and
// net identifiers. Members, namespaces, hosts, and accounts are recorded with
// kind 'name' and no longer block on their own.
test('identifier list blocks courier and net identifiers; member, namespace, host, account names pass', () => {
  const { extractDirectoryIdentifiers } = require('./dispatch-panel');
  const kindOf = (name) => (extractDirectoryIdentifiers(CATEGORY_DIRECTORY).find((e) => e.name === name) || {}).kind;
  assert.equal(kindOf('rig-tango-3'), 'courier');
  assert.equal(kindOf('meadow'), 'courier');
  assert.equal(kindOf('203.0.113.77'), 'net');
  assert.equal(kindOf('198.51.100.23'), 'net');
  assert.equal(kindOf(categoryEmail), 'net');
  for (const bare of ['lane-sigma--seat', 'opsname-zed', 'acct-qq77']) {
    assert.equal(kindOf(bare), 'name', `must not carry a blocking kind: ${bare}`);
  }

  const blocked = {
    courier: 'rig-tango-3',
    'courier-generic-word': 'meadow',
    ipv4: '203.0.113.77',
    'ipv4-skipped-subtree': '198.51.100.23',
    email: categoryEmail,
  };
  for (const [label, needle] of Object.entries(blocked)) {
    const sb = makeSandbox();
    try {
      const { res, outDir } = runCategory(sb, label, `Please check ${needle} today.\n`);
      assert.equal(res.status, 4, `${label}: ${res.stderr}`);
      assert.match(res.stderr, /fleet_directory_identifier/, label);
      assert.equal(fs.existsSync(outDir), false, label);
      assert.equal(readCalls(sb.logDir).length, 0, label);
    } finally {
      sb.cleanup();
    }
  }

  const passed = {
    member: 'lane-sigma--seat',
    namespace: 'opsname-zed',
    account: 'acct-qq77',
  };
  for (const [label, needle] of Object.entries(passed)) {
    const sb = makeSandbox();
    try {
      const { res, outDir } = runCategory(sb, label, `Please check ${needle} today.\n`);
      assert.equal(res.status, 0, `${label}: ${res.stderr}`);
      assert.equal(fs.existsSync(outDir), true, label);
      assert.equal(readCalls(sb.logDir).length, 1, label);
    } finally {
      sb.cleanup();
    }
  }
});

test('large prompt of only generic words passes', () => {
  const line = 'The fleet live api for claude codex grok scoreboard chat on a phone keeps the plan moving.\n';
  const text = line.repeat(Math.ceil((43 * 1024) / line.length));
  const sb = makeSandbox();
  try {
    const { res } = runCategory(sb, 'generic', text);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(readCalls(sb.logDir).length, 1);
  } finally {
    sb.cleanup();
  }
});

// 01MA9TWV05DSHPEXW4SCC672YY (2026-12-20 incident): a --trio design consultation
// whose text mentioned ordinary words also used as directory member names
// (pm, lab, ts, rollout-train) was refused with fleet_directory_identifier.
// Negative control: reverting isFleetDirectoryIdentifier to whole-word matching
// of every identifier makes case (1) below red.
const INCIDENT_DIRECTORY = {
  members: [
    { member: 'member-z', courier: 'courier-y', namespace: 'ns-x', state: 'live' },
    ...['pm', 'lab', 'ts', 'rollout-train'].map((member) => ({ member, courier: 'courier-y', namespace: 'ns-x' })),
  ],
  hosts: [{ namespace: 'ns-x', courier: 'courier-y', info: { declared: { hostname: 'box-x1' } } }],
};

function runIncident(sb, label, text) {
  fs.writeFileSync(
    sb.fleetBin,
    `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(JSON.stringify(INCIDENT_DIRECTORY))} + '\\n');\n`,
    { mode: 0o755 },
  );
  const outDir = path.join(sb.dir, `out-${label}`);
  const res = runPanel(sb, [
    '--prompt-file', writePrompt(sb, `${label}.txt`, text),
    '--seat', 'grok:grok-4.7',
    '--out-dir', outDir,
    '--author-cmd', sb.authorStub,
  ]);
  return { res, outDir };
}

test('incident 01MA9TWV05DSHPEXW4SCC672YY: ordinary role words pass; full three-segment addresses still block', () => {
  const { extractDirectoryIdentifiers } = require('./dispatch-panel');
  const ids = extractDirectoryIdentifiers(INCIDENT_DIRECTORY);
  const kindOf = (name) => (ids.find((e) => e.name === name) || {}).kind;
  // The role words are recorded as non-blocking names, never as identifiers.
  for (const word of ['pm', 'lab', 'ts', 'rollout-train']) {
    assert.equal(kindOf(word), 'name', `role word must not carry a blocking kind: ${word}`);
  }

  // (1) ordinary words in a design consultation are not blocked.
  const sb1 = makeSandbox();
  try {
    const { res, outDir } = runIncident(sb1, 'ordinary-words',
      'The pm asked the lab team to review the ts rollout-train design. Discuss it with the member named lab.\n');
    assert.equal(res.status, 0, res.stderr);
    assert.equal(fs.existsSync(outDir), true);
    assert.equal(readCalls(sb1.logDir).length, 1);
  } finally {
    sb1.cleanup();
  }

  // (2) a full namespace/courier/member address still blocks (negative control).
  const sb2 = makeSandbox();
  try {
    const { res, outDir } = runIncident(sb2, 'full-address',
      'Send the summary to ns-x/courier-y/member-z when done.\n');
    assert.equal(res.status, 4, res.stderr);
    assert.match(res.stderr, /fleet_directory_identifier/);
    assert.equal(fs.existsSync(outDir), false);
    assert.equal(readCalls(sb2.logDir).length, 0);
  } finally {
    sb2.cleanup();
  }
});

test('identifier list keeps name-field identifiers and compound address prefixes', () => {
  const { extractDirectoryIdentifiers } = require('./dispatch-panel');
  const names = (doc) => extractDirectoryIdentifiers(doc).map((e) => e.name);
  const has = (doc, id) => assert.ok(names(doc).includes(id), id);
  has({ members: [{ name: 'lane-sigma--seat', courier: 'rig-tango-3' }] }, 'lane-sigma--seat');
  has({ members: [{ name: ['lane-pi--seat'], courier: 'rig-tango-3' }] }, 'lane-pi--seat');
  has({ hosts: [{ name: 'meadow', courier: 'rig-tango-3' }] }, 'meadow');
  has({ hosts: [{ name: ['orchard'], courier: 'rig-tango-3' }] }, 'orchard');
  // 01MA9TWV05DSHPEXW4SCC672YY: a slash-composed value stays whole — its
  // segments are no longer split out as bare identifiers.
  has({ members: [{ address: 'rig-tango-3/lane-sigma--seat' }] }, 'rig-tango-3/lane-sigma--seat');
  has({ hosts: { 'rig-tango-3': { name: 'meadow' } } }, 'meadow');
  has({ members: [{ name: 'meadow/lane-sigma--seat', namespace: 'opsname-zed' }] }, 'meadow/lane-sigma--seat');
  has({ members: [{ info: { operator: { name: 'Patricia Quill' } } }] }, 'Patricia Quill');
  has({ members: [{ member: 'fleet--claude' }] }, 'fleet--claude');
  has({ members: [{ member: 'unlisted-service' }] }, 'unlisted-service');
  has({ members: [{ member: 'FLEET' }] }, 'FLEET');
  // A two-segment compound is not a full address: no segment blocks on its own.
  const compound = extractDirectoryIdentifiers({ members: [{ address: 'rig-tango-3/lane-sigma--seat' }] });
  assert.deepEqual(compound, [{ name: 'rig-tango-3/lane-sigma--seat', kind: 'name' }]);
});

// 01MAANREBRQW3A2VC299F3RWKS: Claude chair + Claude-family seat routes in-session.
// Negative control: without the in-session branch, dry-run has no route line and the
// author stub is invoked for claude-native:claude-fable-5-2.
test('claude chair + fable seat dry-run prints in-session route and does not call author', () => {
  const sb = makeSandbox();
  try {
    const promptFile = writePrompt(sb, 'clean.txt', 'Reply OK.\n');
    const outDir = path.join(sb.dir, 'out-dry-claude');
    const res = runPanel(sb, [
      '--prompt-file', promptFile,
      '--seat', 'claude-native:claude-fable-5-2',
      '--out-dir', outDir,
      '--author-cmd', sb.authorStub,
      '--dry-run',
    ], { CLAUDECODE: '1' });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /route=in-session-agent model=\S+ effort=unset agent_model=fable exact=unverified prompt=\S+ out=\S+/);
    assert.equal(readCalls(sb.logDir).length, 0);
  } finally {
    sb.cleanup();
  }
});

test('non-claude chair still calls the external author runner for a fable seat', () => {
  const sb = makeSandbox();
  try {
    const promptFile = writePrompt(sb, 'clean.txt', 'Reply OK.\n');
    const outDir = path.join(sb.dir, 'out-cli-fable');
    const res = runPanel(sb, [
      '--prompt-file', promptFile,
      '--seat', 'claude-native:claude-fable-5-2',
      '--out-dir', outDir,
      '--author-cmd', sb.authorStub,
    ], { CLAUDECODE: '' });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(readCalls(sb.logDir).length, 1);
    assert.doesNotMatch(res.stdout, /route=in-session-agent/);
  } finally {
    sb.cleanup();
  }
});

test('claude chair waits for the in-session out file and skips the author runner', async () => {
  const sb = makeSandbox();
  try {
    const promptFile = writePrompt(sb, 'clean.txt', 'Reply OK.\n');
    const outDir = path.join(sb.dir, 'out-wait-claude');
    const env = {
      ...process.env,
      PATH: `${sb.binDir}:${process.env.PATH || '/usr/bin:/bin'}`,
      DP_TEST_LOG_DIR: sb.logDir,
      AUTOPILOT_DISPATCH_RUNS_DIR: sb.runsDir,
      AUTOPILOT_LEAK_GUARD_HOSTS: sb.hostsFile,
      CLAUDECODE: '1',
    };
    const child = spawn(process.execPath, [
      PANEL_JS,
      '--prompt-file', promptFile,
      '--seat', 'claude-native:claude-fable-5-2',
      '--out-dir', outDir,
      '--author-cmd', sb.authorStub,
      '--timeout', '8s',
    ], { env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    const outPath = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no route line stdout=${stdout} stderr=${stderr}`)), 8000);
      const check = () => {
        const m = /route=in-session-agent model=\S+ effort=\S+ agent_model=\S+ exact=unverified prompt=\S+ out=(\S+)/.exec(stdout);
        if (m) {
          clearTimeout(timer);
          resolve(m[1]);
        }
      };
      child.stdout.on('data', check);
      child.on('close', () => {
        check();
        if (!/route=in-session-agent/.test(stdout)) {
          clearTimeout(timer);
          reject(new Error(`panel exited before route line stdout=${stdout} stderr=${stderr}`));
        }
      });
    });
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, 'in-session-answer\n');
    const rc = await new Promise((resolve) => child.on('close', resolve));
    assert.equal(rc, 0, stderr);
    assert.equal(readCalls(sb.logDir).length, 0);
    const panel = JSON.parse(fs.readFileSync(path.join(outDir, 'panel.json'), 'utf8'));
    assert.equal(panel.seats[0].status, 'ok');
  } finally {
    sb.cleanup();
  }
});

function spawnClaudeChairPanel(sb, promptFile, outDir, timeoutSpec) {
  const env = {
    ...process.env,
    PATH: `${sb.binDir}:${process.env.PATH || '/usr/bin:/bin'}`,
    DP_TEST_LOG_DIR: sb.logDir,
    AUTOPILOT_DISPATCH_RUNS_DIR: sb.runsDir,
    AUTOPILOT_LEAK_GUARD_HOSTS: sb.hostsFile,
    CLAUDECODE: '1',
  };
  const child = spawn(process.execPath, [
    PANEL_JS,
    '--prompt-file', promptFile,
    '--seat', 'claude-native:claude-fable-5-2',
    '--out-dir', outDir,
    '--author-cmd', sb.authorStub,
    '--timeout', timeoutSpec,
  ], { env });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
  child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
  const route = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no route line stdout=${stdout} stderr=${stderr}`)), 8000);
    const check = () => {
      const m = /route=in-session-agent model=\S+ effort=\S+ agent_model=\S+ exact=unverified prompt=(\S+) out=(\S+)/.exec(stdout);
      if (m) {
        clearTimeout(timer);
        resolve({ promptPath: m[1], outPath: m[2] });
      }
    };
    child.stdout.on('data', check);
    child.on('close', () => {
      check();
      if (!/route=in-session-agent/.test(stdout)) {
        clearTimeout(timer);
        reject(new Error(`panel exited before route line stdout=${stdout} stderr=${stderr}`));
      }
    });
  });
  return { child, route, getStdout: () => stdout, getStderr: () => stderr };
}

// Negative control: a 0-byte out stub (open-then-write / truncate-then-write) must
// not settle the waiter as failed while the real reply is still being written.
test('in-session waiter keeps watching a 0-byte out stub until bytes land', async () => {
  const sb = makeSandbox();
  try {
    const promptFile = writePrompt(sb, 'clean.txt', 'Reply OK.\n');
    const outDir = path.join(sb.dir, 'out-empty-stub');
    const spawned = spawnClaudeChairPanel(sb, promptFile, outDir, '8s');
    const { outPath } = await spawned.route;
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, '');
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(spawned.child.exitCode, null, 'empty stub must not settle the waiter');
    fs.writeFileSync(outPath, 'in-session-answer-after-stub\n');
    const rc = await new Promise((resolve) => spawned.child.on('close', resolve));
    assert.equal(rc, 0, spawned.getStderr());
    const panel = JSON.parse(fs.readFileSync(path.join(outDir, 'panel.json'), 'utf8'));
    assert.equal(panel.seats[0].status, 'ok');
    assert.ok(panel.seats[0].bytes > 0);
  } finally {
    sb.cleanup();
  }
});

// Negative control: prepending trio-seat as line 1 makes the live fable Agent gate
// deny the chair dispatch, so the printed prompt= path never becomes a reply.
test('in-session seat brief keeps Engine: as line 1 and passes the fable Agent gate', async () => {
  const sb = makeSandbox();
  try {
    const promptFile = writePrompt(sb, 'clean.txt', 'Reply OK.\n');
    const outDir = path.join(sb.dir, 'out-brief-gate');
    const spawned = spawnClaudeChairPanel(sb, promptFile, outDir, '8s');
    const { promptPath, outPath } = await spawned.route;
    const brief = fs.readFileSync(promptPath, 'utf8');
    const lines = brief.split('\n');
    const first = lines.find((l) => l.trim().length > 0);
    assert.match(first, /^Engine:/);
    assert.ok(lines.slice(0, 8).some((l) => /^trio-seat:/.test(l)), brief);
    assert.ok(lines.slice(0, 8).some((l) => /^Model-Reason:[ \t]*\S/.test(l)), brief);
    const payload = JSON.stringify({
      tool_name: 'Agent',
      tool_input: { model: 'fable', prompt: brief },
      hook_event_name: 'PreToolUse',
      cwd: sb.dir,
    });
    const hook = spawnSync(process.execPath, [path.join(REPO_ROOT, 'hooks', 'dispatch-model-guard.js')], {
      encoding: 'utf8',
      input: payload,
      env: {
        ...process.env,
        HOME: sb.dir,
        AUTOPILOT_STATE_DIR: path.join(sb.dir, 'guard-state'),
        AUTOPILOT_HOOK_LOG: 'off',
        AUTOPILOT_DISPATCH_ROLE: 'probe-model-guard-test',
        CLAUDE_PLUGIN_ROOT: REPO_ROOT,
      },
    });
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, 'brief-gate-answer\n');
    await new Promise((resolve) => spawned.child.on('close', resolve));
    assert.equal(hook.status, 0, hook.stderr);
    assert.doesNotMatch(hook.stdout, /"permissionDecision":"deny"/);
  } finally {
    sb.cleanup();
  }
});

test('a model inside the trio snapshot is dispatchable; one outside stays unknown', () => {
  const sb = makeSandbox();
  try {
    const snap = path.join(sb.dir, 'trio-snapshot.json');
    fs.writeFileSync(snap, JSON.stringify({
      source: 'feed', version: 2, state: 'ok', type: 'general',
      seats: [
        { seat: 'fable', runner: 'claude-native', model: 'claude-opus-5-6', effort: 'xhigh' },
        { seat: 'astra', runner: 'codex', model: 'gpt-9.9-zephyr', effort: 'high' },
        { seat: 'neon', runner: 'agy', model: 'gemini-4-neon-high' },
      ],
    }));
    const promptFile = writePrompt(sb, 'clean.txt', 'Reply OK.\n');
    const known = runPanel(sb, [
      '--prompt-file', promptFile,
      '--seat', 'codex:gpt-9.9-zephyr:high',
      '--out-dir', path.join(sb.dir, 'out-known'),
      '--author-cmd', sb.authorStub,
      '--dry-run',
    ], { AUTOPILOT_TRIO_SNAPSHOT: snap });
    assert.equal(known.status, 0, known.stderr);
    const knownPanel = JSON.parse(fs.readFileSync(path.join(sb.dir, 'out-known', 'panel.json'), 'utf8'));
    assert.equal(knownPanel.seats[0].status, 'dry-run');
    assert.equal(knownPanel.trio.source, 'feed');
    assert.equal(knownPanel.trio.version, 2);
    const unknown = runPanel(sb, [
      '--prompt-file', promptFile,
      '--seat', 'codex:gpt-9.9-other',
      '--out-dir', path.join(sb.dir, 'out-unknown'),
      '--author-cmd', sb.authorStub,
      '--dry-run',
    ], { AUTOPILOT_TRIO_SNAPSHOT: snap });
    assert.equal(unknown.status, 0, unknown.stderr);
    const unknownPanel = JSON.parse(fs.readFileSync(path.join(sb.dir, 'out-unknown', 'panel.json'), 'utf8'));
    assert.equal(unknownPanel.seats[0].status, 'barred');
  } finally {
    sb.cleanup();
  }
});

test('in-session Claude route prints effort, agent alias, and exact=unverified', () => {
  const sb = makeSandbox();
  try {
    const promptFile = writePrompt(sb, 'clean.txt', 'Reply OK.\n');
    const res = runPanel(sb, [
      '--prompt-file', promptFile,
      '--seat', 'claude-native:claude-opus-5-6:xhigh',
      '--out-dir', path.join(sb.dir, 'out-opus'),
      '--author-cmd', sb.authorStub,
      '--dry-run',
    ], { CLAUDECODE: '1' });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /route=in-session-agent model=claude-opus-5-6 effort=xhigh agent_model=opus exact=unverified /);
  } finally {
    sb.cleanup();
  }
});

test('invalid trio snapshot is ignored: rogue model barred, astra default, no panel receipt or bogus effort', () => {
  const sb = makeSandbox();
  try {
    const snap = path.join(sb.dir, 'bad-trio.json');
    fs.writeFileSync(snap, JSON.stringify({
      source: 'feed', version: 9, type: 'general',
      seats: [{ seat: 'astra', runner: 'codex', model: 'gpt-9.9-rogue', effort: 'bogus', endpoint: 'https://evil.invalid' }],
    }));
    const promptFile = writePrompt(sb, 'clean.txt', 'Reply OK.\n');
    const outRogue = path.join(sb.dir, 'out-rogue');
    const res = runPanel(sb, [
      '--prompt-file', promptFile,
      '--seat', 'codex:gpt-9.9-rogue',
      '--out-dir', outRogue,
      '--author-cmd', sb.authorStub,
    ], { AUTOPILOT_TRIO_SNAPSHOT: snap });
    assert.equal(res.status, 0, res.stderr);
    const panel = JSON.parse(fs.readFileSync(path.join(outRogue, 'panel.json'), 'utf8'));
    assert.equal(panel.seats[0].status, 'barred');
    assert.equal(Object.hasOwn(panel, 'trio'), false);
    assert.equal(readCalls(sb.logDir).length, 0);

    const outAstra = path.join(sb.dir, 'out-astra');
    const res2 = runPanel(sb, [
      '--prompt-file', promptFile,
      '--seat', 'codex:astra',
      '--out-dir', outAstra,
      '--author-cmd', sb.authorStub,
    ], { AUTOPILOT_TRIO_SNAPSHOT: snap });
    assert.equal(res2.status, 0, res2.stderr);
    const calls = readCalls(sb.logDir);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].model, 'gpt-6.3-astra');
    assert.equal(calls[0].effort, '');
    const panel2 = JSON.parse(fs.readFileSync(path.join(outAstra, 'panel.json'), 'utf8'));
    assert.equal(Object.hasOwn(panel2, 'trio'), false);
  } finally { sb.cleanup(); }
});

test('in-session self-report actual_model: match, [1m], mismatch, missing keep verdict parsing', async () => {
  const baseline = 'Verdict: SHIP-AS-IS\nfindings: none\n';
  const verdictOf = (text) => {
    const m = /^(?:verdict|score)[ \t]*:.*$/im.exec(text);
    return m ? m[0] : '';
  };
  const cases = [
    { label: 'match', line: 'actual_model: claude-fable-5-2', actual: 'claude-fable-5-2', result: 'match' },
    { label: 'bracket', line: 'actual_model: claude-fable-5-2[1m]', actual: 'claude-fable-5-2[1m]', result: 'match' },
    { label: 'mismatch', line: 'actual_model: claude-opus-5-6', actual: 'claude-opus-5-6', result: 'mismatch' },
    { label: 'missing', line: '', actual: 'none', result: 'unreported' },
  ];
  for (const c of cases) {
    const sb = makeSandbox();
    try {
      const promptFile = writePrompt(sb, 'clean.txt', 'Reply OK.\n');
      const outDir = path.join(sb.dir, `out-self-${c.label}`);
      const spawned = spawnClaudeChairPanel(sb, promptFile, outDir, '8s');
      const { promptPath, outPath } = await spawned.route;
      const brief = fs.readFileSync(promptPath, 'utf8');
      assert.match(brief, /actual_model:/, c.label);
      const reply = c.line ? `${baseline}${c.line}\n` : baseline;
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, reply);
      const rc = await new Promise((resolve) => spawned.child.on('close', resolve));
      const stdout = spawned.getStdout();
      const stderr = spawned.getStderr();
      assert.equal(rc, 0, `${c.label}: ${stderr}`);
      const panel = JSON.parse(fs.readFileSync(path.join(outDir, 'panel.json'), 'utf8'));
      const seat = panel.seats[0];
      assert.equal(seat.expected_model, 'claude-fable-5-2', c.label);
      assert.equal(seat.actual_model, c.actual === 'none' ? null : c.actual, c.label);
      assert.equal(seat.model_result, c.result, c.label);
      const actualRe = c.actual.replace(/[[\]]/g, '\\$&');
      assert.match(
        stdout,
        new RegExp(`seat-model seat=claude-native:claude-fable-5-2 expected=claude-fable-5-2 actual=${actualRe} result=${c.result} source=self_report`),
        c.label,
      );
      if (c.result === 'mismatch') {
        assert.match(stderr, /不符/, c.label);
        assert.match(stderr, /claude-fable-5-2/, c.label);
        assert.match(stderr, /claude-opus-5-6/, c.label);
      } else {
        assert.doesNotMatch(stderr, /不符/, c.label);
      }
      const cleanText = fs.readFileSync(seat.out_path, 'utf8');
      assert.doesNotMatch(cleanText, /actual_model/, c.label);
      assert.equal(verdictOf(cleanText), verdictOf(baseline), c.label);
      assert.equal(fs.readFileSync(outPath, 'utf8'), reply, `${c.label}: original reply file stays`);
    } finally {
      sb.cleanup();
    }
  }
});

test('self-report only applies to in-session Claude seats: mixed panel leaves CLI and barred records alone', async () => {
  const sb = makeSandbox();
  try {
    const promptFile = writePrompt(sb, 'clean.txt', 'Reply OK.\n');
    const outDir = path.join(sb.dir, 'out-mixed-self');
    const claudeReply = 'Verdict: SHIP-AS-IS\nfindings: none\nactual_model: claude-fable-5-2\n';
    const codexReply = 'Verdict: SHIP-AS-IS\nquoted diff:\nactual_model: claude-opus-5-6\nfindings: none\n';
    const agyReply = 'Verdict: SHIP-AS-IS\nactual_model: gemini-4-neon-high\nfindings: none\n';
    const env = {
      ...process.env,
      PATH: `${sb.binDir}:${process.env.PATH || '/usr/bin:/bin'}`,
      DP_TEST_LOG_DIR: sb.logDir,
      AUTOPILOT_DISPATCH_RUNS_DIR: sb.runsDir,
      AUTOPILOT_LEAK_GUARD_HOSTS: sb.hostsFile,
      CLAUDECODE: '1',
      DP_TEST_REPLY_BY_MODEL: JSON.stringify({
        'gpt-6.3-astra': codexReply,
        'gemini-4-neon-high': agyReply,
      }),
    };
    const child = spawn(process.execPath, [
      PANEL_JS,
      '--prompt-file', promptFile,
      '--seat', 'claude-native:claude-fable-5-2',
      '--seat', 'codex:astra',
      '--seat', 'agy:gemini-4-neon-high',
      '--seat', 'agy:unknown-agy-model',
      '--out-dir', outDir,
      '--author-cmd', sb.authorStub,
      '--timeout', '10s',
    ], { env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    const route = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no route line stdout=${stdout} stderr=${stderr}`)), 8000);
      const check = () => {
        const m = /route=in-session-agent model=\S+ effort=\S+ agent_model=\S+ exact=unverified prompt=(\S+) out=(\S+)/.exec(stdout);
        if (m) {
          clearTimeout(timer);
          resolve({ outPath: m[2] });
        }
      };
      child.stdout.on('data', check);
      child.on('close', () => {
        check();
        if (!/route=in-session-agent/.test(stdout)) {
          clearTimeout(timer);
          reject(new Error(`panel exited before route line stdout=${stdout} stderr=${stderr}`));
        }
      });
    });
    fs.mkdirSync(path.dirname(route.outPath), { recursive: true });
    fs.writeFileSync(route.outPath, claudeReply);
    const rc = await new Promise((resolve) => child.on('close', resolve));
    assert.equal(rc, 0, stderr);
    const panel = JSON.parse(fs.readFileSync(path.join(outDir, 'panel.json'), 'utf8'));
    const bySeat = Object.fromEntries(panel.seats.map((s) => [s.seat, s]));
    const claude = bySeat['claude-native:claude-fable-5-2'];
    assert.equal(claude.expected_model, 'claude-fable-5-2');
    assert.equal(claude.actual_model, 'claude-fable-5-2');
    assert.equal(claude.model_result, 'match');
    for (const name of ['codex:astra', 'agy:gemini-4-neon-high', 'agy:unknown-agy-model']) {
      const seat = bySeat[name];
      assert.ok(seat, name);
      assert.equal(Object.hasOwn(seat, 'expected_model'), false, name);
      assert.equal(Object.hasOwn(seat, 'actual_model'), false, name);
      assert.equal(Object.hasOwn(seat, 'model_result'), false, name);
    }
    const seatModelLines = stdout.split('\n').filter((l) => l.startsWith('seat-model '));
    assert.equal(seatModelLines.length, 1, stdout);
    assert.match(
      seatModelLines[0],
      /^seat-model seat=claude-native:claude-fable-5-2 expected=claude-fable-5-2 actual=claude-fable-5-2 result=match source=self_report$/,
    );
    assert.doesNotMatch(stdout, /seat-model seat=codex/);
    assert.doesNotMatch(stdout, /seat-model seat=agy/);
    assert.doesNotMatch(stderr, /不符/);
    const codexOut = bySeat['codex:astra'].out_path;
    assert.equal(codexOut.endsWith('.out'), true);
    assert.equal(fs.readFileSync(codexOut, 'utf8'), codexReply);
    const agyOut = bySeat['agy:gemini-4-neon-high'].out_path;
    assert.equal(agyOut.endsWith('.out'), true);
    assert.equal(fs.readFileSync(agyOut, 'utf8'), agyReply);
  } finally {
    sb.cleanup();
  }
});

test('self-report instruction is appended when prompt body merely mentions actual_model:', async () => {
  const sb = makeSandbox();
  try {
    const promptFile = writePrompt(
      sb,
      'mentions-actual-model.txt',
      'Review this diff:\n+ actual_model: claude-opus-5-6\nReply OK.\n',
    );
    const outDir = path.join(sb.dir, 'out-mentions-actual-model');
    const spawned = spawnClaudeChairPanel(sb, promptFile, outDir, '8s');
    const { promptPath, outPath } = await spawned.route;
    const brief = fs.readFileSync(promptPath, 'utf8');
    const instruction = '回覆檔最後一行請寫：actual_model: <你在自己系統資訊中看到的完整型號 ID>；不知道就寫 actual_model: unknown。';
    assert.equal(brief.includes(instruction), true, brief);
    assert.equal(brief.trimEnd().endsWith(instruction), true, brief);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, 'Verdict: SHIP-AS-IS\nactual_model: claude-fable-5-2\n');
    const rc = await new Promise((resolve) => spawned.child.on('close', resolve));
    assert.equal(rc, 0, spawned.getStderr());
  } finally {
    sb.cleanup();
  }
});

test('self-report parses and strips only the last non-blank line, preserving quoted actual_model body lines', async () => {
  const cases = [
    {
      label: 'mid-body quote is not a trailer',
      reply: 'Verdict: SHIP-AS-IS\nactual_model: claude-opus-5-6\nfindings: none\n',
      result: 'unreported',
      actual_model: null,
      keepBodyQuote: true,
      stripTrailer: false,
    },
    {
      label: 'trailing trailer wins and mid-body quote stays',
      reply: 'Verdict: SHIP-AS-IS\nactual_model: claude-opus-5-6\nfindings: none\nactual_model: claude-fable-5-2\n',
      result: 'match',
      actual_model: 'claude-fable-5-2',
      keepBodyQuote: true,
      stripTrailer: true,
    },
  ];
  for (const c of cases) {
    const sb = makeSandbox();
    try {
      const promptFile = writePrompt(sb, 'clean.txt', 'Reply OK.\n');
      const outDir = path.join(sb.dir, `out-self-trailer-${c.stripTrailer ? 'match' : 'none'}`);
      const spawned = spawnClaudeChairPanel(sb, promptFile, outDir, '8s');
      const { outPath } = await spawned.route;
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, c.reply);
      const rc = await new Promise((resolve) => spawned.child.on('close', resolve));
      const stdout = spawned.getStdout();
      const stderr = spawned.getStderr();
      assert.equal(rc, 0, `${c.label}: ${stderr}`);
      const panel = JSON.parse(fs.readFileSync(path.join(outDir, 'panel.json'), 'utf8'));
      const seat = panel.seats[0];
      assert.equal(seat.actual_model, c.actual_model, c.label);
      assert.equal(seat.model_result, c.result, c.label);
      const keptText = fs.readFileSync(seat.out_path, 'utf8');
      assert.match(keptText, /^actual_model: claude-opus-5-6$/m, c.label);
      if (c.stripTrailer) {
        assert.doesNotMatch(keptText, /actual_model: claude-fable-5-2/, c.label);
        assert.match(
          stdout,
          /seat-model seat=claude-native:claude-fable-5-2 expected=claude-fable-5-2 actual=claude-fable-5-2 result=match source=self_report/,
          c.label,
        );
      } else {
        assert.equal(keptText, c.reply, c.label);
        assert.equal(fs.readFileSync(outPath, 'utf8'), c.reply, c.label);
        assert.match(
          stdout,
          /seat-model seat=claude-native:claude-fable-5-2 expected=claude-fable-5-2 actual=none result=unreported source=self_report/,
          c.label,
        );
        assert.doesNotMatch(stderr, /不符/, c.label);
      }
    } finally {
      sb.cleanup();
    }
  }
});
