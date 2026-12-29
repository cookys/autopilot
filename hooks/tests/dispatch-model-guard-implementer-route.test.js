#!/usr/bin/env node
process.env.AUTOPILOT_GATE_ASSUME_BLOCK = '1';
// Implementer default route (hooks/lib/implementer-route.js) through the real hook.
'use strict';

require('../../scripts/lib/test-git-env');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { implementerRoute, ROUTE_MARKER } = require('../lib/implementer-route.js');

const HOOK = process.env.HOOK_UNDER_TEST || path.join(__dirname, '..', 'dispatch-model-guard.js');
// Worker-role Agent/Task used to be denied by claude-worker-agent-block; that rule is deleted
// (operator ruling 2026-12-19, fleet 01MA7R9VKDB3BBTVEJJW4R13CZ). The gate-mode pin below is
// kept so this file stays independent of the gate table either way. It asserts the sonnet
// route, the opus Model-Reason sonnet downgrade, and that warn/ask do not rewrite.
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'impl-route-'));

// capacity.pace/1 fixture: pool name -> used_pct (fresh rows, dated now).
function paceFile(name, pools, generatedAt = new Date()) {
  const file = path.join(sandbox, `pace-${name}.json`);
  const reset = new Date(Date.now() + 48 * 3600e3).toISOString();
  const rows = Object.entries(pools).map(([pool, used]) => ({ pool, class: pool.startsWith('codex') ? 'scarce' : 'other', used_pct: used, expected_pct: 50, stale: false, reset_at: reset, hours_to_reset: 48, seen_at: new Date().toISOString(), status: 'ok' }));
  fs.writeFileSync(file, JSON.stringify({ schema: 'capacity.pace/1', generated_at: generatedAt.toISOString(), rows }));
  return file;
}

function run(toolInput, env = {}) {
  const r = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ tool_name: 'Agent', cwd: sandbox, tool_input: toolInput }),
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: sandbox, AUTOPILOT_PARENT_RUN_ID: 'impl-route-test', AUTOPILOT_ACCOUNTS_DIR: path.join(sandbox, 'accounts'), AUTOPILOT_STATE_DIR: path.join(sandbox, 'state'), AUTOPILOT_PACE_FILE: paceFile('default', { 'grok-cli': 18, 'codex A': 6, agy: 20 }), AUTOPILOT_GATE_MODE_CLAUDE_WORKER_AGENT_BLOCK: 'off', ...env },
  });
  assert.strictEqual(r.status, 0, r.stderr);
  return r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput : {};
}

const brief = (role, extra = '') => `Engine: sonnet | Role: ${role} | Lane: t | Size: S\nUsed-by: n/a test\nFleet-Task: 01ARZ3NDEKTSV4RRFFQ69G5FAV\n${extra}Write the code.`;
const warnCfg = path.join(sandbox, 'warn.md');
fs.writeFileSync(warnCfg, '- mode: warn\n');
const cases = [];
const t = (name, fn) => cases.push([name, fn]);

t('explicit sonnet implementer and foreman pass without rewriting', () => {
  for (const model of ['sonnet', ' Sonnet@agy ', 'claude-sonnet-4-5']) {
    for (const role of ['implementer', 'author', 'foreman']) {
      const input = { model, prompt: brief(role), description: 'unchanged' };
      const out = run(input);
      assert.notStrictEqual(out.permissionDecision, 'deny');
      assert.ok(!out.updatedInput, `${model} ${role} was rewritten`);
    }
  }
});
t('opus implementer without Model-Reason downgrades to sonnet with the route', () => {
  const out = run({ model: 'opus', prompt: brief('implementer').replace('Engine: sonnet', 'Engine: opus') });
  assert.notStrictEqual(out.permissionDecision, 'deny');
  assert.strictEqual(out.updatedInput.model, 'sonnet');
  assert.ok(out.updatedInput.prompt.includes(ROUTE_MARKER));
});
t('injects route and sonnet when no route', () => {
  const out = run({ model: 'haiku', prompt: brief('implementer') });
  assert.ok(out.updatedInput, 'no updatedInput');
  assert.strictEqual(out.updatedInput.model, 'sonnet');
  assert.ok(out.updatedInput.prompt.startsWith(brief('implementer')));
  assert.ok(out.updatedInput.prompt.includes(ROUTE_MARKER));
  assert.ok(out.updatedInput.prompt.includes('--fleet-task'));
});
t('injects on omitted model, author role, keeps other fields', () => {
  const out = run({ description: 'd', prompt: 'Role: author\nWrite tests.' });
  assert.strictEqual(out.updatedInput.model, 'sonnet');
  assert.strictEqual(out.updatedInput.description, 'd');
  assert.ok((out.updatedInput.prompt || '').includes(ROUTE_MARKER));
});
t('overrides another model', () => {
  const out = run({ model: 'haiku', prompt: brief('implementer').replace('sonnet', 'haiku') });
  assert.strictEqual((out.updatedInput || {}).model, 'sonnet');
});
t('idempotent', () => {
  const once = implementerRoute({ prompt: brief('implementer') });
  assert.strictEqual(implementerRoute(once), null);
  assert.ok(!run(once).updatedInput || run(once).updatedInput.prompt === once.prompt);
});
t('exception passes untouched', () => {
  assert.ok(!run({ model: 'sonnet', prompt: brief('implementer', 'Implementer-exception: 3D visual work\n') }).updatedInput);
});
t('empty exception reason does not count', () => {
  assert.ok(run({ model: 'haiku', prompt: brief('implementer', 'Implementer-exception:   \r\n') }).updatedInput);
});
t('read-only role and read-only subagent_type unaffected', () => {
  assert.ok(!run({ model: 'sonnet', prompt: brief('reviewer') }).updatedInput);
  assert.ok(!run({ model: 'sonnet', subagent_type: 'autopilot:probe', prompt: brief('implementer') }).updatedInput);
});
t('non-Claude chair or seat gets no route', () => {
  const prompt = brief('implementer');
  assert.ok(!run({ model: 'sonnet', prompt }, { AUTOPILOT_CHAIR_FAMILY: 'local' }).updatedInput);
  // A local seat cannot run a Claude-family model: it is rewritten to the seat's own model, and nothing else.
  assert.deepStrictEqual(run({ model: 'sonnet', prompt }, { ANTHROPIC_BASE_URL: 'http://127.0.0.1:1' }).updatedInput, { model: 'inherit', prompt });
});
t('malformed input fails open', () => {
  for (const bad of [null, 5, [], {}, { prompt: 7 }]) assert.strictEqual(implementerRoute(bad), null);
  assert.ok(!run({ model: 'sonnet' }).updatedInput);
});

// A git repo with a session-mode marker for it, as scripts/dispatch-author.sh check_session_mode_gate reads it.
function markerDir(level, repoRoot, ttlMs = 3600e3) {
  const dir = fs.mkdtempSync(path.join(sandbox, 'markers-'));
  fs.writeFileSync(path.join(dir, 's.json'), JSON.stringify({ level, repo_root: repoRoot, expires_at: new Date(Date.now() + ttlMs).toISOString() }));
  return dir;
}
spawnSync('git', ['init', '-q', sandbox]);
const root = fs.realpathSync(sandbox);

t('active l5/l6 marker for this repo: no injection', () => {
  for (const level of ['l5', 'l6']) {
    assert.ok(!run({ model: 'sonnet', prompt: brief('implementer') }, { AUTOPILOT_SESSION_MODE_DIR: markerDir(level, root) }).updatedInput);
  }
});
t('expired, l4 or other-repo marker still injects', () => {
  for (const dir of [markerDir('l5', root, -1000), markerDir('l4', root), markerDir('l6', '/nonexistent/repo')]) {
    assert.ok(run({ model: 'haiku', prompt: brief('implementer') }, { AUTOPILOT_SESSION_MODE_DIR: dir }).updatedInput);
    assert.strictEqual(fs.readdirSync(dir).length, 1, 'hook must not remove markers');
  }
});
t('brief that sets an l5/l6 marker itself: no injection', () => {
  assert.ok(!run({ model: 'sonnet', prompt: brief('implementer', 'First run session-mode.js set --level l5\n') }).updatedInput);
});
t('block says grok is read-only, separate prompt file, no re-delegation, no masking', () => {
  const block = run({ model: 'haiku', prompt: brief('implementer') }).updatedInput.prompt.slice(brief('implementer').length);
  for (const needle of ['read-only', 'empty directory', 'only returns text', 'separate prompt file', 'file contents', 'without this routing block', 'apply', 'Do not re-delegate', 'Agent']) {
    assert.ok(block.includes(needle), `block lacks: ${needle}`);
  }
  assert.ok(!/AUTOPILOT_SESSION_MODE_DIR|mask/i.test(block));
});
t('Engine header is rewritten to sonnet, rest of the line kept', () => {
  const prompt = brief('implementer').replace('Engine: sonnet', 'Engine: haiku');
  const out = run({ model: 'haiku', prompt }).updatedInput;
  assert.strictEqual(out.prompt.split('\n')[0], 'Engine: sonnet | Role: implementer | Lane: t | Size: S');
});
const opusBrief = (extra) => brief('implementer', 'Engine-Exception: d-0123abcd\n' + extra).replace('Engine: sonnet', 'Engine: opus');
const ledger = (name) => {
  const file = path.join(sandbox, name, 'brain-tier-dispatch.jsonl');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse) : [];
};
t('allowed opus brief runs sonnet and is not logged as opus', () => {
  const out = run({ model: 'opus', prompt: opusBrief('Model-Reason: design hard\nCost: opus ~ test\n') }, { AUTOPILOT_STATE_DIR: path.join(sandbox, 'led1') });
  assert.strictEqual(out.updatedInput.model, 'sonnet');
  assert.ok(out.updatedInput.prompt.startsWith('Engine: sonnet |'));
  assert.deepStrictEqual(ledger('led1').map((r) => r.model), ['sonnet']);
});
t('opus brief without Model-Reason downgrades to sonnet and is logged with downgraded', () => {
  const out = run({ model: 'opus', prompt: opusBrief('') }, { AUTOPILOT_STATE_DIR: path.join(sandbox, 'led2') });
  assert.notStrictEqual(out.permissionDecision, 'deny');
  assert.strictEqual(out.updatedInput.model, 'sonnet');
  const rows = ledger('led2');
  assert.deepStrictEqual(rows.map((r) => r.model), ['opus']);
  assert.strictEqual(rows[0].allowed, false);
  assert.strictEqual(rows[0].downgraded, 'sonnet');
});
t('warn mode keeps opus (no rewrite) and logs opus', () => {
  const out = run({ model: 'opus', prompt: opusBrief('Model-Reason: hard\n') }, { AUTOPILOT_STATE_DIR: path.join(sandbox, 'led3'), DISPATCH_GUARD_CONFIG_OVERRIDE: warnCfg });
  assert.ok(!out.updatedInput);
  assert.deepStrictEqual(ledger('led3').map((r) => r.model), ['opus']);
});
t('brief naming another runner route is left alone', () => {
  for (const line of ['Use scripts/dispatch-hetero.sh --runner local\n', 'Use scripts/dispatch-hetero.sh\n', 'Use scripts/dispatch-author.sh --runner codex\n', 'Use scripts/dispatch-author.sh --runner=agy\n']) {
    assert.ok(!run({ model: 'sonnet', prompt: brief('implementer', line) }).updatedInput, line);
  }
});

const routeFor = (pools, { lane = 'autopilot', env = {}, name = 'p' } = {}) => run(
  { model: 'haiku', prompt: brief('implementer').replace('Lane: t', `Lane: ${lane}`) },
  { AUTOPILOT_PACE_FILE: paceFile(name, pools), ...env },
).updatedInput.prompt;

t('pool: grok with headroom is chosen, reason carries the reading', () => {
  const block = routeFor({ 'grok-cli': 18, 'codex A': 6, agy: 20 });
  assert.ok(block.includes('--runner grok --model grok-4.7 --effort low --fleet-task'), block);
  assert.ok(/Implementer-route-reason: grok: pool grok-cli used 18%/.test(block), block);
});
t('pool: grok exhausted -> codex, then agy', () => {
  const codex = routeFor({ 'grok-cli': 97, 'codex A': 6, agy: 20 });
  assert.ok(codex.includes('--runner codex --model gpt-6.1-terra --effort low'), codex);
  assert.ok(codex.includes('grok: over ceiling, used 97%'), codex);
  const agy = routeFor({ 'grok-cli': 97, 'codex A': 90, agy: 20 });
  assert.ok(agy.includes('--runner agy --model gemini-helium-low --effort low'), agy);
});
t('pool: all exhausted -> labelled sonnet fallback, no rail command', () => {
  const block = routeFor({ 'grok-cli': 97, 'codex A': 90, agy: 88, glm: 99 });
  assert.ok(block.includes('Implementer-route: sonnet (FALLBACK'), block);
  assert.ok(!block.includes('--runner'), block);
});
t('pool: private lane excludes a restricted engine that has headroom', () => {
  const block = routeFor({ kimi: 1, glm: 1, 'grok-cli': 97, 'codex A': 90, agy: 88 }, { lane: 'private-demo' });
  assert.ok(/glm: data-class refuses glm-[\d.]+ on lane private-demo/.test(block), block);
  assert.ok(/kimi: data-class refuses/.test(block), block);
  assert.ok(block.includes('sonnet (FALLBACK'), block);
});
t('pool: an exhausted 5-hour window skips the engine', () => {
  const file = paceFile('five-hour', { 'grok-cli': 20, 'codex A': 6 });
  const pace = JSON.parse(fs.readFileSync(file, 'utf8'));
  pace.rows[0].five_hour = { used_pct: 100, state: 'exhausted' };
  fs.writeFileSync(file, JSON.stringify(pace));
  const out = routeFor({}, { env: { AUTOPILOT_PACE_FILE: file } });
  assert.ok(out.includes('grok: 5-hour window used 100%') && out.includes('--runner codex'), out);
});

t('pool: a reading older than 60 minutes or undated claims no headroom', () => {
  const old = paceFile('hour-old', { 'grok-cli': 18 }, new Date(Date.now() - 2 * 3600 * 1000));
  const aged = routeFor({}, { env: { AUTOPILOT_PACE_FILE: old } });
  assert.ok(aged.includes('pace reading stale') && aged.includes('FALLBACK'), aged);
  const undated = JSON.parse(fs.readFileSync(old, 'utf8'));
  delete undated.generated_at;
  fs.writeFileSync(old, JSON.stringify(undated));
  const none = routeFor({}, { env: { AUTOPILOT_PACE_FILE: old } });
  assert.ok(none.includes('FALLBACK'), none);
});

t('pool: missing, stale or unread reading claims no headroom', () => {
  const missing = routeFor({}, { env: { AUTOPILOT_PACE_FILE: path.join(sandbox, 'absent.json') } });
  assert.ok(missing.includes('pool not read: pace reading missing'), missing);
  const old = paceFile('old', { 'grok-cli': 1 }, new Date(Date.now() - 48 * 3600e3));
  const stale = routeFor({}, { env: { AUTOPILOT_PACE_FILE: old } });
  assert.ok(stale.includes('pace reading stale') && stale.includes('FALLBACK'), stale);
  const unread = routeFor({ 'codex A': 6 });
  assert.ok(unread.includes('--runner codex') && unread.includes('grok: unknown'), unread);
});
t('pool: qualified file narrows the candidates', () => {
  const file = path.join(sandbox, 'qualified.json');
  fs.writeFileSync(file, JSON.stringify({ schema: 'autopilot.qualified/1', rows: [{ engine: 'gpt-6.1-terra', runner: 'codex', role: 'implementer', result: 'pass' }] }));
  const block = routeFor({ 'grok-cli': 1, 'codex A': 6 }, { env: { AUTOPILOT_QUALIFIED_FILE: file } });
  assert.ok(block.includes('--runner codex'), block);
});
t('pool: choice and reason land in the dispatch usage ledger', () => {
  const state = path.join(sandbox, 'led-pool');
  routeFor({ 'grok-cli': 18 }, { env: { AUTOPILOT_STATE_DIR: state } });
  const file = fs.readdirSync(state).find((n) => /^dispatch-usage-\d{6}\.jsonl$/.test(n));
  const rows = fs.readFileSync(path.join(state, file), 'utf8').trim().split('\n').map(JSON.parse);
  const entry = rows.flatMap((r) => r.fallbacks)[0];
  assert.strictEqual(entry.model, 'grok-4.7');
  assert.ok(entry.reason.includes('used 18%'), entry.reason);
});

let failed = 0;
for (const [name, fn] of cases) {
  try { fn(); console.log(`ok - ${name}`); } catch (e) { failed++; console.log(`not ok - ${name}: ${e.message.split('\n')[0]}`); }
}
fs.rmSync(sandbox, { recursive: true, force: true });
console.log(`${cases.length - failed}/${cases.length} passed`);
process.exit(failed ? 1 : 0);
