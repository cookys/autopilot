'use strict';
// usage-inbox-pull.js: fake fleet (recent warns then cats a fixture; fetch writes one row and logs its args; FAKE_FETCH_FAIL
// makes fetch exit 1). Cases: first pull fetches both refs and skips bad_host; second pull is idempotent (exists, no fetch);
// failing fetch exits 1 with failed=2; usage-daily-report picks up inbox host subdirs without --dir.
// Sandbox HOME + AUTOPILOT_STATE_DIR under a throwaway root; a negative control (skip-exists rule removed) turns the
// idempotence case red.
const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const CLI = path.join(__dirname, 'usage-inbox-pull.js');
const mk = () => fs.mkdtempSync(path.join(os.tmpdir(), 'usage-inbox-'));
const NOW = Date.UTC(2026, 11, 10, 12, 0, 0);
const REF_A = 'a'.repeat(64);
const REF_B = 'b'.repeat(64);
const MSG_A = `dispatch-usage host-a 2026-12-10 ref=${REF_A}`;
const MSG_B = `usage-rows host-b 2026-12-10 ref=${REF_B}`;

function fakeFleet(dir) {
  const fake = path.join(dir, 'fleet.sh');
  fs.writeFileSync(fake, [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'cmd=${1:-}',
    'if [ "$cmd" = recent ]; then',
    '  prev=""; for a in "$@"; do if [ "$prev" = --limit ] && [ "$a" -gt 50 ]; then echo "--limit must be an integer 1-50, got \'$a\'" >&2; exit 64; fi; prev="$a"; done',
    '  echo "warning: token cache is cold"',
    '  cat <<\'JSON\'',
    JSON.stringify([
      { content: MSG_A },
      { text: 'anyone up for a review later today' },
      { message: MSG_B },
      { content: `dispatch-usage host/one 2026-12-10 ref=${REF_A}` },
      { content: `usage-rows .. 2026-12-10 ref=${REF_B}` }, // would land in the state dir itself
    ]),
    'JSON',
    '  exit 0',
    'fi',
    'if [ "$cmd" = fetch ]; then',
    '  ref=$2',
    '  dest=""',
    '  i=3',
    '  while [ $i -le $# ]; do',
    '    if [ "${!i}" = --dest ]; then j=$((i+1)); dest="${!j}"; fi',
    '    i=$((i+1))',
    '  done',
    '  printf "%s\\n" "fetch $ref $dest" >> "$FAKE_LOG"',
    '  if [ -n "${FAKE_FETCH_FAIL:-}" ]; then echo "fleet fetch: no such blob" >&2; exit 1; fi',
    `  printf '{"schema":"dispatch_usage/1","run_id":"r-%s","status":"committed"}\\n' "$ref" > "$dest"`,
    '  exit 0',
    'fi',
    'echo "fake-fleet: unknown command $cmd" >&2',
    'exit 2',
    '',
  ].join('\n'), { mode: 0o755 });
  return fake;
}

function envFor(dir) {
  return Object.assign({}, process.env, {
    HOME: path.join(dir, 'home'),
    AUTOPILOT_STATE_DIR: path.join(dir, 'state'),
    FLEET_BIN: fakeFleet(dir),
    FAKE_LOG: path.join(dir, 'fleet-calls.log'),
  });
}

function runPull(args, env) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env, timeout: 60000 });
}

function assertFirstPull(r, inbox) {
  assert.strictEqual(r.status, 0, r.stderr);
  const lines = r.stdout.trim().split('\n');
  assert.deepStrictEqual(lines.at(-1), 'summary fetched=2 exists=0 failed=0 skipped=2');
  const action = (host) => lines.filter((l) => l.startsWith('fetched\t') || l.startsWith('skipped\t')).find((l) => l.split('\t')[1] === host);
  assert.strictEqual(action('host-a').split('\t')[0], 'fetched');
  assert.ok(action('host-a').includes(path.join(inbox, 'host-a', `dispatch-usage-2026-12-10-${REF_A.slice(0, 12)}.jsonl`)));
  assert.strictEqual(action('host-b').split('\t')[0], 'fetched');
  assert.ok(action('host-b').includes(path.join(inbox, 'host-b', `usage-rows-2026-12-10-${REF_B.slice(0, 12)}.jsonl`)));
  assert.strictEqual(action('host/one').split('\t')[0], 'skipped');
  assert.strictEqual(action('host/one').split('\t').at(-1), 'bad_host');
  assert.strictEqual(action('..').split('\t').at(-1), 'bad_host');
  assert.ok(!fs.readdirSync(path.dirname(inbox)).some((n) => n.endsWith('.jsonl')), 'nothing written above the inbox');
  assert.ok(fs.existsSync(path.join(inbox, 'host-a', `dispatch-usage-2026-12-10-${REF_A.slice(0, 12)}.jsonl`)));
  assert.ok(fs.existsSync(path.join(inbox, 'host-b', `usage-rows-2026-12-10-${REF_B.slice(0, 12)}.jsonl`)));
  // The chat message never reaches fetch; bad_host never reaches fetch either.
  const log = fs.readFileSync(envForLog(r), 'utf8').trim().split('\n');
  assert.strictEqual(log.length, 2);
  assert.ok(log.every((l) => !l.includes('host/one') && !l.includes('review')));
}

// helper: pull() records the env it used so tests can read the fake fleet's call log
let lastEnv = null;
const envForLog = () => lastEnv.FAKE_LOG;

function pull(args, dir) {
  const env = envFor(dir);
  lastEnv = env;
  return runPull(args, env);
}

test('first pull: fetched=2, files land under inbox/<host>/, bad_host skipped, chat ignored', () => {
  const dir = mk();
  const r = pull([], dir);
  assertFirstPull(r, path.join(dir, 'state', 'usage-inbox'));
});

test('--limit above 50 is capped to fleet recent\'s maximum, not exit 64', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-inbox-pull-'));
  const r = pull(['--limit', '200'], dir);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout.trim().split('\n').at(-1), /^summary fetched=2 /);
});

test('second pull: fetched=0 exists=2, fetch not called again', () => {
  const dir = mk();
  pull([], dir);
  const before = fs.readFileSync(lastEnv.FAKE_LOG, 'utf8').trim().split('\n').length;
  const r = pull([], dir);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.stdout.trim().split('\n').at(-1), 'summary fetched=0 exists=2 failed=0 skipped=2');
  const after = fs.readFileSync(lastEnv.FAKE_LOG, 'utf8').trim().split('\n').length;
  assert.strictEqual(after, before, 'fetch must not run again');
});

test('failing fetch: exit 1, failed=2, reason is fleet stderr first line', () => {
  const dir = mk();
  const env = Object.assign(envFor(dir), { FAKE_FETCH_FAIL: '1' });
  lastEnv = env;
  const r = runPull([], env);
  assert.strictEqual(r.status, 1);
  const lines = r.stdout.trim().split('\n');
  assert.strictEqual(lines.at(-1), 'summary fetched=0 exists=0 failed=2 skipped=2');
  assert.deepStrictEqual(lines.filter((l) => l.startsWith('failed\t')).map((l) => l.split('\t').at(-1)),
    ['fleet fetch: no such blob', 'fleet fetch: no such blob']);
});

test('bad arguments exit 2; --json prints one object', () => {
  const dir = mk();
  const env = envFor(dir);
  lastEnv = env;
  assert.strictEqual(runPull(['--nope'], env).status, 2);
  assert.strictEqual(runPull(['--limit', '0'], env).status, 2);
  const r = runPull(['--json', '--member', 'a-1d6fdadb'], env);
  assert.strictEqual(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.strictEqual(j.inbox, path.join(dir, 'state', 'usage-inbox'));
  assert.strictEqual(j.summary.fetched, 2);
  assert.strictEqual(j.rows.length, 4); // two fetched + two bad_host skips; chat ignored
  assert.deepStrictEqual(Object.keys(j).sort(), ['inbox', 'rows', 'summary']);
});

test('negative control: removing the exists-skip rule makes the second pull red', () => {
  const dir = mk();
  const src = fs.readFileSync(CLI, 'utf8');
  const anchor = 'if (fs.existsSync(dest)) {';
  assert.ok(src.includes(anchor), 'negative control anchor missing');
  const mutantBody = src.replace(anchor, 'if (false) {');
  const mutant = path.join(dir, 'mutant.js');
  fs.writeFileSync(mutant, mutantBody);
  const env = envFor(dir);
  const first = spawnSync(process.execPath, [mutant], { encoding: 'utf8', env });
  assert.strictEqual(first.status, 0, first.stderr);
  const logBefore = fs.readFileSync(env.FAKE_LOG, 'utf8').trim().split('\n').length;
  const second = spawnSync(process.execPath, [mutant], { encoding: 'utf8', env });
  assert.strictEqual(second.stdout.trim().split('\n').at(-1), 'summary fetched=2 exists=0 failed=0 skipped=2');
  assert.ok(fs.readFileSync(env.FAKE_LOG, 'utf8').trim().split('\n').length > logBefore,
    'mutant must fetch again — that is the red the real skip rule prevents');
});

test('usage-daily-report: inbox host subdirs are read when no --dir is given', () => {
  const dir = mk();
  const inbox = path.join(dir, 'state', 'usage-inbox');
  pull([], dir); // fills inbox/host-a and inbox/host-b
  const report = path.join(__dirname, 'usage-daily-report.js');
  const env = Object.assign(envFor(dir), { USAGE_REPORT_NOW: String(NOW) });
  // A real ledger row in inbox/host-a: counted only if the report reads the inbox subdirectory.
  const row = {
    schema: 'dispatch_usage/1', run_id: 'inbox-run-1', started_at: Math.floor((NOW - 3600000) / 1000), ended_at: Math.floor(NOW / 1000),
    status: 'committed', seat: 'ns/c/a', host: 'host-a', requester: { member: null }, runner: 'grok', model: 'g4',
    served_by: { runner: 'grok', model: 'g4', account: null },
  };
  fs.writeFileSync(path.join(inbox, 'host-a', 'dispatch-usage-202612.jsonl'), `${JSON.stringify(row)}\n`);
  const withInbox = spawnSync(process.execPath, [report, '--json'], { encoding: 'utf8', env });
  assert.strictEqual(withInbox.status, 0, withInbox.stderr);
  assert.deepStrictEqual(JSON.parse(withInbox.stdout).windows['24h'].dispatch_by_engine, [{ engine: 'grok/g4', success: 1, failure: 0 }]);
  // Negative control: an explicit --dir turns auto-add off — the host-a row must not be counted.
  const explicit = spawnSync(process.execPath, [report, '--dir', path.join(dir, 'state'), '--json'], { encoding: 'utf8', env });
  assert.strictEqual(explicit.status, 0, explicit.stderr);
  assert.deepStrictEqual(JSON.parse(explicit.stdout).windows['24h'].dispatch_by_engine, [], '--dir given: inbox must not be auto-added');
});