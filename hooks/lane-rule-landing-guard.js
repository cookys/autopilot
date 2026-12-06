#!/usr/bin/env node
/**
 * lane-rule-landing-guard — PreToolUse(Write|Edit) for the PM seat (G6 sample 6, plan project/plans/2026-12-04-g6-leak-gates.md).
 * Blocks a PM memory file that holds an operator long-term rule for a lane unless it is re-derivably landed:
 * `規則: <phrase>`, `lane: <name>` (a key of AUTOPILOT_LANE_REPO_MAP) and `落地: <repo>@<sha>` (git show: that lane's
 * CLAUDE.md gains the phrase) or `落地: task:<id>` (fleet show: live, assignee = lane, phrase in title/done_when).
 * `落地: pm-only:<理由>` only when there is no `lane:` line. Missing/unreadable lane map with a `lane:` line = block with a hint.
 * show timeout/other failure = fail-open + audit row. Off: AUTOPILOT_LANE_RULE_LANDING_GUARD=off|0|false|no (audited).
 */
'use strict';
require('./_shared/hook-log.js').armStats('lane-rule-landing-guard', module);
const { spawnSync } = require('child_process');
const { classifyFleetRead } = require('../scripts/lib/pm-readback.js');
const fs = require('fs');
const path = require('path');
const TERMINAL = new Set(['done', 'accepted', 'cancelled', 'rejected', 'failed', 'declined']);
const SHA_RE = /^[0-9a-f]{7,40}$/i;
const TASK_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const MEM_RE = /\/memory\/[^/]+\.md$/;

function loadLaneMap(env) {
  const p = env && env.AUTOPILOT_LANE_REPO_MAP;
  if (!p) return null;
  try {
    const obj = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
    return obj;
  } catch (e) { return null; }
}
function realGit(repoPath, args) {
  const r = spawnSync('git', ['-C', repoPath].concat(args), { encoding: 'utf8', timeout: 10000, maxBuffer: 32 * 1024 * 1024 });
  if (r.error || r.status !== 0) return { ok: false, out: '' };
  return { ok: true, out: r.stdout || '' };
}
// 即時，因為 task show 沒有 --max-age，落地比對要看當下的 assignee 與內文；同一次評估對同一個 task id 只讀一次。
function realShowTask(id, env, showOnce) {
  if (showOnce.has(id)) return showOnce.get(id);
  const r = require('../scripts/lib/task-show-cache.js').readTaskShow(id, { env: env || process.env, bin: (env && env.FLEET_BIN) || 'fleet', spawn: () => spawnSync((env && env.FLEET_BIN) || 'fleet', ['task', 'show', id, '--json'], {
    encoding: 'utf8', timeout: 8000, env: env, maxBuffer: 16 * 1024 * 1024,
  }) });
  const err = String(r.stderr || '');
  const kind = classifyFleetRead(r);
  if (kind.kind !== 'ok') {
    const why = String((r.error && r.error.message) || r.signal || err || 'show failed').replace(/\s+/g, ' ').slice(0, 180);
    const fail = { ok: false, notFound: kind.kind === 'absent', why: why };
    showOnce.set(id, fail);
    return fail;
  }
  let out;
  try { out = { ok: true, task: JSON.parse(r.stdout || '{}') }; }
  catch (e) { out = { ok: false, notFound: false, why: 'bad json' }; }
  showOnce.set(id, out);
  return out;
}
function ownLine(content, re) { const m = content.match(re); return m ? m[1] : null; }
function rulePhrase(content) {
  const v = ownLine(content, /^[ \t]*規則:[ \t]*(.+?)[ \t]*$/m);
  return v && v.trim() ? v.trim() : null;
}
function laneLine(content) { return ownLine(content, /^[ \t]*lane:[ \t]*(\S+)/m); }
function landingLine(content) { return ownLine(content, /^[ \t]*落地:[ \t]*(\S.*?)[ \t]*$/m); }
function frontmatterType(content) {
  if (!/^---[ \t]*\r?\n/.test(content)) return null;
  const m = content.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
  if (!m) return null;
  const t = m[1].match(/^type:[ \t]*(\S+)[ \t]*$/m);
  return t ? t[1] : null;
}
function escRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
function namesLane(content, map) {
  if (laneLine(content)) return true;
  if (map) {
    for (const key of Object.keys(map)) {
      if (key && new RegExp('(^|[^A-Za-z0-9_-])' + escRe(key) + '([^A-Za-z0-9_-]|$)').test(content)) return true;
    }
  }
  const seats = content.match(/([A-Za-z0-9_-]+)--claude/g) || [];
  return seats.some((s) => s.slice(0, -('--claude'.length)) !== 'pm');
}
function resolveRepo(token, map) {
  for (const v of Object.values(map)) {
    if (v === token || path.basename(String(v)) === token) return v;
  }
  return null;
}
function diffFiles(diff) {
  const out = [];
  const parts = String(diff || '').split(/^diff --git /m);
  for (let i = 1; i < parts.length; i++) {
    const hm = parts[i].match(/^a\/(\S+) b\/(\S+)/);
    if (!hm) continue;
    const added = [];
    for (const line of parts[i].split('\n')) {
      if (line.startsWith('+') && !line.startsWith('+++')) added.push(line.slice(1));
    }
    out.push({ filePath: hm[2], added: added });
  }
  return out;
}
function verifyCommit(lane, phrase, landing, map, git) {
  const at = landing.lastIndexOf('@');
  const sha = at >= 0 ? landing.slice(at + 1) : '';
  const repoTok = at > 0 ? landing.slice(0, at) : '';
  if (!SHA_RE.test(sha) || !repoTok) return ['落地格式無法辨識'];
  const repoPath = resolveRepo(repoTok, map);
  if (!repoPath) return ['repo 不在 lane map'];
  const shown = git(repoPath, ['show', '--format=', '--no-color', '-U0', sha]);
  if (!shown || !shown.ok) return ['無法讀回該提交'];
  const claudes = diffFiles(shown.out).filter((f) => path.basename(f.filePath) === 'CLAUDE.md');
  if (!claudes.length) return ['該提交未改到 CLAUDE.md'];
  const laneLc = String(lane).toLowerCase();
  const okPath = claudes.filter((f) => repoPath === map[lane] || f.filePath.toLowerCase().includes(laneLc));
  if (!okPath.length) return ['CLAUDE.md 路徑與 lane 不符'];
  if (!okPath.some((f) => f.added.join('\n').includes(phrase))) return ['規則用語不在 CLAUDE.md 的新增行'];
  return [];
}
function assigneeMember(task) {
  let seg = String(task.assignee_addr || task.assignee || '').split('/').pop() || '';
  seg = seg.replace(/@.*$/, '').replace(/--claude$/, '');
  return seg;
}
function verifyTask(lane, phrase, id, showTask) {
  const reasons = [];
  const notes = [];
  const shown = showTask(id);
  if (!shown || !shown.ok) {
    if (shown && shown.notFound) reasons.push('任務不存在');
    else notes.push('show_failed:' + ((shown && shown.why) || 'unknown'));
    return { reasons: reasons, notes: notes };
  }
  const task = shown.task || {};
  if (TERMINAL.has(task.state)) reasons.push('任務狀態已終結');
  if (assigneeMember(task) !== lane) reasons.push('任務承辦人與 lane 不符');
  const bits = [task.title || ''];
  for (const it of (Array.isArray(task.done_when_items) ? task.done_when_items : [])) bits.push((it && it.text) || '');
  if (!bits.join('\n').includes(phrase)) reasons.push('規則用語不在任務標題或完成條件');
  return { reasons: reasons, notes: notes };
}
function evaluate(content, env, deps) {
  deps = deps || {};
  const reasons = [];
  const notes = [];
  const text = String(content || '');
  const type = frontmatterType(text);
  if (type !== 'feedback' && type !== 'project') return { block: false, reasons: reasons, notes: notes };
  if (!/一律|不得|必須|長期|以後/.test(text)) return { block: false, reasons: reasons, notes: notes };
  const map = loadLaneMap(env || {});
  if (!namesLane(text, map)) return { block: false, reasons: reasons, notes: notes };
  const phrase = rulePhrase(text);
  const lane = laneLine(text);
  const landing = landingLine(text);
  if (!lane) {
    const rest = landing && landing.startsWith('pm-only:') ? landing.slice('pm-only:'.length).trim() : '';
    if (!rest) reasons.push('非 lane 規則請各佔一行補上 規則:、lane:、落地:，或寫 落地: pm-only:<理由>');
    return { block: reasons.length > 0, reasons: reasons, notes: notes };
  }
  if (landing && landing.startsWith('pm-only:')) reasons.push('落地: pm-only: 只適用於沒有 lane: 的規則');
  const missing = [];
  if (!phrase) missing.push('規則:');
  if (!landing) missing.push('落地:');
  if (missing.length) reasons.push('缺少欄位 ' + missing.join('、'));
  if (reasons.length) return { block: true, reasons: reasons, notes: notes };
  if (!map || !Object.prototype.hasOwnProperty.call(map, lane)) {
    reasons.push('lane 不在對照表，請設定 AUTOPILOT_LANE_REPO_MAP 或把此 lane 加入 map');
    return { block: true, reasons: reasons, notes: notes };
  }
  const git = deps.git || realGit;
  const showOnce = new Map();
  const showTask = deps.showTask || function (id) { return realShowTask(id, env, showOnce); };
  const tm = /^task:(.*)$/.exec(landing);
  if (tm) {
    if (!TASK_RE.test(tm[1])) reasons.push('落地格式無法辨識');
    else {
      const v = verifyTask(lane, phrase, tm[1], showTask);
      reasons.push.apply(reasons, v.reasons);
      notes.push.apply(notes, v.notes);
    }
  } else if (landing.indexOf('@') >= 0) {
    reasons.push.apply(reasons, verifyCommit(lane, phrase, landing, map, git));
  } else reasons.push('落地格式無法辨識');
  return { block: reasons.length > 0, reasons: reasons, notes: notes };
}
function synthesize(input) {
  if (!input || (input.tool_name !== 'Write' && input.tool_name !== 'Edit')) return null;
  const ti = input.tool_input || {};
  const filePath = ti.file_path || '';
  if (!MEM_RE.test(filePath) || path.basename(filePath) === 'MEMORY.md') return null;
  if (input.tool_name === 'Write') return String(ti.content == null ? '' : ti.content);
  let cur = '';
  try { cur = fs.readFileSync(filePath, 'utf8'); } catch (e) { cur = ''; }
  const a = ti.old_string == null ? '' : String(ti.old_string);
  const b = ti.new_string == null ? '' : String(ti.new_string);
  if (ti.replace_all) return cur.split(a).join(b);
  const i = cur.indexOf(a);
  return i < 0 ? cur : cur.slice(0, i) + b + cur.slice(i + a.length);
}
function decide(input, env, deps) {
  const text = synthesize(input);
  if (text == null) return null;
  const ev = evaluate(text, env, deps);
  decide.notes = ev.notes || [];
  return ev.block ? ev.reasons : null;
}
function memberOf(env) {
  const addr = (env && (env.AUTOPILOT_FLEET_ADDRESS || env.FLEET_ADDRESS)) || '';
  return String(addr).split('/').pop().replace(/@.*$/, '');
}
function isOff(env) {
  const v = String((env && env.AUTOPILOT_LANE_RULE_LANDING_GUARD) || '').toLowerCase();
  return v === 'off' || v === '0' || v === 'false' || v === 'no';
}
function audit(env, row) {
  try {
    const lib = require('./stop-aggregator-lib.js');
    lib.appendRow(lib.auditPath(env), row);
  } catch (e) { /* fail-open */ }
}
function main() {
  try {
    let input;
    try { input = JSON.parse(fs.readFileSync(0, 'utf8')); }
    catch (e) { return; }
    const env = process.env;
    const ti = (input && input.tool_input) || {};
    const fp = ti.file_path || '';
    const isMem = input && (input.tool_name === 'Write' || input.tool_name === 'Edit') && MEM_RE.test(fp) && path.basename(fp) !== 'MEMORY.md';
    if (isOff(env)) {
      if (isMem) audit(env, { at: new Date().toISOString(), gate: 'lane-rule-landing-guard', verdict: 'skipped', reason: 'off' });
      process.exit(0);
    }
    if (memberOf(env) !== 'pm--claude') return;
    const reasons = decide(input, env);
    for (const note of (decide.notes || [])) {
      audit(env, { at: new Date().toISOString(), gate: 'lane-rule-landing-guard', verdict: 'fail-open', reason: note });
    }
    if (reasons && reasons.length) {
      process.stderr.write('BLOCKED: lane 長期規則寫入 PM memory 但尚未落地：' + reasons.join('；') + '。補法：請各佔一行寫上 規則:、lane:、落地:（落地為 <repo>@<sha> 或 task:<id>；沒有 lane: 時用 落地: pm-only:<理由>）。\n');
      process.exit(2);
    }
  } catch (e) {
    process.stderr.write('lane-rule-landing-guard: ' + (e && e.message ? e.message : String(e)) + '\n');
    process.exit(0);
  }
}
if (require.main === module) main();
module.exports = { evaluate: evaluate, decide: decide, loadLaneMap: loadLaneMap };
