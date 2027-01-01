'use strict';
// PM 裁 A 的重放（Fleet-Task 01MB001WDZ2GFREYMG8AYNV0H9）：用暫存庫重放十件派工任務書，
// 10/10 帶得出就算程式過；這不代表真實庫的命中率。假 `fleet` 只讀 FAKE_ENTRIES 種子檔，
// 絕不碰真的 fleet library。Run: node --test scripts/knowledge-replay.test.js < /dev/null
require('./lib/test-git-env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { mkTestTmp } = require('./lib/test-tmp');
const lib = require('./lib/knowledge-library');

// Same fake as knowledge-library.test.js: every term a substring of question, way or scope.
const FAKE = `#!/usr/bin/env node
const fs = require('fs');
const a = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(a) + '\\n');
const term = a[1].toLowerCase();
const all = JSON.parse(fs.readFileSync(process.env.FAKE_ENTRIES, 'utf8'));
process.stdout.write(JSON.stringify(all.filter((e) => [e.question, e.way, e.scope || ''].some((s) => s.toLowerCase().includes(term)))));
`;

function fake(entries) {
  const dir = mkTestTmp('kreplay-');
  fs.writeFileSync(path.join(dir, 'fleet'), FAKE, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'entries.json'), JSON.stringify(entries));
  const log = path.join(dir, 'argv.log');
  return {
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, FAKE_LOG: log, FAKE_ENTRIES: path.join(dir, 'entries.json') },
  };
}

const entry = (identifier, visibility, more = {}) => ({
  question: `${identifier} 的處理方式與已知坑`,
  way: `先確認 ${identifier} 的現況，再動一處並跑對應測試。`,
  source: 'docs/gotchas.md',
  scope: identifier,
  status: '走通',
  ...(visibility === undefined ? {} : { visibility }),
  author: 'replay',
  ...more,
});

// Exactly one entry marked 雲端中國模型; one entry with no visibility at all (fleet by default).
const CASES = [
  { identifier: 'deferred-clear.js', visibility: '機隊' },
  { identifier: 'hook-harness-matrix.js', visibility: '機隊' },
  { identifier: 'knowledge-pending', visibility: '機隊' },
  { identifier: 'missing-file-wrapper', visibility: '雲端中國模型' },
  { identifier: 'seat-cap-observe', visibility: '機隊' },
  { identifier: 'library-start', visibility: '機隊' },
  { identifier: 'subagent-retire', visibility: '機隊' },
  { identifier: 'cost-tracker', visibility: '機隊' },
  { identifier: 'per-turn-gate', visibility: '機隊' },
  { identifier: 'knowledge-start', visibility: undefined },
];

const brief = (identifier) => [
  `任務書：處理 \`${identifier}\` 相關的缺口，照現有做法最小改動。`,
  'Fleet-Task: 01MB001WDZ2GFREYMG8AYNV0H9',
  '底版：分支 fix/library-start-01MB001W @ 81a099d0fc9，工作目錄在獨立 clone，見 docs/dev/architecture.md。',
  '驗收：跑對應測試全綠後回報；不要合併，不要推送。',
].join('\n');

const SEED = CASES.map((c) => entry(c.identifier, c.visibility));

test('replay: ten staged briefs each bring back their own note (fleet)', async () => {
  const f = fake(SEED);
  for (const c of CASES) {
    const r = await lib.queryLibrary({ text: brief(c.identifier), audience: 'fleet', env: f.env });
    assert.equal(r.result, 'attached', `${c.identifier}: expected attached, got ${r.result}`);
    assert.ok(r.entries.length > 0, `${c.identifier}: entries non-empty`);
    assert.ok(r.entries.some((e) => e.id === lib.entryId(entry(c.identifier, c.visibility))),
      `${c.identifier}: expected its own entry id among ${r.entries.map((e) => e.id).join(',')}`);
    assert.ok([...lib.sectionOf(r.entries)].length <= 600, `${c.identifier}: section within 600 chars`);
  }
});

test('replay: cn brings back only the 雲端中國模型 entry, never the unmarked one', async () => {
  const f = fake(SEED);
  const cnCase = CASES.find((c) => c.visibility === '雲端中國模型');
  const cn = await lib.queryLibrary({ text: brief(cnCase.identifier), audience: 'cn', env: f.env });
  assert.equal(cn.result, 'attached');
  assert.ok(cn.entries.some((e) => e.id === lib.entryId(entry(cnCase.identifier, cnCase.visibility))));
  assert.ok([...lib.sectionOf(cn.entries)].length <= 600);

  for (const c of CASES.filter((x) => x.visibility !== '雲端中國模型')) {
    const r = await lib.queryLibrary({ text: brief(c.identifier), audience: 'cn', env: f.env });
    assert.notEqual(r.result, 'attached', `${c.identifier}: cn must not attach`);
    assert.ok(!r.entries.some((e) => e.id === lib.entryId(entry(c.identifier, c.visibility))),
      `${c.identifier}: cn must not bring its entry`);
  }
});
