'use strict';
// scripts/pm-ask.test.js — Request register CLI & views (P1).
// Run: node --test scripts/pm-ask.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CLI = path.join(__dirname, 'pm-ask.js');
const SCHEMA = 'autopilot.askpm/1';
const VALID_ULID = '01M7KZZ1ZT3V1KTKNR3E4MFK4B';

function makeStore(rows) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-ask-test-'));
  const state = path.join(home, 'state');
  fs.mkdirSync(state, { recursive: true });
  if (rows && rows.length > 0) {
    fs.writeFileSync(
      path.join(state, 'askpm.jsonl'),
      rows.map((r) => JSON.stringify(r)).join('\n') + '\n',
      'utf8',
    );
  }
  return {
    home,
    state,
    run(args, extraEnv = {}) {
      const cwd = extraEnv.CWD;
      const envExtra = { ...extraEnv };
      delete envExtra.CWD;
      return spawnSync(process.execPath, [CLI, ...args], {
        encoding: 'utf8',
        cwd,
        env: {
          PATH: process.env.PATH,
          HOME: home,
          TMPDIR: home,
          AUTOPILOT_STATE_DIR: state,
          ...(args[0] === 'list' ? { AUTOPILOT_PM_ASK_NOW: '2027-01-01T00:00:00.000Z' } : {}),
          ...envExtra,
        },
      });
    },
    readRows() {
      const f = path.join(state, 'askpm.jsonl');
      if (!fs.existsSync(f)) return [];
      return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    },
    cleanup() {
      fs.rmSync(home, { recursive: true, force: true });
    },
  };
}

function askRow(id, text, atIso, sessionId = 's1') {
  return { schema: SCHEMA, kind: 'ask', at: atIso, ask_id: id, session_id: sessionId, text };
}

// --- G6 P3 (sample 1): evidence and task must be dated not before the ask ---
const ASK_AT = '2026-12-04T00:00:00.000Z';
const ALPHA = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
function ulidAt(iso) { // a real ULID whose time part encodes `iso`
  let t = Date.parse(iso); let head = '';
  for (let i = 0; i < 10; i += 1) { head = ALPHA[t % 32] + head; t = Math.floor(t / 32); }
  return `${head}AAAAAAAAAAAAAAAA`;
}
const OLD_ULID = ulidAt('2026-12-03T00:00:00.000Z');
const NEW_ULID = ulidAt('2026-12-04T01:00:00.000Z');
const PM_ADDR = 'ns/courier/pm--claude';

function gitRepo(home) { // two commits: one before the ask, one after it
  const repo = path.join(home, 'repo'); fs.mkdirSync(repo);
  const sh = (args, date) => spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: home, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', ...(date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {}) } });
  sh(['init', '-q']);
  fs.writeFileSync(path.join(repo, 'f'), '1'); sh(['add', 'f']); sh(['commit', '-q', '-m', 'old'], '2026-12-03T00:00:00Z');
  const oldSha = sh(['rev-parse', 'HEAD']).stdout.trim();
  fs.writeFileSync(path.join(repo, 'f'), '2'); sh(['commit', '-q', '-am', 'new'], '2026-12-05T00:00:00Z');
  const newSha = sh(['rev-parse', 'HEAD']).stdout.trim();
  return { repo, oldSha, newSha };
}

test('close: evidence must be an artifact dated not before the ask (self-reports, URLs, cards, old shas refused)', () => {
  const s = makeStore([askRow('a-11111111', 'check build', ASK_AT)]);
  try {
    const { repo, oldSha, newSha } = gitRepo(s.home);
    const absNew = path.join(s.home, 'proof-new.txt'); fs.writeFileSync(absNew, 'ok');
    const absOld = path.join(s.home, 'proof-old.txt'); fs.writeFileSync(absOld, 'ok');
    fs.utimesSync(absOld, new Date('2026-12-03T00:00:00Z'), new Date('2026-12-03T00:00:00Z'));
    fs.utimesSync(absNew, new Date('2026-12-05T00:00:00Z'), new Date('2026-12-05T00:00:00Z'));
    for (const bad of [null, 'done', 'abc123', 'http://example.com/1', path.join(s.home, 'missing.txt')]) {
      assert.equal(s.run(bad === null ? ['close', 'a-11111111'] : ['close', 'a-11111111', '--evidence', bad]).status, 2, String(bad));
    }
    assert.equal(s.run(['close', 'a-99999999', '--evidence', `${repo}@${newSha}`]).status, 2, 'unknown ask');
    // refused although well-formed: not comparable (URL, card) or older than the ask
    const ghost = fleetStub(s.home);
    for (const ref of ['https://example.com/pr/42', 'd-522f32f4', `${repo}@${oldSha}`, OLD_ULID, absOld, 'abc1234', s.home, absNew]) {
      const r = s.run(['close', 'a-11111111', '--evidence', ref], { FLEET_BIN: ghost.bin, STUB_DIR: ghost.dir, CWD: repo });
      assert.equal(r.status, 2, `${ref} must be refused: ${r.stderr}`);
    }
    assert.match(s.run(['close', 'a-11111111', '--evidence', absNew]).stderr, /檔案路徑/);
    assert.match(s.run(['close', 'a-11111111', '--evidence', oldSha], { CWD: repo }).stderr, /predates the ask/);
    const dir = s.run(['close', 'a-11111111', '--evidence', s.home]);
    assert.equal(dir.status, 2);
    assert.equal(s.readRows().filter((r) => r.kind === 'disposition').length, 0);
    for (const ref of [newSha, NEW_ULID]) {
      const ok = s.run(['close', 'a-11111111', '--evidence', ref], { CWD: repo });
      assert.equal(ok.status, 0, `${ref} should succeed: ${ok.stderr}`);
    }
    assert.deepEqual(s.readRows().filter((r) => r.kind === 'disposition').map((d) => d.evidence), [newSha, NEW_ULID]);
  } finally {
    s.cleanup();
  }
});

function fleetStub(home) {
  const f = path.join(home, 'fleet-stub.js');
  fs.writeFileSync(f, `#!/usr/bin/env node
const fs=require('fs');const a=process.argv.slice(2);const d=process.env.STUB_DIR;
if(process.env.STUB_MODE==='boom'){process.stderr.write('boom\\n');process.exit(1);}
try{process.stdout.write(fs.readFileSync(d+'/show-'+a[2]+'.json','utf8'));}catch{process.stderr.write("fleet: no task '"+a[2]+"' in this courier's table or at the hub\\n");process.exit(1);}
`, { mode: 0o755 });
  const dir = fs.mkdtempSync(path.join(home, 'stub-'));
  return { bin: f, dir, show(id, obj) { fs.writeFileSync(path.join(dir, `show-${id}.json`), JSON.stringify({ task_id: id, ...obj })); } };
}

test('progress validates task ULID and ask_id, and that fleet task show finds the task', () => {
  const s = makeStore([askRow('a-22222222', 'run p1', ASK_AT)]);
  try {
    const st = fleetStub(s.home);
    const env = { FLEET_BIN: st.bin, STUB_DIR: st.dir, AUTOPILOT_FLEET_ADDRESS: PM_ADDR };
    st.show(NEW_ULID, { requester: 'pm--claude', requester_addr: PM_ADDR, state: 'running' });
    st.show(OLD_ULID, { requester: 'pm--claude', requester_addr: PM_ADDR, state: 'running' });
    const GONE = ulidAt('2026-12-04T03:00:00.000Z');
    assert.equal(s.run(['progress', 'a-22222222', '--task', 'bad-ulid'], env).status, 2);
    assert.equal(s.run(['progress', 'a-unknown1', '--task', NEW_ULID], env).status, 2);
    const noTask = s.run(['progress', 'a-22222222', '--task', GONE], env);
    assert.equal(noTask.status, 2); assert.match(noTask.stderr, /does not exist/);
    assert.equal(s.readRows().filter((r) => r.kind === 'disposition').length, 0);
    // control: only the task changed
    const ok = s.run(['progress', 'a-22222222', '--task', NEW_ULID], env);
    assert.equal(ok.status, 0, ok.stderr);
    const disp = s.readRows().find((r) => r.kind === 'disposition');
    assert.equal(disp.schema, SCHEMA);
    assert.equal(disp.ask_id, 'a-22222222');
    assert.equal(disp.action, 'progress');
    assert.equal(disp.task, NEW_ULID);
  } finally {
    s.cleanup();
  }
});

test('progress: fleet unreadable (not "not found") is refused', () => {
  const s = makeStore([askRow('a-33333333', 'run p1', ASK_AT)]);
  try {
    const st = fleetStub(s.home);
    const r = s.run(['progress', 'a-33333333', '--task', NEW_ULID], { FLEET_BIN: st.bin, STUB_DIR: st.dir, STUB_MODE: 'boom', AUTOPILOT_FLEET_ADDRESS: PM_ADDR });
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /unreadable/);
    assert.equal(s.readRows().filter((row) => row.kind === 'disposition').length, 0);
  } finally {
    s.cleanup();
  }
});

test('supersede rejects self, unknown, or older target, and accepts newer target', () => {
  const t1 = '2026-11-16T01:00:00.000Z';
  const t2 = '2026-11-16T02:00:00.000Z';
  const s = makeStore([
    askRow('a-11111111', 'old ask', t1),
    askRow('a-22222222', 'new ask', t2),
  ]);
  try {
    assert.equal(s.run(['supersede', 'a-11111111', 'a-11111111']).status, 2, 'self supersede refused');
    assert.equal(s.run(['supersede', 'a-11111111', 'a-missing0']).status, 2, 'unknown new refused');
    assert.equal(s.run(['supersede', 'a-missing0', 'a-22222222']).status, 2, 'unknown old refused');
    assert.equal(s.run(['supersede', 'a-22222222', 'a-11111111']).status, 2, 'older target refused');

    const ok = s.run(['supersede', 'a-11111111', 'a-22222222']);
    assert.equal(ok.status, 0, ok.stderr);
    const disp = s.readRows().find((r) => r.kind === 'disposition');
    assert.equal(disp.ask_id, 'a-11111111');
    assert.equal(disp.action, 'supersede');
    assert.equal(disp.superseded_by, 'a-22222222');
  } finally {
    s.cleanup();
  }
});

test('overdue shows 25h ask, excludes 23h and disposed asks, and ignores legacy rows', () => {
  const now = Date.now();
  const h25 = new Date(now - 25 * 3600 * 1000).toISOString();
  const h23 = new Date(now - 23 * 3600 * 1000).toISOString();
  const h48 = new Date(now - 48 * 3600 * 1000).toISOString();
  const s = makeStore([
    // Legacy rows before first ask_id must be ignored
    { schema: SCHEMA, kind: 'ask', at: h48, text: 'legacy ask should be ignored' },
    { schema: SCHEMA, kind: 'reply', at: h48, lines: ['legacy reply'], text: 'legacy reply' },
    askRow('a-25hours0', 'ask from 25h ago', h25),
    askRow('a-23hours0', 'ask from 23h ago', h23),
    askRow('a-closed00', 'closed 25h ask', h25),
    { schema: SCHEMA, kind: 'disposition', at: h23, ask_id: 'a-closed00', action: 'close', evidence: 'abc1234' },
  ]);
  try {
    const overdue = s.run(['overdue']);
    assert.equal(overdue.status, 0, overdue.stderr);
    assert.match(overdue.stdout, /^a-25hours0 25h ask from 25h ago\n?$/);
    assert.equal(overdue.stdout.includes('a-23hours0'), false);
    assert.equal(overdue.stdout.includes('a-closed00'), false);
    assert.equal(overdue.stdout.includes('legacy ask'), false);

    const openList = s.run(['list', '--open']);
    assert.equal(openList.status, 0, openList.stderr);
    const openLines = openList.stdout.trim().split('\n');
    assert.equal(openLines.length, 2);
    assert.match(openLines[0], /^a-25hours0 /);
    assert.match(openLines[1], /^a-23hours0 /);

    const allList = s.run(['list']);
    assert.equal(allList.status, 0, allList.stderr);
    assert.equal(allList.stdout.trim().split('\n').length, 3, 'legacy row ignored in list');
  } finally {
    s.cleanup();
  }
});

test('list and overdue cap at 30 lines plus "… N more"', () => {
  const now = Date.now();
  const rows = [];
  for (let i = 1; i <= 31; i += 1) {
    const hex = i.toString(16).padStart(8, '0');
    const at = new Date(now - (25 + i) * 3600 * 1000).toISOString();
    rows.push(askRow(`a-${hex}`, `ask number ${i} with some extra text that is long enough to verify truncation beyond 60 chars`, at));
  }
  const s = makeStore(rows);
  try {
    const res = s.run(['overdue']);
    assert.equal(res.status, 0, res.stderr);
    const lines = res.stdout.trim().split('\n');
    assert.equal(lines.length, 31, '30 ask lines + 1 overflow line');
    assert.equal(lines[30], '… 1 more');
    for (let i = 0; i < 30; i += 1) {
      const parts = lines[i].split(' ');
      assert.ok(parts[0].startsWith('a-'));
      assert.ok(parts.slice(2).join(' ').length <= 60);
    }

    const listRes = s.run(['list', '--open']);
    assert.equal(listRes.status, 0, listRes.stderr);
    const listLines = listRes.stdout.trim().split('\n');
    assert.equal(listLines.length, 31);
    assert.equal(listLines[30], '… 1 more');
  } finally {
    s.cleanup();
  }
});

test('list --answers formats status, Taipei time, grouped latest reply, and --open filter', () => {
  // Empty store returns empty string and exit 0
  const emptyStore = makeStore([]);
  try {
    const emptyRes = emptyStore.run(['list', '--answers']);
    assert.equal(emptyRes.status, 0, emptyRes.stderr);
    assert.equal(emptyRes.stdout, '');
  } finally {
    emptyStore.cleanup();
  }

  const s = makeStore([
    // (a) Answered ask with multiline reply (first line only)
    askRow('a-ans00001', 'check deployment status for api server', '2026-11-16T10:00:00.000Z'),
    {
      schema: SCHEMA,
      kind: 'disposition',
      at: '2026-11-16T10:05:00.000Z',
      ask_id: 'a-ans00001',
      action: 'reply',
      text: 'deployed v2 cleanly\nsecond line ignored',
      ambiguous: true,
    },
    // (b) Unanswered ask + (d) UTC 16:30 -> Taipei next day 00:30
    askRow('a-unans002', 'why did nightly build fail', '2026-11-16T16:30:00.000Z'),
    // (c) Same topic asked twice, second one answered (and older reply vs newer reply)
    askRow('a-dup00003', 'status of migration job', '2026-11-16T08:00:00.000Z'),
    {
      schema: SCHEMA,
      kind: 'disposition',
      at: '2026-11-16T08:10:00.000Z',
      ask_id: 'a-dup00003',
      action: 'reply',
      text: 'earlier reply',
    },
    askRow('a-dup00004', 'status of migration job', '2026-11-16T09:00:00.000Z'),
    {
      schema: SCHEMA,
      kind: 'disposition',
      at: '2026-11-16T09:15:00.000Z',
      ask_id: 'a-dup00004',
      action: 'reply',
      text: 'latest migration reply',
    },
    // (e) Disposed without reply -> 已處置, excluded by --open
    askRow('a-disp0005', 'closed without reply', '2026-11-16T11:00:00.000Z'),
    {
      schema: SCHEMA,
      kind: 'disposition',
      at: '2026-11-16T11:05:00.000Z',
      ask_id: 'a-disp0005',
      action: 'close',
      evidence: 'abc1234',
    },
  ]);

  try {
    const allRes = s.run(['list', '--answers']);
    assert.equal(allRes.status, 0, allRes.stderr);
    const lines = allRes.stdout.trim().split('\n');
    assert.equal(lines.length, 4, `expected 4 grouped lines, got:\n${allRes.stdout}`);

    // newest first: 11-17 00:30, 11-16 19:00, 11-16 18:00, 11-16 17:00
    // (b) + (d) UTC 16:30 -> Taipei 11-17 00:30; no-reply asks older than UNANSWERED_FRESH_MS are 舊紀錄 (PM 01M8N4VP)
    assert.equal(lines[0], '舊紀錄 11-17 00:30 why did nightly build fail ｜ （尚無答案）');
    // (e) disposed without reply
    assert.equal(lines[1], '已處置 11-16 19:00 closed without reply ｜ （尚無答案）');
    // (a)
    assert.equal(lines[2], '已答 11-16 18:00 check deployment status for api server ｜ deployed v2 cleanly');
    // (c) merged into 1 line with latest reply
    assert.equal(lines[3], '已答 ×2 11-16 17:00 status of migration job ｜ latest migration reply');

    // (e) --open excludes disposed
    const openRes = s.run(['list', '--answers', '--open']);
    assert.equal(openRes.status, 0, openRes.stderr);
    const openLines = openRes.stdout.trim().split('\n');
    assert.equal(openLines.length, 2);
    assert.equal(openRes.stdout.includes('closed without reply'), false);
  } finally {
    s.cleanup();
  }
});

test('list --answers marks pre-cutoff, past-the-hour and no-reply-log asks as 舊紀錄, fresh post-cutoff as 未答', () => {
  // (a) pre-cutoff without reply -> 舊紀錄; (b) post-cutoff within the 1 h no-reply floor -> 未答; (b2) post-cutoff but past the floor -> 舊紀錄
  const s = makeStore([
    askRow('a-old00001', 'old ask before reply writer', '2026-11-20T10:00:00.000Z'),
    askRow('a-rep00002', 'first ask with reply', '2026-11-24T01:00:00.000Z'),
    {
      schema: SCHEMA,
      kind: 'disposition',
      at: '2026-11-24T01:05:00.000Z',
      ask_id: 'a-rep00002',
      action: 'reply',
      text: 'writer is live',
    },
    askRow('a-new00003', 'new ask after cutoff', '2026-12-31T23:30:00.000Z'),
    askRow('a-stale0004', 'stale ask past the hour floor', '2026-12-31T20:00:00.000Z'),
  ]);
  try {
    const res = s.run(['list', '--answers']);
    assert.equal(res.status, 0, res.stderr);
    const lines = res.stdout.trim().split('\n');
    assert.equal(lines.length, 4);
    // newest first
    assert.match(lines[0], /^未答 /);
    assert.match(lines[1], /^舊紀錄 /);
    assert.match(lines[2], /^已答 /);
    assert.match(lines[3], /^舊紀錄 /);

    // --open still lists 舊紀錄
    const openRes = s.run(['list', '--open']);
    assert.equal(openRes.status, 0, openRes.stderr);
    assert.equal(openRes.stdout.includes('a-old00001'), true);
  } finally {
    s.cleanup();
  }

  // (c) no reply rows at all -> 舊紀錄
  const noReplyStore = makeStore([
    askRow('a-only0001', 'ask when no reply rows exist', '2026-11-20T10:00:00.000Z'),
  ]);
  try {
    const res = noReplyStore.run(['list', '--answers']);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout.trim(), /^舊紀錄 /);
  } finally {
    noReplyStore.cleanup();
  }
});

test('groupAsks merges prefix-matching asks within 30m in same scope, and respects boundaries', () => {
  // (d) 3 asks with same >=8-char prefix, <=11m apart, same scope -> merged into 1 with count=3
  const sMerged = makeStore([
    askRow('a-pfx00001', 'fleet-glm 開好了沒?', '2026-11-24T04:49:00.000Z', 's1'),
    askRow('a-pfx00002', 'fleet-glm 開好了沒? 我等很久了', '2026-11-24T05:00:00.000Z', 's1'),
    askRow('a-pfx00003', 'fleet-glm 開好了沒? 我等很久了 請回我', '2026-11-24T05:07:00.000Z', 's1'),
  ]);
  try {
    const res = sMerged.run(['list']);
    assert.equal(res.status, 0, res.stderr);
    const lines = res.stdout.trim().split('\n');
    assert.equal(lines.length, 1);
    assert.match(lines[0], /\(x3\)/);
  } finally {
    sMerged.cleanup();
  }

  // (e) same 3 asks but 40m apart -> not merged
  const sFar = makeStore([
    askRow('a-far00001', 'fleet-glm 開好了沒?', '2026-11-24T04:00:00.000Z', 's1'),
    askRow('a-far00002', 'fleet-glm 開好了沒? 我等很久了', '2026-11-24T04:40:00.000Z', 's1'),
    askRow('a-far00003', 'fleet-glm 開好了沒? 我等很久了 請回我', '2026-11-24T05:20:00.000Z', 's1'),
  ]);
  try {
    const res = sFar.run(['list']);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.trim().split('\n').length, 3);
  } finally {
    sFar.cleanup();
  }

  // (f) same time but different scope -> not merged
  const sDiffScope = makeStore([
    askRow('a-scp00001', 'fleet-glm 開好了沒?', '2026-11-24T04:49:00.000Z', 's1'),
    askRow('a-scp00002', 'fleet-glm 開好了沒? 我等很久了', '2026-11-24T04:55:00.000Z', 's2'),
  ]);
  try {
    const res = sDiffScope.run(['list']);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.trim().split('\n').length, 2);
  } finally {
    sDiffScope.cleanup();
  }

  // (g) prefix only 5 chars -> not merged
  const sShort = makeStore([
    askRow('a-sht00001', 'abcde?', '2026-11-24T04:49:00.000Z', 's1'),
    askRow('a-sht00002', 'abcde extra text here', '2026-11-24T04:55:00.000Z', 's1'),
  ]);
  try {
    const res = sShort.run(['list']);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.trim().split('\n').length, 2);
  } finally {
    sShort.cleanup();
  }
});

test('list --answers --open drops 舊紀錄 groups, shows ×N for merged asks, and where reports path, hook state and last ask', () => {
  const reply = { schema: 'autopilot.askpm/1', kind: 'disposition', action: 'reply', ask_id: 'a-new00001', at: '2026-11-24T02:00:00.000Z', text: '好了' }
  const s = makeStore([
    askRow('a-old00001', '很久以前的問題要夠長才行', '2026-11-19T07:07:00.000Z', 's0'),
    askRow('a-new00001', 'caddy 改好沒 請回報狀態', '2026-11-24T01:00:00.000Z', 's1'),
    reply,
    askRow('a-new00002', 'fleet-glm 開好了沒?', '2026-11-24T11:30:00.000Z', 's1'),
    askRow('a-new00003', 'fleet-glm 開好了沒? 再問一次', '2026-11-24T11:35:00.000Z', 's1'),
  ]);
  try {
    const all = s.run(['list', '--answers'], { AUTOPILOT_PM_ASK_NOW: '2026-11-24T12:00:00.000Z' });
    assert.equal(all.status, 0, all.stderr);
    assert.ok(all.stdout.includes('舊紀錄'), all.stdout);
    const open = s.run(['list', '--open', '--answers'], { AUTOPILOT_PM_ASK_NOW: '2026-11-24T12:00:00.000Z' });
    assert.equal(open.status, 0, open.stderr);
    assert.ok(!open.stdout.includes('舊紀錄'), open.stdout);
    assert.ok(open.stdout.includes('未答 ×2'), open.stdout);
    const where = s.run(['where']);
    assert.equal(where.status, 0, where.stderr);
    assert.ok(where.stdout.includes(path.join(s.state, 'askpm.jsonl')), where.stdout);
    assert.ok(where.stdout.includes('hook_enabled no'), where.stdout);
    assert.ok(where.stdout.includes('asks 4'), where.stdout);
  } finally {
    s.cleanup();
  }
});

test('list --answers shows the newest asks first so the 30-line cap drops the oldest', () => {
  const rows = [];
  for (let i = 0; i < 40; i += 1) {
    const hh = String(Math.floor(i / 2)).padStart(2, '0');
    const mm = i % 2 === 0 ? '00' : '30';
    rows.push(askRow('a-nf' + String(i).padStart(6, '0'), 'distinct question number ' + i + ' ' + 'x'.repeat(i + 1), '2026-11-23T' + hh + ':' + mm + ':00.000Z', 's-' + i));
  }
  const s = makeStore(rows);
  try {
    const res = s.run(['list', '--answers']);
    assert.equal(res.status, 0, res.stderr);
    const lines = res.stdout.trim().split('\n');
    assert.equal(lines.length, 31);
    assert.ok(lines[0].includes('question number 39'), lines[0]);
    assert.ok(lines[29].includes('question number 10'), lines[29]);
    assert.equal(lines[30], '… 10 more');
  } finally {
    s.cleanup();
  }
});

test('list --answers calls a no-reply ask past one hour an old record; within the hour it stays 未答 (PM 01M8N4VP)', () => {
  const s = makeStore([
    askRow('a-rc000001', 'older than a day question text', '2026-11-22T04:00:00.000Z', 's1'),
    askRow('a-rc000002', 'caddy 改好沒 請回報狀態', '2026-11-24T10:59:00.000Z', 's2'),
    askRow('a-rc000003', 'fresh ask inside the hour window', '2026-11-24T11:30:00.000Z', 's3'),
  ]);
  try {
    const res = s.run(['list', '--answers', '--open'], { AUTOPILOT_PM_ASK_NOW: '2026-11-24T12:00:00.000Z' });
    assert.equal(res.status, 0, res.stderr);
    const lines = res.stdout.trim().split('\n');
    assert.equal(lines.length, 1, res.stdout);
    assert.match(lines[0], /^未答 11-24 19:30 fresh ask inside the hour window/);
    const all = s.run(['list', '--answers'], { AUTOPILOT_PM_ASK_NOW: '2026-11-24T12:00:00.000Z' });
    assert.ok(all.stdout.includes('舊紀錄 11-22'), all.stdout);
    assert.ok(all.stdout.includes('舊紀錄 11-24 18:59 caddy'), all.stdout);
  } finally {
    s.cleanup();
  }
});

test('list --answers leaves out handoff resume instructions; a real question that mentions handoff stays', () => {
  const s = makeStore([
    askRow('a-hf000001', 'read /run/user/<uid>/autopilot/handoff/35c203e4-be96-4b82-824f-7b0a46c4969c.md 接續', '2026-11-24T10:00:00.000Z', 's1'),
    askRow('a-hf000002', '這個 handoff 是不是寫太長了', '2026-11-24T10:05:00.000Z', 's2'),
  ]);
  try {
    const res = s.run(['list', '--answers']);
    assert.equal(res.status, 0, res.stderr);
    const lines = res.stdout.trim().split('\n');
    assert.equal(lines.length, 1, res.stdout);
    assert.ok(lines[0].includes('handoff 是不是寫太長'), lines[0]);
  } finally {
    s.cleanup();
  }
});

test('list --answers --json gives newest-first records with status, count, ask and answer', () => {
  const s = makeStore([
    askRow('a-js000001', '舊的問題', '2026-11-24T09:00:00.000Z', 's1'),
    askRow('a-js000002', '新的問題 caddy 好了嗎', '2026-11-24T11:30:00.000Z', 's2'),
  ]);
  try {
    const res = s.run(['list', '--answers', '--json'], { AUTOPILOT_PM_ASK_NOW: '2026-11-24T12:00:00.000Z' });
    assert.equal(res.status, 0, res.stderr);
    const recs = JSON.parse(res.stdout);
    assert.equal(recs.length, 2);
    assert.equal(recs[0].ask, '新的問題 caddy 好了嗎');
    assert.equal(recs[0].status, '未答');
    assert.equal(recs[0].answer, null);
    assert.equal(recs[0].count, 1);
    // --json no longer needs --answers: untruncated ask_id/at/status records, no ask text
    const bareJson = s.run(['list', '--json']);
    assert.equal(bareJson.status, 0, bareJson.stderr);
    const bare = JSON.parse(bareJson.stdout);
    assert.equal(bare.length, 2);
    assert.deepEqual(bare[0], { ask_id: 'a-js000001', at: '2026-11-24T09:00:00.000Z', status: '舊紀錄' });
    assert.equal(bareJson.stdout.includes('新的問題'), false, 'ask text must not leak into list --json');
  } finally {
    s.cleanup();
  }
});

test('list --answers masks credential-looking strings in ask text (old rows stored raw)', () => {
  const fake = ['Zq', '8Kx', 'Lm3Np', '7Rt2Vw', 'Yb5Hc', '9Df4Gj', '1Sa6Pe'].join('');
  const s = makeStore([askRow('a-mk000001', '這組給你 ' + fake + ' 收好', '2026-11-24T10:00:00.000Z', 's1')]);
  try {
    const res = s.run(['list', '--answers', '--json'], { AUTOPILOT_PM_ASK_NOW: '2026-11-24T12:00:00.000Z' });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.includes(fake), false);
    assert.ok(JSON.parse(res.stdout)[0].ask.includes('〔已遮罩〕'));
  } finally {
    s.cleanup();
  }
});

test('list --answers joins the hook-written kind "reply" rows back to their ask', () => {
  const s = makeStore([
    askRow('a-rk000001', '好了嗎', '2026-11-24T10:00:00.000Z', 's1'),
    { schema: SCHEMA, kind: 'reply', at: '2026-11-24T10:05:00.000Z', ts: '2026-11-24T10:05:00.000Z', ask_id: 'a-rk000001', session_id: 's1', turn: 1, lines: ['好了'], text: '好了\n細節' },
  ]);
  try {
    const res = s.run(['list', '--answers', '--json'], { AUTOPILOT_PM_ASK_NOW: '2026-11-24T12:00:00.000Z' });
    assert.equal(res.status, 0, res.stderr);
    const rec = JSON.parse(res.stdout)[0];
    assert.equal(rec.status, '已答');
    assert.equal(rec.answer, '好了\n細節');
  } finally {
    s.cleanup();
  }
});

test('an ask made before the first linked reply is 舊紀錄 even when it is under 24 hours old', () => {
  const s = makeStore([
    askRow('a-co000001', '更早的問題', '2026-11-24T09:00:00.000Z', 's1'),
    askRow('a-co000002', '之後的問題', '2026-11-24T11:30:00.000Z', 's1'),
    askRow('a-co000003', '已答的問題', '2026-11-24T11:00:00.000Z', 's1'),
    { schema: SCHEMA, kind: 'reply', at: '2026-11-24T11:04:00.000Z', ask_id: 'a-co000003', session_id: 's1', text: '好' },
  ]);
  try {
    const res = s.run(['list', '--answers', '--json'], { AUTOPILOT_PM_ASK_NOW: '2026-11-24T12:00:00.000Z' });
    const by = Object.fromEntries(JSON.parse(res.stdout).map(r => [r.ask, r.status]));
    assert.equal(by['更早的問題'], '舊紀錄');
    assert.equal(by['之後的問題'], '未答');
    assert.equal(by['已答的問題'], '已答');
  } finally {
    s.cleanup();
  }
});

test('list hides old polluted and voided asks; purge-injected dry-run and --apply work with backup and --drop-prefix', () => {
  const t = '2026-11-24T10:00:00.000Z';
  const s = makeStore([]);
  try {
    const file = path.join(s.state, 'askpm.jsonl');
    const rawLines = [
      JSON.stringify(askRow('a-real0001', '正常的問題', t, 's1')),
      'not-valid-json-line-kept-verbatim',
      JSON.stringify(askRow('a-fleet002', '[fleet] from ns/host-a/dev--claude: hi', t, 's1')),
      JSON.stringify({ schema: SCHEMA, kind: 'reply', at: t, ask_id: 'a-fleet002', text: 'reply to fleet' }),
      JSON.stringify(askRow('a-void0003', '假裝人類', t, 's1')),
      JSON.stringify({ schema: SCHEMA, kind: 'void', at: t, ask_id: 'a-void0003' }),
      JSON.stringify(askRow('a-cron0004', '[S8-S12 5 分鐘追蹤] check status', t, 's1')),
    ];
    const original = rawLines.join('\n') + '\n';
    fs.writeFileSync(file, original, 'utf8');

    const listed = s.run(['list']);
    assert.equal(listed.status, 0, listed.stderr);
    assert.ok(listed.stdout.includes('a-real0001'));
    assert.equal(listed.stdout.includes('a-fleet002'), false);
    assert.equal(listed.stdout.includes('a-void0003'), false);

    const dry = s.run(['purge-injected', '--drop-prefix', '[S8-S12 5 分鐘追蹤]']);
    assert.equal(dry.status, 0, dry.stderr);
    assert.equal(dry.stdout.trim(), 'would remove 5 rows (3 asks) of 7');
    assert.equal(fs.readFileSync(file, 'utf8'), original);

    const applied = s.run(['purge-injected', '--drop-prefix', '[S8-S12 5 分鐘追蹤]', '--apply']);
    assert.equal(applied.status, 0, applied.stderr);
    assert.match(applied.stdout, /removed 5 rows \(3 asks\) of 7/);
    const bakMatch = applied.stdout.match(/^backup (.+)$/m);
    assert.ok(bakMatch, 'backup path printed');
    assert.equal(fs.readFileSync(bakMatch[1], 'utf8'), original);
    assert.ok(applied.stdout.includes(`cp ${bakMatch[1]} ${file}`));

    const after = fs.readFileSync(file, 'utf8');
    assert.equal(after, `${rawLines[0]}\n${rawLines[1]}\n`);
  } finally {
    s.cleanup();
  }
});

test('close refuses a file path and accepts only a 7-40 hex sha or a 26-char id', () => {
  const s = makeStore([askRow('a-11111111', 'check build', ASK_AT)]);
  try {
    const { repo, oldSha, newSha } = gitRepo(s.home);
    const absNew = path.join(s.home, 'proof-new.txt');
    fs.writeFileSync(absNew, 'ok');
    const pathRun = s.run(['close', 'a-11111111', '--evidence', absNew]);
    assert.equal(pathRun.status, 2);
    assert.match(pathRun.stderr, /檔案路徑/);
    assert.match(pathRun.stderr, /7～40/);
    assert.match(pathRun.stderr, /26 碼/);
    const repoAt = s.run(['close', 'a-11111111', '--evidence', `${repo}@${newSha}`]);
    assert.equal(repoAt.status, 2, repoAt.stderr);
    const old = s.run(['close', 'a-11111111', '--evidence', oldSha], { CWD: repo });
    assert.equal(old.status, 2, old.stderr);
    assert.match(old.stderr, /predates the ask/);
    const shaOk = s.run(['close', 'a-11111111', '--evidence', newSha], { CWD: repo });
    assert.equal(shaOk.status, 0, shaOk.stderr);
    const ulidOk = s.run(['close', 'a-11111111', '--evidence', NEW_ULID]);
    assert.equal(ulidOk.status, 0, ulidOk.stderr);
    assert.equal(s.run(['undisposed']).stdout.trim(), '未處置 ask 數為 0');
  } finally {
    s.cleanup();
  }
});

test('progress binds an older open task from any requester and refuses a closed or unreadable task', () => {
  const s = makeStore([askRow('a-22222222', 'run p1', ASK_AT)]);
  try {
    const st = fleetStub(s.home);
    const env = { FLEET_BIN: st.bin, STUB_DIR: st.dir, AUTOPILOT_FLEET_ADDRESS: PM_ADDR };
    st.show(OLD_ULID, { requester: 'lane--claude', requester_addr: 'ns/courier/lane--claude', state: 'running' });
    const older = s.run(['progress', 'a-22222222', '--task', OLD_ULID], env);
    assert.equal(older.status, 0, older.stderr);
    const CLOSED = ulidAt('2026-12-04T04:00:00.000Z');
    st.show(CLOSED, { state: 'done' });
    const closed = s.run(['progress', 'a-22222222', '--task', CLOSED], env);
    assert.equal(closed.status, 2);
    assert.match(closed.stderr, /已結|closed|done/);
    const unread = s.run(['progress', 'a-22222222', '--task', NEW_ULID], { ...env, STUB_MODE: 'boom' });
    assert.equal(unread.status, 2);
    assert.match(unread.stderr, /unreadable|讀不到|not verified/);
  } finally {
    s.cleanup();
  }
});

test('answer and duplicate dispose an ask; a status question needs --reading; undisposed count reaches 0', () => {
  const s = makeStore([
    askRow('a-aaaa0001', '現況有幾張未結單', ASK_AT),
    askRow('a-bbbb0002', '幫我開一張卡', ASK_AT),
    askRow('a-cccc0003', '再問一次開卡', '2026-12-04T02:00:00.000Z'),
  ]);
  try {
    const st = fleetStub(s.home);
    const env = { FLEET_BIN: st.bin, STUB_DIR: st.dir };
    st.show(NEW_ULID, { state: 'running' });
    const need = s.run(['answer', 'a-aaaa0001'], env);
    assert.equal(need.status, 2);
    assert.match(need.stderr, /--reading/);
    const flagged = s.run(['answer', 'a-bbbb0002', '--status-question'], env);
    assert.equal(flagged.status, 2);
    const answered = s.run(['answer', 'a-aaaa0001', '--reading', '未結 3'], env);
    assert.equal(answered.status, 0, answered.stderr);
    const plain = s.run(['answer', 'a-bbbb0002'], env);
    assert.equal(plain.status, 0, plain.stderr);
    const dup = s.run(['duplicate', 'a-cccc0003', '--of', 'a-bbbb0002'], env);
    assert.equal(dup.status, 0, dup.stderr);
    const dupTask = s.run(['duplicate', 'a-cccc0003', '--of', NEW_ULID], env);
    assert.equal(dupTask.status, 0, dupTask.stderr);
    const count = s.run(['undisposed'], env);
    assert.equal(count.status, 0, count.stderr);
    assert.equal(count.stdout.trim(), '未處置 ask 數為 0');
    const actions = s.readRows().filter((r) => r.kind === 'disposition').map((r) => r.action);
    assert.ok(actions.includes('answer') && actions.includes('duplicate'));
  } finally {
    s.cleanup();
  }
});

// triage fixture: three undisposed asks (each with a distinctive text marker that must never leak)
// plus one disposed ask that must be excluded, and four hub tasks covering all three advice classes.
function triageFixture(s) {
  const done1 = ulidAt('2026-12-04T01:00:00.000Z');
  const done2 = ulidAt('2026-12-05T02:00:00.000Z'); // newer done task: the 可關 evidence must be this one
  const running1 = ulidAt('2026-12-04T03:00:00.000Z');
  const cancelled1 = ulidAt('2026-12-04T04:00:00.000Z');
  const tasks = [
    { task_id: done1, title: 'fix ask a-6083375b first pass', state: 'done' },
    { task_id: done2, title: 'fix ask a-6083375b follow-up', state: 'done' },
    { task_id: running1, title: 'ask a-7094412c in flight', state: 'running' },
    { task_id: cancelled1, title: 'ask a-8105530d dropped', state: 'cancelled' },
  ];
  const tasksFile = path.join(s.home, 'tasks.json');
  fs.writeFileSync(tasksFile, JSON.stringify(tasks), 'utf8');
  const reg = path.join(s.home, 'register.jsonl');
  fs.writeFileSync(reg, [
    JSON.stringify(askRow('a-6083375b', 'ZZMARK_ONE_9x7q ask text', ASK_AT)),
    JSON.stringify(askRow('a-7094412c', 'ZZMARK_TWO_4m2k ask text', ASK_AT)),
    JSON.stringify(askRow('a-8105530d', 'ZZMARK_THREE_8p1d ask text', ASK_AT)),
    JSON.stringify(askRow('a-9000000f', 'already disposed ask', ASK_AT)),
    JSON.stringify({ schema: SCHEMA, kind: 'disposition', at: ASK_AT, ask_id: 'a-9000000f', action: 'close', evidence: NEW_ULID }),
  ].join('\n') + '\n', 'utf8');
  return { reg, tasksFile, done1, done2, running1, cancelled1,
    marks: ['ZZMARK_ONE_9x7q', 'ZZMARK_TWO_4m2k', 'ZZMARK_THREE_8p1d'] };
}

test('triage gives one of three advices per undisposed ask, prints paste-ready batch lines, and never prints ask text', () => {
  const s = makeStore([]);
  try {
    const f = triageFixture(s);
    const res = s.run(['triage', '--register', f.reg, '--tasks-json', f.tasksFile]);
    assert.equal(res.status, 0, res.stderr);
    const lines = res.stdout.trim().split('\n');
    assert.equal(lines.length, 6, res.stdout);
    // ask_id, bound task ids, their states, advice (tab separated)
    assert.equal(lines[0], `a-6083375b\t${f.done1},${f.done2}\tdone,done\t可關`);
    assert.equal(lines[1], `a-7094412c\t${f.running1}\trunning\t綁跑中單`);
    // bound only to a cancelled task -> 沒綁單, but the bound task is still shown
    assert.equal(lines[2], `a-8105530d\t${f.cancelled1}\tcancelled\t沒綁單`);
    // evidence for 可關 is the newest done task (ULID timestamp order)
    assert.equal(lines[3], `可關（1 筆）：node scripts/pm-ask.js close a-6083375b --evidence ${f.done2}`);
    assert.equal(lines[4], `綁跑中單（1 筆）：node scripts/pm-ask.js progress a-7094412c --task ${f.running1}`);
    assert.equal(lines[5], '沒綁單 1 筆');
    // the ask's original text must not appear anywhere in the output
    for (const mark of f.marks) assert.equal(res.stdout.includes(mark), false, `${mark} leaked`);
    // Negative control: if the binding (task title includes ask_id, see triageRows in pm-ask.js)
    // were changed to never bind, rows 1-2 would all read 沒綁單 and the 可關 / 綁跑中單
    // line assertions above would go red.
  } finally {
    s.cleanup();
  }
});

test('triage --json reports rows, batch command strings, and counts', () => {
  const s = makeStore([]);
  try {
    const f = triageFixture(s);
    const res = s.run(['triage', '--register', f.reg, '--tasks-json', f.tasksFile, '--json']);
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.deepEqual(out.rows, [
      { ask_id: 'a-6083375b', tasks: [f.done1, f.done2], states: ['done', 'done'], advice: '可關' },
      { ask_id: 'a-7094412c', tasks: [f.running1], states: ['running'], advice: '綁跑中單' },
      { ask_id: 'a-8105530d', tasks: [f.cancelled1], states: ['cancelled'], advice: '沒綁單' },
    ]);
    assert.equal(out.close_cmd, `node scripts/pm-ask.js close a-6083375b --evidence ${f.done2}`);
    assert.equal(out.progress_cmd, `node scripts/pm-ask.js progress a-7094412c --task ${f.running1}`);
    assert.deepEqual(out.counts, { close: 1, progress: 1, unbound: 1 });
    for (const mark of f.marks) assert.equal(res.stdout.includes(mark), false, `${mark} leaked`);
  } finally {
    s.cleanup();
  }
});

test('triage prints （0 筆） without commands when no ask qualifies for a batch', () => {
  const s = makeStore([]);
  try {
    const tasksFile = path.join(s.home, 'tasks.json');
    fs.writeFileSync(tasksFile, JSON.stringify([{ task_id: NEW_ULID, title: 'unrelated task', state: 'running' }]), 'utf8');
    const reg = path.join(s.home, 'register.jsonl');
    fs.writeFileSync(reg, JSON.stringify(askRow('a-00000000', 'ZZMARK_ZERO_5t3w ask text', ASK_AT)) + '\n', 'utf8');
    const res = s.run(['triage', '--register', reg, '--tasks-json', tasksFile]);
    assert.equal(res.status, 0, res.stderr);
    const lines = res.stdout.trim().split('\n');
    assert.equal(lines.length, 4, res.stdout);
    assert.equal(lines[0], 'a-00000000\t-\t-\t沒綁單');
    assert.equal(lines[1], '可關（0 筆）');
    assert.equal(lines[2], '綁跑中單（0 筆）');
    assert.equal(lines[3], '沒綁單 1 筆');
    assert.equal(res.stdout.includes('ZZMARK_ZERO_5t3w'), false);
    const jsonRes = s.run(['triage', '--register', reg, '--tasks-json', tasksFile, '--json']);
    const out = JSON.parse(jsonRes.stdout);
    assert.deepEqual(out.counts, { close: 0, progress: 0, unbound: 1 });
    assert.equal(out.close_cmd, '');
    assert.equal(out.progress_cmd, '');
  } finally {
    s.cleanup();
  }
});

test('list --all lifts the 30-line cap; the plain list still caps with "… N more"', () => {
  const now = Date.now();
  const rows = [];
  for (let i = 1; i <= 35; i += 1) {
    const hex = i.toString(16).padStart(8, '0');
    rows.push(askRow(`a-all${hex}`, `distinct all-cap question ${i}`, new Date(now - (24 + i) * 3600 * 1000).toISOString()));
  }
  const s = makeStore(rows);
  try {
    const capped = s.run(['list']);
    assert.equal(capped.status, 0, capped.stderr);
    const cappedLines = capped.stdout.trim().split('\n');
    assert.equal(cappedLines.length, 31);
    assert.equal(cappedLines[30], '… 5 more');
    const all = s.run(['list', '--all']);
    assert.equal(all.status, 0, all.stderr);
    const allLines = all.stdout.trim().split('\n');
    assert.equal(allLines.length, 35, all.stdout);
    assert.equal(allLines.includes('… 5 more'), false);
    // --json without --answers is untruncated even past the cap
    const jsonAll = s.run(['list', '--json']);
    assert.equal(jsonAll.status, 0, jsonAll.stderr);
    assert.equal(JSON.parse(jsonAll.stdout).length, 35);
  } finally {
    s.cleanup();
  }
});

test('list --json without --answers prints untruncated ask_id/at/status records without ask text', () => {
  const s = makeStore([
    askRow('a-lj000001', 'LEAK_GUARD_alpha question one', '2026-11-24T09:00:00.000Z', 's1'),
    askRow('a-lj000002', 'LEAK_GUARD_beta question two', '2026-11-24T11:30:00.000Z', 's2'),
  ]);
  try {
    const res = s.run(['list', '--json']);
    assert.equal(res.status, 0, res.stderr);
    const recs = JSON.parse(res.stdout);
    assert.equal(recs.length, 2);
    for (const r of recs) assert.deepEqual(Object.keys(r).sort(), ['ask_id', 'at', 'status']);
    assert.equal(recs[0].ask_id, 'a-lj000001');
    assert.equal(recs[0].at, '2026-11-24T09:00:00.000Z');
    // no-reply asks older than the 1 h floor are 舊紀錄 at the fixed now
    assert.equal(recs[0].status, '舊紀錄');
    assert.equal(res.stdout.includes('LEAK_GUARD_alpha'), false);
    assert.equal(res.stdout.includes('LEAK_GUARD_beta'), false);
  } finally {
    s.cleanup();
  }
});
