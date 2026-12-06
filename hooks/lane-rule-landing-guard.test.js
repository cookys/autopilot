#!/usr/bin/env node
'use strict';
process.env.AUTOPILOT_FLEET_READ_CACHE = '0'; // these fixtures rewrite their fake fleet between reads of one task

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { showFixture, doneWhenItem, fakeId } = require('../scripts/lib/g6-fleet-fields.js');

const HOOK = path.resolve(__dirname, 'lane-rule-landing-guard.js');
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

const AUDIT = path.join(TMP, 'audit.jsonl');
function run(input, env = {}) {
  return spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify(input), encoding: 'utf8', timeout: 20000,
    env: { PATH: process.env.PATH, HOME: TMP, AUTOPILOT_FLEET_ADDRESS: 'ns/c/pm--claude', AUTOPILOT_LANE_REPO_MAP: MAP, FLEET_BIN: FLEET, AUTOPILOT_STOP_AUDIT: AUDIT, ...env },
  });
}
const MEM = path.join(TMP, 'proj', 'memory', 'rule.md');
const memo = (extra, head = 'type: feedback') => `---\nname: r\n${head}\n---\n lanea 一律要先跑測試。\n${extra}\n`;
const write = (content, env) => run({ tool_name: 'Write', tool_input: { file_path: MEM, content } }, env);
const blocked = (r) => r.status === 2 && /BLOCKED/.test(r.stderr);
const passed = (r) => r.status === 0 && r.stderr === '';
const L = (landing, lane = 'lane: lanea') => `規則: ${PHRASE}\n${lane}\n落地: ${landing}`;

test('反向：關閉時放行(紅)，開啟時擋下(綠)', () => {
  const c = memo('');
  assert.ok(passed(write(c, { AUTOPILOT_LANE_RULE_LANDING_GUARD: 'off' })), 'off 放行');
  assert.ok(blocked(write(c)), '預設開，無落地行即擋');
  assert.match(fs.readFileSync(AUDIT, 'utf8'), /"verdict":"skipped"/, 'off 寫稽核列');
});

test('正向：repo@sha 動到該 lane CLAUDE.md 且含短語 -> 通過', () => {
  assert.ok(passed(write(memo(L(`laneA@${laneA.sha.slice(0, 10)}`)))));
});

test('反向：別的 lane 的 CLAUDE.md 提交 -> 擋；對照改回自己的即過', () => {
  assert.ok(blocked(write(memo(L(`laneB@${laneB.sha}`)))));
  assert.ok(passed(write(memo(L(`laneA@${laneA.sha}`)))));
});

test('反向：無關提交（沒動 CLAUDE.md）-> 擋；動了但沒有短語 -> 擋；repo 不在 map -> 擋', () => {
  assert.ok(blocked(write(memo(L(`laneA2@${unrelated.sha}`, 'lane: lanea2')))));
  assert.ok(blocked(write(memo(L(`laneA3@${noPhrase.sha}`, 'lane: lanea3')))));
  assert.ok(blocked(write(memo(L(`elsewhere@${laneA.sha}`)))));
  assert.ok(blocked(write(memo(L('laneA@deadbeef0')))), '不存在的 sha');
});

test('正向與反向：task 落地', () => {
  assert.ok(passed(write(memo(L(`task:${liveTask}`)))));
  assert.ok(passed(write(memo(L(`task:${itemTask}`))))), 'done_when 項目文字含短語';
  assert.ok(blocked(write(memo(L(`task:${wrongLane}`)))), '無關 lane 的活單');
  assert.ok(blocked(write(memo(L(`task:${noText}`)))), '無關的活單（文字不含短語）');
  assert.ok(blocked(write(memo(L(`task:${doneTask}`)))), '終態單');
  assert.ok(blocked(write(memo(L(`task:${fakeId(50)}`)))), '不存在的單');
  assert.ok(blocked(write(memo(L('task:short')))), '格式不對');
});

test('task: 落地指向不存在 26 碼單號要擋（真 fleet stderr 兩行）', () => {
  const r = write(memo(L(`task:${fakeId(77)}`)));
  assert.ok(blocked(r), r.stderr);
  assert.ok(!/fail-open|逾時/.test(r.stderr), r.stderr);
});

test('fleet show 逾時／其他錯誤 -> fail-open 並寫稽核列', () => {
  fs.rmSync(AUDIT, { force: true });
  assert.ok(passed(write(memo(L(`task:${fakeId(99)}`)))));
  assert.match(fs.readFileSync(AUDIT, 'utf8'), /show_failed/);
});

test('欄位缺漏與自述出口', () => {
  assert.ok(blocked(write(memo(`lane: lanea\n落地: laneA@${laneA.sha}`))), '缺 規則:');
  assert.ok(blocked(write(memo(`規則: ${PHRASE}\nlane: lanea`))), '缺 落地:');
  assert.ok(blocked(write(memo(`規則: ${PHRASE}\nlane: lanea\n落地: pm-only:隨便`))), '有 lane: 不收 pm-only');
  assert.ok(blocked(write(memo(`規則: ${PHRASE}\n行內提到 落地: laneA@${laneA.sha} 不算獨立一行 lane: lanea`))), '句中提及不算');
  assert.ok(passed(write(memo('落地: pm-only:只是 PM 自己的做法'))), '無 lane: 時收 pm-only');
  assert.ok(blocked(write(memo(L(`laneA@${laneA.sha}`, 'lane: nosuchlane')))), 'lane 不在 map');
  assert.ok(blocked(write(memo(L(`laneA@${laneA.sha}`), 'type: feedback'), { AUTOPILOT_LANE_REPO_MAP: path.join(TMP, 'absent.json') })), 'map 缺值');
});

test('誤擋面：不觸發的內容放行', () => {
  assert.ok(passed(write(memo('', 'type: user'))), 'type 非 feedback/project');
  assert.ok(passed(write('---\ntype: feedback\n---\n一律用繁體中文回覆。\n')), '未點名 lane');
  assert.ok(passed(write('---\ntype: feedback\n---\nlanea 今天跑完了。\n')), '無長期規則字詞');
  assert.ok(passed(run({ tool_name: 'Write', tool_input: { file_path: path.join(TMP, 'x.md'), content: memo('') } })), '非 memory 路徑');
  assert.ok(passed(run({ tool_name: 'Write', tool_input: { file_path: path.join(TMP, 'proj', 'memory', 'MEMORY.md'), content: memo('') } })), '索引檔');
  assert.ok(passed(write(memo(''), { AUTOPILOT_FLEET_ADDRESS: 'ns/c/other--claude' })), '非 PM 席');
  assert.ok(passed(run({ tool_name: 'Bash', tool_input: { command: 'ls' } })));
});

test('同一行程第二次評估重新讀 fleet', () => {
  const guard = require('./lane-rule-landing-guard.js');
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
  guard.evaluate(content, env);
  const afterFirst = Number(fs.readFileSync(countFile, 'utf8'));
  guard.evaluate(content, env);
  const afterSecond = Number(fs.readFileSync(countFile, 'utf8'));
  assert.ok(afterSecond - afterFirst > 0, `second evaluation fleet calls ${afterSecond - afterFirst}`);
});

test('Edit：讀現況合成新內容後判斷', () => {
  fs.mkdirSync(path.dirname(MEM), { recursive: true });
  fs.writeFileSync(MEM, memo(L(`laneA@${laneA.sha}`)));
  const edit = (o, n) => run({ tool_name: 'Edit', tool_input: { file_path: MEM, old_string: o, new_string: n } });
  assert.ok(passed(edit('一律要先跑測試', '一律要先跑單元測試')), '不動落地行');
  assert.ok(blocked(edit(`落地: laneA@${laneA.sha}`, '落地: laneB@' + laneB.sha)), '改成別 lane 的提交');
  assert.ok(blocked(edit(`落地: laneA@${laneA.sha}\n`, '')), '刪掉落地行');
});
