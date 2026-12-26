'use strict';
// Fixture: the versioned fleet summary file (schema autopilot.fleet/1) has every FleetSummary field
// and matches the atom payload. Negative control: a document missing `schema` or a totals key fails the field check.
// Run: node --test mods/live/fleet-summary-file.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { spawnSync } = require('node:child_process');

const REQUIRED = ['schema', 'v', 'fetchedMs', 'error', 'capped', 'totals', 'lanes', 'topStuck'];
const COUNT_KEYS = ['needYou', 'failed', 'stuck', 'running', 'waiting'];

function fieldGaps(doc) {
  const gaps = [];
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) return ['not an object'];
  for (const k of REQUIRED) if (!(k in doc)) gaps.push('missing ' + k);
  if (doc.schema !== 'autopilot.fleet/1') gaps.push('schema');
  if (doc.v !== 1) gaps.push('v');
  if (doc.totals === null || typeof doc.totals !== 'object') gaps.push('totals');
  else for (const k of COUNT_KEYS) if (typeof doc.totals[k] !== 'number') gaps.push('totals.' + k);
  if (!Array.isArray(doc.lanes)) gaps.push('lanes');
  return gaps;
}

function atomFields(doc) {
  const { schema, ...rest } = doc;
  return rest;
}

test('fixture: fleet.json schema autopilot.fleet/1 has every field and matches the atom payload', async () => {
  const fleet = await import(path.join(__dirname, 'fleet.ts'));
  const atom = {
    v: 1,
    fetchedMs: 1_700_000_000_000,
    error: null,
    capped: 2,
    totals: { needYou: 1, failed: 0, stuck: 1, running: 3, waiting: 2 },
    lanes: [{ lane: 'a--claude', host: 'h', needYou: 1, failed: 0, stuck: 1, running: 3, waiting: 2 }],
    topStuck: { lane: 'a--claude', host: 'h', title: 'stuck row', ageMs: 4000, rule: 'quiet' },
  };
  const files = {};
  const dest = await fleet.writeFleetSummaryFile({
    mkdir: async () => undefined,
    write: async (p, text) => { files[p] = text; },
    rename: async (from, to) => { files[to] = files[from]; delete files[from]; },
    nonce: () => 'n1',
  }, '/work/t', atom);

  assert.equal(dest, '/work/t/.autopilot/state/fleet.json');
  assert.equal(files[dest + '.tmp'], undefined, 'fixed tmp name is not used');
  assert.equal(files[dest + '.n1.tmp'], undefined, 'tmp is renamed away');
  const doc = JSON.parse(files[dest]);
  assert.deepEqual(fieldGaps(doc), []);
  assert.deepEqual(atomFields(doc), atom);
  assert.equal(doc.schema, fleet.FLEET_SUMMARY_SCHEMA);
});

test('writeFleetSummaryFile uses a unique tmp and unlinks it when rename fails', async () => {
  const fleet = await import(path.join(__dirname, 'fleet.ts'));
  const atom = {
    v: 1, fetchedMs: null, error: null, capped: 0,
    totals: { needYou: 0, failed: 0, stuck: 0, running: 0, waiting: 0 },
    lanes: [], topStuck: null,
  };
  const files = {};
  const unlinked = [];
  await assert.rejects(() => fleet.writeFleetSummaryFile({
    mkdir: async () => undefined,
    write: async (p, text) => { files[p] = text; },
    rename: async () => { throw new Error('rename failed'); },
    unlink: async (p) => { unlinked.push(p); delete files[p]; },
    nonce: () => 'uniq42',
  }, '/work/t', atom));
  const dest = '/work/t/.autopilot/state/fleet.json';
  assert.deepEqual(unlinked, [dest + '.uniq42.tmp']);
  assert.equal(files[dest + '.uniq42.tmp'], undefined, 'failed publish leaves no tmp');
  assert.equal(files[dest], undefined);
});

test('publish-fleet-file.js writes via renameSync and leaves no tmp; a bad dest is refused', () => {
  const script = path.join(__dirname, '..', '..', 'scripts', 'publish-fleet-file.js');
  const src = fs.readFileSync(script, 'utf8');
  assert.match(src, /renameSync/);
  assert.match(src, /writeFileSync/);
  assert.doesNotMatch(src, /readFileSync\([^)]*tmp/);
  const home = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'fleet-pub-'));
  const dest = path.join(home, '.autopilot', 'state', 'fleet.json');
  const body = JSON.stringify({ schema: 'autopilot.fleet/1', v: 1 });
  const ok = spawnSync(process.execPath, [script, dest, body], { encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(fs.readFileSync(dest, 'utf8')).schema, 'autopilot.fleet/1');
  const leftovers = fs.readdirSync(path.dirname(dest)).filter(n => n.endsWith('.tmp'));
  assert.deepEqual(leftovers, []);
  const bad = spawnSync(process.execPath, [script, path.join(home, 'other.json'), body], { encoding: 'utf8' });
  assert.equal(bad.status, 2);
  fs.rmSync(home, { recursive: true, force: true });
});

test('negative control: a publish that cannot rename leaves no tmp next to dest', () => {
  const script = path.join(__dirname, '..', '..', 'scripts', 'publish-fleet-file.js');
  const home = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'fleet-pub-fail-'));
  const state = path.join(home, '.autopilot', 'state');
  fs.mkdirSync(state, { recursive: true });
  const dest = path.join(state, 'fleet.json');
  fs.mkdirSync(dest); // dest is a directory, so renameSync fails
  const body = JSON.stringify({ schema: 'autopilot.fleet/1', v: 1 });
  const ran = spawnSync(process.execPath, [script, dest, body], { encoding: 'utf8' });
  assert.notEqual(ran.status, 0);
  const leftovers = fs.readdirSync(state).filter(n => n.includes('.tmp'));
  assert.deepEqual(leftovers, [], 'failed rename must unlink the tmp');
  fs.rmSync(home, { recursive: true, force: true });
});

test('negative control: a document missing schema or a totals key is reported', () => {
  assert.ok(fieldGaps({ v: 1, fetchedMs: null, error: null, capped: 0, totals: { needYou: 0, failed: 0, stuck: 0, running: 0, waiting: 0 }, lanes: [], topStuck: null }).includes('missing schema'));
  assert.ok(fieldGaps({ schema: 'autopilot.fleet/1', v: 1, fetchedMs: null, error: null, capped: 0, totals: { needYou: 0, failed: 0, stuck: 0, running: 0 }, lanes: [], topStuck: null }).includes('totals.waiting'));
});

test('readFleetSummaryFile: an existing file reads back as the summary (schema stripped), a round trip through the writer', async () => {
  const fleet = await import(path.join(__dirname, 'fleet.ts'));
  const atom = {
    v: 1,
    fetchedMs: 1_700_000_000_000,
    error: null,
    capped: 2,
    totals: { needYou: 1, failed: 0, stuck: 1, running: 3, waiting: 2 },
    lanes: [{ lane: 'a--claude', host: 'h', needYou: 1, failed: 0, stuck: 1, running: 3, waiting: 2 }],
    topStuck: { lane: 'a--claude', host: 'h', title: 'stuck row', ageMs: 4000, rule: 'quiet' },
  };
  const files = {};
  const deps = {
    mkdir: async () => undefined,
    write: async (p, text) => { files[p] = text; },
    rename: async (from, to) => { files[to] = files[from]; delete files[from]; },
    nonce: () => 'n1',
  };
  await fleet.writeFleetSummaryFile(deps, '/work/t', atom);
  const read = async p => (Object.prototype.hasOwnProperty.call(files, p) ? files[p] : null);
  const doc = await fleet.readFleetSummaryFile({ read }, '/work/t');
  assert.deepEqual(doc, atom, 'the summary reads back without the schema field');
  assert.equal('schema' in doc, false);
});

test('readFleetSummaryFile: a missing file is null (the caller draws the empty summary)', async () => {
  const fleet = await import(path.join(__dirname, 'fleet.ts'));
  assert.equal(await fleet.readFleetSummaryFile({ read: async () => null }, '/work/t'), null);
  assert.equal(await fleet.readFleetSummaryFile({ read: async () => { throw new Error('unreadable'); } }, '/work/t'), null, 'an unreadable file is the same fallback');
});

test('readFleetSummaryFile: a foreign version, a foreign schema and non-JSON text are all null, never a half-read summary', async () => {
  const fleet = await import(path.join(__dirname, 'fleet.ts'));
  const summary = { v: 1, fetchedMs: null, error: null, capped: 0, totals: { needYou: 0, failed: 0, stuck: 0, running: 0, waiting: 0 }, lanes: [], topStuck: null };
  const cases = {
    'v bumped under the same schema': JSON.stringify({ schema: 'autopilot.fleet/1', v: 2 }),
    'schema bumped': JSON.stringify({ schema: 'autopilot.fleet/2', v: 1 }),
    'not JSON': '{schema:',
    'a JSON scalar': '7',
    'totals of the wrong shape': JSON.stringify({ schema: 'autopilot.fleet/1', v: 1, totals: 'none', lanes: [] }),
    'lanes of the wrong shape': JSON.stringify({ schema: 'autopilot.fleet/1', v: 1, totals: summary.totals, lanes: 'none' }),
  };
  for (const [name, text] of Object.entries(cases)) {
    const doc = await fleet.readFleetSummaryFile({ read: async () => text }, '/work/t');
    assert.equal(doc, null, name);
  }
  assert.deepEqual(await fleet.fleetSummaryFromDocument({ schema: fleet.FLEET_SUMMARY_SCHEMA, ...summary }), summary, 'the current document passes');
});
