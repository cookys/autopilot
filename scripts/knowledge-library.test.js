'use strict';
// scripts/lib/knowledge-library.js and the shared lookup() in knowledge-attach.js
// (Fleet-Task 01MB001WDZ2GFREYMG8AYNV0H9). A fake `fleet` answers on PATH; the real
// library is never touched. Run: node --test scripts/knowledge-library.test.js < /dev/null
require('./lib/test-git-env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { mkTestTmp } = require('./lib/test-tmp');
const lib = require('./lib/knowledge-library');
const { lookup } = require('./lib/knowledge-attach');

// Matches like the real CLI: every term a substring of question, way or scope.
const FAKE = `#!/usr/bin/env node
const fs = require('fs');
const a = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(a) + '\\n');
if (process.env.FAKE_HANG) setTimeout(() => {}, 60000);
else {
  const term = a[1].toLowerCase();
  const all = JSON.parse(fs.readFileSync(process.env.FAKE_ENTRIES, 'utf8'));
  process.stdout.write(JSON.stringify(all.filter((e) => [e.question, e.way, e.scope || ''].some((s) => s.toLowerCase().includes(term)))));
}
`;

function fake(entries, extra = {}) {
  const dir = mkTestTmp('klib-');
  fs.writeFileSync(path.join(dir, 'fleet'), FAKE, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'entries.json'), JSON.stringify(entries));
  const log = path.join(dir, 'argv.log');
  return {
    dir,
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, FAKE_LOG: log, FAKE_ENTRIES: path.join(dir, 'entries.json'), ...extra },
    sent: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : ''),
  };
}
const entry = (question, way, more = {}) => ({ question, way, source: 'docs/gotchas.md', scope: '', status: '走通', visibility: '機隊', author: 't', ...more });
const text = (r) => lib.sectionOf(r.entries);

test('terms are identifiers: ids, hashes and directories are never sent', () => {
  const terms = lib.extractTerms('改 /srv/someone/x/deferred-clear.js，看 `AUTOPILOT_DISPATCH_RUNS_DIR`，底 8c37eac14358\nFleet-Task: 01MB001WDZ2GFREYMG8AYNV0H9');
  assert.ok(terms.includes('deferred-clear.js') && terms.includes('AUTOPILOT_DISPATCH_RUNS_DIR'));
  assert.ok(!terms.join(' ').match(/srv|someone|8c37eac|01MB001W/));
  assert.ok(terms.length <= 6);
});

test('a key-shaped term is scanned out before anything is sent', async () => {
  const key = ['AKIA', 'IOSFODNN7', 'EXAMPLE'].join('');
  const f = fake([]);
  await lib.queryLibrary({ text: `用 \`${key}\` 跑 \`run-me.sh\``, audience: 'fleet', env: f.env });
  assert.match(f.sent(), /run-me\.sh/);
  assert.ok(!f.sent().includes(key));
});

test('ranked by the number of terms that hit, at most 3, within 600 characters, with sources', async () => {
  const f = fake([
    entry('one alpha_x', 'w1'), entry('two alpha_x beta_y', 'w2'), entry('three alpha_x beta_y gamma_z', 'w3'),
    entry('four alpha_x', 'w4'), entry('five alpha_x', 'w5'),
  ]);
  const r = await lib.queryLibrary({ text: 'alpha_x beta_y gamma_z', audience: 'fleet', env: f.env });
  assert.equal(r.result, 'attached');
  assert.deepEqual(r.entries.map((e) => e.block.split('\n')[0].split(' ')[0]), ['three', 'two', 'one']);
  assert.ok([...text(r)].length <= 600);
  assert.equal((text(r).match(/出處：/g) || []).length, 3);
  assert.ok(text(r).endsWith('來源：fleet library\n'));
  for (const e of r.entries) assert.match(e.id, /^[0-9a-f]{16}$/);
});

test('cn gets only entries marked 雲端中國模型, filtered before the top 3', async () => {
  const f = fake([
    entry('fleet1 aa_one bb_two', 'w'), entry('fleet2 aa_one bb_two', 'w'), entry('fleet3 aa_one bb_two', 'w'),
    entry('nomark aa_one bb_two', 'w', { visibility: undefined }), entry('blank aa_one bb_two', 'w', { visibility: '' }),
    entry('odd aa_one bb_two', 'w', { visibility: 'cloud' }),
    entry('open aa_one', 'w', { visibility: '雲端中國模型' }),
  ]);
  const cn = await lib.queryLibrary({ text: 'aa_one bb_two', audience: 'cn', env: f.env });
  assert.deepEqual(cn.entries.map((e) => e.block.split(' ')[0]), ['open']);
  const unnamed = await lib.queryLibrary({ text: 'aa_one bb_two', env: f.env });
  assert.deepEqual(unnamed.entries.map((e) => e.block.split(' ')[0]), ['open']);
  const own = await lib.queryLibrary({ text: 'aa_one bb_two', audience: 'fleet', env: f.env });
  assert.equal(own.entries.length, 3);
  const none = fake([entry('fleet only cc_three', 'w')]);
  assert.equal((await lib.queryLibrary({ text: 'cc_three', audience: 'cn', env: none.env })).result, 'filtered');
});

test('an engine that cannot be classified is cn', () => {
  const at = (model, url, extra = {}) => lib.engineAudience({ model, env: { ...(url ? { ANTHROPIC_BASE_URL: url } : {}), ...extra } });
  assert.equal(at('claude-sonnet-5-6'), 'fleet');
  assert.equal(at(undefined), 'fleet'); // the vendor's own endpoint serves Claude only
  assert.equal(at('opus'), 'fleet');
  assert.equal(at('some-new-model'), 'cn'); // a name nobody can place, base URL or not
  assert.equal(at(undefined, undefined, { ANTHROPIC_BEDROCK_BASE_URL: 'https://proxy.example.net' }), 'cn');
  assert.equal(at('claude-sonnet-5-6', 'http://127.0.0.1:1'), 'fleet');
  assert.equal(at('qwen4-a3b', 'http://127.0.0.1:1'), 'fleet'); // a local engine by roster name
  assert.equal(at('mock', 'http://127.0.0.1:1'), 'cn');
  assert.equal(at(undefined, 'http://127.0.0.1:1'), 'cn');
  assert.equal(at('kimi-k3', 'http://127.0.0.1:1'), 'cn');
  assert.equal(at('claude-sonnet-5-6', 'https://api.moonshot.ai/anthropic'), 'cn');
  assert.equal(at('glm-5.3', 'https://api.z.ai/api/anthropic'), 'cn');
  assert.equal(at('claude-sonnet-5-6', 'https://unlisted.example.net'), 'cn');
  assert.equal(at('deepseek/deepseek-v4', 'https://openrouter.ai/api'), 'cn');
  assert.equal(at('somebody/unknown', 'https://openrouter.ai/api'), 'cn');
  assert.equal(at('claude-sonnet-5-6', 'not a url'), 'cn');
});

test('an oversize entry is skipped and the rest still attach', async () => {
  const f = fake([entry(`huge dd_four ${'x'.repeat(5000)}`, 'w'), entry('small dd_four', 'w')]);
  const r = await lib.queryLibrary({ text: 'dd_four', audience: 'fleet', env: f.env });
  assert.equal(r.result, 'attached');
  assert.deepEqual(r.entries.map((e) => e.block.split(' ')[0]), ['small']);
});

test('no fleet command and a hung library are told apart', async () => {
  const none = mkTestTmp('klib-empty-');
  assert.equal((await lib.queryLibrary({ text: 'ee_five', env: { ...process.env, PATH: none } })).result, 'command_missing');
  const f = fake([], { FAKE_HANG: '1' });
  const t0 = Date.now();
  assert.equal((await lib.queryLibrary({ text: 'ee_five', env: f.env, budgetMs: 300 })).result, 'timeout');
  assert.ok(Date.now() - t0 < 2000);
});

function repoWith(body) {
  const repo = mkTestTmp('klib-repo-');
  execFileSync('git', ['init', '-q'], { cwd: repo });
  fs.mkdirSync(path.join(repo, 'scripts'));
  fs.writeFileSync(path.join(repo, 'scripts', 'knowledge-lookup.py'), body);
  execFileSync('git', ['add', 'scripts'], { cwd: repo });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'x'], { cwd: repo });
  return repo;
}

test('repo script and library together: the same note once, one cap', async () => {
  const repo = repoWith('print("- same ff_six note")\n');
  const f = fake([entry('same ff_six note', 'w'), entry('other ff_six', 'w2')]);
  const base = path.join(mkTestTmp('klib-out-'), 'o');
  const r = await lookup({ repo, briefBytes: Buffer.from('ff_six'), audience: 'fleet', tmpBase: base, env: f.env });
  assert.equal(r.result, 'attached');
  assert.equal((r.text.match(/same ff_six note/g) || []).length, 1);
  assert.match(r.text, /other ff_six/);
  assert.ok([...r.text].length <= 600);
});

test('a failed collection removes nothing it did not create', async () => {
  const repo = repoWith('print("- x")\n');
  const base = path.join(mkTestTmp('klib-out-'), 'o');
  const theirs = `${base}.brief-${process.pid}`;
  fs.writeFileSync(theirs, 'not ours');
  const f = fake([]);
  const r = await lookup({ repo, briefBytes: Buffer.from('gg_seven'), audience: 'fleet', tmpBase: base, env: f.env });
  assert.equal(r.script, 'error');
  assert.equal(fs.readFileSync(theirs, 'utf8'), 'not ours');
});

const realFleet = spawnSync('sh', ['-c', 'command -v fleet'], { encoding: 'utf8' }).stdout.trim();
test('ids match the ids `fleet library add` prints', { skip: !realFleet && 'no fleet on PATH' }, async () => {
  const store = path.join(mkTestTmp('klib-store-'), 'library.jsonl');
  const env = { ...process.env, FLEET_LIBRARY_STORE: store, FLEET_LIBRARY_NO_HUB: '1' };
  const added = execFileSync('fleet', ['library', 'add', '--question', '測試 hh_eight', '--way', '做法', '--source', 'docs/x.md'], { env, encoding: 'utf8' });
  const r = await lib.queryLibrary({ text: 'hh_eight', audience: 'fleet', env });
  assert.equal(r.entries[0].id, added.trim().split(' ')[1]);
});

test('a restricted audience never gets the repo script output; its notes are counted and named', async () => {
  const repo = repoWith('print("- script note ii_nine")\n');
  const f = fake([]);
  const at = (audience) => lookup({ repo, briefBytes: Buffer.from('ii_nine'), audience, tmpBase: path.join(mkTestTmp('klib-out-'), 'o'), env: f.env });
  const cn = await at('cn');
  assert.equal(cn.text, '');
  const own = await at('fleet');
  assert.equal(own.count, 1);
  assert.match(own.ids[0], /^script-[0-9a-f]{16}$/);
});
