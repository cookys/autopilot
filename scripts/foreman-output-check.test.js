const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'foreman-check-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const script = path.join(__dirname, 'foreman-output-check.js');
const raw = path.join(dir, 'raw');
const prep = path.join(dir, 'prep');
const ticket = '0123456789ABCDEFGHJKMNPQRS';
const missing = '1123456789ABCDEFGHJKMNPQRS';
fs.writeFileSync(prep, JSON.stringify({ event: 'event-1', to: 'ns/host/seat--claude', ticket }));
const base = () => ({ v: 1, event_ids: ['event-1'], gap: `缺口 ${ticket}`, actions: [{ type: 'dispatch', to: 'ns/host/seat--claude', title: '標題', text: '處理', done_when: '可查' }], waiting_on: null, evidence: ['備料'] });
function run(v, checker = script) { fs.writeFileSync(raw, typeof v === 'string' ? v : JSON.stringify(v)); return spawnSync(process.execPath, [checker, '--raw', raw, '--prep', prep], { encoding: 'utf8' }); }
function rejected(v, field) { const r = run(v); assert.equal(r.status, 2, r.stderr); assert.ok(JSON.parse(r.stdout).errors.some(e => e.includes(field)), r.stdout); }
test('valid, whitespace and output whitelist', () => { const v = base(); v.actions.push({ type: 'send', to: 'ns/host/seat--claude', text: '傳送', done_when: 'discard' }); const r = run(` \n${JSON.stringify(v)}\t`); assert.equal(r.status, 0, r.stdout); assert.equal(JSON.parse(r.stdout).actions[1].done_when, undefined); });
test('raw envelope and size', () => { for (const v of ['before {}', '{} after', '```json\n{}\n```', '{}{}', '{', ' '.repeat(65537)]) rejected(v, 'raw'); });
test('fields and action constraints', () => {
  const cases = [
    ['v', v => v.v = 2], ['gap', v => v.gap = ''], ['gap', v => v.gap = '字'.repeat(501)],
    ['event_ids', v => v.event_ids = 'event-1'], ['event_ids', v => v.event_ids = ['missing']], ['event_ids', v => v.event_ids = [7]],
    ['actions', v => v.actions = []], ['actions', v => v.actions = Array(4).fill(v.actions[0])],
    ['type', v => v.actions[0].type = 'other'], ['type', v => v.actions.push({ type: 'none', text: '等' })], ['type', v => v.actions = [{ type: 'none', text: '等' }]],
    ['text', v => v.actions[0].text = ''], ['text', v => v.actions[0].text = 'x'.repeat(2001)],
    ['to', v => v.actions[0].to = 'ns/host'], ['to', v => v.actions[0].to = 'ns/host/missing'], ['to', v => v.actions[0] = { type: 'send', text: 'hi' }],
    ['to', v => v.actions[0] = { type: 'comment', to: 'ns/host/seat--claude', text: 'hi' }], ['to', v => { v.actions[0] = { type: 'none', to: 'ns/host/seat--claude', text: 'hi' }; v.waiting_on = '等待'; }],
    ['title', v => delete v.actions[0].title], ['title', v => v.actions[0].title = 'x'.repeat(121)], ['done_when', v => delete v.actions[0].done_when],
    ['waiting_on', v => v.waiting_on = 3], ['evidence', v => v.evidence = []], ['evidence', v => v.evidence = [3]], ['unknown', v => v.unknown = true],
    ['gap', v => v.gap = '壞\uFFFD字'], ['text', v => v.actions[0].text = 'a\u0001b'],
  ];
  for (const [field, change] of cases) { const v = base(); change(v); rejected(v, field); }
});
test('reports all errors', () => { const v = base(); v.v = 0; v.gap = ''; v.evidence = []; const r = run(v); assert.equal(r.status, 2); const errors = JSON.parse(r.stdout).errors.join(' '); for (const k of ['v:', 'gap:', 'evidence:']) assert.ok(errors.includes(k), errors); });
test('ticket provenance in every designated field', () => {
  for (const [name, edit] of [['gap', v => v.gap = missing], ['text', v => v.actions[0].text = missing], ['title', v => v.actions[0].title = missing], ['done_when', v => v.actions[0].done_when = missing], ['waiting_on', v => v.waiting_on = missing], ['evidence', v => v.evidence = [missing]]]) { const v = base(); edit(v); rejected(v, name); }
  const v = base(); v.gap = `x${missing}y`; assert.equal(run(v).status, 0);
});
test('negative control: deleting ticket provenance makes the test fail', () => {
  const source = fs.readFileSync(script, 'utf8');
  const anchor = 'if (!prep.includes(id)) err(field, `ticket ${id} absent from prep`);';
  assert.ok(source.includes(anchor));
  const mutant = path.join(dir, 'mutant.js');
  fs.writeFileSync(mutant, source.replace(anchor, 'void id;'));
  const v = base(); v.gap = missing;
  assert.equal(run(v).status, 2);
  assert.equal(run(v, mutant).status, 0);
});
test('usage and file/prep errors', () => {
  for (const argv of [[], ['--raw', raw, '--raw', raw], ['--raw', '/missing', '--prep', prep]]) { const r = spawnSync(process.execPath, [script, ...argv], { encoding: 'utf8' }); assert.equal(r.status, 3); assert.equal(r.stdout, ''); assert.equal(r.stderr.trim().split('\n').length, 1); }
  const bad = path.join(dir, 'bad'); fs.writeFileSync(bad, '{'); fs.writeFileSync(raw, '{}'); const r = spawnSync(process.execPath, [script, '--raw', raw, '--prep', bad], { encoding: 'utf8' }); assert.equal(r.status, 3); assert.equal(r.stdout, '');
});
