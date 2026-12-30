'use strict';
// open-decision damaged card files: a broken card file is reported (stderr + exit 19), never read as
// "no such card" / "no open decision", and never overwritten — a rewrite first renames it to
// <name>.damaged-<UTC>. Sandbox HOME + a fresh git repo per case; only paths this file created are removed.
process.env.AUTOPILOT_CARD_PREGATE = 'off';
process.env.AUTOPILOT_ALLOW_SCRATCH_CARD = '1'; // library calls run in-process, not under s.env
process.env.AUTOPILOT_CARD_NOTIFY = 'off';
require('./lib/test-git-env.js');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const OD = path.join(__dirname, 'open-decision.js');
const { scanScopeFile, scopeFileHasLive } = require('../src/status/scope-key');
const { readDecision, hasOpenDecision } = require('../src/status/decision-input');
const { measure } = require('./checkpoint-coverage.js');

function makeRepo() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'od-dmg-home-'));
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'od-dmg-repo-'));
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: repo }).status, 0);
  const env = { ...process.env, HOME: home, AUTOPILOT_ALLOW_SCRATCH_CARD: '1', AUTOPILOT_RUNS_WATCH_AUTOSTART: '0', AUTOPILOT_CARD_NOTIFY: 'off', AUTOPILOT_PROBE_CACHE: '0' };
  // A stub fleet that positively reports "no decision subcommand", so withdraw/claim paths take the no-courier
  // local-only branch instead of the host's real courier (and never wait out claim retries).
  const fleetStub = path.join(home, 'fleet-stub');
  fs.writeFileSync(fleetStub, '#!/bin/sh\nprintf "usage: fleet <command>\\n  fleet task show\\n"\n', { mode: 0o755 });
  env.AUTOPILOT_FLEET_BIN = fleetStub;
  for (const k of ['AUTOPILOT_SESSION_ID', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_SESSION_ID', 'CODEX_THREAD_ID', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'FLEET_ADDRESS', 'AUTOPILOT_FLEET_ADDRESS', 'FLEET_BIN', 'AUTOPILOT_ROOT_RUN_ID']) delete env[k];
  return {
    home, repo, env,
    run(args) { return spawnSync(process.execPath, [OD, ...args], { env, encoding: 'utf8' }); },
    dir() { return path.join(repo, '.git', 'autopilot', 'decisions'); },
    common() { return path.join(repo, '.git'); },
    writeGood(name, entries) {
      fs.mkdirSync(this.dir(), { recursive: true, mode: 0o700 });
      const root = name.replace(/\.json$/, '').includes('--') ? name.split('--').slice(1).join('--') : null;
      const body = { schema: 'autopilot.decision/2', root_run_id: root || null, repo_identity: `git-common-dir:${this.common()}`, project_key: projectKey(this.repo), decisions: entries };
      fs.writeFileSync(path.join(this.dir(), name), `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 });
      return body;
    },
    writeRaw(name, text) { fs.mkdirSync(this.dir(), { recursive: true, mode: 0o700 }); fs.writeFileSync(path.join(this.dir(), name), text, { mode: 0o600 }); },
    names() { return fs.existsSync(this.dir()) ? fs.readdirSync(this.dir()) : []; },
    cleanup() { fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(repo, { recursive: true, force: true }); },
  };
}
function projectKey(repo) {
  const { scopeFromCwd } = require('../src/status/project-key');
  return scopeFromCwd(repo).project_key;
}
const goodEntry = (id, question, extra = {}) => ({ id, question, background: null, options: null, recommendation: null, why: null, blocks: null, not_authorized: null, source: 'test', opened_at: '2026-12-01T00:00:00.000Z', opened_by_session: null, status: 'open', category: 'goal', executor: 'ns/courier/member', ...extra });
const goodName = (s) => `${projectKey(s.repo)}.json`;
const DAMAGED = 'open-decision: 卡檔損壞：';

test('1. one good + one truncated: show lists the good card, names the damaged file, exit 19; --json carries damaged', () => {
  const s = makeRepo();
  try {
    const key = projectKey(s.repo);
    s.writeGood(`${key}.json`, [goodEntry('d-good0001', 'Good card?')]);
    const badFile = `${key}--root-a.json`;
    const truncated = JSON.stringify({ schema: 'autopilot.decision/2', root_run_id: 'root-a', repo_identity: `git-common-dir:${s.common()}`, project_key: key, decisions: [{ id: 'd-lost0002', question: 'Lost card?' }] }).slice(0, 60);
    s.writeRaw(badFile, truncated);
    const r = s.run(['show', '--cwd', s.repo]);
    assert.equal(r.status, 19, r.stderr);
    assert.match(r.stdout, /d-good0001/);
    assert.match(r.stderr, new RegExp(`${DAMAGED.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}${badFile}`));
    assert.match(r.stderr, /不是完整的 JSON/);
    const j = s.run(['show', '--json', '--cwd', s.repo]);
    assert.equal(j.status, 19, j.stderr);
    const out = JSON.parse(j.stdout);
    assert.deepEqual(out.decisions.map((e) => e.id), ['d-good0001']);
    assert.equal(out.damaged.length, 1);
    assert.equal(out.damaged[0].file, badFile);
    assert.equal(typeof out.damaged[0].error, 'string');
  } finally { s.cleanup(); }
});

test('2. only a damaged file: no "no open decision", exit 19, damage line on stderr', () => {
  const s = makeRepo();
  try {
    s.writeRaw(goodName(s), '{"schema":"autopilot.decision/2","decisions":[{"id":"d-lost0002"');
    const r = s.run(['show', '--cwd', s.repo]);
    assert.equal(r.status, 19, r.stderr);
    assert.doesNotMatch(r.stdout, /no open decision/);
    assert.match(r.stderr, /卡檔損壞/);
  } finally { s.cleanup(); }
});

test('3. show --id in a damaged file: exit 19, no "no such decision"; good card: exit 0 with damage line', () => {
  const s = makeRepo();
  try {
    const key = projectKey(s.repo);
    s.writeGood(`${key}.json`, [goodEntry('d-good0001', 'Good card?')]);
    s.writeRaw(`${key}--root-a.json`, '{"schema":"autopilot.decision/2","decisions":[{"id":"d-lost0002","question":"Lost card?"}]');
    const bad = s.run(['show', '--id', 'd-lost0002', '--cwd', s.repo]);
    assert.equal(bad.status, 19, bad.stderr);
    assert.doesNotMatch(bad.stdout, /no such decision/);
    assert.match(bad.stderr, /卡檔損壞/);
    assert.match(bad.stderr, /可能在損壞的檔裡/);
    const good = s.run(['show', '--id', 'd-good0001', '--cwd', s.repo]);
    assert.equal(good.status, 0, good.stderr);
    assert.match(good.stdout, /d-good0001/);
    assert.match(good.stderr, /卡檔損壞/);
  } finally { s.cleanup(); }
});

test('4. empty (0-byte / whitespace) files are no card, not damaged: show / close --answer / open behave like 8d27cb2ef and open leaves no .damaged-*', () => {
  const s = makeRepo();
  try {
    const key = projectKey(s.repo);
    const target = path.join(s.dir(), goodName(s));
    // scanScopeFile: empty -> null (a foreign / absent file, never damage); scopeFileHasLive agrees (false)
    for (const text of ['', '   \n\t']) {
      for (const n of s.names()) if (n.endsWith('.json')) fs.unlinkSync(path.join(s.dir(), n));
      s.writeRaw(goodName(s), text);
      const scanned = scanScopeFile(target, { schema: 'autopilot.decision/2', projectKey: key, identity: `git-common-dir:${s.common()}` });
      assert.equal(scanned, null, JSON.stringify({ text, scanned }));
      assert.equal(scopeFileHasLive(target), false, text);
      // show: "no open decision" rc 1, no damage line (8d27cb2ef behaviour)
      const show = s.run(['show', '--cwd', s.repo]);
      assert.equal(show.status, 1, `${show.stdout}${show.stderr}`);
      assert.match(show.stdout, /no open decision/);
      assert.doesNotMatch(show.stderr, /卡檔損壞/);
      // close --answer: "not open" rc 0 (8d27cb2ef behaviour, not 19)
      const close = s.run(['close', '--id', 'd-none0001', '--answer', 'yes', '--cwd', s.repo]);
      assert.equal(close.status, 0, close.stderr);
      assert.match(close.stdout, /not open/);
      assert.doesNotMatch(close.stderr, /卡檔損壞/);
    }
    // open over an empty file: writes the new card in place, preserves nothing, exit 0
    s.writeRaw(goodName(s), '');
    const open = s.run(['open', '--cwd', s.repo, '--category', 'goal', '--executor', 'ns/courier/member', '--title', '空檔後開卡？', '--question', '空檔後開卡成功？', '--option', 'yes', '--option', 'no', '--recommendation', 'yes']);
    assert.equal(open.status, 0, open.stderr);
    assert.equal(s.names().filter((n) => n.includes('.damaged-')).length, 0, s.names().join(','));
    assert.equal(scopeFileHasLive(target), true);
    const after = s.run(['show', '--cwd', s.repo]);
    assert.equal(after.status, 0, after.stderr);
    assert.match(after.stdout, /空檔後開卡成功/);
    assert.doesNotMatch(after.stderr, /卡檔損壞/);
  } finally { s.cleanup(); }
});

test('4b. [], null, and schema-correct-but-decisions-not-array files are still damaged', () => {
  const s = makeRepo();
  try {
    const key = projectKey(s.repo);
    const cases = { array: '[]', null: 'null', badDecisions: `{"schema":"autopilot.decision/2","root_run_id":null,"repo_identity":"git-common-dir:${s.common()}","project_key":"${key}","decisions":{}}` };
    for (const [name, text] of Object.entries(cases)) {
      for (const n of s.names()) if (n.endsWith('.json')) fs.unlinkSync(path.join(s.dir(), n));
      s.writeRaw(goodName(s), text);
      const scanned = scanScopeFile(path.join(s.dir(), goodName(s)), { schema: 'autopilot.decision/2', projectKey: key, identity: `git-common-dir:${s.common()}` });
      assert.equal(scanned.damaged, true, name);
      const r = s.run(['show', '--cwd', s.repo]);
      assert.equal(r.status, 19, `${name}: ${r.stderr}`);
      assert.match(r.stderr, /卡檔損壞/, name);
    }
  } finally { s.cleanup(); }
});

test('5. foreign project_key and foreign schema files are not damaged: silent, exit unchanged', () => {
  const s = makeRepo();
  try {
    const key = projectKey(s.repo);
    s.writeGood(goodName(s), [goodEntry('d-good0001', 'Good card?')]);
    s.writeRaw(`${key}--other-root.json`, JSON.stringify({ schema: 'autopilot.decision/2', root_run_id: 'other-root', repo_identity: `git-common-dir:${s.common()}`, project_key: 'someone-else', decisions: [goodEntry('d-foreign1', 'Foreign?')] }));
    s.writeRaw(`${key}--weird.json`, JSON.stringify({ schema: 'other/1', root_run_id: 'weird', repo_identity: 'x', project_key: key, decisions: 'nope' }));
    const r = s.run(['show', '--cwd', s.repo]);
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stderr, /卡檔損壞/);
    assert.match(r.stdout, /d-good0001/);
    assert.doesNotMatch(r.stdout, /d-foreign1/);
  } finally { s.cleanup(); }
});

test('6. openDecision on a damaged target: original bytes preserved in .damaged-*, new file only has the new card', () => {
  const s = makeRepo();
  try {
    const key = projectKey(s.repo);
    const truncated = '{"schema":"autopilot.decision/2","decisions":[{"id":"d-lost0002","question":"Lost card?"}';
    s.writeRaw(goodName(s), truncated);
    const od = require(OD);
    const r = od.openDecision({ cwd: s.repo, question: 'New card?', options: [{ label: 'yes' }, { label: 'no' }], executor: 'ns/courier/member', category: 'goal' });
    assert.equal(r.status, 'ok', JSON.stringify(r));
    const preserved = s.names().filter((n) => n.includes('.damaged-'));
    assert.equal(preserved.length, 1, s.names().join(','));
    assert.equal(fs.readFileSync(path.join(s.dir(), preserved[0]), 'utf8'), truncated);
    const after = s.run(['show', '--cwd', s.repo]);
    assert.equal(after.status, 0, after.stderr);
    assert.match(after.stdout, new RegExp(r.id));
    assert.doesNotMatch(after.stderr, /卡檔損壞/);
    const r2 = od.openDecision({ cwd: s.repo, question: 'Second card?', options: [{ label: 'yes' }, { label: 'no' }], executor: 'ns/courier/member', category: 'goal' });
    assert.equal(r2.status, 'ok', JSON.stringify(r2));
    assert.equal(s.names().filter((n) => n.includes('.damaged-')).length, 1, 'second open must not preserve again');
  } finally { s.cleanup(); }
});

test('7. two concurrent opens on one damaged file: one .damaged-*, both new cards, nothing lost', () => {
  const s = makeRepo();
  try {
    const key = projectKey(s.repo);
    const truncated = '{"schema":"autopilot.decision/2","decisions":[{"id":"d-lost0002","question":"Lost card?"}';
    s.writeRaw(goodName(s), truncated);
    const child = `const od=require(${JSON.stringify(OD)});const r=od.openDecision({cwd:${JSON.stringify(s.repo)},question:process.argv[1],options:[{label:'yes'},{label:'no'}],executor:'ns/courier/member',category:'goal'});process.stdout.write(JSON.stringify(r));`;
    const [a, b] = ['First concurrent?', 'Second concurrent?'].map((q) => spawnSync(process.execPath, ['-e', child, q], { env: s.env, encoding: 'utf8' }));
    assert.equal(JSON.parse(a.stdout).status, 'ok', a.stdout + a.stderr);
    assert.equal(JSON.parse(b.stdout).status, 'ok', b.stdout + b.stderr);
    const preserved = s.names().filter((n) => n.includes('.damaged-'));
    assert.equal(preserved.length, 1, s.names().join(','));
    assert.equal(fs.readFileSync(path.join(s.dir(), preserved[0]), 'utf8'), truncated);
    const show = s.run(['show', '--cwd', s.repo]);
    assert.equal(show.status, 0, show.stderr);
    assert.match(show.stdout, /First concurrent/);
    assert.match(show.stdout, /Second concurrent/);
  } finally { s.cleanup(); }
});

test('8. close --id on a good card works; missing target with a damaged file: 19 and every file unchanged', () => {
  const s = makeRepo();
  try {
    const key = projectKey(s.repo);
    s.writeGood(goodName(s), [goodEntry('d-good0001', 'Good card?')]);
    s.writeRaw(`${key}--root-a.json`, '{"schema":"autopilot.decision/2","decisions":[{"id":"d-lost0002"');
    const before = Object.fromEntries(s.names().map((n) => [n, fs.readFileSync(path.join(s.dir(), n), 'utf8')]));
    const missing = s.run(['close', '--id', 'd-lost0002', '--cwd', s.repo, '--withdraw', 'test', '--by', 'ns/courier/member']);
    assert.equal(missing.status, 19, missing.stderr);
    assert.deepEqual(Object.fromEntries(s.names().map((n) => [n, fs.readFileSync(path.join(s.dir(), n), 'utf8')])), before);
    const ok = s.run(['close', '--id', 'd-good0001', '--cwd', s.repo, '--withdraw', 'test', '--by', 'ns/courier/member']);
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stderr, /卡檔損壞/);
  } finally { s.cleanup(); }
});

test('9. dueSweep: good due card still fires with a damaged file present; CLI exit 0', () => {
  const s = makeRepo();
  try {
    const key = projectKey(s.repo);
    s.writeGood(goodName(s), [goodEntry('d-due00001', 'Due card?', { due_at: '2020-01-01T00:00:00.000Z' })]);
    s.writeRaw(`${key}--root-a.json`, '{"schema":"autopilot.decision/2","decisions":[');
    const od = require(OD);
    const damaged = [];
    const fired = od.dueSweep({ dir: s.dir(), projectKey: key, identity: `git-common-dir:${s.common()}`, nowMs: Date.parse('2026-12-01T00:00:00.000Z'), damaged });
    assert.deepEqual(fired.map((d) => d.id), ['d-due00001']);
    assert.equal(damaged.length, 1);
    // A second sweep does not re-fire (state recorded), but still reports damage and exits 0.
    const r = s.run(['due-sweep', '--cwd', s.repo]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /卡檔損壞/);
  } finally { s.cleanup(); }
});

test('10. decision-input: good card still listed with damaged attached; clean read byte-identical; all damaged -> null', () => {
  const s = makeRepo();
  try {
    const key = projectKey(s.repo);
    s.writeGood(goodName(s), [goodEntry('d-good0001', 'Good card?')]);
    const clean = readDecision({ commonDir: s.common(), key, identity: `git-common-dir:${s.common()}`, nowMs: Date.parse('2026-12-01T00:00:00.000Z'), liveBase: null });
    assert.deepEqual(Object.keys(clean), ['value', 'sha256', 'file']);
    assert.deepEqual(clean.value.map((v) => v.id), ['d-good0001']);
    const cleanSha = clean.sha256;
    s.writeRaw(`${key}--root-a.json`, '{"schema":"autopilot.decision/2","decisions":[{"id":"d-lost0002"');
    const mixed = readDecision({ commonDir: s.common(), key, identity: `git-common-dir:${s.common()}`, nowMs: Date.parse('2026-12-01T00:00:00.000Z'), liveBase: null });
    assert.deepEqual(mixed.value.map((v) => v.id), ['d-good0001']);
    assert.equal(mixed.sha256, cleanSha, 'good-file hash unchanged by the damaged sibling');
    assert.equal(mixed.damaged.length, 1);
    assert.equal(mixed.damaged[0].file, path.join(s.dir(), `${key}--root-a.json`));
    assert.equal(hasOpenDecision({ identity: `git-common-dir:${s.common()}`, key, nowMs: Date.parse('2026-12-01T00:00:00.000Z') }), true, 'the good card is visible');
    fs.unlinkSync(path.join(s.dir(), goodName(s)));
    // all damaged: the normal shape with an empty value and the damaged list — damage stays visible, but this is not "has cards"
    const allBad = readDecision({ commonDir: s.common(), key, identity: `git-common-dir:${s.common()}`, nowMs: Date.parse('2026-12-01T00:00:00.000Z'), liveBase: null });
    assert.deepEqual(Object.keys(allBad).sort(), ['damaged', 'file', 'sha256', 'value']);
    assert.deepEqual(allBad.value, []);
    assert.equal(allBad.file, null);
    assert.equal(allBad.damaged.length, 1);
    assert.equal(hasOpenDecision({ identity: `git-common-dir:${s.common()}`, key, nowMs: Date.parse('2026-12-01T00:00:00.000Z') }), false, 'damaged-only must not read as has cards');
    // a store with no file at all is still null, damaged absent
    fs.unlinkSync(path.join(s.dir(), `${key}--root-a.json`));
    assert.equal(readDecision({ commonDir: s.common(), key, identity: `git-common-dir:${s.common()}`, nowMs: Date.parse('2026-12-01T00:00:00.000Z'), liveBase: null }), null);
  } finally { s.cleanup(); }
});

test('11. scopeFileHasLive returns true for a damaged file, false for a missing one', () => {
  const s = makeRepo();
  try {
    const key = projectKey(s.repo);
    s.writeRaw(goodName(s), '{"schema":"autopilot.decision/2","decisions":[{"id":"d-lost0002"');
    assert.equal(scopeFileHasLive(path.join(s.dir(), goodName(s))), true);
    assert.equal(scopeFileHasLive(path.join(s.dir(), 'missing.json')), false);
  } finally { s.cleanup(); }
});

test('12. advisory-relay and permission-block hooks: identical exit/output with and without a damaged file', () => {
  const s = makeRepo();
  try {
    const key = projectKey(s.repo);
    const payload = JSON.stringify({ session_id: 'dmg-sess', hook_event_name: 'UserPromptSubmit', prompt: 'hello', cwd: s.repo });
    const runHook = (hook) => spawnSync(process.execPath, [path.join(__dirname, '..', 'hooks', hook)], { input: payload, env: { ...s.env, CLAUDE_PLUGIN_ROOT: path.join(__dirname, '..'), AUTOPILOT_RUNS_WATCH_AUTOSTART: '0', AUTOPILOT_AWAITING_OWNER: '0' }, encoding: 'utf8' });
    s.writeGood(goodName(s), [goodEntry('d-good0001', 'Good card?')]);
    const clean = runHook('advisory-relay.js');
    assert.equal(clean.status, 0, clean.stderr);
    s.writeRaw(`${key}--root-a.json`, '{"schema":"autopilot.decision/2","decisions":[');
    const damaged = runHook('advisory-relay.js');
    assert.equal(damaged.status, clean.status);
    assert.equal(damaged.stdout, clean.stdout);
    // permission-block-lib is a library: closeOrphanCards must not throw and must leave files alone when damaged
    const lib = require('../hooks/permission-block-lib.js');
    const before = fs.readFileSync(path.join(s.dir(), goodName(s)), 'utf8');
    lib.closeOrphanCards(s.repo, 'dmg-sess');
    assert.equal(fs.readFileSync(path.join(s.dir(), goodName(s)), 'utf8'), before);
  } finally { s.cleanup(); }
});

test('12b. decision-answer: no throw with a damaged file; unknown id keeps its own not-found shape', () => {
  const s = makeRepo();
  try {
    const key = projectKey(s.repo);
    s.writeGood(goodName(s), [goodEntry('d-good0001', 'Good card?')]);
    s.writeRaw(`${key}--root-a.json`, '{"schema":"autopilot.decision/2","decisions":[');
    const da = require('../scripts/lib/decision-answer.js');
    assert.equal(da.listCards(s.repo).length, 1);
    const r = da.answerCard({ cwd: s.repo, id: 'd-lost0002', freeText: 'yes' });
    assert.equal(r.ok, false);
    assert.equal(r.exit, 4); // its own table: not_found, not 19
  } finally { s.cleanup(); }
});

test('13. H: checkpoint-coverage counts good cards even when list exits 19', () => {
  const s = makeRepo();
  try {
    const handoff = require('./lib/compaction-handoff.js');
    const t0 = Date.parse('2026-12-01T00:00:00.000Z');
    const saved = process.env.AUTOPILOT_LIVE_DIR;
    process.env.AUTOPILOT_LIVE_DIR = s.home;
    try {
      handoff.recordCoverage({ sessionId: 'dmg-cov', text: 'checkpoint names nothing', now: t0 });
      const key = projectKey(s.repo);
      s.writeGood(goodName(s), [goodEntry('d-good0001', 'Good card?', { opened_at: '2026-12-01T00:10:00.000Z' })]);
      s.writeRaw(`${key}--root-a.json`, '{"schema":"autopilot.decision/2","decisions":[');
      const res = measure({ session: 'dmg-cov', now: t0 + 30 * 60 * 1000, cwd: s.repo });
      assert.equal(res.orphans.c, 1, JSON.stringify(res));
      assert.deepEqual(res.items.filter((i) => i.kind === 'c').map((i) => i.id), ['d-good0001']);
    } finally { if (saved === undefined) delete process.env.AUTOPILOT_LIVE_DIR; else process.env.AUTOPILOT_LIVE_DIR = saved; }
  } finally { s.cleanup(); }
});

// The card's own text is the marker: a truncated file makes some Node builds quote the source in the parse error, and
// the damaged message must carry a fixed string instead — no output may echo the file's content back.
const MARKER = 'd-MARK7Q-private-note';

test('14. the damaged message never carries card content: show, show --json and open keep the marker out of stdout and stderr', () => {
  const s = makeRepo();
  try {
    const key = projectKey(s.repo);
    s.writeGood(goodName(s), [goodEntry('d-good0001', 'Good card?')]);
    s.writeRaw(`${key}--root-a.json`, `{"schema":"autopilot.decision/2","root_run_id":"root-a","decisions":[{"id":"${MARKER}","question":"secret ${MARKER}?"}`);
    const outputs = [];
    const show = s.run(['show', '--cwd', s.repo]);
    outputs.push([show.stdout, show.stderr]);
    const showJson = s.run(['show', '--json', '--cwd', s.repo]);
    outputs.push([showJson.stdout, showJson.stderr]);
    assert.equal(showJson.status, 19, showJson.stderr);
    const open = s.run(['open', '--cwd', s.repo, '--category', 'goal', '--executor', 'ns/courier/member', '--title', '壞檔後開卡？', '--question', '壞檔後開卡成功？', '--option', 'yes', '--option', 'no', '--recommendation', 'yes']);
    outputs.push([open.stdout, open.stderr]);
    assert.equal(open.status, 0, open.stderr);
    for (const [out, err] of outputs) {
      assert.doesNotMatch(out, new RegExp(MARKER));
      assert.doesNotMatch(err, new RegExp(MARKER));
    }
    // the damage is still named, with the fixed reason only
    assert.match(showJson.stderr, /卡檔損壞/);
    assert.match(showJson.stderr, /不是完整的 JSON/);
  } finally { s.cleanup(); }
});

test('15. show --json with only damaged files: valid JSON, empty decisions, the damaged list, exit 19', () => {
  const s = makeRepo();
  try {
    const key = projectKey(s.repo);
    s.writeRaw(goodName(s), '{"schema":"autopilot.decision/2","decisions":[{"id":"d-lost0002"}');
    const j = s.run(['show', '--json', '--cwd', s.repo]);
    assert.equal(j.status, 19, j.stderr);
    const out = JSON.parse(j.stdout); // must parse: the pane reads it as the store's own view
    assert.deepEqual(out.decisions, []);
    assert.equal(out.damaged.length, 1);
    assert.equal(out.damaged[0].file, goodName(s));
    assert.equal(typeof out.damaged[0].error, 'string');
  } finally { s.cleanup(); }
});

test('16. open on a damaged file whose rename fails: nothing written, original bytes kept', () => {
  const s = makeRepo();
  try {
    const truncated = '{"schema":"autopilot.decision/2","decisions":[{"id":"d-lost0002"}';
    s.writeRaw(goodName(s), truncated);
    const od = require(OD);
    // Only the preserve-rename (file -> <file>.damaged-<stamp>) fails; every other rename (the atomic write's
    // tmp -> target) goes through. If open-decision ever stopped refusing on a failed preserve and wrote anyway,
    // the write itself would now succeed and the assertions below would go red — an all-renames-fail stub
    // cannot tell "the guard refused" from "the write broke too".
    const origRename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (String(to).includes('.damaged-')) throw Object.assign(new Error('rename boom'), { code: 'EBOOM' });
      return origRename(from, to);
    };
    let r;
    try {
      r = od.openDecision({ cwd: s.repo, question: 'New card?', options: [{ label: 'yes' }, { label: 'no' }], executor: 'ns/courier/member', category: 'goal' });
    } finally { fs.renameSync = origRename; }
    assert.equal(r.status, 'error', JSON.stringify(r));
    assert.equal(fs.readFileSync(path.join(s.dir(), goodName(s)), 'utf8'), truncated, 'original file untouched');
    assert.equal(s.names().filter((n) => n.includes('.damaged-')).length, 0, s.names().join(','));
    const after = s.run(['show', '--cwd', s.repo]);
    assert.equal(after.status, 19, after.stderr); // still the damaged file: the new card never landed
    assert.doesNotMatch(after.stdout, /New card/);
  } finally { s.cleanup(); }
});

test('17. backfill --apply on a damaged target: the damaged file is preserved first, the record lands in the new file', () => {
  const s = makeRepo();
  try {
    const truncated = '{"schema":"autopilot.decision/2","decisions":[{"id":"d-lost0002"}';
    s.writeRaw(goodName(s), truncated);
    const from = path.join(s.home, 'bf.jsonl');
    fs.writeFileSync(from, `${JSON.stringify({ id: 'd-back0001', question: '補回的卡?', answer: '是', closed_at: '2026-12-01T00:00:00.000Z' })}\n`);
    const r = s.run(['backfill', '--from', from, '--apply', '--cwd', s.repo]);
    assert.equal(r.status, 0, r.stderr);
    const preserved = s.names().filter((n) => n.includes('.damaged-'));
    assert.equal(preserved.length, 1, s.names().join(','));
    assert.equal(fs.readFileSync(path.join(s.dir(), preserved[0]), 'utf8'), truncated);
    const after = s.run(['show', '--all', '--cwd', s.repo]);
    assert.equal(after.status, 0, after.stderr);
    assert.match(after.stdout, /d-back0001/);
  } finally { s.cleanup(); }
});

test('13. advisory-relay closes both cards when reply card lines are separated by blank lines (01MB34RQ)', () => {
  const s = makeRepo();
  try {
    // no executor: the relay closes these itself (a card with an executor waits for the courier)
    s.writeGood(goodName(s), ['d-0000aaa1', 'd-0000aaa2'].map((id, i) => { const e = goodEntry(id, ['One?', 'Two?'][i]); delete e.executor; return e; }));
    const prompt = '[待決回覆]\n\nd-0000aaa1｜One? → yes\n\nd-0000aaa2｜Two? → yes\n';
    const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'hooks', 'advisory-relay.js')], { input: JSON.stringify({ session_id: 'blank-sess', hook_event_name: 'UserPromptSubmit', prompt, cwd: s.repo }), env: { ...s.env, CLAUDE_PLUGIN_ROOT: path.join(__dirname, '..'), AUTOPILOT_RUNS_WATCH_AUTOSTART: 'off' }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const left = fs.readFileSync(path.join(s.dir(), goodName(s)), 'utf8');
    const open = JSON.parse(left).decisions.filter((d) => !d.closed_at && !['closed', 'answered'].includes(d.status));
    assert.deepEqual(open.map((d) => d.id), []);
  } finally { s.cleanup(); }
});
