#!/usr/bin/env node
'use strict';
require('../scripts/lib/test-tmp').isolateTmp('lrlg-');
process.env.AUTOPILOT_FLEET_READ_CACHE = '0'; // these fixtures rewrite their fake fleet between reads of one task

// The lane-rule-landing-guard hook retired (batch-C teardown 2026-12-25): these cases now test the
// rule itself, hooks/lib/lane-rule-landing.js evaluate(). The hook-wiring cases (off switch + audit
// row, PM-seat gate, memory-path synthesize for Write/Edit, foreign tools) died with the hook.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { showFixture, doneWhenItem, fakeId } = require('../scripts/lib/g6-fleet-fields.js');

const LIB = path.resolve(__dirname, 'lib', 'lane-rule-landing.js');
const { evaluate } = require('./lib/lane-rule-landing.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'lrlg-'));
const PHRASE = '長期規則短語甲';
const git = (cwd, ...a) => spawnSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' });

function mkRepo(name, file, body) {
  const dir = path.join(TMP, name);
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  git(TMP, 'init', '-q', dir);
  fs.writeFileSync(path.join(dir, 'seed.txt'), 'x\n');
  git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', 'seed');
  fs.writeFileSync(path.join(dir, file), body);
  git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', 'c');
  return { dir, sha: git(dir, 'rev-parse', 'HEAD').stdout.trim() };
}
const laneA = mkRepo('laneA', 'CLAUDE.md', `# a\n- ${PHRASE}\n`);
const laneB = mkRepo('laneB', 'CLAUDE.md', `# b\n- ${PHRASE}\n`);
const unrelated = mkRepo('laneA2', 'notes.txt', `${PHRASE}\n`);
const noPhrase = mkRepo('laneA3', 'CLAUDE.md', '# a\n- 別的\n');
const MAP = path.join(TMP, 'map.json');
fs.writeFileSync(MAP, JSON.stringify({ lanea: laneA.dir, laneb: laneB.dir, lanea2: unrelated.dir, lanea3: noPhrase.dir }));

// fake fleet: serves task fixtures by id from a dir; unknown id -> verbatim real fleet two-line stderr; id TIMEOUT0... -> exit 3 other error
const FIX = path.join(TMP, 'fix'); fs.mkdirSync(FIX);
const FLEET = path.join(TMP, 'fleet');
fs.writeFileSync(FLEET, `#!/usr/bin/env node
const fs=require('fs');const id=process.argv[4];const f=${JSON.stringify(FIX)}+'/'+id+'.json';
if(id===${JSON.stringify(fakeId(99))}){console.error('connection reset');process.exit(3);}
if(!fs.existsSync(f)){console.error("no task '"+id+"' in this courier's table or at the hub");console.error('finished tasks older than 3 days are archived: add --archive to search them');process.exit(1);}
process.stdout.write(fs.readFileSync(f,'utf8'));
`, { mode: 0o755 });
function putTask(n, over) { const t = showFixture({ task_id: fakeId(n), ...over, assignee_addr: `ns/c/${over.assignee}` }); fs.writeFileSync(path.join(FIX, `${t.task_id}.json`), JSON.stringify(t)); return t.task_id; }
const liveTask = putTask(1, { state: 'running', assignee: 'lanea--claude', title: `落地 ${PHRASE}` });
const wrongLane = putTask(2, { state: 'running', assignee: 'laneb--claude', title: `落地 ${PHRASE}` });
const noText = putTask(3, { state: 'running', assignee: 'lanea--claude', title: '無關單' });
const doneTask = putTask(4, { state: 'done', assignee: 'lanea--claude', title: PHRASE });
const itemTask = putTask(5, { state: 'running', assignee: 'lanea--claude', title: 'x', done_when_items: [doneWhenItem(PHRASE)] });

const ENV = { PATH: process.env.PATH, FLEET_BIN: FLEET, AUTOPILOT_LANE_REPO_MAP: MAP, AUTOPILOT_FLEET_READ_CACHE: '0' };
const memo = (extra, head = 'type: feedback') => `---\nname: r\n${head}\n---\n lanea 一律要先跑測試。\n${extra}\n`;
const L = (landing, lane = 'lane: lanea') => `規則: ${PHRASE}\n${lane}\n落地: ${landing}`;
const evalMemo = (extra, env = ENV) => evaluate(memo(extra), env);
const blocked = (ev) => ev.block === true;
const passed = (ev) => ev.block === false;

test('反向：無落地行即擋（紅），有落地行通過（綠）', () => {
  assert.ok(blocked(evalMemo('')), '無落地行即擋');
  const landedOk = passed(evalMemo(L(`laneA@${laneA.sha.slice(0, 10)}`)));
  assert.ok(landedOk, 'repo@sha 動到該 lane CLAUDE.md 且含短語 -> 通過');
});

test('反向：別的 lane 的 CLAUDE.md 提交 -> 擋；對照改回自己的即過', () => {
  assert.ok(blocked(evalMemo(L(`laneB@${laneB.sha}`))), '別的 lane 的提交');
  assert.ok(passed(evalMemo(L(`laneA@${laneA.sha}`))), '對照：自己的 lane');
});

test('反向：無關提交（沒動 CLAUDE.md）-> 擋；動了但沒有短語 -> 擋；repo 不在 map -> 擋', () => {
  assert.ok(blocked(evalMemo(L(`laneA2@${unrelated.sha}`, 'lane: lanea2'))), '無關提交');
  assert.ok(blocked(evalMemo(L(`laneA3@${noPhrase.sha}`, 'lane: lanea3'))), '動了但沒有短語');
  assert.ok(blocked(evalMemo(L(`elsewhere@${laneA.sha}`))), 'repo 不在 map');
  assert.ok(blocked(evalMemo(L('laneA@deadbeef0'))), '不存在的 sha');
});

test('正向與反向：task 落地', () => {
  assert.ok(passed(evalMemo(L(`task:${liveTask}`))), '活單標題含短語');
  const itemOk = passed(evalMemo(L(`task:${itemTask}`)));
  assert.ok(itemOk, 'done_when 項目文字含短語');
  assert.ok(blocked(evalMemo(L(`task:${wrongLane}`))), '無關 lane 的活單');
  assert.ok(blocked(evalMemo(L(`task:${noText}`))), '無關的活單（文字不含短語）');
  assert.ok(blocked(evalMemo(L(`task:${doneTask}`))), '終態單');
  assert.ok(blocked(evalMemo(L(`task:${fakeId(50)}`))), '不存在的單');
  assert.ok(blocked(evalMemo(L('task:short'))), '格式不對');
});

test('task: 落地指向不存在 26 碼單號要擋（fleet not-found 判任務不存在，不誤判其他錯誤）', () => {
  const ev = evalMemo(L(`task:${fakeId(77)}`));
  assert.ok(blocked(ev), ev.reasons.join('；'));
  assert.deepEqual(ev.reasons, ['任務不存在']);
});

test('fleet show 逾時／其他錯誤 -> fail-open（不擋）並帶 show_failed note', () => {
  const ev = evalMemo(L(`task:${fakeId(99)}`));
  assert.ok(passed(ev), ev.reasons.join('；'));
  assert.ok(ev.notes.some((n) => n.startsWith('show_failed:')), ev.notes.join('；'));
});

test('欄位缺漏與自述出口', () => {
  assert.ok(blocked(evalMemo(`lane: lanea\n落地: laneA@${laneA.sha}`)), '缺 規則:');
  assert.ok(blocked(evalMemo(`規則: ${PHRASE}\nlane: lanea`)), '缺 落地:');
  assert.ok(blocked(evalMemo(`規則: ${PHRASE}\nlane: lanea\n落地: pm-only:隨便`)), '有 lane: 不收 pm-only');
  assert.ok(blocked(evalMemo(`規則: ${PHRASE}\n行內提到 落地: laneA@${laneA.sha} 不算獨立一行 lane: lanea`)), '句中提及不算');
  assert.ok(passed(evalMemo('落地: pm-only:只是 PM 自己的做法')), '無 lane: 時收 pm-only');
  assert.ok(blocked(evalMemo(L(`laneA@${laneA.sha}`, 'lane: nosuchlane'))), 'lane 不在 map');
  const noMap = blocked(evaluate(memo(L(`laneA@${laneA.sha}`)), { ...ENV, AUTOPILOT_LANE_REPO_MAP: path.join(TMP, 'absent.json') }));
  assert.ok(noMap, 'map 缺值');
});

test('誤擋面：不觸發的內容放行', () => {
  assert.ok(passed(evaluate(memo('', 'type: user'), ENV)), 'type 非 feedback/project');
  assert.ok(passed(evaluate('---\ntype: feedback\n---\n一律用繁體中文回覆。\n', ENV)), '未點名 lane');
  assert.ok(passed(evaluate('---\ntype: feedback\n---\nlanea 今天跑完了。\n', ENV)), '無長期規則字詞');
});

test('同一行程第二次評估重新讀 fleet', () => {
  const lib = require(LIB);
  const countFile = path.join(TMP, 'show-count.txt');
  fs.writeFileSync(countFile, '0');
  const fleet = path.join(TMP, 'fleet-recount');
  const fixture = path.join(FIX, `${liveTask}.json`);
  fs.writeFileSync(fleet, `#!/usr/bin/env node
const fs = require('fs');
const p = ${JSON.stringify(countFile)};
fs.writeFileSync(p, String(Number(fs.readFileSync(p, 'utf8')) + 1));
process.stdout.write(fs.readFileSync(${JSON.stringify(fixture)}, 'utf8'));
`, { mode: 0o755 });
  const content = memo(L(`task:${liveTask}`));
  const env = { PATH: process.env.PATH, FLEET_BIN: fleet, AUTOPILOT_LANE_REPO_MAP: MAP, AUTOPILOT_FLEET_READ_CACHE: '0' };
  lib.evaluate(content, env);
  const afterFirst = Number(fs.readFileSync(countFile, 'utf8'));
  lib.evaluate(content, env);
  const afterSecond = Number(fs.readFileSync(countFile, 'utf8'));
  assert.ok(afterSecond - afterFirst > 0, `second evaluation fleet calls ${afterSecond - afterFirst}`);
});
