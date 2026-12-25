'use strict';
// usage-inbox-pull.js: fake fleet (recent warns then cats a fixture; task show warns then cats a task object with comments;
// fetch writes one row and logs its args; FAKE_FETCH_FAIL makes fetch exit 1). Cases: first pull fetches both refs and skips
// bad_host; second pull is idempotent (exists, no fetch); failing fetch exits 1 with failed=2; usage-daily-report picks up inbox
// host subdirs without --dir; --task reads task comments instead of recent; --since drops older packs; a source with no packs
// exits 2 instead of the old silent exit 0.
// Sandbox HOME + AUTOPILOT_STATE_DIR under a throwaway root; a negative control (skip-exists rule removed) turns the
// idempotence case red. Fixtures are dated 2026-12-10, so every case pins --since 2026-12-01 unless it is testing --since.
const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const CLI = path.join(__dirname, 'usage-inbox-pull.js');
const mk = () => fs.mkdtempSync(path.join(os.tmpdir(), 'usage-inbox-'));
const NOW = Date.UTC(2026, 11, 10, 12, 0, 0);
const SINCE = ['--since', '2026-12-01']; // inside every fixture's window
const REF_A = 'a'.repeat(64);
const REF_B = 'b'.repeat(64);
const MSG_A = `dispatch-usage host-a 2026-12-10 ref=${REF_A}`;
const MSG_B = `usage-rows host-b 2026-12-10 ref=${REF_B}`;
const TASK_ID = '01M9DWW1Q36JCQ6TQKVRPDHSE2';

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
    'if [ "$cmd" = task ]; then',
    '  [ "${2:-}" = show ] || { echo "fake-fleet: unknown task subcommand $2" >&2; exit 2; }',
    '  echo "warning: the courier index is warming up"',
    '  cat <<\'JSON\'',
    JSON.stringify({
      task: {
        id: process.env.FAKE_TASK_ID,
        comments: [
          { text: MSG_A, at: '2026-12-10T09:00:00Z' },
          { text: 'anyone up for a review later today', at: '2026-12-10T09:05:00Z' },
          { text: MSG_B, at: '2026-12-10T09:10:00Z' },
        ],
      },
    }),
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
  assert.deepStrictEqual(lines.at(-2), 'summary fetched=2 exists=0 failed=0 skipped=2');
  assert.deepStrictEqual(lines.at(-1), 'scanned=5 matched=4 hosts=host-a:1,host-b:1,host/one:1,..:1');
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
  const r = pull(SINCE, dir);
  assertFirstPull(r, path.join(dir, 'state', 'usage-inbox'));
});

test('--limit above 50 is capped to fleet recent\'s maximum, not exit 64', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-inbox-pull-'));
  const r = pull(['--limit', '200', ...SINCE], dir);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout.trim().split('\n').at(-2), /^summary fetched=2 /);
});

test('second pull: fetched=0 exists=2, fetch not called again', () => {
  const dir = mk();
  pull(SINCE, dir);
  const before = fs.readFileSync(lastEnv.FAKE_LOG, 'utf8').trim().split('\n').length;
  const r = pull(SINCE, dir);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.stdout.trim().split('\n').at(-2), 'summary fetched=0 exists=2 failed=0 skipped=2');
  const after = fs.readFileSync(lastEnv.FAKE_LOG, 'utf8').trim().split('\n').length;
  assert.strictEqual(after, before, 'fetch must not run again');
});

test('failing fetch: exit 1, failed=2, reason is fleet stderr first line', () => {
  const dir = mk();
  const env = Object.assign(envFor(dir), { FAKE_FETCH_FAIL: '1' });
  lastEnv = env;
  const r = runPull(SINCE, env);
  assert.strictEqual(r.status, 1);
  const lines = r.stdout.trim().split('\n');
  assert.strictEqual(lines.at(-2), 'summary fetched=0 exists=0 failed=2 skipped=2');
  assert.deepStrictEqual(lines.filter((l) => l.startsWith('failed\t')).map((l) => l.split('\t').at(-1)),
    ['fleet fetch: no such blob', 'fleet fetch: no such blob']);
});

test('bad arguments exit 2; --json prints one object', () => {
  const dir = mk();
  const env = envFor(dir);
  lastEnv = env;
  assert.strictEqual(runPull(['--nope'], env).status, 2);
  assert.strictEqual(runPull(['--limit', '0'], env).status, 2);
  assert.strictEqual(runPull(['--task', 'not-a-ulid'], env).status, 2, '--task needs a 26-char fleet id');
  assert.strictEqual(runPull(['--since', '2026-1-1'], env).status, 2, '--since needs YYYY-MM-DD');
  const r = runPull(['--json', '--member', 'a-1d6fdadb', ...SINCE], env);
  assert.strictEqual(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.strictEqual(j.inbox, path.join(dir, 'state', 'usage-inbox'));
  assert.strictEqual(j.summary.fetched, 2);
  assert.strictEqual(j.scanned, 5);
  assert.strictEqual(j.matched, 4);
  assert.strictEqual(j.hosts, 'host-a:1,host-b:1,host/one:1,..:1');
  assert.strictEqual(j.rows.length, 4); // two fetched + two bad_host skips; chat ignored
  assert.deepStrictEqual(Object.keys(j).sort(), ['hosts', 'inbox', 'matched', 'rows', 'scanned', 'summary']);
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
  const first = spawnSync(process.execPath, [mutant, ...SINCE], { encoding: 'utf8', env });
  assert.strictEqual(first.status, 0, first.stderr);
  const logBefore = fs.readFileSync(env.FAKE_LOG, 'utf8').trim().split('\n').length;
  const second = spawnSync(process.execPath, [mutant, ...SINCE], { encoding: 'utf8', env });
  assert.strictEqual(second.stdout.trim().split('\n').at(-2), 'summary fetched=2 exists=0 failed=0 skipped=2');
  assert.ok(fs.readFileSync(env.FAKE_LOG, 'utf8').trim().split('\n').length > logBefore,
    'mutant must fetch again — that is the red the real skip rule prevents');
});

test('usage-daily-report: inbox host subdirs are read when no --dir is given', () => {
  const dir = mk();
  const inbox = path.join(dir, 'state', 'usage-inbox');
  pull(SINCE, dir); // fills inbox/host-a and inbox/host-b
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

// ---- the pack channel moves onto the fleet task's comments -----------------------------------------------------------

test('--task reads the task comments instead of fleet recent, and prints scanned/matched/hosts', () => {
  const dir = mk();
  const env = Object.assign(envFor(dir), { FAKE_TASK_ID: TASK_ID });
  lastEnv = env;
  const r = runPull(['--task', TASK_ID, ...SINCE], env);
  assert.strictEqual(r.status, 0, r.stderr);
  const lines = r.stdout.trim().split('\n');
  assert.strictEqual(lines[0], `fetched\thost-a\tdispatch-usage\t2026-12-10\t${REF_A.slice(0, 12)}\t${path.join(dir, 'state', 'usage-inbox', 'host-a', `dispatch-usage-2026-12-10-${REF_A.slice(0, 12)}.jsonl`)}`);
  assert.strictEqual(lines[1], `fetched\thost-b\tusage-rows\t2026-12-10\t${REF_B.slice(0, 12)}\t${path.join(dir, 'state', 'usage-inbox', 'host-b', `usage-rows-2026-12-10-${REF_B.slice(0, 12)}.jsonl`)}`);
  assert.strictEqual(lines.at(-2), 'summary fetched=2 exists=0 failed=0 skipped=0');
  assert.strictEqual(lines.at(-1), 'scanned=3 matched=2 hosts=host-a:1,host-b:1', 'the chat comment is scanned but not matched');
  // fleet recent was never consulted: the whole point is that the 50-message window does not gate this read.
  const log = fs.readFileSync(env.FAKE_LOG, 'utf8').trim().split('\n');
  assert.strictEqual(log.length, 2);
  assert.ok(log.every((l) => !l.startsWith('recent')));
});

test('--since drops packs older than the window (default: yesterday UTC)', () => {
  const dir = mk();
  const env = envFor(dir);
  lastEnv = env;
  const older = runPull(['--since', '2026-12-11'], env); // both fixtures are dated 2026-12-10
  assert.strictEqual(older.status, 2, older.stderr);
  assert.match(older.stderr, /no usage packs found in fleet recent/);
  assert.strictEqual(older.stdout.trim().split('\n').at(-1), 'scanned=5 matched=0 hosts=');
  // Negative control: the same source with a window the fixtures fall inside yields both packs.
  const inside = runPull(SINCE, env);
  assert.strictEqual(inside.status, 0, inside.stderr);
  assert.strictEqual(inside.stdout.trim().split('\n').at(-1), 'scanned=5 matched=4 hosts=host-a:1,host-b:1,host/one:1,..:1');
});

test('a source with no usage pack exits 2 and says so (old behaviour was a silent exit 0)', () => {
  const dir = mk();
  const env = envFor(dir);
  lastEnv = env;
  // A task whose comments hold nothing but chat.
  const chatFleet = path.join(dir, 'fleet-chat.sh');
  fs.writeFileSync(chatFleet, [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'if [ "${1:-}" = task ] && [ "${2:-}" = show ]; then',
    '  echo "warning: cold cache"',
    `  printf '%s\\n' '{"task":{"id":"${TASK_ID}","comments":[{"text":"standup at 10:00","at":"2026-12-10T09:00:00Z"}]}}'`,
    '  exit 0',
    'fi',
    'echo "fake-fleet: unknown command ${1:-}" >&2',
    'exit 2',
    '',
  ].join('\n'), { mode: 0o755 });
  const chatEnv = Object.assign(envFor(dir), { FLEET_BIN: chatFleet });
  const r = runPull(['--task', TASK_ID, ...SINCE], chatEnv);
  assert.strictEqual(r.status, 2);
  assert.ok(r.stderr.includes(`usage-inbox-pull: no usage packs found in task comments on ${TASK_ID}`), r.stderr);
  assert.match(r.stdout.trim().split('\n').at(-1), /^scanned=1 matched=0 hosts=$/);
});

// ---- the third pack kind: hook-usage (one ref per account, so a host/day carries several refs) -----------------------

test('hook-usage messages pull like the other kinds, several refs per host/day included; the first two kinds are unchanged', () => {
  const dir = mk();
  const REF_C = 'c'.repeat(64);
  const fleet = path.join(dir, 'fleet-hook.sh');
  fs.writeFileSync(fleet, [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'if [ "${1:-}" = recent ]; then',
    '  cat <<\'JSON\'',
    JSON.stringify([
      { content: `hook-usage multi-acct 2026-12-10 ref=${REF_A}` },
      { content: `hook-usage multi-acct 2026-12-10 ref=${REF_C}` },
      { content: `dispatch-usage host-a 2026-12-10 ref=${REF_A}` },
      { content: `usage-rows host-b 2026-12-10 ref=${REF_B}` },
    ]),
    'JSON',
    '  exit 0',
    'fi',
    'if [ "${1:-}" = fetch ]; then',
    '  i=3; while [ $i -le $# ]; do if [ "${!i}" = --dest ]; then j=$((i+1)); printf \'{"schema":"hook_usage/1"}\\n\' > "${!j}"; fi; i=$((i+1)); done',
    '  exit 0',
    'fi',
    'echo "fake-fleet: unknown command $1" >&2',
    'exit 2',
    '',
  ].join('\n'), { mode: 0o755 });
  const env = Object.assign(envFor(dir), { FLEET_BIN: fleet });
  const r = runPull(SINCE, env);
  assert.strictEqual(r.status, 0, r.stderr);
  const inbox = path.join(dir, 'state', 'usage-inbox');
  // Both accounts' packs of the same host/day survive next to each other (distinct refs), none overwrites the other.
  assert.ok(fs.existsSync(path.join(inbox, 'multi-acct', `hook-usage-2026-12-10-${REF_A.slice(0, 12)}.jsonl`)));
  assert.ok(fs.existsSync(path.join(inbox, 'multi-acct', `hook-usage-2026-12-10-${REF_C.slice(0, 12)}.jsonl`)));
  assert.ok(fs.existsSync(path.join(inbox, 'host-a', `dispatch-usage-2026-12-10-${REF_A.slice(0, 12)}.jsonl`)), 'dispatch-usage unchanged');
  assert.ok(fs.existsSync(path.join(inbox, 'host-b', `usage-rows-2026-12-10-${REF_B.slice(0, 12)}.jsonl`)), 'usage-rows unchanged');
  assert.strictEqual(r.stdout.trim().split('\n').at(-1), 'scanned=4 matched=4 hosts=multi-acct:2,host-a:1,host-b:1');
});