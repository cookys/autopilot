#!/usr/bin/env node
/**
 * foreman-guard — PreToolUse Bash|Monitor (default-on; v2.35.15)
 *
 * Runtime enforcement of ironlaw #6 (docs/dev/ironlaw-to-gate-map.md) for the actor it
 * names: a depth-1 foreman / worker subagent inside an /l4 /l5 /l6 session. Until this
 * hook existed the only enforcer was scripts/check-foreman-polling.js, which runs
 * AFTER the run at depth-0 harvest — the 2026-09-04 cuda quota digest found foremen
 * that had made 1,900–7,400 Bash calls (cap: 40), polled with `true`×450 and
 * `while ! grep …; do sleep 10; done`, and lived 13–33 hours, at ≈$2,200 API-equivalent
 * in 36 hours. Nothing had stopped them because nothing was IN the loop.
 *
 * SCOPE (Bash cap and the other non-poll rules still require `agent_id`):
 *   - Poll / Monitor (when poll_scope=all, default): every session, including
 *     depth-0 (no `agent_id`), at any marker level. A hit before
 *     poll_enforce_from is allowed with a stderr warning; at or after that
 *     instant it is denied, except leaf-output-read which stays warn-only.
 *     Each hit appends events.jsonl and poll-hits.jsonl
 *     (no command text).
 *   - Poll / Monitor (poll_scope=foreman): l4|l5|l6 marker subagents only;
 *     depth-0 stays inert. The same warn-until date applies when a rule hits.
 *   - Marker path (l4|l5|l6): Bash cap, reserve, context-ceiling on top of poll rules.
 *   - No-marker advisory: Engine:-first Bash increments bash_calls and may advise;
 *     never capped. Other subagents stay inert except poll rules when poll_scope=all.
 *
 * RULES (a deny names the rule and the sanctioned alternative):
 *   - Bash cap: per (session, agent_id) call counter; call N > bash_cap (default 40)
 *     is denied with the lifecycle directive: write the handoff, end the turn
 *     (一刀一命 — skills/l4|l5|l6/SKILL.md). A "Bash-Cap: <n>" line in the first 10
 *     lines of the brief (n an integer of plain digits, 1..200) replaces the setting
 *     and the role cap for that agent. A missing line changes nothing. A malformed or
 *     out-of-range line is ignored and the bash-cap deny says so in one sentence.
 *     The same deny appends whether `git diff --stat` of the payload cwd is empty,
 *     omitted when git cannot be run.
 *   - Polling: a FOREGROUND Bash whose command is a wait loop or a liveness poll is
 *     denied. `run_in_background: true` is the sanctioned wait (one notification).
 *     leaf-output-read (cat/tail/head/sed -n/less/more of /tasks/*.output) is warn
 *     only: stderr + additionalContext, poll-hit mode warn, never a deny. Sleep,
 *     spin, while-wait, liveness, and Monitor stay blocking.
 *   - Monitor from a subagent is denied (ironlaw #6: foremen must not hold a Monitor).
 *   - Context ceiling (v2.36.1, P2): the subagent status line publishes THIS agent's own
 *     `tasks[].tokenCount`/`contextWindowSize` (matched by `tasks[].id === agent_id` — the
 *     P0 spike ruling, `docs/projects/2026-09-05-statusline-live-context-feed/ledger/p0/`).
 *     `tokenCount ≥ t2(contextWindowSize)` (same context_budget.{t1,t2} config/env as
 *     context-budget.js, scaled to THIS row's window) denies the next Bash with the
 *     handoff directive. 0 or ≥2 matching rows ⇒ ambiguous ⇒ never a gate — pass, plus one
 *     stderr diagnostic naming the count. A stale (>120s) or absent tasks file is silence,
 *     never a gate pass.
 *
 * ACCOUNTING: every Bash attempt (allowed OR denied) is reserved against the cap under an
 * exclusive-create lock, so a denied poll still spends a call and parallel invocations
 * never lose an increment. Rules run on executable text (heredoc bodies and comments
 * stripped); quoted strings are kept because `bash -c` executes them.
 *
 * MODES: ~/.autopilot/config.json {"foreman_guard": {"mode": "block"|"warn"|"off",
 * "bash_cap": 40, "advisory_every": 40, "poll_scope": "all"|"foreman",
 * "poll_enforce_from": "<ISO date-time>"}} or
 * AUTOPILOT_FOREMAN_GUARD_MODE / AUTOPILOT_FOREMAN_GUARD_BASH_CAP /
 * AUTOPILOT_FOREMAN_GUARD_ADVISORY_EVERY / AUTOPILOT_FOREMAN_GUARD_POLL_SCOPE /
 * AUTOPILOT_FOREMAN_GUARD_POLL_ENFORCE_FROM.
 * poll_scope=all (default): polling rules apply to every session, including depth-0.
 * poll_scope=foreman: polling rules only inside an l4/l5/l6 marker session.
 * poll_enforce_from (default 2026-11-24T00:00:00+08:00): before that instant a polling
 * hit is allowed; at or after it the hit is denied. An unparsable value enforces now.
 * Events: ${XDG_RUNTIME_DIR:-tmpdir}/autopilot/foreman-guard/events.jsonl — one JSON line
 * per deny or advisory ({ts,session_id,agent_id,rule,mode,level}; no command text).
 * Poll hits also append ~/.autopilot/foreman-guard/poll-hits.jsonl
 * ({ts,session_id,agent_id,rule,mode}; mode warn|deny; no command text).
 * warn ⇒ stderr line, allow. Fail-open: any internal error ⇒ exit 0 silently.
 * State: ~/.autopilot/foreman-guard/<session>-<agent>.json (host-stable, not TMPDIR).
 */
'use strict';
require('./_shared/hook-log.js').armStats('foreman-guard', module);
const fs = require('fs');
const os = require('os');
const { configPath, readContextBudget } = require('../scripts/lib/config-path.js');
const path = require('path');
const { readMarker } = require('../scripts/session-mode.js');
const { tiersForKnownWindow } = require('./context-budget-lib.js');
const { resolveLiveDir, sanitizeSessionId, readLive } = require('../scripts/lib/live-state-dir.js');
// Sleep / while-wait rules + the executable-text lexer live in one shared module so the depth-0
// advisory (depth0-delegate-gate.js) and this hook can never drift apart.
const { executableText, isAffirmative, SLEEP_RE, WHILE_WAIT_RE } = require('../scripts/lib/bash-wait-rules.js');
const { headLines } = require('./lib/brief-head.js');
const { enforceFromReached } = require('./lib/enforce-from.js');
const { gateHint } = require('./lib/gate-hint.js');
const pmForce = require('./lib/pm-force.js');
const pmSeat = require('./lib/pm-seat.js');
const { execFileSync } = require('child_process');

const DEFAULT_BASH_CAP = 40;
const DEFAULT_ADVISORY_EVERY = 40;
const DEFAULT_POLL_SCOPE = 'all';
const DEFAULT_POLL_ENFORCE_FROM = '2026-11-24T00:00:00+08:00';
const POLL_SCOPES = new Set(['all', 'foreman']);
const POLL_WAIT_DIRECTIVE =
  'Wait with run_in_background: true and the harness completion notification '
  + '(or `fleet watch` / the fleet `watch` tool); do not re-check.';
const DEFAULT_WORKER_REVIEWER_CAP = 120;
const GC_STAMP_NAME = 'gc.stamp';
const GC_INTERVAL_MS = 60 * 60 * 1000;
const GC_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const GC_MAX_ENTRIES = 500;
const FIRST_LINE_MAX = 64 * 1024;
const ROLE_LINE_RE = /^Role: (foreman|worker|reviewer)$/;
// Same line-anchored header read as Budget-Ack: in subagent-budget.js (headLines + ^...$).
const BASH_CAP_LINE_RE = /^Bash-Cap:[ \t]*(.*)$/;
const BASH_CAP_HEAD_LINES = 10;
const BASH_CAP_MIN = 1;
const BASH_CAP_MAX = 200;
const GIT_DIFF_TIMEOUT_MS = 3000;
const ROLE_KEYS = ['foreman', 'worker', 'reviewer'];
const FOREMAN_LEVELS = new Set(['l4', 'l5', 'l6']);

// Foreground wait/poll shapes observed in the digest and the 5ca9b104 incident.
// The rules run on EXECUTABLE text only: heredoc bodies and `#` comments are stripped
// first (review round 1, gpt-5.6-sol: a `sleep` inside a heredoc being written to a
// file is not a wait; `/bin/sleep 10` and `bash -c 'sleep 10'` are). Quoted strings are
// kept — `bash -c '…'` and `sh -c "…"` execute them — so the sleep rule requires a
// digit after `sleep` to stay off prose like `-m "sleep well"`.
const POLL_RULES = [
  { id: 'noop-spin', re: /^\s*(?:true|:)\s*(?:;|&&|\|\|)?\s*$/, why: 'a no-op Bash call is a spin-wait' },
  { id: 'sleep', re: SLEEP_RE, why: 'foreground sleep is a poll' },
  { id: 'while-wait', re: WHILE_WAIT_RE, why: 'a while/until loop whose body sleeps or spins is a poll' },
  { id: 'liveness-poll', re: /(?:^|[;&|(`\s'"])(?:\/[\w./-]*\/)?(?:pgrep\b|ps\s+-p\b|kill\s+-0\b)/, why: 'liveness probing is a poll (one explicit `node scripts/dispatch-status.js --run <id>` or `--list` read is allowed)' },
  { id: 'leaf-output-read', enforce: 'warn', re: /\b(?:cat|tail|head|sed\s+-n|less|more)\b[^|;&]*\/tasks\/[^\s'"]*\.output\b/, why: 'reading a leaf output file into the foreman context' },
];

function overlayRoleCaps(target, src) {
  if (!src || typeof src !== 'object') return;
  for (const key of ROLE_KEYS) {
    if (Number.isInteger(src[key]) && src[key] > 0) target[key] = src[key];
  }
}

function overlayRoleCapsEnv(target, raw) {
  if (typeof raw !== 'string' || !raw) return;
  for (const part of raw.split(',')) {
    const m = /^(foreman|worker|reviewer)=(\d+)$/.exec(part.trim());
    if (!m) continue; // malformed or unknown key: ignore
    const n = Number(m[2]);
    if (Number.isInteger(n) && n > 0) target[m[1]] = n;
  }
}

const DEFAULT_RESERVE_CALLS = 8;
const GIT_RESERVE_SUBS = new Set(['status', 'diff', 'add', 'commit', 'log', 'show', 'rev-parse', 'restore']);

function overlayNonNegInt(raw) {
  if (typeof raw !== 'string') return null;
  const t = raw.trim();
  if (!/^\d+$/.test(t)) return null;
  const n = Number(t);
  if (Number.isInteger(n) && n >= 0) return n;
  return null;
}

function overlayPosInt(raw) {
  if (typeof raw !== 'string') return null;
  const t = raw.trim();
  if (!/^\d+$/.test(t)) return null;
  const n = Number(t);
  if (Number.isInteger(n) && n > 0) return n;
  return null;
}

function splitExecutableSegments(text) {
  const segs = [];
  let cur = '';
  let q = null;
  const s = String(text);
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === '\\' && q === '"' && i + 1 < s.length) { cur += c + s[i + 1]; i += 1; continue; }
      if (c === q) q = null;
      cur += c;
      continue;
    }
    if (c === '\\' && i + 1 < s.length) { cur += c + s[i + 1]; i += 1; continue; }
    if (c === "'" || c === '"') { q = c; cur += c; continue; }
    if (c === '\n' || c === ';') { segs.push(cur); cur = ''; continue; }
    if (c === '&' && s[i + 1] === '&') { segs.push(cur); cur = ''; i += 1; continue; }
    if (c === '|' && s[i + 1] === '|') { segs.push(cur); cur = ''; i += 1; continue; }
    if (c === '|') { segs.push(cur); cur = ''; continue; }
    cur += c;
  }
  segs.push(cur);
  return segs.map((x) => x.trim()).filter((x) => x.length > 0);
}

function tokenizeArgv(seg) {
  const words = [];
  let cur = '';
  let q = null;
  const s = String(seg);
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === '\\' && q === '"' && i + 1 < s.length) { cur += c + s[i + 1]; i += 1; continue; }
      if (c === q) { q = null; cur += c; continue; }
      cur += c;
      continue;
    }
    if (c === "'" || c === '"') { q = c; cur += c; continue; }
    if (/\s/.test(c)) {
      if (cur) { words.push(cur); cur = ''; }
      continue;
    }
    cur += c;
  }
  if (cur) words.push(cur);
  return words;
}

function stripOneQuoteLayer(word) {
  if (word.length >= 2 && ((word[0] === "'" && word[word.length - 1] === "'")
      || (word[0] === '"' && word[word.length - 1] === '"'))) {
    return word.slice(1, -1);
  }
  return word;
}

function expandTmpdirPrefix(p) {
  const tmp = process.env.TMPDIR;
  if (!tmp) return p;
  if (p.startsWith('${TMPDIR}/')) return `${tmp}${p.slice('${TMPDIR}'.length)}`;
  if (p.startsWith('$TMPDIR/')) return `${tmp}${p.slice('$TMPDIR'.length)}`;
  return p;
}

function isTmpSafePath(raw) {
  let p = expandTmpdirPrefix(stripOneQuoteLayer(raw));
  if (!p.startsWith('/') || p === '/tmp') return false;
  if (p.startsWith('/tmp/')) return p.length > '/tmp/'.length;
  const tmp = process.env.TMPDIR;
  if (!tmp) return false;
  const prefix = tmp.endsWith('/') ? tmp : `${tmp}/`;
  return p.startsWith(prefix) && p.length > prefix.length;
}

function reserveDirective(left) {
  return `Close-out reserve: ${left} call(s) left before the cap. Allowed now: cd; git status/diff/add/commit/log/show/rev-parse/restore --staged; kill <pid>; rm/rmdir under /tmp or $TMPDIR; mkdir -p; ls; test; writing a file (cat >, tee, printf >). Commit, clean up, write your handoff, and end the turn.`
    + gateHint('只做收工動作：commit、清理、寫 handoff、結束 turn', 'docs/dev/ironlaw-to-gate-map.md');
}

function segmentMatchesAllowlist(seg) {
  const words = tokenizeArgv(seg);
  if (words.length === 0) return false;
  const cmd = words[0];
  if (cmd === 'git') {
    if (words.length < 2 || !GIT_RESERVE_SUBS.has(words[1])) return false;
    if (words[1] === 'restore') return words[2] === '--staged';
    return true;
  }
  if (cmd === 'kill') {
    if (words.length < 2) return false;
    return words.slice(1).every((w) => /^\d+$/.test(w));
  }
  if (cmd === 'rm' || cmd === 'rmdir') {
    const operands = words.slice(1).filter((w) => !w.startsWith('-'));
    if (operands.length === 0) return false;
    return operands.every(isTmpSafePath);
  }
  if (cmd === 'cd') return words.length >= 2;
  if (cmd === 'mkdir') return words.includes('-p');
  if (cmd === 'ls' || cmd === 'test' || cmd === '[' || cmd === 'tee') return true;
  if (cmd === 'cat' || cmd === 'printf') return seg.includes('>');
  return false;
}

function loadConfig() {
  const cfg = {
    mode: 'block',
    bashCap: DEFAULT_BASH_CAP,
    reserveCalls: DEFAULT_RESERVE_CALLS,
    advisoryEvery: DEFAULT_ADVISORY_EVERY,
    pollScope: DEFAULT_POLL_SCOPE,
    pollEnforceFrom: DEFAULT_POLL_ENFORCE_FROM,
  };
  let fileRoleCaps = null;
  try {
    const file = configPath();
    if (fs.existsSync(file)) {
      const j = JSON.parse(fs.readFileSync(file, 'utf8'));
      const fg = j && j.foreman_guard;
      if (fg && typeof fg === 'object') {
        if (['block', 'warn', 'off'].includes(fg.mode)) cfg.mode = fg.mode;
        if (Number.isInteger(fg.bash_cap) && fg.bash_cap > 0) cfg.bashCap = fg.bash_cap;
        if (Number.isInteger(fg.reserve_calls) && fg.reserve_calls >= 0) cfg.reserveCalls = fg.reserve_calls;
        if (Number.isInteger(fg.advisory_every) && fg.advisory_every > 0) cfg.advisoryEvery = fg.advisory_every;
        if (typeof fg.poll_scope === 'string' && POLL_SCOPES.has(fg.poll_scope)) {
          cfg.pollScope = fg.poll_scope;
        }
        if (typeof fg.poll_enforce_from === 'string' && fg.poll_enforce_from.trim()) {
          cfg.pollEnforceFrom = fg.poll_enforce_from.trim();
        }
        if (fg.role_caps && typeof fg.role_caps === 'object') fileRoleCaps = fg.role_caps;
      }
    }
  } catch { /* defaults */ }
  const envMode = process.env.AUTOPILOT_FOREMAN_GUARD_MODE;
  if (['block', 'warn', 'off'].includes(envMode)) cfg.mode = envMode;
  const envCap = Number(process.env.AUTOPILOT_FOREMAN_GUARD_BASH_CAP);
  if (Number.isInteger(envCap) && envCap > 0) cfg.bashCap = envCap;
  const envReserve = overlayNonNegInt(process.env.AUTOPILOT_FOREMAN_GUARD_RESERVE_CALLS);
  if (envReserve !== null) cfg.reserveCalls = envReserve;
  const envAdvisory = overlayPosInt(process.env.AUTOPILOT_FOREMAN_GUARD_ADVISORY_EVERY);
  if (envAdvisory !== null) cfg.advisoryEvery = envAdvisory;
  const envPollScope = process.env.AUTOPILOT_FOREMAN_GUARD_POLL_SCOPE;
  if (typeof envPollScope === 'string' && POLL_SCOPES.has(envPollScope)) {
    cfg.pollScope = envPollScope;
  }
  const envPollEnforce = process.env.AUTOPILOT_FOREMAN_GUARD_POLL_ENFORCE_FROM;
  if (typeof envPollEnforce === 'string' && envPollEnforce.trim()) {
    cfg.pollEnforceFrom = envPollEnforce.trim();
  }
  cfg.roleCaps = {
    foreman: cfg.bashCap,
    worker: DEFAULT_WORKER_REVIEWER_CAP,
    reviewer: DEFAULT_WORKER_REVIEWER_CAP,
  };
  overlayRoleCaps(cfg.roleCaps, fileRoleCaps);
  overlayRoleCapsEnv(cfg.roleCaps, process.env.AUTOPILOT_FOREMAN_GUARD_ROLE_CAPS);
  return cfg;
}

// Bounded first-record read of the child's jsonl. Returns message.content or
// null on any failure. Own try/catch — never throws.
function readFirstUserMessageContent(payload) {
  try {
    const tpath = payload.transcript_path;
    if (typeof tpath !== 'string' || !tpath) return null;
    const child = path.join(
      path.dirname(tpath),
      String(payload.session_id),
      'subagents',
      `agent-${payload.agent_id}.jsonl`,
    );
    const fd = fs.openSync(child, 'r');
    try {
      const buf = Buffer.alloc(FIRST_LINE_MAX + 1);
      const n = fs.readSync(fd, buf, 0, FIRST_LINE_MAX + 1, 0);
      const slice = buf.subarray(0, n);
      const nl = slice.indexOf(0x0a);
      if (nl < 0 || nl > FIRST_LINE_MAX) return null;
      let rec;
      try { rec = JSON.parse(slice.subarray(0, nl).toString('utf8')); } catch { return null; }
      if (!rec || typeof rec !== 'object' || rec.type !== 'user') return null;
      if (rec.agentId !== payload.agent_id) return null;
      const content = rec.message && rec.message.content;
      if (typeof content !== 'string') return null;
      return content;
    } finally {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  } catch {
    return null;
  }
}

// First Bash-Cap line in the first 10 brief lines. { cap } wins over settings and role
// caps. { ignored, why } keeps the normal cap and is named on the bash-cap deny.
// null: no line in the window (a later line is not a declaration).
function bashCapFromBrief(text) {
  if (typeof text !== 'string') return null;
  for (const line of headLines(text, BASH_CAP_HEAD_LINES)) {
    const m = BASH_CAP_LINE_RE.exec(line);
    if (!m) continue;
    const raw = m[1].trim();
    if (!/^\d+$/.test(raw)) {
      return { ignored: true, why: 'it is not an integer written as plain digits' };
    }
    const n = Number(raw);
    if (!Number.isInteger(n) || n < BASH_CAP_MIN || n > BASH_CAP_MAX) {
      return { ignored: true, why: `it is outside the range ${BASH_CAP_MIN} to ${BASH_CAP_MAX}` };
    }
    return { cap: n };
  }
  return null;
}

function resolveBriefBashCap(payload) {
  try {
    const content = readFirstUserMessageContent(payload);
    if (typeof content !== 'string') return null;
    return bashCapFromBrief(content);
  } catch {
    return null;
  }
}

// One sentence for the bash-cap deny. Fail-open: missing cwd, a non-repo, a timeout,
// or any throw omits the sentence. No shell.
function gitDiffStatHint(cwd) {
  try {
    if (typeof cwd !== 'string' || cwd === '') return '';
    const out = execFileSync('git', ['diff', '--stat'], {
      cwd,
      timeout: GIT_DIFF_TIMEOUT_MS,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (String(out).trim() === '') {
      return ' git diff --stat of your working directory is empty: nothing is written yet.';
    }
    return ' git diff --stat of your working directory is not empty: uncommitted work exists, commit it before ending.';
  } catch {
    return '';
  }
}

function isAutopilotDispatched(content) {
  if (typeof content !== 'string') return false;
  const nl = content.indexOf('\n');
  const first = nl < 0 ? content : content.slice(0, nl);
  return first.startsWith('Engine:');
}

// Role from the child's FIRST user message only. Own try/catch, before the
// state lock. Any failure ⇒ "foreman" (never throw, never uncap).
function resolveRole(payload) {
  try {
    const content = readFirstUserMessageContent(payload);
    if (typeof content !== 'string') return 'foreman';
    const lines = content.split('\n').slice(0, 5);
    for (const line of lines) {
      const m = ROLE_LINE_RE.exec(line);
      if (m) return m[1];
    }
    return 'foreman';
  } catch {
    return 'foreman';
  }
}

// Same knob context-budget.js reads, parsed by the same function (config-path.js readContextBudget): the context
// ceiling below is the SAME T2 tier concept applied to a subagent's own row instead of depth-0's transcript, so
// context_budget.mode=off and t2=0 switch it off here too. Only the parse is shared; this hook still does not
// require hooks/context-budget.js itself (single-crash isolation between the two hooks, header note, both files).
function loadContextBudgetTiers() {
  try { return readContextBudget(); } catch { return null; } // unreadable ⇒ no ceiling (fail-open)
}

// Same rule as context-budget.js autocompactForT2: compaction on and a window configured ⇒ Claude Code resets the
// context itself, so stopping the subagent only adds an interruption (BL-0124).
function autocompactSet(payload) {
  try {
    const autocompact = require('../scripts/lib/autocompact-window.js');
    const projectDir = process.env.CLAUDE_PROJECT_DIR || (payload && typeof payload.cwd === 'string' ? payload.cwd : undefined);
    const r = autocompact.resolve({ projectDir });
    return !!(r.enabled && Number.isFinite(r.configured) && r.configured > 0);
  } catch { return false; }
}

// v2.36.1 (P2): read THIS agent's row off the subagent status line's tasks file and decide
// whether its own context has crossed T2. Returns {} (no signal ⇒ never a gate — silence is
// never a gate pass) unless:
//   - {diagnostic} — 0 or ≥2 rows matched `agent_id` (ambiguous; P0 ruling: fail-open + name
//     the count), or
//   - {deny, reason} — exactly one row matched and its tokenCount ≥ t2(its own contextWindowSize).
function checkContextCeiling(payload) {
  let live;
  try { live = resolveLiveDir(); } catch { return {}; }
  const sid = sanitizeSessionId(payload.session_id || process.env.CLAUDE_CODE_SESSION_ID
    || process.env.CLAUDE_SESSION_ID || process.cwd());
  const tasksFile = readLive(live.base, sid, { kind: 'tasks' });
  if (!tasksFile || !Array.isArray(tasksFile.tasks)) return {}; // absent/stale ⇒ no signal
  const rows = tasksFile.tasks.filter((t) => t && t.id === payload.agent_id);
  if (rows.length !== 1) {
    return {
      diagnostic: `foreman-guard: ${rows.length} tasks[] row(s) matched agent_id "${payload.agent_id}" `
        + '(expected exactly 1) — context-ceiling check skipped this call (fail-open, never a gate on ambiguity).',
    };
  }
  const row = rows[0];
  // v2.36.2: a non-positive window is no window (was accepted, scaling tiers by -1/0).
  const w = Number.isFinite(row.contextWindowSize) && row.contextWindowSize > 0 ? row.contextWindowSize : null;
  const tokenCount = Number.isFinite(row.tokenCount) ? row.tokenCount : null;
  if (w === null || tokenCount === null) return {};
  const budget = loadContextBudgetTiers();
  if (!budget || budget.mode === 'off') return {};
  const tiers = tiersForKnownWindow({ ...budget, t2Ratio: null }, w); // subagent ceiling stays absolute t2 (scaled to its window)
  if (!(tiers.t2 > 0)) return {}; // t2 = 0 is "T2 off"
  if (tokenCount >= tiers.t2) {
    if (autocompactSet(payload)) return {}; // auto-compact handles it; same as context-budget's "keep working" T2
    return {
      deny: true,
      reason: `foreman-guard: this agent's own context is ${tokenCount} tokens, at or past T2 `
        + `(${tiers.t2} of its ${w}-token window, subagent status line). Write your handoff `
        + '(autopilot:handoff) NOW and end the turn (一刀一命); depth-0 spawns the next foreman/worker '
        + 'for the remaining work.'
        + gateHint('立刻寫 handoff（autopilot:handoff）並結束 turn，由 depth-0 派下一席', 'docs/dev/ironlaw-to-gate-map.md'),
    };
  }
  return {};
}

function stateDir() {
  return process.env.AUTOPILOT_FOREMAN_GUARD_DIR || path.join(os.homedir(), '.autopilot', 'foreman-guard');
}

function eventsLogFile() {
  const base = process.env.XDG_RUNTIME_DIR || os.tmpdir();
  return path.join(base, 'autopilot', 'foreman-guard', 'events.jsonl');
}

function pollHitsFile() {
  return path.join(os.homedir(), '.autopilot', 'foreman-guard', 'poll-hits.jsonl');
}

function appendPollHit(payload, rule, hitMode) {
  try {
    const file = pollHitsFile();
    const sessionId = payload.session_id || process.env.AUTOPILOT_SESSION_ID
      || process.env.CLAUDE_CODE_SESSION_ID || process.env.CLAUDE_SESSION_ID || 'session';
    const row = {
      ts: new Date().toISOString(),
      session_id: sessionId,
      agent_id: payload.agent_id ? payload.agent_id : null,
      rule,
      mode: hitMode,
    };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify(row)}\n`);
  } catch { /* fail-open */ }
}

// leaf-output-read never denies. Sleep, spin, while-wait, liveness, and Monitor do.
function pollRuleWarnOnly(rule) {
  const row = POLL_RULES.find((r) => r.id === rule);
  return !!(row && row.enforce === 'warn');
}

// true when a polling hit must be denied. Unparsable poll_enforce_from enforces now.
function pollBlocks(cfg, rule) {
  if (pollRuleWarnOnly(rule)) return false;
  if (cfg.mode === 'warn') return false;
  return enforceFromReached(cfg.pollEnforceFrom);
}

function pollAllowLine(cfg, reason, rule) {
  if (pollRuleWarnOnly(rule)) return `${reason} [leaf-output-read: warn only, allowed]`;
  const t = Date.parse(String(cfg.pollEnforceFrom || ''));
  const calendarActive = Number.isFinite(t) && Date.now() >= t;
  if (cfg.mode === 'warn' && calendarActive) return `${reason} [mode=warn: allowed]`;
  return `warn (blocking from ${cfg.pollEnforceFrom}): ${reason}`;
}

function isPollRuleId(rule) {
  if (rule === 'monitor') return true;
  return POLL_RULES.some((r) => r.id === rule);
}

function appendGuardEvent(fields) {
  try {
    const file = eventsLogFile();
    const row = {
      ts: new Date().toISOString(),
      session_id: fields.session_id,
      agent_id: fields.agent_id,
      rule: fields.rule,
      mode: fields.mode,
      level: fields.level == null ? null : fields.level,
    };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify(row)}\n`);
  } catch { /* fail-open */ }
}

// Stable ids for events.jsonl (internal decide() rules may use hyphens).
function guardEventRule(rule) {
  if (rule === 'bash-cap') return 'bash_cap';
  if (rule === 'context-ceiling') return 'context_ceiling';
  return rule;
}

function recordGuardEvent(payload, cfg, marker, eventRule, eventMode) {
  const sessionId = payload.session_id || process.env.AUTOPILOT_SESSION_ID
    || process.env.CLAUDE_CODE_SESSION_ID || process.env.CLAUDE_SESSION_ID || 'session';
  const level = marker && marker.level ? marker.level : null;
  appendGuardEvent({
    session_id: sessionId,
    agent_id: payload.agent_id,
    rule: eventRule,
    mode: eventMode,
    level,
  });
}

function isForemanMarker(marker) {
  return !!(marker && FOREMAN_LEVELS.has(marker.level));
}

// One explicit, single read of the dispatch status tool is not a poll: `node [dir/]dispatch-status.js --run <literal id>`
// (or --list), optionally piped into head/tail/jq/wc/grep/cut. Anything that loops, sleeps, chains a second
// statement, expands a variable or substitutes a command is not covered and stays under the poll rules.
const SINGLE_STATUS_HEAD_RE = /^\s*node\s+(?:\.\/|\.\.\/)*scripts\/dispatch-status\.js\s+(?:--run\s+[A-Za-z0-9][A-Za-z0-9._-]*|--list)(?:\s+--(?:json|dir\s+[\w./-]+|stall-secs\s+\d+))*\s*$/;
// Every pipeline stage must itself be on the allowlist; tail never follows (-f/-F/--follow, incl. combined short flags).
const SINGLE_STATUS_STAGE_RE = /^\s*(?:head|tail|grep|jq|wc)(?:\s+[-\w.'"=:\/]+)*\s*$/;
function repoRoots() {
  const roots = [process.env.CLAUDE_PLUGIN_ROOT, process.env.CLAUDE_PROJECT_DIR, process.cwd()];
  return roots.filter((r) => r && r.startsWith('/')).map((r) => r.replace(/\/+$/, ''));
}
function isSingleStatusRead(text) {
  let t = String(text).trim();
  if (/[;&`\n(){}<>]|\|\|/.test(t.replace(/'[^']*'/g, "''").replace(/"[^"]*"/g, '""'))) return false;
  // Only the repo's own scripts/dispatch-status.js: $CLAUDE_PLUGIN_ROOT or an absolute repo-root prefix become a relative path.
  t = t.replace(/^node\s+"?\$\{?CLAUDE_PLUGIN_ROOT\}?\/scripts\//, 'node scripts/');
  for (const root of repoRoots()) {
    if (t.startsWith(`node ${root}/scripts/`)) { t = `node scripts/${t.slice(`node ${root}/scripts/`.length)}`; break; }
  }
  if (t.includes('$')) return false;
  const stages = t.split('|');
  if (!SINGLE_STATUS_HEAD_RE.test(stages[0])) return false;
  for (const st of stages.slice(1)) {
    if (!SINGLE_STATUS_STAGE_RE.test(st)) return false;
    if (/^\s*tail\b/.test(st) && /(?:^|\s)(?:-[a-zA-Z0-9]*[fF][a-zA-Z0-9]*|--follow\S*|--retry)(?=\s|$)/.test(st)) return false;
  }
  return true;
}

// Comments and heredocs are already gone (executableText). Quoted data is blanked
// so `echo "until x; do sleep 1; done"` is not a sleep and not a loop. A quote that
// is executed stays: the script of bash/sh/dash/zsh/ksh -c (including after the
// wrappers timeout, command, env, nice, nohup, time), and every argument of eval
// (eval concatenates its arguments into a command and takes no -c).
const POLL_SHELLS = new Set(['bash', 'sh', 'dash', 'zsh', 'ksh']);
const POLL_WRAPPERS = new Set(['timeout', 'command', 'env', 'nice', 'nohup', 'time']);

function basenameToken(tok) {
  return String(tok).replace(/^.*\//, '');
}

function skipWrapperArgs(wrapper, tokens, i) {
  if (wrapper === 'timeout') {
    while (i < tokens.length && tokens[i].startsWith('-')) {
      const opt = tokens[i];
      i += 1;
      if (opt === '--') break;
      if (opt === '-k' || opt === '--kill-after' || opt === '-s' || opt === '--signal') {
        if (i < tokens.length && !/^-/.test(tokens[i])) i += 1;
      }
    }
    if (i < tokens.length && /^[0-9]/.test(tokens[i])) i += 1;
    return i;
  }
  if (wrapper === 'env') {
    while (i < tokens.length) {
      const t = tokens[i];
      if (t === '--') { i += 1; break; }
      if (t.startsWith('-')) {
        i += 1;
        if (t === '-u' || t === '--unset') { if (i < tokens.length) i += 1; }
        continue;
      }
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) { i += 1; continue; }
      break;
    }
    return i;
  }
  if (wrapper === 'nice') {
    while (i < tokens.length && tokens[i].startsWith('-')) {
      const t = tokens[i];
      i += 1;
      if (t === '-n' || t === '--adjustment') { if (i < tokens.length && !/^-/.test(tokens[i])) i += 1; }
    }
    return i;
  }
  while (i < tokens.length && tokens[i].startsWith('-')) i += 1;
  return i;
}

// Quote-aware words of a prefix that ends just before the quote under test.
// Quotes already closed in the prefix stay one token (`'printf %s "$0"'`).
function tokensOfPrefix(seg) {
  const tokens = [];
  let cur = '';
  let q = null;
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i];
    if (q) {
      cur += c;
      if (c === '\\' && q === '"' && i + 1 < seg.length) { cur += seg[i + 1]; i += 1; continue; }
      if (c === q) q = null;
      continue;
    }
    if (c === '\\' && i + 1 < seg.length) { cur += c + seg[i + 1]; i += 1; continue; }
    if (c === "'" || c === '"') { q = c; cur += c; continue; }
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r') {
      if (cur) { tokens.push(cur); cur = ''; }
      continue;
    }
    cur += c;
  }
  if (cur) tokens.push(cur);
  return tokens;
}

function unquotedToken(tok) {
  return String(tok).replace(/^['"]|['"]$/g, '');
}

// prefix is the text before this quote. True only for the script operand of
// bash/sh/dash/zsh/ksh -c (the first word after -c, wrappers allowed) or for
// every argument of eval. A later operand (`bash -c 'printf %s "$0"' "$1"`)
// is data, not the script.
function quoteIsExecutedScript(prefix) {
  let start = 0;
  for (let i = 0; i < prefix.length; i++) {
    const c = prefix[i];
    if (c === ';' || c === '\n' || c === '(' || c === '`' || c === '|' || c === '&' || c === '{') start = i + 1;
  }
  const tokens = tokensOfPrefix(prefix.slice(start).trim());
  let i = 0;
  while (i < tokens.length && POLL_WRAPPERS.has(basenameToken(unquotedToken(tokens[i])))) {
    const w = basenameToken(unquotedToken(tokens[i]));
    i = skipWrapperArgs(w, tokens, i + 1);
  }
  if (i >= tokens.length) return false;
  const cmd = basenameToken(unquotedToken(tokens[i]));
  if (cmd === 'eval') return true;
  if (!POLL_SHELLS.has(cmd)) return false;
  let sawC = false;
  for (let j = i + 1; j < tokens.length; j++) {
    const t = tokens[j];
    if (!sawC) {
      if (t === '--') return false;
      if (t === '-c' || /^-[a-zA-Z]*c$/.test(t)) { sawC = true; continue; }
      // `-cSCRIPT` already consumed the script; the quote ahead is not it.
      if (/^-[a-zA-Z]*c./.test(t)) return false;
      if (t.startsWith('-')) continue;
      return false;
    }
    return false;
  }
  return sawC;
}

function pollScanText(cmd) {
  const s = executableText(cmd);
  let out = '';
  let q = null;
  let keep = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === '\\' && q === '"' && i + 1 < s.length) {
        out += keep ? c + s[i + 1] : '  ';
        i += 1;
        continue;
      }
      if (c === q) { q = null; out += c; continue; }
      out += keep ? c : (c === '\n' ? '\n' : ' ');
      continue;
    }
    if (c === '\\' && i + 1 < s.length) { out += c + s[i + 1]; i += 1; continue; }
    if (c === "'" || c === '"') {
      q = c;
      keep = quoteIsExecutedScript(out);
      out += c;
      continue;
    }
    out += c;
  }
  return out;
}

function matchPollRule(cmd, background) {
  if (background) return null;
  const raw = executableText(cmd);
  if (isSingleStatusRead(raw)) return null;
  const text = pollScanText(cmd);
  for (const r of POLL_RULES) {
    if (r.re.test(text)) return r;
  }
  return null;
}

// bash-poll-loop: any until/while/for whose BODY runs sleep, for every Bash caller.
// Known limits (PM ruling 01M9GCP6GQ, review stopped at generation 3): not caught are `NAME=v bash -c '…'`,
// `bash -c $'…'`, and a quoted command word (`"bash" -c`, `"eval"`); not chased until a real case shows up in
// gate-block-count or a trace. Over-blocked: a loop phrase printed inside a `bash -c` script; the deny message
// prints the passing form (print it outside bash -c).
// A bare `sleep N` stays on the foreman-sleep rule and is not matched here.

// Loop keywords and a sleep command word (`sleep`, `\sleep`, `/bin/sleep`).
// `done` still counts only in command position, so `/tmp/done` and `echo done`
// do not close a frame. `sleep` counts only as the command word.
const LOOP_TOKEN_RE = /(?<![\w])\\*(?:\/[\w./-]*\/)?sleep\b|\b(?:while|until|for|do|done)\b/g;
const LOOP_INTRODUCERS = new Set(['do', 'then', 'else', 'time']);

function isCommandPosition(text, idx) {
  let i = idx - 1;
  while (i >= 0 && (text[i] === ' ' || text[i] === '\t' || text[i] === '\r')) i -= 1;
  if (i < 0) return true;
  const c = text[i];
  // Quotes survive in pollScanText only around an executed script (bash -c / eval).
  // Data quotes are blanked, so a quote here is a command boundary.
  return c === ';' || c === '&' || c === '|' || c === '\n' || c === '(' || c === '{' || c === '`'
    || c === "'" || c === '"';
}

// `while`/`until`/`for` arm a frame only as a command, or immediately after
// `do`/`then`/`else`/`time` (themselves in command position). An argument
// word `for` must not arm the path.
function introducesLoop(text, idx) {
  if (isCommandPosition(text, idx)) return true;
  let i = idx - 1;
  while (i >= 0 && (text[i] === ' ' || text[i] === '\t' || text[i] === '\r')) i -= 1;
  if (i < 0) return false;
  const end = i;
  while (i >= 0 && /[A-Za-z_]/.test(text[i])) i -= 1;
  const w = text.slice(i + 1, end + 1);
  if (!LOOP_INTRODUCERS.has(w)) return false;
  return isCommandPosition(text, i + 1);
}

// Bash allows `do` with no extra separator after `))`, `)`, or `}`.
// `while true do` is not legal and is left alone.
function doOpensBody(text, idx) {
  if (isCommandPosition(text, idx)) return true;
  let i = idx - 1;
  while (i >= 0 && (text[i] === ' ' || text[i] === '\t' || text[i] === '\r')) i -= 1;
  if (i < 0) return false;
  return text[i] === ')' || text[i] === '}';
}

// Command word: separator before it, or the reserved words that take a command.
function isSleepCommand(text, idx) {
  if (isCommandPosition(text, idx)) return true;
  let i = idx - 1;
  while (i >= 0 && (text[i] === ' ' || text[i] === '\t' || text[i] === '\r')) i -= 1;
  if (i < 0) return false;
  const end = i;
  while (i >= 0 && /[A-Za-z_]/.test(text[i])) i -= 1;
  const w = text.slice(i + 1, end + 1);
  if (w === 'do') return doOpensBody(text, i + 1);
  if (w !== 'then' && w !== 'else') return false;
  return isCommandPosition(text, i + 1);
}

function loopBodySleeps(cmd) {
  const text = pollScanText(cmd);
  const stack = [];
  LOOP_TOKEN_RE.lastIndex = 0;
  let m;
  while ((m = LOOP_TOKEN_RE.exec(text)) !== null) {
    const tok = m[0];
    const isSleep = tok === 'sleep' || /\\*(?:\/[\w./-]*\/)?sleep$/.test(tok);
    if (isSleep && tok !== 'do' && tok !== 'done') {
      if (!isSleepCommand(text, m.index)) continue;
      if (stack.includes('body')) return true;
      continue;
    }
    const word = tok;
    if (word === 'while' || word === 'until' || word === 'for') {
      if (introducesLoop(text, m.index)) stack.push('need-do');
      continue;
    }
    if (word === 'do') {
      if (!doOpensBody(text, m.index)) continue;
      if (stack.length && stack[stack.length - 1] === 'need-do') stack[stack.length - 1] = 'body';
      continue;
    }
    if (word === 'done') {
      if (!isCommandPosition(text, m.index)) continue;
      for (let i = stack.length - 1; i >= 0; i--) {
        if (stack[i] === 'body' || stack[i] === 'need-do') { stack.splice(i, 1); break; }
      }
    }
  }
  return false;
}

function bashPollLoopReason() {
  return 'foreman-guard: a while/until/for loop whose body sleeps is a poll (rule bash-poll-loop). '
    + 'The only waits that pass are `fleet watch --pid <pid>`, `fleet watch --until-file <path>`, '
    + '`fleet watch --until <argv>` (the MCP watch tool takes the same parameter names), or Claude Code\'s Monitor tool. '
    + 'A subagent that is not woken by fleet watch must not use '
    + '`timeout N bash -c \'until …; do sleep 5; done\'` (background or not). '
    + 'Use one foreground blocking call instead: `timeout N <wait command>` '
    + '(for example `timeout 600 tail --pid=<pid> -f /dev/null` or `timeout 600 inotifywait -e close_write <file>`). '
    + 'That is a single blocking call, not a poll.'
    + ' If the loop text is only data you are printing (not a wait), print it outside bash -c so the quotes stay data: '
    + '`printf \'%s\\n\' \'until test -f x; do sleep 1; done\'` passes.'
    + gateHint('改用 fleet watch、Monitor，或一行前景 timeout N <等待指令>', 'docs/dev/gate-modes.md');
}

// Applies to every Bash caller. Independent of poll_scope, run_in_background, and the foreman marker.
function bashPollLoopVerdict(payload) {
  if ((payload.tool_name || '') !== 'Bash') return null;
  const input = payload.tool_input || {};
  const cmd = typeof input.command === 'string' ? input.command : '';
  if (!loopBodySleeps(cmd)) return null;
  const { gateMode, recordGate } = require('./lib/gate-mode.js');
  const reason = bashPollLoopReason();
  if (gateMode('bash-poll-loop') !== 'block') {
    recordGate('bash-poll-loop', reason);
    return null;
  }
  return reason;
}

// Sanctioned way to read a dispatch's liveness (never blocked or warned): the status summary,
// not a pid probe or a raw leaf output read.
const LIVENESS_PROBE_DIRECTIVE =
  'To read whether a dispatched run is alive, use `node scripts/dispatch-status.js --run <run-id>` '
  + '(or no argument for the list): it reports alive/phase, pid/lock state, stall seconds and '
  + 'result_written, and is always allowed.';
const LIVENESS_HINT_RULES = new Set(['liveness-poll', 'leaf-output-read']);

function pollRuleReason(rule, spentSuffix) {
  const suffix = spentSuffix ? ` ${spentSuffix}` : '';
  const probe = LIVENESS_HINT_RULES.has(rule.id) ? ` ${LIVENESS_PROBE_DIRECTIVE}` : '';
  return `foreman-guard: ${rule.why} (rule ${rule.id}, ironlaw #6). ${POLL_WAIT_DIRECTIVE}${probe}${suffix}`
    + gateHint('用 run_in_background + 完成通知（或 fleet watch）等待，不要輪詢', 'docs/dev/ironlaw-to-gate-map.md');
}

function monitorDenyReason() {
  return `foreman-guard: Monitor is depth-0 only (ironlaw #6). ${POLL_WAIT_DIRECTIVE}`
    + gateHint('Monitor 只給 depth-0 用；subagent 改用 run_in_background 完成通知等待', 'docs/dev/ironlaw-to-gate-map.md');
}

function checkPollTool(payload) {
  const tool = payload.tool_name || '';
  if (tool === 'Monitor') {
    return { deny: true, rule: 'monitor', reason: monitorDenyReason() };
  }
  if (tool !== 'Bash') return null;
  const input = payload.tool_input || {};
  const cmd = typeof input.command === 'string' ? input.command : '';
  const background = isAffirmative(input.run_in_background);
  const rule = matchPollRule(cmd, background);
  if (!rule) return null;
  const { gateMode, recordGate } = require('./lib/gate-mode.js');
  const softId = rule.id === 'sleep' ? 'foreman-sleep' : (rule.id === 'liveness-poll' ? 'foreman-liveness-poll' : null);
  if (softId && gateMode(softId) !== 'block') {
    recordGate(softId, pollRuleReason(rule, ''));
    return null;
  }
  return { deny: true, rule: rule.id, reason: pollRuleReason(rule, '') };
}

// One short reminder per session. Later leaf-output reads stay allowed and say nothing.
const LEAF_REMIND = 'foreman-guard: leaf output is warn-only. Use node scripts/dispatch-status.js --run <id>.';

function leafRemindOnce(payload) {
  const sessionId = payload.session_id || process.env.AUTOPILOT_SESSION_ID
    || process.env.CLAUDE_CODE_SESSION_ID || process.env.CLAUDE_SESSION_ID || '';
  // No id: do not share a fixed flag file across sessions. Print every time.
  if (!sessionId) return true;
  const file = path.join(stateDir(), `${safe(sessionId)}.leaf-output-read`);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const fd = fs.openSync(file, 'wx');
    fs.closeSync(fd);
    return true;
  } catch (e) {
    if (e && e.code === 'EEXIST') return false;
    return true;
  }
}

function finishPollVerdict(payload, cfg, marker, verdict) {
  if (!verdict || !verdict.deny) return false;
  const block = pollBlocks(cfg, verdict.rule);
  const rule = guardEventRule(verdict.rule);
  appendPollHit(payload, rule, block ? 'deny' : 'warn');
  recordGuardEvent(payload, cfg, marker, rule, block ? 'deny' : 'advise');
  if (!block) {
    if (pollRuleWarnOnly(verdict.rule)) {
      if (leafRemindOnce(payload)) {
        process.stderr.write(`${LEAF_REMIND}\n`);
        emitAllowContext(LEAF_REMIND);
      }
      process.exit(0);
    }
    const warnLine = pollAllowLine(cfg, verdict.reason, verdict.rule);
    process.stderr.write(`${warnLine}\n`);
    emitAllowContext(warnLine);
    process.exit(0);
  }
  emit('deny', verdict.reason, verdict.rule);
  process.exit(0);
  return true;
}
function safe(s) { return String(s || 'unknown').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 96); }
function stateFile(sessionId, agentId) {
  return path.join(stateDir(), `${safe(sessionId)}-${safe(agentId)}.json`);
}
function loadState(file) {
  try {
    const s = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (s && typeof s === 'object' && Number.isInteger(s.bash_calls)) return s;
  } catch { /* fresh */ }
  return { bash_calls: 0, denied: 0, started_at: new Date().toISOString() };
}
function saveState(file, st) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}.${Math.random().toString(16).slice(2)}`;
  fs.writeFileSync(tmp, JSON.stringify(st));
  fs.renameSync(tmp, file);
}

function maybeGcStateDir() {
  try {
    const dir = stateDir();
    const stamp = path.join(dir, GC_STAMP_NAME);
    try {
      const st = fs.statSync(stamp);
      if (Date.now() - st.mtimeMs < GC_INTERVAL_MS) return;
    } catch { /* missing stamp ⇒ run */ }
    fs.writeFileSync(stamp, `${Date.now()}\n`);
    let names;
    try { names = fs.readdirSync(dir); } catch { return; }
    const cutoff = Date.now() - GC_MAX_AGE_MS;
    const limit = Math.min(names.length, GC_MAX_ENTRIES);
    for (let i = 0; i < limit; i++) {
      const name = names[i];
      if (!name.endsWith('.json')) continue;
      const p = path.join(dir, name);
      try {
        const st = fs.statSync(p);
        if (st.isFile() && st.mtimeMs < cutoff) fs.unlinkSync(p);
      } catch { /* ignore one entry */ }
    }
  } catch { /* never throw out of main */ }
}
// Exclusive-create lock around load→modify→save so parallel PreToolUse invocations
// (a foreman fanning out, or a retry storm) never lose an increment (review round 1,
// gpt-5.6-sol). Stale locks (>5 s) are broken — a guard must never wedge on its own state.
// BL-0137: synchronous sleep for withLock's retry gap. Atomics.wait parks the thread on a
// private cell that nothing notifies, so it waits the full timeout without burning CPU.
const SLEEP_CELL = new Int32Array(new SharedArrayBuffer(4));
function sleepSync(ms) { Atomics.wait(SLEEP_CELL, 0, 0, ms); }

function withLock(file, fn) {
  const lock = `${file}.lock`;
  const deadline = Date.now() + 2000;
  for (;;) {
    let fd = null;
    try {
      fd = fs.openSync(lock, 'wx');
      try { return fn(); } finally { fs.closeSync(fd); try { fs.unlinkSync(lock); } catch { /* gone */ } }
    } catch (e) {
      if (!e || e.code !== 'EEXIST') throw e;
      try {
        const age = Date.now() - fs.statSync(lock).mtimeMs;
        if (age > 5000) { fs.unlinkSync(lock); continue; }
      } catch { /* vanished */ }
      if (Date.now() > deadline) return fn(); // fail-open: count without the lock rather than block
      sleepSync(15); // synchronous sleep (BL-0137): no CPU burn while the holder finishes
    }
  }
}

// Set at the top of main() from the parsed payload; emit() consults it so EVERY deny path
// (bash-poll-loop, poll rules, cap/reserve/ceiling) honours a PM-seat force without the state lock.
let pmForceState = null;
// The call under guard ({toolName, toolInput}) for the note-based PM force-pass: emit() is the
// single choke point, so it decides there with the rule the deny path names.
let pmNoteCall = null;

function emit(decision, reason, rule) {
  if (decision === 'deny' && pmForceState) {
    if (pmForceState.bypass) {
      pmForce.audit({
        op: pmForceState.op,
        target: pmForceState.target,
        skipped: ['foreman-guard'],
        reason: pmForceState.reason,
      }, process.env);
      process.stderr.write(`foreman-guard: pm-force 放行（${pmForceState.reason}），已寫稽核。\n`);
      process.exit(0); // allow: the PM seat forced this call through the guard
    }
    // Note-based PM force-pass (fleet decisions.toml PM seat + a non-empty note): decided here
    // so EVERY deny path (poll rules, bash-cap, ceiling, poll-loop) gets the same handling.
    // Fail closed: an unwritable audit line (or no PM proof) keeps the deny.
    if (pmNoteCall) {
      const np = pmSeat.notePass({
        toolName: pmNoteCall.toolName,
        toolInput: pmNoteCall.toolInput,
        hook: 'foreman-guard',
        rule: rule || 'foreman-guard',
        env: process.env,
      });
      if (np.ok) {
        process.stderr.write(`foreman-guard: PM 席帶 note 放行（${np.record.reason}），稽核 ${np.file}。\n`);
        process.exit(0); // allow: the PM seat carried the note through the guard
      }
    }
    if (pmForceState.notPm) reason = `${reason} ${pmForceState.notPmTag}`;
  }
  process.stdout.write(`${JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: decision,
      permissionDecisionReason: reason,
    },
  })}\n`);
}

// Advisories that used to be stderr-only on an ALLOW (mode=warn, ambiguous-rows
// diagnostic) never reached the model: stderr on exit 0 is debug-log only.
// additionalContext-only: no permissionDecision (an "allow" grant would bypass
// the permission prompt for the underlying tool call).
function emitAllowContext(text) {
  process.stdout.write(`${JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      additionalContext: text,
    },
  })}\n`);
}

function decide(payload, cfg, st, ceiling = {}, role = 'foreman', briefCap = null) {
  const tool = payload.tool_name || '';
  const input = payload.tool_input || {};
  if (tool === 'Monitor') {
    return { deny: true, rule: 'monitor', reason: monitorDenyReason() };
  }
  if (tool !== 'Bash') return { deny: false, diagnostic: ceiling.diagnostic };
  let cap = cfg.roleCaps && Number.isInteger(cfg.roleCaps[role]) ? cfg.roleCaps[role] : cfg.bashCap;
  if (briefCap && Number.isInteger(briefCap.cap)) cap = briefCap.cap;
  const cmd = typeof input.command === 'string' ? input.command : '';
  const background = isAffirmative(input.run_in_background);
  // Every Bash ATTEMPT is reserved against the cap before any rule runs — a denied
  // poll still spent a model call, and a foreman that retries a denial must not get
  // unlimited retries (review round 1).
  const n = st.bash_calls + 1;
  // v2.36.1 (P2): context-ceiling deny (this agent's OWN tokenCount ≥ its own T2, per the
  // subagent status line) runs before the cap/poll rules — a denied ceiling attempt still
  // spends a call, same accounting as every other rule here.
  if (ceiling.deny) {
    return { deny: true, rule: 'context-ceiling', count: n, reason: ceiling.reason, diagnostic: ceiling.diagnostic };
  }
  if (n > cap) {
    let reason = `foreman-guard: Bash call ${n} exceeds the ${role} cap of ${cap} (ironlaw #6, 一刀一命). Write your handoff (autopilot:handoff) NOW and end the turn; depth-0 spawns the next foreman for the next deliverable. Resident foremen are forbidden.`
      + gateHint('寫好 handoff（autopilot:handoff）後結束 turn，depth-0 會派下一位工頭', 'docs/dev/ironlaw-to-gate-map.md');
    if (briefCap && briefCap.ignored) {
      reason += ` The Bash-Cap line was ignored because ${briefCap.why}.`;
    }
    reason += gitDiffStatHint(payload && payload.cwd);
    return { deny: true, rule: 'bash-cap', count: n, reason, diagnostic: ceiling.diagnostic };
  }
  if (!background) {
    const text = pollScanText(cmd);
    for (const r of POLL_RULES) {
      if (r.re.test(text)) {
        const { gateMode, recordGate } = require('./lib/gate-mode.js');
        const softId = r.id === 'sleep' ? 'foreman-sleep' : (r.id === 'liveness-poll' ? 'foreman-liveness-poll' : null);
        if (softId && gateMode(softId) !== 'block') {
          recordGate(softId, pollRuleReason(r, `(Bash call ${n}/${cap} spent.)`));
          continue;
        }
        return {
          deny: true,
          rule: r.id,
          count: n,
          reason: pollRuleReason(r, `(Bash call ${n}/${cap} spent.)`),
          diagnostic: ceiling.diagnostic,
        };
      }
    }
  }
  const configuredReserve = Number.isInteger(cfg.reserveCalls) ? cfg.reserveCalls : DEFAULT_RESERVE_CALLS;
  const effReserve = Math.min(configuredReserve, Math.floor(cap / 2));
  if (effReserve > 0 && n > cap - effReserve) {
    const text = executableText(cmd);
    const segs = splitExecutableSegments(text);
    const left = cap - n + 1;
    const directive = reserveDirective(left);
    const first = n === cap - effReserve + 1;
    const ok = segs.length > 0 && segs.every(segmentMatchesAllowlist);
    if (!ok) {
      return { deny: true, rule: 'reserve', count: n, reason: directive, diagnostic: ceiling.diagnostic };
    }
    return {
      deny: false,
      count: n,
      diagnostic: ceiling.diagnostic,
      reserveDirective: first ? directive : null,
    };
  }
  return { deny: false, count: n, diagnostic: ceiling.diagnostic };
}

(function main() {
  try {
    const cfg = loadConfig();
    if (cfg.mode === 'off') process.exit(0);
    let raw = '';
    try { raw = fs.readFileSync(0, 'utf8'); } catch { raw = ''; }
    let payload = {};
    try { payload = raw.trim() ? JSON.parse(raw) : {}; } catch { process.exit(0); }
    pmForceState = pmForce.decision((payload && payload.tool_name) || '', (payload && payload.tool_input) || {}, process.env);
    pmNoteCall = { toolName: (payload && payload.tool_name) || '', toolInput: (payload && payload.tool_input) || {} };
    const marker = readMarker();
    const pollLoopReason = bashPollLoopVerdict(payload || {});
    if (pollLoopReason) {
      emit('deny', pollLoopReason, 'bash-poll-loop');
      process.exit(0);
    }
    // poll_scope=all covers depth-0 (no agent_id). Bash cap and the other
    // non-poll rules stay subagent-only. poll_scope=foreman leaves depth-0 inert.
    if (!payload || !payload.agent_id) {
      if (cfg.pollScope === 'all') {
        const pollVerdict = checkPollTool(payload || {});
        if (pollVerdict) finishPollVerdict(payload || {}, cfg, marker, pollVerdict);
      }
      process.exit(0);
    }
    const foremanSession = isForemanMarker(marker);
    if (!foremanSession) {
      if (cfg.pollScope === 'all') {
        const pollVerdict = checkPollTool(payload);
        finishPollVerdict(payload, cfg, marker, pollVerdict);
      }
      const content = readFirstUserMessageContent(payload);
      if (!isAutopilotDispatched(content)) process.exit(0);
      if ((payload.tool_name || '') !== 'Bash') process.exit(0);
      const sessionId = payload.session_id || process.env.AUTOPILOT_SESSION_ID
        || process.env.CLAUDE_CODE_SESSION_ID || process.env.CLAUDE_SESSION_ID || 'session';
      const file = stateFile(sessionId, payload.agent_id);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const n = withLock(file, () => {
        const st = loadState(file);
        st.bash_calls += 1;
        saveState(file, st);
        return st.bash_calls;
      });
      try { maybeGcStateDir(); } catch { /* fail-open */ }
      const every = cfg.advisoryEvery > 0 ? cfg.advisoryEvery : DEFAULT_ADVISORY_EVERY;
      if (n > 0 && n % every === 0) {
        recordGuardEvent(payload, cfg, marker, 'no_marker_advice', 'advise');
        emitAllowContext(
          `foreman-guard: Bash call ${n}. Consider committing your work and writing a handoff.`,
        );
      }
      process.exit(0);
    }
    const sessionId = payload.session_id || process.env.AUTOPILOT_SESSION_ID
      || process.env.CLAUDE_CODE_SESSION_ID || process.env.CLAUDE_SESSION_ID || 'session';
    // v2.36.1 (P2): resolve this agent's own context-ceiling verdict BEFORE taking the
    // state lock (it does its own I/O — a live-file read and a findmnt shell-out — that
    // has no business holding the per-agent lock).
    const ceiling = payload.tool_name === 'Bash' ? checkContextCeiling(payload) : {};
    const role = payload.tool_name === 'Bash' ? resolveRole(payload) : 'foreman';
    const briefCap = payload.tool_name === 'Bash' ? resolveBriefBashCap(payload) : null;
    const file = stateFile(sessionId, payload.agent_id);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const d = withLock(file, () => {
      const st = loadState(file);
      const r = decide(payload, cfg, st, ceiling, role, briefCap);
      if (Number.isInteger(r.count)) st.bash_calls = r.count; // every Bash attempt is counted
      if (r.deny) { st.denied += 1; st.last_denied_rule = r.rule; }
      // v2.36.2: the ambiguous-rows diagnostic is printed once per agent per distinct text
      // (it repeated on every Bash call of a run). A changed count (0 → 2) prints again.
      if (r.diagnostic && st.last_diagnostic === r.diagnostic) r.diagnostic = null;
      else if (r.diagnostic) st.last_diagnostic = r.diagnostic;
      saveState(file, st);
      return r;
    });
    const advisory = [];
    if (d.diagnostic) {
      process.stderr.write(`${d.diagnostic}\n`); // ambiguous rows: never a gate
      advisory.push(d.diagnostic);
    }
    if (d.reserveDirective) advisory.push(d.reserveDirective);
    if (d.deny && isPollRuleId(d.rule)) {
      finishPollVerdict(payload, cfg, marker, d);
    }
    if (!d.deny) {
      if (d.diagnostic) {
        recordGuardEvent(payload, cfg, marker, 'context_ceiling', 'advise');
      }
      if (d.reserveDirective) {
        recordGuardEvent(payload, cfg, marker, 'reserve_advice', 'advise');
      }
      if (advisory.length) emitAllowContext(advisory.join('\n'));
      process.exit(0);
    }
    recordGuardEvent(
      payload,
      cfg,
      marker,
      guardEventRule(d.rule),
      cfg.mode === 'warn' ? 'advise' : 'deny',
    );
    if (cfg.mode === 'warn') {
      const warnLine = `${d.reason} [mode=warn: allowed]`;
      process.stderr.write(`${warnLine}\n`);
      advisory.push(warnLine);
      emitAllowContext(advisory.join('\n'));
      process.exit(0);
    }
    emit('deny', d.reason, d.rule);
    process.exit(0);
  } catch {
    process.exit(0); // fail-open: a guard must never wedge a tool call by crashing
  }
})();
