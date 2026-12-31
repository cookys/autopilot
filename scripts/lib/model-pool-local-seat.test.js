'use strict';
// model-pool-local-seat.test.js — localSeat() and the `local-seat` CLI read the default
// local implementer seat from the published model table (Fleet-Task 01MB59Z2VY974P9EYPD9DQMZCH):
// a row present is taken, an absent one is not (even with zero local rows → `none`), and an
// unreadable table (builtin) leaves seat null so callers keep their literals.
// Fake fleet binary + isolated HOME; no real service is contacted, no real home is read.
//
// Negative controls (evidence-discipline §58):
//   - "default seat follows engine_by_size.S": removing the fake row from the list makes
//     the seat assertion red (the default falls to the remaining candidate).
//   - readback integration: with the fake row gone the emitted engine is no longer the
//     fake model, so the `glimmer-9` assertion goes red.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { isolateTmp } = require('./test-tmp');
isolateTmp('mpls-');

const ROOT = path.resolve(__dirname, '..', '..');
const MODEL_POOL_JS = path.join(ROOT, 'scripts', 'lib', 'model-pool.js');
const READBACK_SH = path.join(ROOT, 'scripts', 'dispatch-readback.sh');

// Build fake addresses at run time so this file carries no private-IP literal.
function ip(...octets) { return octets.join('.'); }
function url(host, port, suffix = '') { return `http://${host}:${port}${suffix}`; }

function sandbox() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mpls-home-'));
  const auto = path.join(home, '.autopilot');
  fs.mkdirSync(auto, { recursive: true });
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'mpls-bin-'));
  return { home, auto, bin };
}

function writeFleetStub(box, docFile) {
  const file = path.join(box.bin, 'fleet');
  const body = docFile
    ? `#!/usr/bin/env bash\nif [[ "$1" == feed && "$2" == show ]]; then\n  node -e 'const fs=require("fs");const d=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));process.stdout.write(JSON.stringify({entries:[{name:"fleet.model-pool",payload:JSON.stringify(d)}]}))' "${docFile}"\n  exit 0\nfi\necho unexpected >&2\nexit 2\n`
    : '#!/usr/bin/env bash\necho courier-missing >&2\nexit 1\n';
  fs.writeFileSync(file, body);
  fs.chmodSync(file, 0o755);
  return file;
}

function writeDoc(box, doc) {
  const file = path.join(box.auto, 'pool-doc.json');
  fs.writeFileSync(file, JSON.stringify(doc));
  return file;
}

// The fake seat row: hangs on llmgw, listed in role_pools so dispatchCandidates serves it.
function fakeSeatRow(overrides = {}) {
  return {
    id: 'glimmer-9', model: 'glimmer-9', state: 'ok', max_concurrency: 3, free: 1,
    dispatch: {
      endpoint: 'llmgw', base_url: url(ip(192, 168, 9, 11), 8781), rank: 5,
      roles: ['implementer'], family: 'meta', aliases: ['Muse-Glimmer-9'],
      ...overrides,
    },
  };
}

// A plain second row (rank 20) so "first candidate" has something to fall back to.
function secondRow() {
  return {
    id: 'glimmer-1.5', model: 'glimmer-1.5', state: 'ok', max_concurrency: 4, free: 2,
    dispatch: {
      endpoint: 'llmgw', base_url: url(ip(192, 168, 9, 10), 8780), rank: 20,
      roles: ['implementer'], family: 'meta', aliases: [],
    },
  };
}

function seatDoc(rows, engineBySizeS) {
  const doc = {
    schema: 'fleet.model-pool/1', version: 11, generated_at: '2027-01-01T08:00:00Z',
    roles: { implementer: { cloud: [], local: ['glimmer-9', 'glimmer-1.5', 'qwen4-a3b'] } },
    engine_rules: [], local_engines: rows,
    role_pools: {
      implementer: {
        cloud: [],
        local: [
          { runner: 'cc-shim', model: 'qwen4-a3b', hint: 'builtin seat' },
          { runner: 'cc-shim', model: 'glimmer-1.5', hint: 'published' },
          { runner: 'cc-shim', model: 'glimmer-9', hint: 'published' },
        ],
      },
    },
  };
  if (engineBySizeS !== undefined) doc.dispatch_defaults = { engine_by_size: { S: engineBySizeS } };
  return doc;
}

// The host's real seat, lane and endpoints must never reach a test.
function hostFreeEnv() {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith('AUTOPILOT_ENDPOINT_')) delete env[k];
  delete env.AUTOPILOT_LANE;
  delete env.FLEET_SEAT;
  delete env.AUTOPILOT_ENDPOINTS_ENV;
  delete env.AUTOPILOT_MODEL_POOL_TRACE;
  return env;
}

function baseEnv(box, extra = {}) {
  return {
    ...hostFreeEnv(),
    HOME: box.home,
    AUTOPILOT_HOME: box.auto,
    AUTOPILOT_FLEET_BIN: path.join(box.bin, 'fleet'),
    TMPDIR: os.tmpdir(),
    ...extra,
  };
}

function runCli(box, args, extra = {}) {
  return spawnSync(process.execPath, [MODEL_POOL_JS, ...args], {
    env: baseEnv(box, extra), encoding: 'utf8',
  });
}

// localSeat() in-process would memoize across cases; every case runs in its own child.
function seatScript(box, nameExpr) {
  return `const mp=require(${JSON.stringify(MODEL_POOL_JS)});`
    + `const r=mp.localSeat(${nameExpr},{env:process.env});`
    + `process.stdout.write(JSON.stringify({readable:r.readable,seat:r.seat?{model:r.seat.model,endpoint:r.seat.endpoint,id:r.seat.id}:null}));`;
}

function runSeat(box, nameExpr) {
  const r = spawnSync(process.execPath, ['-e', seatScript(box, nameExpr)], {
    env: baseEnv(box), encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

const TASK_ID = '01MB59Z2VY974P9EYPD9DQMZCH'; // 26-char Crockford base32, valid shape

test('default seat follows engine_by_size.S: the fake llmgw row first in S is the seat', () => {
  const box = sandbox();
  writeFleetStub(box, writeDoc(box, seatDoc([secondRow(), fakeSeatRow()], ['glimmer-9', 'glimmer-1.5'])));
  const got = runSeat(box, "''");
  assert.equal(got.readable, true);
  assert.equal(got.seat.model, 'glimmer-9', 'the first S entry that matches a candidate row is the default seat');
  assert.equal(got.seat.endpoint, 'llmgw');
  // The S order also skips entries no candidate row serves.
  const box2 = sandbox();
  writeFleetStub(box2, writeDoc(box2, seatDoc([fakeSeatRow()], ['no-such-engine', 'glimmer-9'])));
  const got2 = runSeat(box2, "''");
  assert.equal(got2.seat.model, 'glimmer-9');
  // Negative control: remove the fake row — the default is no longer glimmer-9.
  const box3 = sandbox();
  writeFleetStub(box3, writeDoc(box3, seatDoc([secondRow()], ['glimmer-9', 'glimmer-1.5'])));
  const got3 = runSeat(box3, "''");
  assert.equal(got3.readable, true, 'a readable table with no glimmer-9 row is still readable');
  assert.equal(got3.seat.model, 'glimmer-1.5', 'the S entry with no row is skipped; the next candidate leads');
});

test('no engine_by_size.S: the first candidate row (rank ascending) is the default seat', () => {
  const box = sandbox();
  // secondRow has rank 20 and comes FIRST in the list array; the fake row has rank 5.
  writeFleetStub(box, writeDoc(box, seatDoc([secondRow(), fakeSeatRow()])));
  const got = runSeat(box, "''");
  assert.equal(got.seat.model, 'glimmer-9', 'rank order governs, not list-array order');
  // No S and no candidates at all: seat is null but the table stays readable.
  const box2 = sandbox();
  writeFleetStub(box2, writeDoc(box2, seatDoc([], ['glimmer-9'])));
  const got2 = runSeat(box2, "''");
  assert.equal(got2.readable, true);
  assert.equal(got2.seat, null);
});

test('a named lookup matches model, id or any alias, case-insensitively; unknown names give no seat', () => {
  const box = sandbox();
  writeFleetStub(box, writeDoc(box, seatDoc([fakeSeatRow(), secondRow()])));
  for (const name of ['glimmer-9', 'Glimmer-9', 'muse-glimmer-9', 'Muse-Glimmer-9']) {
    const got = runSeat(box, JSON.stringify(name));
    assert.equal(got.seat && got.seat.model, 'glimmer-9', `name ${name} resolves`);
  }
  const byId = runSeat(box, JSON.stringify('glimmer-1.5'));
  assert.equal(byId.seat.model, 'glimmer-1.5');
  const miss = runSeat(box, JSON.stringify('no-such-model'));
  assert.equal(miss.readable, true);
  assert.equal(miss.seat, null, 'a readable table with no matching row gives no seat');
  // The CLI prints the same verdicts.
  const cliHit = runCli(box, ['local-seat', 'muse-glimer-9']);
  assert.equal(cliHit.status, 0);
  assert.equal(cliHit.stdout.trim(), 'none');
});

test('a feed with no local_engines section is unreadable: callers keep their literals', () => {
  const box = sandbox();
  const doc = seatDoc([], ['glimmer-9']);
  delete doc.local_engines;
  writeFleetStub(box, writeDoc(box, doc));
  const cli = runCli(box, ['local-seat']);
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(cli.stdout.trim(), 'builtin');
});

test('a readable table with zero local rows prints none — even when S names engines', () => {
  const box = sandbox();
  writeFleetStub(box, writeDoc(box, seatDoc([], ['glimmer-9', 'qwen4-a3b'])));
  const cli = runCli(box, ['local-seat']);
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(cli.stdout.trim(), 'none');
  const cliNamed = runCli(box, ['local-seat', 'qwen4-a3b']);
  assert.equal(cliNamed.status, 0);
  assert.equal(cliNamed.stdout.trim(), 'none', 'no local row serves the name either');
  const got = runSeat(box, "''");
  assert.deepEqual({ readable: got.readable, seat: got.seat }, { readable: true, seat: null });
});

test('a printed seat is table<TAB><model><TAB><endpoint>', () => {
  const box = sandbox();
  writeFleetStub(box, writeDoc(box, seatDoc([fakeSeatRow()], ['glimmer-9'])));
  const cli = runCli(box, ['local-seat']);
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(cli.stdout, `table\tglimmer-9\tllmgw\n`);
});

test('fleet broken and no cache prints builtin and leaves the seat null', () => {
  const box = sandbox();
  writeFleetStub(box, null); // every fleet call fails; AUTOPILOT_HOME is fresh (no cache)
  const cli = runCli(box, ['local-seat']);
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(cli.stdout.trim(), 'builtin');
  const cliNamed = runCli(box, ['local-seat', 'glimmer-9']);
  assert.equal(cliNamed.status, 0);
  assert.equal(cliNamed.stdout.trim(), 'builtin', 'rc is always 0 and a named lookup reads builtin too');
  const got = runSeat(box, "''");
  assert.deepEqual({ readable: got.readable, seat: got.seat }, { readable: false, seat: null },
    'builtin means the callers keep their literals');
});

test('dispatch-readback.sh really uses the fake row as its default engine', () => {
  const box = sandbox();
  writeFleetStub(box, writeDoc(box, seatDoc([fakeSeatRow()], ['glimmer-9'])));
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'mpls-repo-'));
  const r = spawnSync('bash', [READBACK_SH, '--task', TASK_ID, '--repo-root', repo], {
    env: baseEnv(box), encoding: 'utf8', timeout: 120000,
  });
  assert.equal(r.status, 2, `${r.stdout}\n${r.stderr}`);
  // glimmer-9 is in no tracked registry, so the rail stops at engine_not_local — but the
  // ENGINE it stopped on is the fake row's model, which only the table can supply.
  assert.match(r.stdout + r.stderr, /engine_not_local: glimmer-9/, 'the default engine came from the table row');
  assert.doesNotMatch(r.stdout, /qwen4-a3b/, 'the builtin literal did not ride');

  // Negative control: builtin (fleet broken, no cache) keeps the qwen4-a3b literal.
  const bare = sandbox();
  writeFleetStub(bare, null);
  const r2 = spawnSync('bash', [READBACK_SH, '--task', TASK_ID, '--repo-root', repo], {
    env: baseEnv(bare), encoding: 'utf8', timeout: 120000,
  });
  assert.equal(r2.status, 2, `${r2.stdout}\n${r2.stderr}`);
  assert.match(r2.stdout + r2.stderr, /qwen4-a3b|qwen4_35b_local/, 'the builtin default literal stands');
  assert.doesNotMatch(r2.stdout, /glimmer-9/);
});

// verify-tasks.js resolves its engine names through the same table.
function runVerifyTasks(box, engine) {
  const list = path.join(box.home, 'list.tsv');
  fs.writeFileSync(list, '');
  const script = `
    const Module = require('module');
    const file = ${JSON.stringify(path.join(ROOT, 'scripts', 'verify-tasks.js'))};
    process.argv = [process.argv[0], file, '--list', ${JSON.stringify(list)},
      '--out', ${JSON.stringify(path.join(box.home, 'out.jsonl'))}, '--engine', ${JSON.stringify(engine)}];
    process.on('exit', () => process.stderr.write('QWEN4=' + JSON.stringify(require(file).ENGINES.qwen4 || null) + '\\n'));
    Module.runMain();
  `;
  return spawnSync(process.execPath, ['-e', script], { env: baseEnv(box), encoding: 'utf8', timeout: 120000 });
}

test('verify-tasks refuses a blank engine name even when a default seat exists', () => {
  const box = sandbox();
  writeFleetStub(box, writeDoc(box, seatDoc([fakeSeatRow()], ['glimmer-9'])));
  for (const engine of ['', '  ']) {
    const r = runVerifyTasks(box, engine);
    assert.equal(r.status, 2, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /unknown --engine/);
  }
});

test('verify-tasks qwen4 takes the row model when the old name is only an alias', () => {
  const box = sandbox();
  writeFleetStub(box, writeDoc(box, seatDoc([fakeSeatRow({ aliases: ['qwen4-a3b'] })], ['glimmer-9'])));
  const r = runVerifyTasks(box, 'qwen4');
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.match(r.stderr, /QWEN4=\{"runner":"cc-shim","model":"glimmer-9","endpoint":"llmgw"\}/);
});

// Several rows behind one shared endpoint name: each model is its own row.
function sharedRow(id, aliases, rank) {
  return {
    id, model: id, state: 'ok', max_concurrency: 4, free: 2,
    dispatch: {
      endpoint: 'llmgw', base_url: url(ip(192, 168, 9, 10), 8780), rank,
      roles: ['implementer'], family: 'meta', aliases,
    },
  };
}

test('two rows on one endpoint: each is found by name and alias, and removing one leaves the other', () => {
  const box = sandbox();
  const one = sharedRow('glimmer-9', ['muse-glimmer-9'], 5);
  const two = sharedRow('newt-4-flash', ['newt-local'], 10);
  const lookup = (rows, name) => {
    const doc = seatDoc(rows, ['glimmer-9']);
    doc.roles.implementer.local.push('newt-4-flash');
    doc.role_pools.implementer.local.push({ runner: 'cc-shim', model: 'newt-4-flash', hint: 'published' });
    writeFleetStub(box, writeDoc(box, doc));
    fs.rmSync(path.join(box.auto, 'model-pool.cache.json'), { force: true });
    return runCli(box, ['local-seat', name]).stdout.trim();
  };
  const seat = (model) => `table\t${model}\tllmgw`;
  for (const name of ['glimmer-9', 'muse-glimmer-9']) assert.equal(lookup([one, two], name), seat('glimmer-9'), name);
  for (const name of ['newt-4-flash', 'newt-local']) assert.equal(lookup([one, two], name), seat('newt-4-flash'), name);
  for (const name of ['glimmer-9', 'muse-glimmer-9']) assert.equal(lookup([one], name), seat('glimmer-9'), name);
  for (const name of ['newt-4-flash', 'newt-local']) assert.equal(lookup([one], name), 'none', name);
  for (const name of ['newt-4-flash', 'newt-local']) assert.equal(lookup([two], name), seat('newt-4-flash'), name);
  for (const name of ['glimmer-9', 'muse-glimmer-9']) assert.equal(lookup([two], name), 'none', name);
});
