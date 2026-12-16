#!/usr/bin/env node
/**
 * executor-repo-edit-guard — PreToolUse(Edit|Write|NotebookEdit) (Fleet-Task 01M9ZJR3RAX0SF567MGW9FM3WD).
 *
 * Executor 子代理不准改 repo 檔：dispatch-model-guard 的 executor 放行路徑（claude-worker-agent-block）
 * 只靠 brief 那一句 `Do not modify repository files.`，沒有任何 hook 實際擋。這個 hook 補上機械 enforcement：
 *   1. payload 帶非空 `agent_id`（子代理的 tool call 才有；主線是 null/absence）— 否則完全放行；
 *   2. 讀該子代理自己的 transcript（`subagent-budget.js` resolveDir 慣例），取第一條 user 訊息（派出 brief），
 *      前 12 行用與 dispatch-model-guard `briefRole()` 同一個 regex 判 Role；
 *   3. Role 是 executor，且目標路徑（file_path / notebook_path，相對路徑以 payload.cwd 起算）落在任何 git repo
 *      工作樹內（往上走找 .git，不 spawn 任何程序）→ deny（exit 2）。
 *
 * Fail open（任務 01M9ZJR3RAX0SF567MGW9FM3WD 指定）：讀不到 brief（transcript 缺失/不可讀/沒有 user 訊息）
 * 或內部任何例外 → 放行，並在 stderr 留一行註明。誤擋主線或合法子代理是最大的風險，所以判不出 executor
 * 就不擋。Off：AUTOPILOT_EXECUTOR_REPO_EDIT_GUARD=off|0|false|no。模式：gate id `executor-repo-edit-guard`
 * （hooks/lib/gate-mode.js；表內沒有的 id 預設 block）。
 */
'use strict';
require('./_shared/hook-log.js').armStats('executor-repo-edit-guard', module);
const fs = require('fs');
const path = require('path');
const { firstUserMessage } = require('./subagent-budget.js');
const { gateMode, recordGate, recordDeny, withPassLine } = require('./lib/gate-mode.js');
const { gateHint } = require('./lib/gate-hint.js');

const GATE_ID = 'executor-repo-edit-guard';
const EDIT_TOOLS = new Set(['Edit', 'Write', 'NotebookEdit']);
const FAIL_OPEN_NOTE = 'executor-repo-edit-guard: brief unreadable; allowing (fail open per task 01M9ZJR3RAX0SF567MGW9FM3WD).\n';

function isOff(env) {
  const v = String((env && env.AUTOPILOT_EXECUTOR_REPO_EDIT_GUARD) || '').toLowerCase();
  return v === 'off' || v === '0' || v === 'false' || v === 'no';
}

// Same regex as dispatch-model-guard.js briefRole(): first `Role:` inside the first 12 lines.
function briefRole(text) {
  const lines = String(text || '').split('\n').slice(0, 12);
  for (const line of lines) {
    const m = line.match(/(?:^|\|)\s*Role:\s*([A-Za-z][\w-]*)/i);
    if (m) return m[1].toLowerCase();
  }
  return '';
}

// Inside any git working tree? Walk up from `dir` looking for a .git entry (file = worktree,
// directory = normal repo). Pure fs, no git spawn. Returns the .git path or null.
// The walk starts on the REAL path: on hosts where the tmp root is a symlink (macOS /tmp ->
// /private/tmp) an unresolved walk would miss a repo under the symlinked root. A missing
// leaf (a new file, or a dangling symlink whose target does not exist) cannot be realpath'd
// as a whole, so the nearest existing ancestor is realpath'd first and the unresolved leaf is
// re-joined — otherwise a symlink pointing into a repo (/tmp/link -> <repo>/sub, or a dangling
// /tmp/out.js -> <repo>/new.js) would walk the literal /tmp path and fail open.
// POSIX resolves a path component by component, following a symlink BEFORE applying `..`
// (open(2)): <sandbox>/outside/link/../f.js with link -> <repo>/sub opens <repo>/f.js, while
// path.resolve() collapses `<symlink>/..` lexically to <sandbox>/outside/f.js. So `dir` is
// split into segments (never lexical-collapsed), resolved POSIX-style per component, and the
// .git walk starts at the deepest RESOLVED existing ancestor — the missing trailing
// components cannot contain a .git and are never joined onto the walk.
// Returns null when no ancestor carries a .git.
function gitRootOf(dir) {
  const raw = String(dir || '');
  const isAbs = raw.startsWith('/');
  const segs = raw.split('/').filter((s) => s && s !== '.');
  // Resolution state: `stack` holds the segments resolved so far (no leading slash); each
  // entry is a RESOLVED component — a directory, or a missing leaf kept literal (its name is
  // what the caller asked for). `resolved` is how many stack entries have been lstat'd as
  // existing (the leading cwd entries and every directory/symlink); everything past it is a
  // missing trailing component. A relative target seeds the stack with the realpath'd cwd.
  const stack = [];
  let resolved = 0;
  let hops = 0;
  const push = (seg) => { stack.push(seg); resolved += 1; };
  const resolveSeg = (seg) => {
    if (seg === '..') { // POSIX: `..` pops the component before it (resolved or not)
      stack.pop();
      if (resolved > stack.length) resolved = stack.length;
      return;
    }
    // Absolute targets join as `/stack/seg`; a relative stack (cwd-seeded) joins as `stack/seg`.
    let p = isAbs ? (stack.length ? `/${stack.join('/')}/${seg}` : `/${seg}`)
                  : (stack.length ? `${stack.join('/')}/${seg}` : seg);
    for (;;) {
      let st;
      try { st = fs.lstatSync(p); } catch { stack.push(seg); return; } // missing: literal, unresolved
      if (!st.isSymbolicLink()) { push(seg); return; }
      if (++hops > 64) { stack.push(seg); return; } // symlink loop: keep the name literal
      const target = fs.readlinkSync(p);
      // The symlink's own name is REPLACED by the target: the target's components go on the
      // stack and the loop re-stats the resolved target path (`<target>`) — the symlink's
      // name is gone, so it is never pushed again. An absolute target restarts at the root.
      if (path.isAbsolute(target)) { stack.length = 0; resolved = 0; }
      for (const t of target.split('/').filter((s) => s && s !== '.')) {
        if (t === '..') {
          stack.pop();
          if (resolved > stack.length) resolved = stack.length;
          continue;
        }
        stack.push(t);
        resolved += 1;
      }
      p = stack.length ? (isAbs ? `/${stack.join('/')}` : stack.join('/')) : (isAbs ? '/' : '.');
      // A dangling target keeps the literal name and stops resolving (the walk-up below
      // still checks ancestors for a .git); a live target re-enters the loop to follow any
      // chain (the target itself may be a symlink). The re-stat result decides: missing ->
      // literal; symlink -> follow again; anything else -> the segment is resolved and the
      // loop ends WITHOUT pushing (the target components are already on the stack).
      try {
        const st2 = fs.lstatSync(p);
        if (!st2.isSymbolicLink()) return; // resolved: target components already on the stack
      } catch { stack.push(seg); return; }
    }
  };
  if (!isAbs) {
    // Relative: resolve the cwd as far as it exists; unresolved cwd segments stay literal.
    let cwdSegs;
    try { cwdSegs = fs.realpathSync(process.cwd()).split('/').filter((s) => s); }
    catch { cwdSegs = process.cwd().split('/').filter((s) => s && s !== '.'); }
    stack.push(...cwdSegs);
    resolved = stack.length;
  }
  for (const seg of segs) resolveSeg(seg);
  // The .git walk starts at the deepest RESOLVED ancestor: the missing trailing components
  // (stack entries past `resolved`, including the target leaf when it does not exist) cannot
  // contain a .git. An empty resolved stack falls back to the literal absolute path.
  let d;
  if (resolved) d = isAbs ? `/${stack.slice(0, resolved).join('/')}` : stack.slice(0, resolved).join('/');
  else if (isAbs) d = raw;
  else d = path.resolve(raw);
  for (;;) {
    const cand = path.join(d, '.git');
    try {
      if (fs.lstatSync(cand)) return cand;
    } catch { /* keep walking */ }
    const parent = path.dirname(d);
    if (parent === d) return null;
    d = parent;
  }
}

// The subagent's dispatch brief (first user message of its own transcript), or null when
// unreadable. Two layouts: transcript_path is either the subagent's OWN agent-<id>.jsonl
// (the harness layout for a subagent's tool call — the subagents dir is its dirname) or the
// session's main transcript. For a main transcript the subagents dir is resolved by trying,
// in order: <dirname>/subagents (dispatcher layout, e.g. <proj>/<sid>/main.jsonl),
// <dirname>/<basename-without-.jsonl>/subagents (standard Claude Code layout
// <proj>/<session_id>.jsonl, the one writeBrief() writes) and <dirname>/<session_id>/subagents
// (session_id set on the payload). The fixture layout (hooks/tests/lib/subagent-budget-fixture.js
// and writeBrief below) writes the brief to <proj>/<sid>/subagents/agent-<id>.jsonl with the
// main transcript at <proj>/<sid>.jsonl.
const OWN_TRANSCRIPT_RE = /(?:^|[\\/])subagents[\\/]agent-([^\\/]+)\.jsonl$/;

function briefOf(payload) {
  try {
    if (!payload || typeof payload.transcript_path !== 'string' || !payload.transcript_path) return null;
    const agentId = typeof payload.agent_id === 'string' && payload.agent_id ? payload.agent_id : '';
    if (!agentId) return null;
    let file;
    const own = OWN_TRANSCRIPT_RE.exec(payload.transcript_path);
    if (own) {
      file = payload.transcript_path;
    } else {
      const dirname = path.dirname(payload.transcript_path);
      const base = path.basename(payload.transcript_path).replace(/\.jsonl$/i, '');
      const sid = typeof payload.session_id === 'string' ? payload.session_id.trim() : '';
      const candidates = [path.join(dirname, 'subagents')];
      if (base) candidates.push(path.join(dirname, base, 'subagents'));
      if (sid) candidates.push(path.join(dirname, sid, 'subagents'));
      // A candidate counts only when `agent-<agentId>.jsonl` is INSIDE it: a first-existing
      // directory without the brief file (e.g. an unrelated empty <proj>/subagents next to
      // the standard <proj>/<sid>/subagents layout) must not shadow the real candidate —
      // that used to ENOENT and fail open, allowing an executor edit in a repo.
      const agentFile = `agent-${agentId}.jsonl`;
      let dir = null;
      for (const cand of candidates) {
        try {
          if (fs.statSync(cand).isDirectory() && fs.statSync(path.join(cand, agentFile)).isFile()) { dir = cand; break; }
        } catch { /* keep looking */ }
      }
      if (!dir) return null; // no candidate layout carries the brief file: this payload cannot identify a brief
      file = path.join(dir, agentFile);
    }
    const text = firstUserMessage(file);
    return text || null;
  } catch {
    return null;
  }
}

// Target path of an edit-class tool call, resolved against payload.cwd when relative.
// Empty/unusable => null (the caller fails open with a stderr note). The returned path is
// POSIX-faithful: `..` segments are NOT collapsed (path.join/collapse would drop them
// against a symlink component that open(2) resolves first), so it keeps literal `..` —
// gitRootOf re-resolves them the way open(2) would. Always absolute; never lexical-collapsed.
function targetPath(payload) {
  const ti = (payload && payload.tool_input) || {};
  const raw = payload.tool_name === 'NotebookEdit' ? ti.notebook_path : ti.file_path;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  let cwd = typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : process.cwd();
  if (!cwd.startsWith('/')) cwd = path.resolve(cwd); // keep the base absolute
  const abs = path.isAbsolute(raw) ? raw : `${cwd.replace(/\/+$/, '')}/${raw}`;
  // Split and rebuild WITHOUT collapsing: `..` stays a segment (open(2) resolves a symlink
  // component before the `..` that follows it); only empty and `.` segments are dropped.
  const segs = abs.split('/').filter((s) => s && s !== '.');
  return abs.startsWith('/') ? `/${segs.join('/')}` : segs.join('/');
}

function denyReason(target, gitRoot) {
  return `executor-repo-edit-guard: Role: executor 子代理不准改 repo 檔：${target} 落在 git repo ${gitRoot} 的工作樹內。`
    + gateHint('把要改的檔案內容交回主線或派工主席代改；executor 只在 repo 外（如 /tmp 沙箱）寫檔', 'hooks/README.md');
}

function main() {
  try {
    let input;
    try { input = JSON.parse(fs.readFileSync(0, 'utf8')); }
    catch (e) { return; } // no/malformed payload: fail open, silently (every sibling hook does the same)
    if (!input || !EDIT_TOOLS.has(input.tool_name)) return;
    if (isOff(process.env)) return;
    // Main line (no agent_id): never touched by this gate.
    if (!input.agent_id || typeof input.agent_id !== 'string' || !input.agent_id) return;
    const target = targetPath(input);
    if (!target) {
      process.stderr.write('executor-repo-edit-guard: no usable target path on the edit call; allowing (fail open).\n');
      return;
    }
    const gitRoot = gitRootOf(target);
    if (!gitRoot) return; // outside any git working tree: exactly the /tmp case the task allows
    const brief = briefOf(input);
    if (brief === null) {
      process.stderr.write(FAIL_OPEN_NOTE);
      return;
    }
    if (briefRole(brief) !== 'executor') return; // other roles and no-role briefs: untouched
    const reason = denyReason(target, gitRoot);
    if (gateMode(GATE_ID) !== 'block') {
      recordGate(GATE_ID, reason);
      process.stderr.write(`${reason}\n`); // log mode: the tool still runs
      return;
    }
    recordDeny(GATE_ID, { rule: 'executor-edit-in-repo', hit: target });
    process.stderr.write(withPassLine(reason, 'executor 的 brief 拿掉 repo 內的 Edit/Write/NotebookEdit，或把改動交回主線'));
    process.exit(2);
  } catch (e) {
    try { process.stderr.write(`executor-repo-edit-guard: ${e && e.message ? e.message : String(e)} (fail-open)\n`); } catch { /* ignore */ }
    process.exit(0);
  }
}

if (require.main === module) main();
module.exports = { briefRole, gitRootOf, briefOf, targetPath, denyReason, isOff, GATE_ID };
