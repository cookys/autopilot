'use strict';
// dispatch-hetero-shortest-stop.test.js — the login-copy expiry gate in
// dispatch-hetero.sh and dispatch-author.sh must use the SHORTEST stop that
// will actually end this run, never the theoretical 4 h hard cap. The two
// rails differ on what --timeout means:
//   dispatch-hetero.sh: --timeout IS a total-duration wall, so it counts —
//     except in idle mode (--idle-timeout / local progress default) where the
//     watchdog extends past the wall while progress moves; there only the
//     hard cap bounds the run.
//   dispatch-author.sh: --timeout is the IDLE limit, never a duration bound;
//     the gate uses the hard cap when explicitly given, else 3600 s.
// The helpers are extracted from the two rails and exercised with raw flag
// values, including before any resolution ran.
//   node --test scripts/dispatch-hetero-shortest-stop.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const cp = require('child_process');

const HETERO = path.join(__dirname, 'dispatch-hetero.sh');
const AUTHOR = path.join(__dirname, 'dispatch-author.sh');
const LOGIN_COPY = path.join(__dirname, 'lib', 'login-copy.js');
const SEED = path.join(__dirname, 'lib', 'seed-claude-config.js');
const SCRATCH = path.join(__dirname, '..', '.scratch-shortest-stop');
fs.mkdirSync(SCRATCH, { recursive: true });

function extractFunction(src, name) {
  const start = src.indexOf(`${name}() {`);
  assert.notEqual(start, -1, `${name} not found`);
  // Brace-count from the opening brace; JS bodies inside the function embed
  // their own `}` lines, so a column-0 scan would cut the function short.
  let depth = 0;
  for (let i = start; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  assert.fail(`${name} has no closing brace`);
}

const heteroSrc = fs.readFileSync(HETERO, 'utf8');
const authorSrc = fs.readFileSync(AUTHOR, 'utf8');
const normHetero = extractFunction(heteroSrc, 'normalize_timeout_seconds');
const normAuthor = extractFunction(authorSrc, 'normalize_timeout_seconds');
const heteroHelper = extractFunction(heteroSrc, '_hetero_shortest_stop_seconds');
const authorHelper = extractFunction(authorSrc, 'author_login_budget_seconds');

function runHelper(helper, setup) {
  const file = path.join(SCRATCH, `helper-${Math.random().toString(36).slice(2)}.sh`);
  fs.writeFileSync(file, `${helper}\n${setup}\n`);
  const r = cp.spawnSync('bash', [file], { encoding: 'utf8' });
  return { rc: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
}

function helperScript(norm, helper, setup) {
  return `${norm}\n${helper}\n${setup}\n`;
}

test.after(() => fs.rmSync(SCRATCH, { recursive: true, force: true }));

test('hetero helper picks the shortest of resolved hard, resolved wall and raw --timeout', () => {
  const setup = 'WATCHDOG_HARD_S=14400 WATCHDOG_SOFT_S=540 TIMEOUT=540 HARD_TIMEOUT="" AUTOPILOT_HETERO_HARD_TIMEOUT="" _hetero_shortest_stop_seconds';
  assert.equal(runHelper(helperScript(normHetero, heteroHelper, setup)).out, '540');
  const hardShorter = 'WATCHDOG_HARD_S=900 WATCHDOG_SOFT_S=5400 TIMEOUT="" HARD_TIMEOUT="" AUTOPILOT_HETERO_HARD_TIMEOUT="" _hetero_shortest_stop_seconds';
  assert.equal(runHelper(helperScript(normHetero, heteroHelper, hardShorter)).out, '900');
});

test('hetero helper parses raw flags before any resolution (early --check)', () => {
  const setup = 'unset WATCHDOG_HARD_S WATCHDOG_SOFT_S; TIMEOUT="540s" HARD_TIMEOUT="4h" AUTOPILOT_HETERO_HARD_TIMEOUT="" _hetero_shortest_stop_seconds';
  assert.equal(runHelper(helperScript(normHetero, heteroHelper, setup)).out, '540');
  const envOnly = 'unset WATCHDOG_HARD_S WATCHDOG_SOFT_S TIMEOUT HARD_TIMEOUT; AUTOPILOT_HETERO_HARD_TIMEOUT="2h" _hetero_shortest_stop_seconds';
  assert.equal(runHelper(helperScript(normHetero, heteroHelper, envOnly)).out, '7200');
});

test('hetero helper fails when no limit is set at all (callers fall back to 14400)', () => {
  const setup = 'unset WATCHDOG_HARD_S WATCHDOG_SOFT_S TIMEOUT HARD_TIMEOUT AUTOPILOT_HETERO_HARD_TIMEOUT; _hetero_shortest_stop_seconds';
  const r = runHelper(helperScript(normHetero, heteroHelper, setup));
  assert.equal(r.out, '');
  assert.notEqual(r.rc, 0);
});

test('hetero helper in idle mode: the soft wall no longer bounds the run, only the hard cap', () => {
  // --idle-timeout supplied: the watchdog extends past the soft wall while
  // output bytes or CPU still move, so only the hard cap always ends the run.
  const idle = 'IDLE_TIMEOUT_SUPPLIED=1 WATCHDOG_HARD_S=14400 WATCHDOG_SOFT_S=540 TIMEOUT=540 HARD_TIMEOUT="" AUTOPILOT_HETERO_HARD_TIMEOUT="" _hetero_shortest_stop_seconds';
  assert.equal(runHelper(helperScript(normHetero, heteroHelper, idle)).out, '14400');
  // The local progress default extends the same way.
  const local = 'LOCAL_PROGRESS_DEFAULTS=1 WATCHDOG_HARD_S=2400 WATCHDOG_SOFT_S=540 TIMEOUT=540 HARD_TIMEOUT="" AUTOPILOT_HETERO_HARD_TIMEOUT="" _hetero_shortest_stop_seconds';
  assert.equal(runHelper(helperScript(normHetero, heteroHelper, local)).out, '2400');
  // A --hard-timeout alone does NOT switch the wall off: the wall fire at
  // --timeout still applies, so the wall still counts.
  const hardOnly = 'HARD_TIMEOUT="2h" WATCHDOG_HARD_S="" WATCHDOG_SOFT_S=300 TIMEOUT=300 IDLE_TIMEOUT_SUPPLIED=0 LOCAL_PROGRESS_DEFAULTS=0 AUTOPILOT_HETERO_HARD_TIMEOUT="" _hetero_shortest_stop_seconds';
  assert.equal(runHelper(helperScript(normHetero, heteroHelper, hardOnly)).out, '300');
});

test('author login budget: explicit hard cap wins, default is 3600, the idle limit never counts', () => {
  // Explicit --hard-timeout flag: its seconds.
  const flag = 'HARD_TIMEOUT_SUPPLIED=1 HARD_TIMEOUT="2h" AUTOPILOT_AUTHOR_HARD_TIMEOUT="" author_login_budget_seconds';
  assert.equal(runHelper(helperScript(normAuthor, authorHelper, flag)).out, '7200');
  // Explicit env cap: its seconds.
  const envOnly = 'HARD_TIMEOUT_SUPPLIED=0 HARD_TIMEOUT="" AUTOPILOT_AUTHOR_HARD_TIMEOUT="90m" author_login_budget_seconds';
  assert.equal(runHelper(helperScript(normAuthor, authorHelper, envOnly)).out, '5400');
  // No explicit cap: 3600 even though the resolved hard default is 4 h, and
  // the idle limit (AUTHOR_IDLE_S) and raw --timeout never shorten it.
  const def = 'HARD_TIMEOUT_SUPPLIED=0 HARD_TIMEOUT="" AUTOPILOT_AUTHOR_HARD_TIMEOUT="" AUTHOR_HARD_S=14400 AUTHOR_IDLE_S=300 TIMEOUT="5m" author_login_budget_seconds';
  assert.equal(runHelper(helperScript(normAuthor, authorHelper, def)).out, '3600');
  // Same answer before any resolution ran (early --check call site).
  const early = 'unset HARD_TIMEOUT_SUPPLIED HARD_TIMEOUT AUTHOR_HARD_S AUTHOR_IDLE_S; TIMEOUT="5m" AUTOPILOT_AUTHOR_HARD_TIMEOUT="" author_login_budget_seconds';
  assert.equal(runHelper(helperScript(normAuthor, authorHelper, early)).out, '3600');
});

test('normalize_timeout_seconds parses h and d suffixes', () => {
  for (const [input, want] of [['540', '540'], ['540s', '540'], ['9m', '540'], ['4h', '14400'], ['1d', '86400']]) {
    const file = path.join(SCRATCH, `norm-${Math.random().toString(36).slice(2)}.sh`);
    fs.writeFileSync(file, `${normHetero}\nnormalize_timeout_seconds ${JSON.stringify(input)}\n`);
    const r = cp.spawnSync('bash', [file], { encoding: 'utf8' });
    assert.equal(r.stdout.trim(), want, `normalize ${input}`);
  }
});

test('login gate end-to-end: 1 h remaining with a 540 s wall passes, 15 min refuses', () => {
  // Build a fake codex auth.json whose access_token JWT exp is offset seconds
  // from now; the gate runs with the helper's shortest stop (540) via the CLI.
  function fakeJwt(expSeconds) {
    const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    return `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ exp: expSeconds })}.FAKE-SIGNATURE-NOT-REAL`;
  }
  const root = fs.mkdtempSync(path.join(SCRATCH, 'gate-'));
  const writeAuth = (name, offsetSec) => {
    const p = path.join(root, name);
    fs.writeFileSync(p, JSON.stringify({
      auth_mode: 'chatgpt', OPENAI_API_KEY: null,
      tokens: { id_token: 'FAKE-ID-NOT-REAL', access_token: fakeJwt(Math.floor(Date.now() / 1000) + offsetSec), refresh_token: 'FAKE-REFRESH-NOT-REAL', account_id: 'FAKE-ACCOUNT-NOT-REAL' },
    }), { mode: 0o600 });
    return p;
  };
  const run = (src, dst) => cp.spawnSync(process.execPath, [LOGIN_COPY, '--kind', 'codex', '--src', src, '--dst', dst, '--hard-seconds', '540'], { encoding: 'utf8' });
  assert.equal(run(writeAuth('one-hour.json', 3600), path.join(root, 'out1.json')).status, 0);
  assert.equal(run(writeAuth('fifteen-min.json', 900), path.join(root, 'out2.json')).status, 2);
});

test('author gate end-to-end: 3600 s default admits 80 min and refuses 50; explicit 2h refuses 80; idle --timeout never admits 20', () => {
  // The composition dispatch-author.sh runs: --hard-seconds <author_login_budget_seconds>.
  // With no explicit cap the budget is 3600 (plus the gate's 10 min margin), so a
  // login with 50 min left is refused and 80 min passes; an explicit --hard-timeout
  // 2h budget refuses the 80 min login; and a bare idle --timeout 5m must NOT lower
  // the budget enough to admit a 20 min login (the pre-fix bug).
  const budgetOf = (setup) => runHelper(helperScript(normAuthor, authorHelper, setup)).out;
  const defaultBudget = budgetOf('HARD_TIMEOUT_SUPPLIED=0 HARD_TIMEOUT="" AUTOPILOT_AUTHOR_HARD_TIMEOUT="" AUTHOR_HARD_S=14400 AUTHOR_IDLE_S=300 TIMEOUT="5m" author_login_budget_seconds');
  assert.equal(defaultBudget, '3600');
  const twoHourBudget = budgetOf('HARD_TIMEOUT_SUPPLIED=1 HARD_TIMEOUT="2h" AUTOPILOT_AUTHOR_HARD_TIMEOUT="" author_login_budget_seconds');
  assert.equal(twoHourBudget, '7200');
  const idleOnlyBudget = budgetOf('HARD_TIMEOUT_SUPPLIED=0 HARD_TIMEOUT="" AUTOPILOT_AUTHOR_HARD_TIMEOUT="" AUTHOR_IDLE_S=300 TIMEOUT="5m" author_login_budget_seconds');
  assert.equal(idleOnlyBudget, '3600');

  const root = fs.mkdtempSync(path.join(SCRATCH, 'author-gate-'));
  const writeCreds = (name, remainMs) => {
    // seed-claude-config resolves <CLAUDE_CONFIG_DIR>/.credentials.json: one dir per case.
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'FAKE-ACCESS-NOT-REAL', refreshToken: 'FAKE-REFRESH-NOT-REAL', expiresAt: Date.now() + remainMs } }), { mode: 0o600 });
    return dir;
  };
  const check = (creds, budget) => cp.spawnSync(process.execPath, [SEED, '--check', '--hard-seconds', budget], {
    encoding: 'utf8',
    env: Object.assign({}, process.env, {
      CLAUDE_CONFIG_DIR: creds,
      HOME: root,
      CLAUDE_CODE_OAUTH_TOKEN: '',   // a token seat would bypass the file gate
      AUTOPILOT_TOKEN_SEAT: '',
    }),
  });
  assert.equal(check(writeCreds('fifty-min.json', 50 * 60 * 1000), defaultBudget).status, 2, 'default budget refuses a 50 min login');
  assert.equal(check(writeCreds('eighty-min.json', 80 * 60 * 1000), defaultBudget).status, 0, 'default budget admits an 80 min login');
  assert.equal(check(writeCreds('eighty-min-2h.json', 80 * 60 * 1000), twoHourBudget).status, 2, 'explicit 2h cap refuses an 80 min login');
  assert.equal(check(writeCreds('twenty-min-idle.json', 20 * 60 * 1000), idleOnlyBudget).status, 2, 'idle-only --timeout does not admit a 20 min login');
});
