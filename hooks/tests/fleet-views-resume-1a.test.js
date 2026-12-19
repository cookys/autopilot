'use strict';
// fleet-views-resume 1A (Fleet-Task 01MA6VJP8341XD90BEGM3ERDW0), plan §1.2 / §8 D2 / §6 row 1A "pm-resume.js、搬遷注入".
// Fake fleet CLI only (a runner function); sandbox HOME / handoff root; nothing touches a live store.
const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const store = require('../../scripts/lib/handoff-store.js');
const { readHandoff } = require('../../scripts/lib/handoff-read.js');
const { migrate } = require('../../scripts/lib/handoff-migrate-v2.js');
const { buildResumeBlock } = require('../lib/pm-resume.js');

const ADDR = 'cookys/<host>/courier--claude';
const MEMBER = 'courier--claude';
const IDS = ['01MA6VJP8341XD90BEGM3ERDW0', '01MA0W8Y8EY77YC44KQ5XBSR7R', '01M9JRP5TH85W6NATP2DBSAT2N', '01M8BSC21M4SEMM5H47JRZSPXD', '01M8BRKSWB8GGBFWMGJ4M9PZ6B', '01M89VNHNGCRA45659VGT93S9Y'];

function sandbox() {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'fvr1a-'));
  const root = path.join(dir, 'state', 'handoff');
  fs.mkdirSync(path.join(dir, 'config'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'config', 'auto-clear.toml'), '[seat."courier--claude"]\nenabled = true\noperator_idle_min = 7\nhandoff_dir = "/legacy"\n');
  const env = { ...process.env, AUTOPILOT_HANDOFF_ROOT: root, XDG_RUNTIME_DIR: dir, HOME: dir, FLEET_ADDRESS: ADDR };
  return { dir, root, env, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
const note = (tag) => `## 模型段\n### next_steps\n- ${tag} 下一步 ${IDS[0]}\n### decisions\n- ${tag} 決定\n`;
function commitOne(env, tag, address) {
  const r = store.commit({ seat: MEMBER, address, trigger: 'stop', env, build: () => ({ text: `---\nseq: x\n---\n${note(tag)}`, has_model_note: true, summary: tag }) });
  assert.ok(r.ok, JSON.stringify(r));
  return r;
}
function snapshot(dir, skip) {
  const out = {};
  const walk = (d) => {
    for (const n of fs.readdirSync(d).sort()) {
      const p = path.join(d, n);
      if (p === skip) continue;
      const st = fs.lstatSync(p);
      if (st.isDirectory()) walk(p); else out[p] = crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex') + ':' + st.mtimeMs;
    }
  };
  walk(dir);
  return out;
}

test('v2-only (migrated) seat: the reader finds the handoff by full address', () => {
  const sb = sandbox();
  try {
    commitOne(sb.env, 'OLDSTORE');
    assert.ok(migrate({ address: ADDR, env: sb.env, apply: true }).action === 'moved');
    const r = readHandoff({ seat: MEMBER, address: ADDR, source: 'clear', env: sb.env });
    assert.strictEqual(r.kind, 'store');
    assert.ok(r.text.includes('OLDSTORE') && r.file.includes(`${path.sep}v2${path.sep}`), r.file);
  } finally { sb.cleanup(); }
});

test('legacy-only and an EMPTY v2 dir: the old store is still read (v2 "none" means no handoff file, not no dir)', () => {
  const sb = sandbox();
  try {
    commitOne(sb.env, 'FIRSTCOMPACT');
    fs.mkdirSync(store.v2Dir(ADDR, sb.env), { recursive: true });
    const r = readHandoff({ seat: MEMBER, address: ADDR, source: 'compact', env: sb.env });
    assert.strictEqual(r.kind, 'store');
    assert.ok(r.text.includes('FIRSTCOMPACT'));
    assert.ok(!r.file.includes(`${path.sep}v2${path.sep}`));
  } finally { sb.cleanup(); }
});

test('both present: the newer v2 handoff wins over the legacy dir', () => {
  const sb = sandbox();
  try {
    commitOne(sb.env, 'LEGACYOLD');
    const v2 = store.v2Dir(ADDR, sb.env);
    fs.mkdirSync(v2, { recursive: true });
    const legacy = store.seatDir(MEMBER, sb.env);
    for (const n of fs.readdirSync(legacy)) fs.copyFileSync(path.join(legacy, n), path.join(v2, n));
    const file = fs.readdirSync(v2).find((n) => n.endsWith('.md'));
    const body = fs.readFileSync(path.join(v2, file), 'utf8').replace(/LEGACYOLD 下一步/, 'V2NEWEST 下一步').replace(/LEGACYOLD 決定/, 'V2NEWEST 決定');
    fs.writeFileSync(path.join(v2, file), body);
    const r = readHandoff({ seat: MEMBER, address: ADDR, source: 'clear', env: sb.env });
    assert.ok(r.text.includes('V2NEWEST 下一步') && !r.text.includes('LEGACYOLD 下一步'));
  } finally { sb.cleanup(); }
});

test('migration keeps mtime, bytes, seq, index, pointers, archive; writes nothing outside the handoff root (auto-clear.toml untouched)', () => {
  const sb = sandbox();
  try {
    commitOne(sb.env, 'A'); commitOne(sb.env, 'B');
    const legacy = store.seatDir(MEMBER, sb.env);
    fs.mkdirSync(path.join(legacy, 'archive', '202612'), { recursive: true });
    fs.writeFileSync(path.join(legacy, 'archive', '202612', '000000-20261201T000000Z-stop.md'), 'old');
    const past = new Date('2026-12-10T00:00:00Z');
    for (const n of fs.readdirSync(legacy)) fs.utimesSync(path.join(legacy, n), past, past);
    const before = snapshot(legacy, path.join(legacy, '.lock'));
    const outside = snapshot(sb.dir, sb.root);
    const dry = migrate({ address: ADDR, env: sb.env });
    assert.strictEqual(dry.action, 'would_move');
    assert.ok(fs.existsSync(legacy), 'dry run moves nothing');
    const r = migrate({ address: ADDR, env: sb.env, apply: true });
    assert.strictEqual(r.action, 'moved');
    const after = snapshot(r.to);
    const rel = (o, base) => Object.fromEntries(Object.entries(o).map(([k, v]) => [path.relative(base, k), v]));
    assert.deepStrictEqual(rel(after, r.to), rel(before, legacy));
    assert.ok(!fs.existsSync(legacy));
    assert.deepStrictEqual(snapshot(sb.dir, sb.root), outside, 'nothing outside the handoff root changed');
    assert.ok(fs.readFileSync(path.join(sb.dir, 'config', 'auto-clear.toml'), 'utf8').includes('operator_idle_min = 7'));
    // the migrated seat keeps counting from its old seq when the writer passes the address
    const c = commitOne(sb.env, 'C', ADDR);
    assert.strictEqual(c.seq, 3);
    assert.ok(!fs.existsSync(legacy), 'no legacy dir is recreated');
  } finally { sb.cleanup(); }
});

test('migration never overwrites: a v2 dir with handoff files wins and the legacy dir stays', () => {
  const sb = sandbox();
  try {
    commitOne(sb.env, 'LEG');
    const v2 = store.v2Dir(ADDR, sb.env);
    fs.mkdirSync(v2, { recursive: true });
    fs.writeFileSync(path.join(v2, '000001-20261212T000000Z-stop.md'), 'x');
    const r = migrate({ address: ADDR, env: sb.env, apply: true });
    assert.strictEqual(r.action, 'skipped');
    assert.ok(fs.existsSync(store.seatDir(MEMBER, sb.env)));
  } finally { sb.cleanup(); }
});

// ---- D2: byte budget -------------------------------------------------------------------------------------------
const longZh = (i) => `IN_FLIGHT ${IDS[i]} 長中文標題${'很長的描述文字'.repeat(14)} running`;
test('D2: six in-flight tickets with long Chinese titles: compact resume body <= 900 UTF-8 bytes, all six IDs, tag closed', () => {
  const sb = sandbox();
  try {
    const stdout = ['RESUME courier--claude 角色 member', ...IDS.map((_, i) => longZh(i))].join('\n');
    const out = buildResumeBlock({ source: 'compact', session_id: 's1' }, { env: sb.env, runner: () => ({ status: 0, stderr: '', stdout }), skipHandoff: true });
    const m = /<fleet-pm-resume [^>]*>\n([\s\S]*)\n<\/fleet-pm-resume>/.exec(out);
    assert.ok(m, out);
    assert.ok(Buffer.byteLength(m[1], 'utf8') <= 900, `body is ${Buffer.byteLength(m[1], 'utf8')} bytes`);
    for (const id of IDS) assert.ok(m[1].includes(id), `missing ${id}`);
    assert.ok(!m[1].includes('�'));
  } finally { sb.cleanup(); }
});

// ---- lost contact: per-ticket run read ---------------------------------------------------------------------------
test('lost contact: live resume fails, the six tickets of the last good resume are read one by one (fleet task show)', () => {
  const sb = sandbox();
  try {
    const stdout = ['RESUME courier--claude 角色 member', ...IDS.map((id) => `IN_FLIGHT ${id} t running`)].join('\n');
    buildResumeBlock({ source: 'compact', session_id: 's1' }, { env: sb.env, runner: () => ({ status: 0, stderr: '', stdout }), skipHandoff: true });
    const calls = [];
    const runner = (args) => {
      calls.push(args.join(' '));
      if (args[0] === 'pm') return { error: Object.assign(new Error('t'), { code: 'ETIMEDOUT' }), signal: 'SIGTERM', status: null };
      return { status: 0, stdout: JSON.stringify({ status: 'running', run: { pid: 1000 + Number(args[2].slice(-1).replace(/\D/g, '0')), start_time: 1, argv0: 'x', exit_code: null, signal: null, label: `lb${args[2].slice(-4)}`, role: 'impl', model: 'm' } }) };
    };
    const out = buildResumeBlock({ source: 'compact', session_id: 's2' }, { env: sb.env, runner, skipHandoff: true });
    assert.match(out, /狀態未知/);
    assert.strictEqual(calls.filter((c) => c.startsWith('task show')).length, 6);
    for (const id of IDS) assert.ok(out.includes(`${id} running run=pid `) && out.includes(`lb${id.slice(-4)} impl m running`), out);
    assert.ok(!out.includes('<fleet-pm-resume'));
  } finally { sb.cleanup(); }
});

test('lost contact, fleet fully down: the first failed task read stops the loop and no ticket ID is printed (negative control)', () => {
  const sb = sandbox();
  try {
    const stdout = ['RESUME courier--claude 角色 member', ...IDS.map((id) => `IN_FLIGHT ${id} t running`)].join('\n');
    buildResumeBlock({ source: 'compact', session_id: 's1' }, { env: sb.env, runner: () => ({ status: 0, stderr: '', stdout }), skipHandoff: true });
    const calls = [];
    const dead = { error: Object.assign(new Error('t'), { code: 'ETIMEDOUT' }), signal: 'SIGTERM', status: null };
    const out = buildResumeBlock({ source: 'compact', session_id: 's2' }, { env: sb.env, runner: (a) => { calls.push(a[0]); return dead; }, skipHandoff: true });
    assert.deepStrictEqual(calls, ['pm', 'task']);
    for (const id of IDS) assert.ok(!out.includes(id));
  } finally { sb.cleanup(); }
});

test('lost contact: run null prints 無 (task show run shape)', () => {
  const sb = sandbox();
  try {
    const stdout = ['RESUME courier--claude 角色 member', `IN_FLIGHT ${IDS[0]} t running`].join('\n');
    buildResumeBlock({ source: 'compact', session_id: 's1' }, { env: sb.env, runner: () => ({ status: 0, stderr: '', stdout }), skipHandoff: true });
    const runner = (a) => a[0] === 'pm' ? { error: Object.assign(new Error('t'), { code: 'ETIMEDOUT' }), signal: 'SIGTERM', status: null } : { status: 0, stdout: JSON.stringify({ status: 'open', run: null }) };
    const out = buildResumeBlock({ source: 'compact', session_id: 's2' }, { env: sb.env, runner, skipHandoff: true });
    assert.ok(out.includes(`${IDS[0]} open run=無`), out);
  } finally { sb.cleanup(); }
});

test('FLEET_ADDRESS is normalized: @suffix dropped; a bad shape falls back to AUTOPILOT_FLEET_ADDRESS', () => {
  const sb = sandbox();
  try {
    const seats = [];
    const go = (env) => { seats.length = 0; buildResumeBlock({ source: 'clear', session_id: 'sx' }, { env, runner: (a) => { seats.push(a[a.indexOf('--seat') + 1]); return { status: 0, stderr: '', stdout: 'RESUME x' }; }, skipHandoff: true }); return seats[0]; };
    assert.strictEqual(go({ ...sb.env, FLEET_ADDRESS: `${ADDR}@host` }), MEMBER);
    assert.strictEqual(go({ ...sb.env, FLEET_ADDRESS: 'bare-member', AUTOPILOT_FLEET_ADDRESS: 'ns/h/other--claude' }), 'other--claude');
  } finally { sb.cleanup(); }
});

test('empty v2 dir + legacy notes: an address-bearing commit writes legacy, so the read still sees the old notes', () => {
  const sb = sandbox();
  try {
    commitOne(sb.env, 'OLDNOTE');
    fs.mkdirSync(store.v2Dir(ADDR, sb.env), { recursive: true });
    const c = commitOne(sb.env, 'NEWNOTE', ADDR);
    assert.strictEqual(c.seq, 2);
    const r = readHandoff({ seat: MEMBER, address: ADDR, source: 'clear', env: sb.env });
    assert.strictEqual(r.kind, 'store');
    assert.ok(r.text.includes('NEWNOTE'));
    assert.strictEqual(store.readIndex(store.resolveDir(MEMBER, ADDR, sb.env)).length, 2, 'old note not dropped');
  } finally { sb.cleanup(); }
});

test('after migrate --apply: a commit without an address follows the marker into v2 and the address read sees it', () => {
  const sb = sandbox();
  try {
    commitOne(sb.env, 'OLDSTORE');
    assert.strictEqual(migrate({ address: ADDR, env: sb.env, apply: true }).action, 'moved');
    const c = commitOne(sb.env, 'NOADDR');
    assert.strictEqual(c.seq, 2);
    assert.ok(!fs.existsSync(store.seatDir(MEMBER, sb.env)), 'no legacy dir reopened');
    const r = readHandoff({ seat: MEMBER, address: ADDR, source: 'clear', env: sb.env });
    assert.ok(r.text.includes('NOADDR'));
    const r2 = readHandoff({ seat: MEMBER, source: 'clear', env: sb.env });
    assert.ok(r2.text.includes('NOADDR'));
  } finally { sb.cleanup(); }
});

test('v2 key is canonical: migrating ns/c/m@host is read back by ns/c/m (and vice versa); non 3-segment addresses are rejected', () => {
  const sb = sandbox();
  try {
    commitOne(sb.env, 'CANON');
    assert.ok(migrate({ address: `${ADDR}@somehost`, env: sb.env, apply: true }).action === 'moved');
    assert.strictEqual(store.v2Key(`${ADDR}@somehost`), store.v2Key(ADDR));
    const r = readHandoff({ seat: MEMBER, address: ADDR, source: 'clear', env: sb.env });
    assert.ok(r.text.includes('CANON') && r.file.includes(`${path.sep}v2${path.sep}`), r.file);
    assert.throws(() => store.v2Key('a/b'));
    assert.throws(() => store.v2Key('a/b/c/d'));
  } finally { sb.cleanup(); }
});
