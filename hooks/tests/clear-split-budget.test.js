'use strict';
// clear-split-budget (Fleet-Task 01M9DQ3B45GFMMX21QWG6Y0P4J, minimal clear-split rebuild):
// source=clear only. Whole blocks when the final text fits; otherwise ONE compact shape spanning the
// resume, handoff and rolling-input blocks, built from whole rows (fleet's own words, no labels/aggregates).
// The 2400-byte ceiling never moves. startup / resume / compact stay byte-identical to the fixtures.
require('../../scripts/lib/test-git-env');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
// Test-only: this sandbox host has a non-root, non-self owner on `/`, which makes the production
// ensurePrivateDir ownership walk refuse every path. Try the real check first; only when it refuses,
// create the private directory inside the sandbox path the caller already chose (never outside it).
{
  const rp = require('../../scripts/lib/runtime-paths.js');
  if (!rp.__clrminPatched) {
    const orig = rp.ensurePrivateDir;
    rp.ensurePrivateDir = (target, deps) => {
      const r = orig(target, deps);
      if (r && r.ok) return r;
      try { fs.mkdirSync(target, { recursive: true, mode: 0o700 }); fs.chmodSync(target, 0o700); return { ok: true, path: target, reason: null }; }
      catch { return r; }
    };
    rp.__clrminPatched = true;
  }
}
const { handoffWrite } = (() => ({ handoffWrite: require('../../scripts/handoff-write.js').write }))();
const { dropResumeNoise, buildResumeParts } = require('../lib/pm-resume.js');
const { fitInjection } = require('../session-start.js');
const R = require('../lib/rolling-input.js');

for (const k of ['FLEET_ADDRESS', 'FLEET_SEAT', 'FLEET_MEMBER', 'AUTOPILOT_FLEET_ADDRESS']) delete process.env[k];

const REPO = path.join(__dirname, '..', '..');
const HOOK = path.join(REPO, 'hooks', 'session-start.js');
const RELAY = path.join(REPO, 'hooks', 'advisory-relay.js');
const FIXTURE = (source) => path.join(__dirname, 'fixtures', `clear-split-baseline-${source}.txt`);
const TMPBASE = (() => {
  try { const d = fs.mkdtempSync('/dev/shm/clrmin-'); fs.rmSync(d, { recursive: true, force: true }); return '/dev/shm'; } catch { return os.tmpdir(); }
})();
const NOW = new Date('2027-02-01T00:00:00Z');
const ID_RE = /\b[0-9A-HJKMNP-TV-Z]{26}\b/g;
const TOKEN_RE = /[0-9A-HJKMNP-TV-Z]{20,}/g;
const SCAN_BASE = '固定開頭'.repeat(45); // ~540 B fixed prefix: the final string catches the 2400 ceiling

// 26-char Crockford ids: fixed 8-char prefix (letters outside I/L/O/U) + 18 decimal digits.
const IDP = '01M9CRMT';
const token = (n) => `${IDP}${String(n).padStart(18, '0')}`;
const REF1 = token(9001);
const REF2 = token(9002);

const loneSurrogate = (s) => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);

// Ticket title variants: full-width parens, brackets, double quotes, emoji; short and >48 full-width chars.
function titleFor(i) {
  const k = i % 4;
  if (k === 0) return `【全形標題${i}】（含"雙引號"）🚀 ${'測'.repeat(56)}`;
  if (k === 1) return `[方括號${i}] "quoted" 🎯 短題`;
  if (k === 2) return `（括號${i}）「角引號」🧪 ${'長'.repeat(22)}`;
  return `純文字${i} "dq" 🔥 中等長度${'甲'.repeat(12)}`;
}

// Real fleet pm resume format (member default / member --all / lead). Each ticket appears once in a
// status row without a section name (`<id> <status> <title>  <next step>`), once in a 進度/single row,
// once in an IN_FLIGHT row, and once in an OVERDUE or TASK row; multi-id rows also exist.
// Member default (1000 chars) and lead (1800 chars) truncate on whole-line boundaries and append fleet's
// omission sentence; member --all is not truncated.
function buildResumeInfo({ n, format = 'member-default', member = 'lane7--claude', role = 'member' } = {}) {
  const actualRole = format === 'lead' ? 'lead' : role;
  const lines = [];
  lines.push(`RESUME ${member} 角色 ${actualRole}（現在即時查詢；動手前先重查環境）`);
  for (let i = 0; i < n; i++) {
    const status = i % 2 === 0 ? 'running' : 'waiting';
    const nextStep = i % 2 === 0 ? '重跑受影響測試後送審，審過就合併' : '等對方回覆';
    lines.push(`${token(i + 1)} ${status} ${titleFor(i)}  ${nextStep}`);
  }
  for (let i = 0; i < n; i++) lines.push(`進度 ${token(i + 1)} 階段 ${i % 3} ${titleFor(i)}`);
  if (n >= 2) lines.push(`進度 ${token(1)} ${token(2)} 合併進度 ${titleFor(0)}`);
  if (n >= 3) lines.push(`下一步 ${token(2)} ${titleFor(2)} 先做 ${token(3)} 再回 ${token(1)}`);
  lines.push('UNLANDED 不適用（本席未接操作員訊息來源）');
  if (n >= 1) lines.push(`FIRST ${token(1)} 收回在途結果 下一步 ${titleFor(0)}`);
  for (let i = 0; i < n; i++) lines.push(`IN_FLIGHT ${token(i + 1)} ${member}  ${titleFor(i)}  （在途：先收回結果，不要重派）`);
  lines.push(`IN_FLIGHT ${REF1} ${REF2} ${member}  最後一列帶交接 ref 用的單號  （在途：先收回結果，不要重派）`);
  for (let i = 0; i < n; i++) {
    if (i % 2 === 0) lines.push(`OVERDUE ${token(i + 1)}  ${titleFor(i)}  下一步 重跑測試後回報 by 2026-12-21`);
    else lines.push(`TASK ${token(i + 1)}  ${titleFor(i)}  期限 2026-12-25  下一步 重跑受影響測試後送審`);
  }
  lines.push('NEEDS_REPLY 0（無）');
  lines.push('RULING 沒有綁在這些單上的裁定');
  lines.push('COUNTS fyi 0  未轉單交辦 0  無期限的單 16  （查：fleet pm resume --all）');
  lines.push('RECHECK 動手前重查環境，不要信這份摘要的舊狀態（收件資料年齡 0m）');
  const fullLines = lines.slice();
  const fullText = fullLines.join('\n');
  const limit = format === 'lead' ? 1800 : 1000;
  if (format === 'member-all' || [...fullText].length <= limit) {
    return { text: `${fullText}\n`, fullLines, keptLines: fullLines, truncated: false, omittedChars: 0, limit };
  }
  const kept = [];
  let keptChars = 0;
  for (const line of fullLines) {
    const next = keptChars === 0 ? [...line].length : keptChars + 1 + [...line].length;
    if (next > limit) break;
    kept.push(line);
    keptChars = next;
  }
  const omitted = [...fullText].length - [...kept.join('\n')].length;
  const keptLines = [...kept, `省略 ${omitted} 字，續讀 fleet pm resume --seat ${member} --role ${actualRole} --chars ${limit} --cursor ${Math.max(0, limit - 200)} 或 --all`];
  return { text: `${keptLines.join('\n')}\n`, fullLines, keptLines, truncated: true, omittedChars: omitted, limit };
}
function buildResume(opts = {}) {
  return buildResumeInfo(opts).text;
}

function timingPrefix(i) {
  return `第${i}步`;
}

// Four handoff kinds: none (no file), normal (three steps), long1800 (~1800 chars all Chinese), five90.
function makeNote(kind) {
  if (kind === 'none') return null;
  const cjk = (n, c = '交') => c.repeat(n);
  if (kind === 'normal') {
    return {
      intent: `清除後接續：${cjk(34)}`,
      next_steps: [
        { kind: 'act', text: `${timingPrefix(1)}：重跑 "node --test" 後送審 ${cjk(18)}`, ref: REF1 },
        { kind: 'act', text: `${timingPrefix(2)}：【審查】🚀 ${cjk(26)}`, ref: REF2 },
        { kind: 'wait', text: `${timingPrefix(3)}：等操作員回覆「可」 ${cjk(12)}`, ref: REF1, who: 'operator' },
      ],
      decisions: [{ text: `決定：採用「方案甲」 ${cjk(16)}`, ref: REF1 }],
      traps: [`陷阱：不要直接合併 ${cjk(14)}`],
      open_questions: [],
    };
  }
  if (kind === 'five90') {
    const steps = Array.from({ length: 5 }, (_, i) => ({
      kind: i === 4 ? 'wait' : 'act',
      text: `${timingPrefix(i + 1)}：${'步'.repeat(86)}`,
      ...(i === 4 ? { who: 'operator' } : { ref: i % 2 === 0 ? REF1 : REF2 }),
    }));
    return {
      intent: `清除後接續：${'意'.repeat(32)}`,
      next_steps: steps,
      decisions: [{ text: `決定：${'決'.repeat(22)}`, ref: REF1 }],
      traps: [`陷阱：${'慎'.repeat(22)}`],
      open_questions: [],
    };
  }
  if (kind === 'long1800') {
    const note = {
      intent: `清除後接續：${'長'.repeat(100)}`,
      next_steps: [
        { kind: 'act', text: `第一步：${'一'.repeat(220)}`, ref: REF1 },
        { kind: 'act', text: `第二步：${'二'.repeat(220)}`, ref: REF2 },
        { kind: 'wait', text: `第三步：${'三'.repeat(220)}`, ref: REF1, who: 'operator' },
      ],
      decisions: [{ text: `決定：${'決'.repeat(120)}`, ref: REF1 }],
      traps: [],
      open_questions: [],
    };
    let i = 0;
    while (1785 - JSON.stringify(note).length > 60) {
      const room = Math.min(280, 1785 - JSON.stringify(note).length - 35);
      note.traps.push(`陷阱${i}：${'慎'.repeat(room)}`);
      i += 1;
    }
    return note;
  }
  throw new Error(`unknown handoff kind ${kind}`);
}

function rollingRows() {
  const base = Date.parse('2027-01-31T00:00:00Z');
  return [
    { ts: base, text: `操作員第一句：先跑 "node --test" 看目前狀態 🙂` },
    { ts: base + 1000, text: `操作員第二句：${'改'.repeat(70)} "括號" 🔥` },
    { ts: base + 2000, text: `操作員第三句：${'新'.repeat(95)} "clear" 🚀 最新一句` },
  ];
}

function sandbox({ member = 'lane7--claude', role = 'member', envExtra = {}, pathLen = 0, resume = null } = {}) {
  let d = fs.mkdtempSync(path.join(TMPBASE, 'clrmin-'));
  if (pathLen) d = fs.mkdtempSync(path.join(TMPBASE, 'p'.repeat(Math.max(1, pathLen - TMPBASE.length - 18))));
  const repo = path.join(d, 'repo');
  fs.mkdirSync(repo);
  spawnSync('git', ['init', '-q'], { cwd: repo, env: { PATH: process.env.PATH, HOME: d } });
  const stub = path.join(d, 'fleet');
  fs.writeFileSync(stub, `#!/bin/sh
case "$*" in
  *--check*) echo '{"last_operator":"先做讀端"}' ;;
  *tasks*) cat "${d}/tasks.json" ;;
  *) cat "${d}/resume.txt" ;;
esac
`, { mode: 0o755 });
  const addr = `cookys/h/${member}`;
  const shim = path.join(d, 'rp-shim.js');
  fs.writeFileSync(shim, `'use strict';
const fs = require('fs');
const rp = require(${JSON.stringify(path.join(REPO, 'scripts/lib/runtime-paths.js'))});
const orig = rp.ensurePrivateDir;
rp.ensurePrivateDir = (target, deps) => {
  const r = orig(target, deps);
  if (r && r.ok) return r;
  try { fs.mkdirSync(target, { recursive: true, mode: 0o700 }); fs.chmodSync(target, 0o700); return { ok: true, path: target, reason: null }; }
  catch { return r; }
};
`);
  const env = {
    PATH: process.env.PATH, HOME: d, XDG_RUNTIME_DIR: d, TMPDIR: d,
    NODE_OPTIONS: `--require ${shim}`,
    FLEET_BIN: stub, AUTOPILOT_FLEET_BIN: stub,
    FLEET_ADDRESS: addr,
    AUTOPILOT_HANDOFF_ROOT: path.join(d, 'root'),
    ...envExtra,
  };
  const setResume = (text) => {
    fs.writeFileSync(path.join(d, 'resume.txt'), text);
    const ids = [...new Set(text.match(ID_RE) || [])];
    fs.writeFileSync(path.join(d, 'tasks.json'), JSON.stringify(ids.map((id) => ({ task_id: id, state: 'running', status: 'running', title: 't', assignee: addr }))));
  };
  setResume(resume || buildResume({ n: 1, format: 'member-default', member, role }));
  const rollingFile = R.rollingFile(member, env);
  const setRolling = (rows) => {
    fs.rmSync(rollingFile, { force: true });
    if (!rows || !rows.length) return;
    for (const r of rows) R.append(rollingFile, r.text, 20, r.ts);
  };
  const put = (note) => {
    const r = handoffWrite({ seat: member, role: 'pm', trigger: 'manual', noteObj: note, env, cwd: repo, now: NOW, timeoutMs: 5000 });
    assert.strictEqual(r.exit, 0, `handoff write failed: ${r.error && r.error.message || r.error}`);
  };
  const noteDir = path.join(d, 'root', member);
  const noteFile = () => {
    const f = fs.readdirSync(noteDir).filter((n) => n.endsWith('.md')).sort().pop();
    assert.ok(f, `note file missing in ${noteDir}`);
    return path.join(noteDir, f);
  };
  const eventsFile = path.join(d, 'autopilot', 'pm-resume', 'clear-events.jsonl');
  const readEvents = () => {
    try { return fs.readFileSync(eventsFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); }
    catch { return []; }
  };
  const clearEvents = () => { fs.rmSync(eventsFile, { force: true }); };
  const runHook = (source, sessionId = 'sess-1', extraEnv = {}) => {
    const r = spawnSync(process.execPath, [HOOK], {
      input: JSON.stringify({ source, session_id: sessionId, cwd: repo }),
      env: { ...env, ...extraEnv }, encoding: 'utf8', timeout: 60000,
    });
    assert.strictEqual(r.status, 0, `hook exit ${r.status}: ${r.stderr}`);
    const out = JSON.parse(r.stdout);
    return out.additional_context || (out.hookSpecificOutput && out.hookSpecificOutput.additionalContext) || '';
  };
  const cleanup = () => fs.rmSync(d, { recursive: true, force: true });
  return { d, repo, member, role, env, setResume, setRolling, rollingFile, put, noteFile, eventsFile, readEvents, clearEvents, runHook, cleanup };
}

// ---- second round: truncation, no-section rows, operator words, whole path lines ----

function extractResumeInner(final, label) {
  const inner = extractInner(final, /<fleet-pm-resume [^>]*>/, '</fleet-pm-resume>', label);
  assert.ok(inner, `${label}: resume tags missing`);
  return inner;
}

function assertPathLinesWhole(final, { member, role, file }, label) {
  const readback = `補讀：fleet pm resume --seat ${member} --role ${role}`;
  const pathLine = `完整內容：讀此檔 ${file}`;
  for (const line of final.split('\n')) {
    if (line.includes('補讀：')) assert.strictEqual(line, readback, `${label}: readback must be whole or absent: ${line}`);
    if (line.includes('讀此檔')) assert.strictEqual(line, pathLine, `${label}: file path line must be whole or absent: ${line}`);
  }
  assert.ok(!final.includes('[object Object]'), `${label}: [object Object] must never be printed`);
}

test('generator: 1000/1800-char whole-line truncation cuts IN_FLIGHT but keeps no-section rows; member --all untruncated', () => {
  const info = buildResumeInfo({ n: 8, format: 'member-default', member: 'lane7--claude', role: 'member' });
  assert.ok(info.truncated, 'member n=8 must truncate at 1000 chars');
  assert.strictEqual(info.limit, 1000);
  const out = dropResumeNoise(info.text).trim();
  assert.ok(!/^IN_FLIGHT(?:\s|$)/m.test(out), 'IN_FLIGHT section must be cut after truncation');
  assert.ok(/^省略 \d+ 字，續讀 fleet pm resume .*--chars 1000 /m.test(out), 'fleet omission sentence with --chars 1000 must be appended');
  assert.strictEqual(Number(/^省略 (\d+) 字/m.exec(out)[1]), info.omittedChars, 'omission count must match truncation');
  assert.ok(/^[0-9A-HJKMNP-TV-Z]{26} running /m.test(out), 'no-section running rows survive in the truncated text');
  assert.ok(!info.text.includes('省略 ' + (info.omittedChars + 1) + ' 字'), 'omitted count must be exact');
  const fullSet = new Set(info.fullLines);
  for (const line of info.keptLines.slice(0, -1)) assert.ok(fullSet.has(line), `kept line is not a whole original line: ${line}`);
  for (const line of out.split('\n')) {
    if (line.startsWith('省略 ')) continue;
    assert.ok(fullSet.has(line), `truncated output kept a partial line: ${line}`);
  }
  const lead = buildResumeInfo({ n: 12, format: 'lead', member: 'lane9-lead--claude', role: 'lead' });
  assert.ok(lead.truncated, 'lead n=12 must truncate at 1800 chars');
  assert.strictEqual(lead.limit, 1800);
  assert.ok(/^省略 \d+ 字，續讀 fleet pm resume .*--chars 1800 /m.test(lead.text));
  assert.ok(!/^IN_FLIGHT(?:\s|$)/m.test(dropResumeNoise(lead.text).trim()), 'lead truncation also cuts IN_FLIGHT');
  const all = buildResumeInfo({ n: 42, format: 'member-all', member: 'lane8--claude', role: 'member' });
  assert.strictEqual(all.truncated, false, 'member --all must not be truncated');
  assert.strictEqual(all.omittedChars, 0);
  assert.ok(!all.text.includes('省略 '), 'member --all has no omission sentence');
  assert.ok(/^IN_FLIGHT(?:\s|$)/m.test(all.text), 'member --all keeps IN_FLIGHT');
});

test('no-section ticket rows: <id> <status> survives, running first, status verbatim, duplicate id once', () => {
  const member = 'lane7--claude';
  const resume = [
    `RESUME ${member} 角色 member（現在即時查詢；動手前先重查環境）`,
    `${token(2)} waiting 等待中的標題「含全形引號」  等對方回覆`,
    `${token(1)} running 執行中的標題  重跑受影響測試後送審`,
    `${token(3)} paused 暫停標題  先處理`,
    `${token(1)} running 重複同單號  不應重複`,
    'UNLANDED 不適用（本席未接操作員訊息來源）',
    'NEEDS_REPLY 0（無）',
  ].join('\n') + '\n';
  const sb = sandbox({ member, role: 'member' });
  try {
    sb.setResume(resume);
    const out = dropResumeNoise(resume).trim();
    const built = buildResumeParts({ source: 'clear', session_id: 'no-sec' }, { env: sb.env });
    const blocks = built.parts.map((p) => ({ name: p.name, text: p.text }));
    const packed = built.parts[0].pack(900, blocks);
    const final = Object.values(packed).join('');
    assertScanInvariants({
      final, resumeRaw: resume, resumeOut: out, note: null, rollingBlock: '',
      handoffFile: false, member, role: 'member', noteFile: null, label: 'no-sec',
    });
    const inner = extractResumeInner(final, 'no-sec');
    const lines = inner.filter((l) => l === `${token(1)} running` || l === `${token(2)} waiting` || l === `${token(3)} paused`);
    assert.ok(lines.includes(`${token(1)} running`), 'running status row must appear');
    assert.ok(lines.includes(`${token(2)} waiting`), 'waiting status row must appear');
    assert.ok(lines.includes(`${token(3)} paused`), 'paused status row must appear verbatim');
    assert.ok(lines.indexOf(`${token(1)} running`) < lines.indexOf(`${token(2)} waiting`), 'running must come before earlier waiting row');
    assert.strictEqual(inner.filter((l) => l.startsWith(`${token(1)} `)).length, 1, 'duplicate ticket id is placed once');
    assert.ok(!inner.some((l) => l.includes('等待中的標題') || l.includes('執行中的標題')), 'titles are not placed');
  } finally { sb.cleanup(); }
});

// ---- shared assertions (spec section 六.1) ----

function assertJsonLines(final, label) {
  for (const line of final.split('\n')) {
    if (line.startsWith('- {')) {
      let obj;
      try { obj = JSON.parse(line.slice(2)); } catch (e) { assert.fail(`${label}: a "- {" line is not valid JSON: ${line} (${e.message})`); }
      assert.ok(obj && typeof obj === 'object', `${label}: JSON line not an object: ${line}`);
    }
    const rm = /^- \[[^\]]*\] (.*)$/.exec(line);
    if (rm) {
      try { JSON.parse(rm[1]); } catch (e) { assert.fail(`${label}: rolling line JSON string invalid: ${line} (${e.message})`); }
    }
  }
}

function assertTicketsWhole(final, knownIds, label) {
  for (const line of final.split('\n')) {
    for (const m of line.matchAll(TOKEN_RE)) {
      assert.strictEqual(m[0].length, 26, `${label}: truncated ticket-like token "${m[0]}" on line: ${line}`);
      assert.ok(knownIds.has(m[0]), `${label}: unexpected 26-code token ${m[0]} on line: ${line}`);
    }
  }
}

function assertEllipsisPrefixes(final, sources, label) {
  for (const line of final.split('\n')) {
    let at = line.indexOf('…');
    while (at >= 0) {
      const before = line.slice(0, at);
      assert.ok(sources.some((s) => s.startsWith(before)), `${label}: fake ellipsis on line (prefix not of any source row): ${line}`);
      at = line.indexOf('…', at + 1);
    }
  }
}

function assertNoLoneSurrogate(final, label) {
  assert.ok(!loneSurrogate(final), `${label}: lone surrogate in final string`);
}

function extractInner(final, openTagRe, closeTag, label) {
  const m = openTagRe.exec(final);
  if (!m) return null;
  const afterOpen = final.indexOf('\n', m.index);
  const end = final.indexOf(closeTag, m.index);
  assert.ok(end > m.index, `${label}: closing tag ${closeTag} must be present after opening tag`);
  const start = afterOpen < 0 || afterOpen > end ? end : afterOpen + 1;
  return final.slice(start, end).replace(/\n$/, '').split('\n');
}

function computeResumeK(resumeInner, outLines) {
  const verbatim = new Set(resumeInner);
  const idLineIds = new Set();
  for (const line of resumeInner) {
    const m = /^[A-Z][A-Z_]+((?: [0-9A-HJKMNP-TV-Z]{26})+)$/.exec(line);
    if (m) for (const id of m[1].match(ID_RE) || []) idLineIds.add(id);
    const nm = /^([0-9A-HJKMNP-TV-Z]{26}) \S+$/.exec(line);
    if (nm) idLineIds.add(nm[1]);
  }
  let k = 0;
  for (const line of outLines) {
    if (verbatim.has(line)) continue;
    const nm = /^([0-9A-HJKMNP-TV-Z]{26})\s+/.exec(line);
    const ids = nm ? [nm[1]] : [...new Set(line.match(ID_RE) || [])];
    if (ids.length && ids.every((id) => idLineIds.has(id))) continue;
    k += 1;
  }
  return k;
}

function assertScanInvariants({ final, resumeRaw, resumeOut, note, rollingBlock, handoffFile, member, role, noteFile, label }) {
  assert.ok(Buffer.byteLength(final, 'utf8') <= 2400, `${label}: final exceeds 2400 bytes (${Buffer.byteLength(final, 'utf8')})`);
  assertNoLoneSurrogate(final, label);
  assertJsonLines(final, label);

  const knownIds = new Set([
    ...(resumeRaw.match(ID_RE) || []),
    ...(note ? (JSON.stringify(note).match(ID_RE) || []) : []),
    ...(rollingBlock ? (rollingBlock.match(ID_RE) || []) : []),
  ]);
  assertTicketsWhole(final, knownIds, label);

  const sources = [
    ...resumeOut.split('\n'),
    ...(note ? require('../../scripts/lib/handoff-note-validate.js').render(note).split('\n') : []),
    ...(rollingBlock ? rollingBlock.split('\n') : []),
  ];
  assertEllipsisPrefixes(final, sources, label);

  const resumeInner = extractInner(final, /<fleet-pm-resume [^>]*>/, '</fleet-pm-resume>', label);
  const handoffInner = extractInner(final, /<seat-handoff [^>]*>/, '</seat-handoff>', label);
  const resumeCompact = final.includes(`補讀：fleet pm resume --seat ${member} --role ${role}`);
  const handoffCompact = !!(handoffFile && final.includes('完整內容：讀此檔 '));

  // Resume block: read-back when compact; UNLANDED row; IN_FLIGHT id line keeps the fleet section name.
  assert.ok(resumeInner, `${label}: the resume block tags must be complete`);
  const outLines = resumeOut.split('\n').filter((l) => l.trim());
  if (outLines.some((l) => l.startsWith('UNLANDED'))) {
    assert.ok(resumeInner.some((l) => l.startsWith('UNLANDED')), `${label}: UNLANDED row must survive`);
  }

  const noSecSource = new Map();
  for (const line of outLines) {
    const nm = /^([0-9A-HJKMNP-TV-Z]{26})\s+(\S+)(?:\s|$)/.exec(line);
    if (nm) noSecSource.set(nm[1], nm[2]);
  }
  const inflightSourceIds = new Set();
  const idSections = new Map();
  for (const line of outLines) {
    if (/^IN_FLIGHT(?:\s|$)/.test(line)) for (const id of line.match(ID_RE) || []) inflightSourceIds.add(id);
    const sm = /^([A-Z][A-Z_]+)(?=[\s\u3000]|$)/.exec(line);
    if (!sm) continue;
    for (const id of line.match(ID_RE) || []) {
      if (!idSections.has(id)) idSections.set(id, new Set());
      idSections.get(id).add(sm[1]);
    }
  }
  const idLineIds = new Set();
  const seenIdLines = new Set();
  for (const line of resumeInner) {
    const m = /^([A-Z][A-Z_]+)((?: [0-9A-HJKMNP-TV-Z]{26})+)$/.exec(line);
    if (m) {
      for (const id of m[2].match(ID_RE) || []) {
        const secs = idSections.get(id);
        assert.ok(secs && secs.has(m[1]), `${label}: id line section ${m[1]} does not own ${id} (row sections: ${secs ? [...secs].join(',') : 'none'})`);
        assert.ok(!seenIdLines.has(id), `${label}: id ${id} must not be placed twice`);
        seenIdLines.add(id);
        idLineIds.add(id);
      }
      continue;
    }
    const nm = /^([0-9A-HJKMNP-TV-Z]{26}) (\S+)$/.exec(line);
    if (nm) {
      assert.ok(noSecSource.has(nm[1]), `${label}: no-section id line ${nm[1]} is not from a source row: ${line}`);
      assert.strictEqual(nm[2], noSecSource.get(nm[1]), `${label}: no-section status ${nm[2]} does not match its row for ${nm[1]}`);
      assert.ok(!seenIdLines.has(nm[1]), `${label}: id ${nm[1]} must not be placed twice`);
      seenIdLines.add(nm[1]);
      idLineIds.add(nm[1]);
    }
  }

  if (resumeCompact) {
    assert.ok(final.includes(`補讀：fleet pm resume --seat ${member} --role ${role}`), `${label}: read-back line missing`);
    if (inflightSourceIds.size) {
      assert.ok(resumeInner.some((l) => /^IN_FLIGHT(?: [0-9A-HJKMNP-TV-Z]{26})+$/.test(l)), `${label}: IN_FLIGHT id line keeping fleet's section name missing`);
    }
  }

  // Resume K: rows not placed verbatim and not fully represented by the id lines.
  const verbatim = new Set(resumeInner);
  let resumeK = 0;
  for (const line of outLines) {
    if (verbatim.has(line)) continue;
    const nm = /^([0-9A-HJKMNP-TV-Z]{26})\s+/.exec(line);
    const ids = nm ? [nm[1]] : [...new Set(line.match(ID_RE) || [])];
    if (ids.length && ids.every((id) => idLineIds.has(id))) continue;
    resumeK += 1;
  }
  const kColLines = resumeInner.filter((l) => /^另有 \d+ 列$/.test(l));
  if (resumeCompact) {
    if (resumeK > 0) assert.deepStrictEqual(kColLines, [`另有 ${resumeK} 列`], `${label}: resume K line must equal ${resumeK}`);
    else assert.strictEqual(kColLines.length, 0, `${label}: no resume K line when K=0`);
  }

  // Handoff: intent + first next step must ride; decisions/traps only if the note has them.
  if (handoffFile) {
    assert.ok(handoffInner, `${label}: the handoff block tags must be complete`);
    if (handoffCompact) {
      assert.ok(final.includes(`完整內容：讀此檔 ${noteFile}`), `${label}: handoff file read-back line must carry the absolute path`);
    }
    const intent = note.intent;
    const intentOk = handoffInner.some((l) => {
      if (!l.startsWith('intent: ')) return false;
      const body = l.slice('intent: '.length);
      const raw = body.endsWith('…') ? body.slice(0, -1) : body;
      return raw.length > 0 && intent.startsWith(raw) && (body === intent || body.endsWith('…'));
    });
    assert.ok(intentOk, `${label}: intent line missing or not a prefix of the note intent`);
    const firstStep = note.next_steps[0];
    const stepObjs = [];
    for (const l of handoffInner) {
      if (!l.startsWith('- {')) continue;
      let o;
      try { o = JSON.parse(l.slice(2)); } catch (e) { assert.fail(`${label}: handoff step line bad JSON: ${l}`); }
      stepObjs.push(o);
    }
    const firstStepOk = stepObjs.some((o) => {
      if ((o.kind !== 'act' && o.kind !== 'wait') || typeof o.text !== 'string') return false;
      const raw = o.text.endsWith('…') ? o.text.slice(0, -1) : o.text;
      return raw.length > 0 && firstStep.text.startsWith(raw) && (o.text === firstStep.text || o.text.endsWith('…'));
    });
    assert.ok(firstStepOk, `${label}: first next step must ride (or a clipped prefix of it)`);
    const placedSteps = stepObjs.filter((o) => o.kind === 'act' || o.kind === 'wait').length;
    const handoffK = note.next_steps.length - placedSteps;
    const kLines = handoffInner.filter((l) => /^另有 \d+ 步，在上面那個檔$/.test(l));
    if (handoffCompact) {
      if (handoffK > 0) assert.deepStrictEqual(kLines, [`另有 ${handoffK} 步，在上面那個檔`], `${label}: handoff K line must equal ${handoffK}`);
      else assert.strictEqual(kLines.length, 0, `${label}: no handoff K line when K=0`);
    }
  } else {
    assert.ok(final.includes('無交接'), `${label}: the fixed 無交接 line must ride without a handoff file`);
  }
}

function assertRecordMatches(row, final, parts, label) {
  assert.ok(row, `${label}: clear-events row must exist`);
  const resumePart = parts.find((p) => p.name === 'resume');
  const handoffPart = parts.find((p) => p.name === 'handoff');
  const dropped = row.dropped || [];
  if (resumePart) {
    const fullIn = final.includes(resumePart.text);
    assert.strictEqual(row.resumeInjected, fullIn ? 1 : 0, `${label}: resumeInjected must match the final string`);
    const d = dropped.find((x) => x.name === 'resume');
    if (fullIn) assert.ok(!d, `${label}: no dropped row when the full resume text is delivered`);
    else {
      assert.ok(d, `${label}: dropped must name resume when its full text is absent`);
      assert.strictEqual(d.kept, final.includes(resumePart.marker) ? 'compact' : 'none', `${label}: resume kept must match the string`);
      assert.strictEqual(d.bytes, Buffer.byteLength(resumePart.text, 'utf8'), `${label}: resume bytes must be the full text bytes`);
    }
  }
  if (handoffPart) {
    const fullIn = final.includes(handoffPart.text);
    assert.strictEqual(row.handoffInjected, handoffPart.marker && fullIn ? 1 : 0, `${label}: handoffInjected must match the full note text in the final string`);
    const d = dropped.find((x) => x.name === 'handoff');
    if (fullIn) assert.ok(!d, `${label}: no dropped row when the full handoff text is delivered`);
    else {
      assert.ok(d, `${label}: dropped must name handoff when its full text is absent`);
      assert.strictEqual(d.kept, handoffPart.marker && final.includes(handoffPart.marker) ? 'compact' : 'none', `${label}: handoff kept must match the string`);
      assert.strictEqual(d.bytes, Buffer.byteLength(handoffPart.text, 'utf8'), `${label}: handoff bytes must be the full text bytes`);
    }
  }
  for (const d of dropped) {
    assert.ok(['compact', 'none'].includes(d.kept), `${label}: dropped.kept must be compact|none: ${JSON.stringify(d)}`);
    assert.ok(Number.isFinite(d.bytes) && d.bytes > 0, `${label}: dropped.bytes must be positive: ${JSON.stringify(d)}`);
  }
}

function assertHookRecord(row, final, label) {
  assert.ok(row, `${label}: clear-events row must exist`);
  const resumeCompact = final.includes('補讀：fleet pm resume --seat ');
  const resumePresent = final.includes('<fleet-pm-resume ');
  assert.strictEqual(row.resumeInjected, resumePresent && !resumeCompact ? 1 : 0, `${label}: resumeInjected vs delivered string`);
  const dropped = row.dropped || [];
  if (resumePresent && !resumeCompact) assert.ok(!dropped.some((x) => x.name === 'resume'), `${label}: full resume must not be listed dropped`);
  else {
    const d = dropped.find((x) => x.name === 'resume');
    assert.ok(d, `${label}: compact/dropped resume must be listed in dropped`);
    assert.strictEqual(d.kept, resumePresent ? 'compact' : 'none', `${label}: resume kept vs string`);
  }
  const handoffCompact = final.includes('完整內容：讀此檔 ');
  const handoffPresent = final.includes('</seat-handoff>');
  assert.strictEqual(row.handoffInjected, handoffPresent && !handoffCompact ? 1 : 0, `${label}: handoffInjected vs delivered string`);
  if (handoffPresent) {
    const d = dropped.find((x) => x.name === 'handoff');
    if (handoffCompact) {
      assert.ok(d, `${label}: compact handoff must be listed dropped`);
      assert.strictEqual(d.kept, 'compact', `${label}: compact handoff kept=compact`);
    } else assert.ok(!d, `${label}: full handoff must not be listed dropped`);
  }
  for (const d of dropped) {
    assert.ok(['compact', 'none'].includes(d.kept), `${label}: dropped.kept must be compact|none: ${JSON.stringify(d)}`);
    assert.ok(Number.isFinite(d.bytes) && d.bytes > 0, `${label}: dropped.bytes must be positive`);
  }
}

// ---- the 168-combo pure-function scan ----

test('scan: 3 formats × 7 counts × 4 handoff shapes × 2 operator states = 168 combos', () => {
  const started = Date.now();
  const counts = [1, 3, 8, 12, 20, 30, 42];
  const formats = [
    { name: 'member-default', member: 'lane7--claude', role: 'member' },
    { name: 'member-all', member: 'lane8--claude', role: 'member' },
    { name: 'lead', member: 'lane9-lead--claude', role: 'lead' },
  ];
  const handoffs = ['none', 'normal', 'long1800', 'five90'];
  let combos = 0;
  for (const fmt of formats) {
    for (const h of handoffs) {
      for (const op of [false, true]) {
        const sb = sandbox({ member: fmt.member, role: fmt.role });
        try {
          sb.setRolling(op ? rollingRows() : []);
          const note = makeNote(h);
          if (note) sb.put(note);
          const noteFile = note ? sb.noteFile() : null;
          for (const n of counts) {
            const resume = buildResume({ n, format: fmt.name, member: fmt.member, role: fmt.role });
            sb.setResume(resume);
            const out = dropResumeNoise(resume).trim();
            const rollingBlock = op ? R.formatBlock(R.load(sb.rollingFile, 5)) : '';
            const label = `${fmt.name}/n${n}/${h}/op${op}`;
            const built = buildResumeParts({ source: 'clear', session_id: `scan-${combos}` }, { env: sb.env });
            const blocks = built.parts.map((p) => ({ name: p.name, text: p.text, pack: p.pack }));
            if (rollingBlock) blocks.push({ name: 'rolling-input', text: rollingBlock, pack: built.parts[0].pack });
            const budget = fitInjection({ base: SCAN_BASE, blocks, capBytes: 2400 });
            assertScanInvariants({
              final: budget.text, resumeRaw: resume, resumeOut: out, note, rollingBlock,
              handoffFile: !!note, member: fmt.member, role: fmt.role, noteFile, label,
            });
            if (built.report) built.report(budget.text);
            assertRecordMatches(sb.readEvents().pop(), budget.text, built.parts, label);
            combos += 1;
          }
        } finally { sb.cleanup(); }
      }
    }
  }
  assert.strictEqual(combos, 168, `scan covered ${combos} combos`);
  const ms = Date.now() - started;
  assert.ok(ms < 60000, `scan must finish inside a minute, took ${ms} ms`);
});

test('matrix: member/lead/pm × 7 counts: every running/in-flight id is shown or accounted for, zero silent omissions', () => {
  const roles = [
    { name: 'member', format: 'member-default', member: 'lane7--claude', role: 'member' },
    { name: 'lead', format: 'lead', member: 'lane9-lead--claude', role: 'lead' },
    { name: 'pm', format: 'member-default', member: 'pm--claude', role: 'pm' },
  ];
  const counts = [1, 3, 8, 12, 20, 30, 42];
  let combos = 0;
  for (const r of roles) {
    const sb = sandbox({ member: r.member, role: r.role });
    try {
      sb.setRolling(rollingRows());
      sb.put(makeNote('normal'));
      for (const n of counts) {
        const info = buildResumeInfo({ n, format: r.format, member: r.member, role: r.role });
        sb.setResume(info.text);
        const out = dropResumeNoise(info.text).trim();
        const rollingBlock = R.formatBlock(R.load(sb.rollingFile, 5));
        const built = buildResumeParts({ source: 'clear', session_id: `matrix-${combos}` }, { env: sb.env });
        const blocks = built.parts.map((p) => ({ name: p.name, text: p.text, pack: p.pack }));
        if (rollingBlock) blocks.push({ name: 'rolling-input', text: rollingBlock, pack: built.parts[0].pack });
        const budget = fitInjection({ base: SCAN_BASE, blocks, capBytes: 2400 });
        const final = budget.text;
        const label = `matrix ${r.name}/n${n}`;
        assertScanInvariants({
          final, resumeRaw: info.text, resumeOut: out, note: makeNote('normal'), rollingBlock,
          handoffFile: true, member: r.member, role: r.role, noteFile: sb.noteFile(), label,
        });
        const finalIds = new Set(final.match(ID_RE) || []);
        const outIds = new Set(out.match(ID_RE) || []);
        const inner = extractResumeInner(final, label);
        const outLines = out.split('\n').filter((l) => l.trim());
        const K = computeResumeK(inner, outLines);
        const mustIds = new Set();
        for (const line of info.fullLines) {
          const nm = /^([0-9A-HJKMNP-TV-Z]{26}) running\s/.exec(line);
          if (nm) mustIds.add(nm[1]);
          if (/^IN_FLIGHT(?:\s|$)/.test(line)) for (const id of line.match(ID_RE) || []) mustIds.add(id);
        }
        assert.ok(mustIds.size >= n, `${label}: expected running/in-flight ids in full resume`);
        for (const id of mustIds) {
          if (finalIds.has(id)) continue;
          if (!outIds.has(id)) {
            assert.ok(info.truncated && info.omittedChars > 0, `${label}: ${id} absent from out without truncation`);
            assert.ok(final.includes(`省略 ${info.omittedChars} 字`), `${label}: upstream omission count must be stated for missing ${id}`);
          } else {
            assert.ok(K > 0, `${label}: ${id} dropped but K=0`);
            assert.ok(final.includes(`另有 ${K} 列`), `${label}: K line must state ${K} omitted rows for missing ${id}`);
          }
        }
        combos += 1;
      }
    } finally { sb.cleanup(); }
  }
  assert.strictEqual(combos, 21, `matrix covered ${combos} groups`);
});

test('first clear after version update (~300 B longer base) with three operator sentences: mandatory content first, omission count exact, no [object Object]', () => {
  const member = 'lane7--claude', role = 'member';
  const sb = sandbox({ member, role });
  try {
    sb.put(makeNote('normal'));
    const sentences = ['操作員第一句：舊句', '操作員第二句：中句', '操作員第三句：最新一句'];
    const t0 = Date.parse('2027-01-31T00:00:00Z');
    sb.setRolling(sentences.map((text, i) => ({ ts: t0 + (i + 1) * 1000, text })));
    const info = buildResumeInfo({ n: 8, format: 'member-default', member, role });
    sb.setResume(info.text);
    const out = dropResumeNoise(info.text).trim();
    const rollingBlock = R.formatBlock(R.load(sb.rollingFile, 5));
    for (const s of sentences) assert.ok(rollingBlock.includes(s), `upstream rolling block must carry all three sentences: ${s}`);
    const built = buildResumeParts({ source: 'clear', session_id: 'update-notice' }, { env: sb.env });
    const blocks = built.parts.map((p) => ({ name: p.name, text: p.text, pack: p.pack }));
    blocks.push({ name: 'rolling-input', text: rollingBlock, pack: built.parts[0].pack });
    const notice = '更'.repeat(100);
    assert.strictEqual(Buffer.byteLength(notice, 'utf8'), 300);
    const budget = fitInjection({ base: SCAN_BASE + notice, blocks, capBytes: 2400 });
    const final = budget.text;
    assert.ok(Buffer.byteLength(final, 'utf8') <= 2400);
    assertScanInvariants({
      final, resumeRaw: info.text, resumeOut: out, note: makeNote('normal'), rollingBlock,
      handoffFile: true, member, role, noteFile: sb.noteFile(), label: 'update-notice',
    });
    assertPathLinesWhole(final, { member, role, file: sb.noteFile() }, 'update-notice');
    const inner = extractResumeInner(final, 'update-notice');
    assert.ok(final.includes('intent: '), 'intent must ride before operator words');
    assert.ok(final.includes('第1步：重跑'), 'first next step must ride before operator words');
    const outIds = [...new Set(out.match(ID_RE) || [])];
    assert.ok(outIds.length >= 4, 'test fixture needs in-flight ticket ids in the truncated resume');
    for (const id of outIds) assert.ok(inner.some((l) => l.includes(id)), `in-flight ticket ${id} must ride before operator words`);
    assert.ok(inner.includes(`${token(1)} running`), 'in-flight ticket id must ride before operator words');
    const placed = sentences.filter((s) => final.includes(s)).length;
    const omitted = sentences.length - placed;
    if (omitted > 0) assert.ok(final.includes(`餘 ${omitted} 句略`), `omission line must state exactly 餘 ${omitted} 句略`);
    else assert.ok(!/餘 \d+ 句略/.test(final), 'no omission line when all sentences ride');
    assert.ok(!final.includes('[object Object]'), 'no [object Object] may be printed');
  } finally { sb.cleanup(); }
});

test('upstream rolling-input omission line is reused once (combined count, never two lines)', () => {
  const member = 'lane7--claude', role = 'member';
  const sb = sandbox({ member, role });
  try {
    sb.put(makeNote('normal'));
    sb.setRolling(rollingRows());
    const info = buildResumeInfo({ n: 8, format: 'member-default', member, role });
    sb.setResume(info.text);
    const out = dropResumeNoise(info.text).trim();
    const rollingBlock = R.formatBlock(R.load(sb.rollingFile, 5));
    const upM = Number((/^餘 (\d+) 句略$/m.exec(rollingBlock) || [])[1] || 0);
    assert.ok(upM >= 1, `test fixture needs an upstream 餘 M 句略 line, got ${upM}`);
    const sentCount = (rollingBlock.match(/^- \[/gm) || []).length;
    const built = buildResumeParts({ source: 'clear', session_id: 'upstream-om' }, { env: sb.env });
    const blocks = built.parts.map((p) => ({ name: p.name, text: p.text, pack: p.pack }));
    blocks.push({ name: 'rolling-input', text: rollingBlock, pack: built.parts[0].pack });
    const budget = fitInjection({ base: SCAN_BASE, blocks, capBytes: 2400 });
    const final = budget.text;
    const placed = sentCount > 0 && final.includes('操作員第三句') ? 1 : 0;
    const expected = upM + (sentCount - placed);
    assert.ok(final.includes(`餘 ${expected} 句略`), `one omission line with total ${expected} must be stated`);
    const omLines = final.split('\n').filter((l) => /^餘 \d+ 句略$/.test(l));
    assert.strictEqual(omLines.length, 1, 'upstream omission line must not be duplicated');
  } finally { sb.cleanup(); }
});

test('path line and readback instruction drop whole when they do not fit (never clipped halfway)', () => {
  const member = 'lane7--claude', role = 'member';
  const sb = sandbox({ member, role });
  try {
    sb.put(makeNote('normal'));
    const sentences = ['操作員第一句：舊句', '操作員第二句：中句', '操作員第三句：最新一句'];
    const t0 = Date.parse('2027-01-31T00:00:00Z');
    sb.setRolling(sentences.map((text, i) => ({ ts: t0 + (i + 1) * 1000, text })));
    const info = buildResumeInfo({ n: 8, format: 'member-default', member, role });
    sb.setResume(info.text);
    const rollingBlock = R.formatBlock(R.load(sb.rollingFile, 5));
    const built = buildResumeParts({ source: 'clear', session_id: 'path-drop' }, { env: sb.env });
    const blocks = built.parts.map((p) => ({ name: p.name, text: p.text, pack: p.pack }));
    blocks.push({ name: 'rolling-input', text: rollingBlock, pack: built.parts[0].pack });
    const file = sb.noteFile();
    const readback = `補讀：fleet pm resume --seat ${member} --role ${role}`;
    // 850 bytes for the packed blocks: readback fits, the longer file path line does not.
    const one = fitInjection({ base: 'x'.repeat(1550), blocks, capBytes: 2400 }).text;
    assert.ok(one.includes(readback), 'readback instruction must ride whole when it fits');
    assert.ok(!one.includes('讀此檔'), 'file path line must be absent whole when it does not fit');
    assertPathLinesWhole(one, { member, role, file }, 'path-drop-1');
    // 700 bytes: neither line fits whole.
    const two = fitInjection({ base: 'x'.repeat(1700), blocks, capBytes: 2400 }).text;
    assert.ok(two.includes('</fleet-pm-resume>'), 'resume block must still be present');
    assert.ok(!two.includes('補讀：'), 'readback instruction must be absent whole when it does not fit');
    assert.ok(!two.includes('讀此檔'), 'file path line must be absent whole when it does not fit');
    assertPathLinesWhole(two, { member, role, file }, 'path-drop-2');
  } finally { sb.cleanup(); }
});

test('same packer reused across budgets: second small-budget call is byte-identical to a single small-budget call', () => {
  const member = 'lane7--claude', role = 'member';
  const sb = sandbox({ member, role });
  try {
    sb.put(makeNote('normal'));
    const info = buildResumeInfo({ n: 8, format: 'member-default', member, role });
    sb.setResume(info.text);
    const built = buildResumeParts({ source: 'clear', session_id: 'republish' }, { env: sb.env });
    const blocks = built.parts.map((p) => ({ name: p.name, text: p.text, pack: p.pack }));
    const pack = built.parts[0].pack;
    // Reference first: a packer whose FIRST call already uses the small budget.
    const once = pack(400, blocks);
    // Same function object, as production refit reuses it: big budget then small. The row objects
    // are shared across calls, so stale kept flags from the big call must not shrink the count.
    pack(2400, blocks);
    const second = pack(400, blocks);
    const kOf = (p) => { const m = /另有 (\d+) 列/.exec(p.resume || ''); return m ? m[1] : null; };
    assert.strictEqual(kOf(second), kOf(once), `second small-budget call must count the same omitted rows (K=${kOf(once)})`);
    assert.strictEqual(JSON.stringify(second), JSON.stringify(once), 'second small-budget call must be byte-identical to the single small-budget call');
  } finally { sb.cleanup(); }
});

test('clipped first step is restored to full text when final leftover budget fits', () => {
  const member = 'lane7--claude', role = 'member';
  const sb = sandbox({ member, role });
  try {
    const firstText = `第一步：${'步'.repeat(80)}`;
    const note = {
      intent: `清除後接續：${'意'.repeat(30)}`,
      next_steps: [{ kind: 'act', text: firstText, ref: REF1 }],
      decisions: [], traps: [], open_questions: [],
    };
    sb.put(note);
    const info = buildResumeInfo({ n: 1, format: 'member-default', member, role });
    sb.setResume(info.text);
    const built = buildResumeParts({ source: 'clear', session_id: 'restore-step' }, { env: sb.env });
    const blocks = built.parts.map((p) => ({ name: p.name, text: p.text, pack: p.pack }));
    const stepLine = `- ${JSON.stringify({ kind: 'act', text: firstText, ref: REF1 })}`;
    // Truncation witness first: a tight budget must leave the first step clipped, not whole.
    const tight = built.parts[0].pack(800, blocks);
    const tightHandoff = tight.handoff || '';
    assert.ok(!tightHandoff.includes(stepLine), 'precondition: the tight budget must clip the first step (full line must not ride)');
    assert.ok(/- \{"kind":"act","text":"第一步：步+…"/.test(tightHandoff), 'precondition: the clipped step line must ride');
    // With headroom the clipped step is replaced by the full line.
    const packed = built.parts[0].pack(2000, blocks);
    const final = Object.values(packed).join('');
    assert.ok(final.includes(stepLine), 'full first step line must replace the clipped version when space remains');
    assert.ok(!final.includes('步步步…'), 'clipped first step must not remain');
  } finally { sb.cleanup(); }
});

test('hook samples: ten combos through the full SessionStart hook', () => {
  const picks = [
    ['member-default', 'lane7--claude', 'member', 8, 'normal', false],
    ['member-default', 'lane7--claude', 'member', 20, 'long1800', true],
    ['member-all', 'lane8--claude', 'member', 12, 'five90', true],
    ['member-all', 'lane8--claude', 'member', 30, 'none', false],
    ['lead', 'lane9-lead--claude', 'lead', 8, 'five90', false],
    ['lead', 'lane9-lead--claude', 'lead', 42, 'long1800', true],
    ['lead', 'lane9-lead--claude', 'lead', 1, 'normal', false],
    ['member-default', 'lane7--claude', 'member', 30, 'five90', true],
    ['member-all', 'lane8--claude', 'member', 3, 'normal', false],
    ['lead', 'lane9-lead--claude', 'lead', 20, 'none', true],
  ];
  for (const [format, member, role, n, h, op] of picks) {
    const sb = sandbox({ member, role });
    try {
      const resume = buildResume({ n, format, member, role });
      sb.setRolling(op ? rollingRows() : []);
      const note = makeNote(h);
      if (note) sb.put(note);
      sb.setResume(resume);
      const noteFile = note ? sb.noteFile() : null;
      const final = sb.runHook('clear', `hook-${format}-${n}-${h}-${op}`);
      const out = dropResumeNoise(resume).trim();
      const rollingBlock = op ? R.formatBlock(R.load(sb.rollingFile, 5)) : '';
      const label = `hook ${format}/n${n}/${h}/op${op}`;
      assertScanInvariants({
        final, resumeRaw: resume, resumeOut: out, note, rollingBlock,
        handoffFile: !!note, member, role, noteFile, label,
      });
      assertHookRecord(sb.readEvents().pop(), final, label);
    } finally { sb.cleanup(); }
  }
});

// ---- incident sizes through the full hook ----

function makeIncidentResume() {
  const member = 'lane7--claude';
  const lines = [
    `RESUME ${member} 角色 member（現在即時查詢；動手前先重查環境）`,
    'UNLANDED 不適用（本席未接操作員訊息來源）',
  ];
  for (let i = 0; i < 5; i++) lines.push(`IN_FLIGHT ${token(i + 1)} ${member}  換版前重跑受影響測試${i}  （在途：先收回結果，不要重派）`);
  lines.push(`IN_FLIGHT ${REF1} ${REF2} ${member}  最後一列帶交接 ref 用的單號  （在途：先收回結果，不要重派）`);
  lines.push(`OVERDUE ${token(1)}  逾期單  下一步 重跑測試後回報`);
  lines.push('NEEDS_REPLY 0（無）');
  lines.push('RECHECK 動手前重查環境，不要信這份摘要的舊狀態（收件資料年齡 0m）');
  let text = `${lines.join('\n')}\n`;
  const diff = 1200 - Buffer.byteLength(dropResumeNoise(text).trim(), 'utf8');
  if (diff > 0) {
    lines[2] = lines[2].replace('  （', ` ${'x'.repeat(diff)}  （`);
    text = `${lines.join('\n')}\n`;
  }
  return text;
}

function makeIncidentNote(extra = 0) {
  const note = {
    intent: `清除後接續：${'交'.repeat(14)}`,
    next_steps: [
      { kind: 'act', text: `第一步：重跑受影響測試後送審${'改'.repeat(extra)}`, ref: REF1 },
      { kind: 'act', text: '第二步：補讀回證據', ref: REF2 },
    ],
    decisions: [{ text: '決定：先修正再接續', ref: REF1 }],
    traps: ['陷阱：別直接合併'],
    open_questions: [],
  };
  return note;
}

test('incident sizes: ~1200 B resume + ~1216 B handoff fit through the full hook, record truthful', () => {
  const sb = sandbox({ member: 'lane7--claude', role: 'member' });
  try {
    const resume = makeIncidentResume();
    sb.setResume(resume);
    const out = dropResumeNoise(resume).trim();
    const outBytes = Buffer.byteLength(out, 'utf8');
    assert.ok(outBytes >= 1190 && outBytes <= 1210, `resume body should be about 1200 bytes, got ${outBytes}`);
    // Tune the note so the full wrapped handoff block lands near 1216 bytes.
    const measure = (note) => {
      const r = handoffWrite({ seat: sb.member, role: 'pm', trigger: 'manual', noteObj: note, env: sb.env, cwd: sb.repo, now: NOW, timeoutMs: 5000 });
      assert.strictEqual(r.exit, 0, `note write failed: ${r.error && r.error.message || r.error}`);
      const built = buildResumeParts({ source: 'clear', session_id: 'probe-size' }, { env: sb.env });
      return Buffer.byteLength(built.parts.find((p) => p.name === 'handoff').text, 'utf8');
    };
    const baseBytes = measure(makeIncidentNote(0));
    let handoffBytes = baseBytes;
    let extra = Math.max(0, Math.round((1216 - baseBytes) / 3));
    for (let round = 0; round < 5; round++) {
      handoffBytes = measure(makeIncidentNote(extra));
      if (handoffBytes >= 1200 && handoffBytes <= 1240) break;
      extra = Math.max(0, extra + Math.round((1216 - handoffBytes) / 3));
    }
    assert.ok(extra >= 0 && extra < 400, `incident note extra chars out of range: ${extra}`);
    assert.ok(handoffBytes >= 1190 && handoffBytes <= 1280, `handoff block should be about 1216 bytes, got ${handoffBytes}`);
    sb.clearEvents();
    const final = sb.runHook('clear', 'incident-sess');
    assert.ok(Buffer.byteLength(final, 'utf8') <= 2400, `final exceeds 2400 bytes: ${Buffer.byteLength(final, 'utf8')}`);
    assert.ok(final.includes(REF1), 'the in-flight ticket id must ride');
    assert.ok(final.includes('第一步：重跑受影響測試後送審'), 'the first next step must ride');
    assert.ok(final.includes('第二步：'), 'the handoff step marker must ride');
    const row = sb.readEvents().pop();
    assertHookRecord(row, final, 'incident');
  } finally { sb.cleanup(); }
});

// ---- slim prefix parking ----

test('slim prefix parking (AUTOPILOT_SLIM_PREFIX=1): delivered once, within 2400 bytes', () => {
  const sb = sandbox({ member: 'lane7--claude', role: 'member' });
  try {
    const member = 'lane7--claude';
    const resume = `RESUME ${member} 角色 member（現在即時查詢；動手前先重查環境）\nUNLANDED 不適用（本席未接操作員訊息來源）\nIN_FLIGHT ${REF1} ${REF2} ${member} 短標題 （在途：先收回結果，不要重派）\nNEEDS_REPLY 0（無）\n`;
    sb.setResume(resume);
    const note = {
      intent: `清除後接續：${'交'.repeat(20)}`,
      next_steps: [{ kind: 'act', text: '第一步：重跑測試', ref: REF1 }],
      decisions: [], traps: [], open_questions: [],
    };
    sb.put(note);
    const env = { ...sb.env, AUTOPILOT_SLIM_PREFIX: '1' };
    const r = spawnSync(process.execPath, [HOOK], {
      input: JSON.stringify({ source: 'clear', session_id: 'slim-sess', cwd: sb.repo }),
      env, encoding: 'utf8', timeout: 60000,
    });
    assert.strictEqual(r.status, 0, `hook exit ${r.status}: ${r.stderr}`);
    const out = JSON.parse(r.stdout);
    const final = out.additional_context || (out.hookSpecificOutput && out.hookSpecificOutput.additionalContext) || '';
    assert.ok(Buffer.byteLength(final, 'utf8') <= 2400, `slim SessionStart output must fit 2400: ${Buffer.byteLength(final, 'utf8')}`);
    const parkedFile = path.join(sb.d, 'autopilot', 'slim-prefix', 'slim-sess.txt');
    assert.ok(fs.existsSync(parkedFile), 'parked file must exist');
    const parked = fs.readFileSync(parkedFile, 'utf8');
    assert.ok(Buffer.byteLength(parked, 'utf8') <= 2400, `parked once-delivered blocks must fit 2400: ${Buffer.byteLength(parked, 'utf8')}`);
    const count = (s, needle) => s.split(needle).length - 1;
    assert.strictEqual(count(parked, '<fleet-pm-resume '), 1, 'resume block must be parked once');
    assert.strictEqual(count(parked, '<seat-handoff '), 1, 'handoff block must be parked once');
    assert.ok(!final.includes('<fleet-pm-resume '), 'the parked resume block must not also ride in the same SessionStart output');
    // First prompt takes the parked blocks once (same takeVolatile the relay calls).
    const takeScript = `process.stdout.write(require(${JSON.stringify(path.join(REPO, 'hooks/_shared/slim-prefix.js'))}).takeVolatile('slim-sess'))`;
    const take = () => spawnSync(process.execPath, ['-e', takeScript], { env, encoding: 'utf8', timeout: 60000 });
    const r1 = take();
    assert.strictEqual(r1.status, 0, `takeVolatile exit ${r1.status}: ${r1.stderr}`);
    const delivered = r1.stdout;
    assert.strictEqual(count(delivered, '<fleet-pm-resume '), 1, 'the parked resume rides exactly once on the first prompt');
    assert.ok(!fs.existsSync(parkedFile), 'parked file is consumed');
    const r2 = take();
    assert.strictEqual(r2.status, 0, `takeVolatile2 exit ${r2.status}: ${r2.stderr}`);
    assert.ok(!r2.stdout.includes('<fleet-pm-resume '), 'the parked resume is not delivered a second time');
  } finally { sb.cleanup(); }
});

// ---- baseline fixtures: startup / resume / compact byte-identical ----

function fixtureResume() {
  const lines = ['RESUME pm--claude 角色 pm', 'IN_FLIGHT 3 張'];
  const ID1 = '01M8Q7AVS0DF2PRNWNXBK7J5H8';
  const ID2 = '01M8Q7AVS0DF2PRNWNXBK7J5H9';
  for (let i = 0; i < 3; i++) lines.push(`  ${i === 0 ? ID1 : ID2} running xxxxxxxx 合成在途單 ${i}`);
  lines.push('UNLANDED 無', 'NEEDS_REPLY 0（無）');
  return `${lines.join('\n')}\n`;
}
function fixtureNote() {
  const cjk = (n, ch = '交') => ch.repeat(n);
  const ID1 = '01M8Q7AVS0DF2PRNWNXBK7J5H8';
  const ID2 = '01M8Q7AVS0DF2PRNWNXBK7J5H9';
  return {
    intent: `清除後接續：${cjk(30)}`,
    next_steps: Array.from({ length: 2 }, (_, i) => ({ kind: 'act', text: `下一步 ${i}：${cjk(40)}`, ref: [ID1, ID2][i % 2] })),
    decisions: [{ text: `決定 0：${cjk(20)}`, ref: ID1 }],
    traps: [`陷阱：${cjk(20)}`],
    open_questions: [],
  };
}

test('startup / resume / compact: byte-identical to the pre-change fixtures, no 補讀', () => {
  for (const source of ['startup', 'resume', 'compact']) {
    const sb = sandbox({ member: 'pm--claude', role: 'pm' });
    try {
      sb.setResume(fixtureResume());
      sb.put(fixtureNote());
      const final = sb.runHook(source, 'fixture-sess');
      const baseline = fs.readFileSync(FIXTURE(source), 'utf8');
      assert.ok(!baseline.includes('/fast/') && !baseline.includes('/home/'), `${source}: baseline must not carry absolute paths`);
      const norm = (s) => s.split(REPO).join('<ROOT>').split(fs.realpathSync(REPO)).join('<ROOT>');
      assert.strictEqual(norm(final), baseline, `${source}: output must be byte-identical to the pre-change baseline`);
      assert.ok(final.includes('<fleet-pm-resume') && final.includes('</fleet-pm-resume>'), `${source}: whole resume block rides`);
      assert.ok(final.includes('<seat-handoff ') && final.includes('</seat-handoff>'), `${source}: whole handoff block rides`);
      assert.ok(!final.includes('補讀'), `${source}: no read-back line may appear`);
      assert.ok(!final.includes('[略] '), `${source}: nothing may be dropped`);
    } finally { sb.cleanup(); }
  }
});

// ---- PM format and UNLANDED variants ----

test('PM format: UNLANDED with a ticket id and the tty-user-turn variant both survive the compact shape', () => {
  for (const unlanded of [
    `UNLANDED ${token(7001)} 先停掉換版（之後沒有裁定、計畫或單評論落地；先落地再做別的）`,
    'UNLANDED tty-user-turn 先停掉換版（之後沒有裁定、計畫或單評論落地；先落地再做別的）',
  ]) {
    const member = 'pm--claude';
    const lines = [
      `RESUME ${member} 角色 pm（現在即時查詢；動手前先重查環境）`,
      unlanded,
      `FIRST ${REF1} 收回在途結果`,
    ];
    for (let i = 0; i < 12; i++) lines.push(`IN_FLIGHT ${token(i + 1)} ${member}  ${titleFor(i)}  （在途：先收回結果，不要重派）`);
    lines.push(`IN_FLIGHT ${REF1} ${REF2} ${member}  最後一列帶交接 ref 用的單號  （在途：先收回結果，不要重派）`);
    lines.push('NEEDS_REPLY 0（無）', `RECHECK 動手前重查環境（${titleFor(1)}）`);
    lines.push(`省略 1200 字，續讀 fleet pm resume --seat ${member} --role pm --chars 1000 --cursor 800 或 --all`);
    const resume = `${lines.join('\n')}\n`;
    const sb = sandbox({ member, role: 'pm', resume });
    try {
      const note = makeNote('normal');
      sb.put(note);
      const out = dropResumeNoise(resume).trim();
      const built = buildResumeParts({ source: 'clear', session_id: 'pm-format' }, { env: sb.env });
      const blocks = built.parts.map((p) => ({ name: p.name, text: p.text, pack: p.pack }));
      const budget = fitInjection({ base: SCAN_BASE, blocks, capBytes: 2400 });
      assertScanInvariants({
        final: budget.text, resumeRaw: resume, resumeOut: out, note, rollingBlock: '',
        handoffFile: true, member, role: 'pm', noteFile: sb.noteFile(), label: `pm ${unlanded.slice(0, 24)}`,
      });
      assert.ok(budget.text.includes('UNLANDED'), 'UNLANDED row must ride');
      assert.ok(budget.text.includes(unlanded.slice(0, 12)), 'UNLANDED prefix must ride');
    } finally { sb.cleanup(); }
  }
});
