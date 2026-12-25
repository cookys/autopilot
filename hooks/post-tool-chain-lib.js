'use strict';
/**
 * post-tool-chain-lib — run several PostToolUse observers in ONE node process (BL-0241, guard-port Phase 1).
 *
 * Registered in hooks/hooks.json (Phase 2) with argv audit-log; reload-watch and failure-escalation stay separate registrations. Plan:
 * project/plans/2026-10-23-guard-port.md, Design A.
 *
 * Contract (plan § 2.5 and Design A chain contract):
 *  - A chain only FORWARDS. Each member's stdout, stderr and exit status are the bytes it would produce as
 *    its own process, in registration order (MEMBERS order); the chain exits with the highest member status.
 *    ONE exception (BL-0304): the host parses stdout only when the WHOLE stream is a single JSON object, and two
 *    members (reload-watch, failure-escalation) each write one `hookSpecificOutput.additionalContext` object, so
 *    the concatenation of two would be invalid. A member stdout that is exactly such a pure context object is
 *    HELD until the last member finished; one held object is then written unchanged, several are merged into one
 *    object (texts joined by "\n", registration order). Every other stdout byte is forwarded at once as before.
 *    Cost: a held context is lost if a later member hangs and the host kills the chain.
 *  - fd 0 is read once by the caller and handed to every member as text.
 *  - Each member runs under its own try/catch, so one throw cannot skip the others or change their status.
 *    A member that throws (a bug, or a load failure) fails open: one stderr line, status 0.
 *  - process.stdout.write / process.stderr.write / process.exit are swapped while a member runs, and process.env,
 *    process.exitCode, process event listeners and the module cache are snapshotted, put back or purged, all in a
 *    `finally` (modules: purged before and after each member). Exit statuses are what a separate process would exit with (process.exitCode setter + 8 bits). A member's output is flushed with fs.writeSync as soon as that member finished, so a
 *    later member that hangs (the host kills the chain on its timeout) never takes the earlier bytes down
 *    with it, and a large output is not cut by process.exit (pipe writes via process.stdout are async).
 *  - A write failure (EPIPE: the host stopped listening) never stops the remaining members; their state
 *    writes still happen, exactly as separate processes would have run to completion.
 *
 * Members are `{ runHook(stdinText) -> exitStatus }` modules next to this file. The five default members are
 * top-level scripts turned into an exported function plus an unchanged CLI wrapper.
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { parsePureContext } = require('./_shared/hook-output.js');
const optIn = require('./_shared/opt-in.js');
const seatCap = require('./_shared/seat-cap.js');
const { INCOMPLETE_DENIES, INCOMPLETE_COVERS, REPORTER, denyText } = require('./_shared/guard-progress.js');

// Design A members, in hooks/hooks.json registration order (the five `.*` PostToolUse observers that
// precede opt-in-multiplexer.js). The chain's registered timeout must be the largest of theirs.
const MEMBERS = ['reload-watch', 'audit-log', 'failure-escalation'];

// Removed hooks whose stems still arrive in the argv of a seat that has not reloaded (log-error and
// intent-capture, 2026-12-25). post-tool-chain.js accepts them as known (no "unknown member" line)
// and drops them silently; each member file itself is a tombstone that exits 0 without output.
const TOMBSTONED_MEMBERS = ['log-error', 'intent-capture'];

// Thrown by the swapped process.exit so a member that still calls process.exit directly ends only itself.
class MemberCapCut extends Error {}
class MemberExit extends Error {
  constructor(code) { super(`member called process.exit(${code})`); this.code = code; }
}

// The status a standalone process would end with for process.exit(c) / process.exit(runHook(...)). NOT reimplemented:
// Node's own process.exitCode setter does the validation (integer or integer-like string, ERR_INVALID_ARG_TYPE /
// ERR_OUT_OF_RANGE otherwise, null/undefined clear it) and process.exit() does `if (arguments.length) process.exitCode = c`,
// so we hand the value to that setter and read the result back. The one step Node does in C++ (reallyExit: ToInt32 of
// `process.exitCode || 0`, then the OS keeps 8 bits) is reproduced by toStatus(); Node 20.10 reads a string code back as
// the string ("0x03"), Node 24 as the number (3), and Number(v)|0 gives the same status for both.
function toStatus() { return (Number(process.exitCode || 0) | 0) & 0xff; }
// setter errors propagate to the caller exactly as Node's process.exit would throw them
function exitStatus(c) {
  const prev = process.exitCode;
  try { process.exitCode = c; return toStatus(); } finally { process.exitCode = prev; }
}

function toBuffer(chunk, encoding) {
  if (Buffer.isBuffer(chunk)) return chunk;
  if (chunk instanceof Uint8Array) return Buffer.from(chunk);
  return Buffer.from(String(chunk), typeof encoding === 'string' ? encoding : 'utf8');
}

// Blocking write of the whole buffer; EAGAIN (non-blocking pipe full) is retried, any other error drops the rest.
function writeAll(fd, buf) {
  let off = 0;
  while (off < buf.length) {
    try {
      off += fs.writeSync(fd, buf, off, buf.length - off);
    } catch (e) {
      if (e && e.code === 'EAGAIN') { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1); continue; }
      return;
    }
  }
}

// Process-wide state a member could leave behind for the next one. Snapshot before, put back after (in a
// `finally`): environment variables, process.exitCode, process event listeners, and every module the member
// loaded into require.cache (so module-level state such as transcript-reader-lib's TAIL_WINDOW_BYTES, or a
// lib's memo, starts fresh for the next member exactly as in a separate process).
// Modules: every member starts with an EMPTY require.cache (this file and the entry script excepted) and the cache
// is emptied again after it. Chosen over "prove the shared libs hold no mutable state": they do (transcript-reader-lib
// keeps `let TAIL_WINDOW_BYTES`, live-session-lib a memo), and a lib preloaded before the chain started would
// otherwise carry one member's mutation into the next. The cost is re-parsing each member's libs (measured: no visible
// change in the chain's p50). runChain is a process entry point; it owns the cache.
function purgeModules() {
  const keep = new Set([__filename, require.main && require.main.filename]);
  for (const k of Object.keys(require.cache)) if (!keep.has(k)) delete require.cache[k];
}
function snapshotProcess() {
  purgeModules();
  const events = new Map();
  // rawListeners(): keeps once() wrappers, so a once listener is still once after the restore
  for (const ev of process.eventNames()) events.set(ev, process.rawListeners(ev));
  return { env: { ...process.env }, exitCode: process.exitCode, events };
}
function restoreProcess(snap) {
  for (const k of Object.keys(process.env)) if (!(k in snap.env)) delete process.env[k];
  for (const [k, v] of Object.entries(snap.env)) if (process.env[k] !== v) process.env[k] = v;
  process.exitCode = snap.exitCode;
  const now = new Set([...process.eventNames(), ...snap.events.keys()]);
  for (const ev of now) {
    const want = snap.events.get(ev) || [];
    const have = process.rawListeners(ev);
    if (have.length === want.length && have.every((f, i) => f === want[i])) continue;
    process.removeAllListeners(ev);
    // A once() wrapper that fired inside the member is spent (and gone from `have`); a separate process would start
    // with a fresh one. Rebuild every once listener from its original function, keep plain ones as they were.
    for (const f of want) {
      if (typeof f.listener === 'function') process.once(ev, f.listener);
      else process.on(ev, f);
    }
  }
  purgeModules();
}

// Runs fn() with stdout/stderr/exit captured and process-wide state restored; returns { code, out, err, timedOut }.
// 'exit' listeners the member added run before the restore, as they would in its own process.
// options.script: an uncaught error is that member's exit 1 (standalone behaviour) instead of fail-open.
// options.capMs: the member body and its exit listeners run under a vm time cap. Restoring process-wide
// state stays outside that cap: a timeout aborts the script without running finally blocks inside it.
const memberCapKey = Symbol.for('autopilot.post-tool-chain.member-cap');
const memberCapScript = new vm.Script('globalThis[Symbol.for("autopilot.post-tool-chain.member-cap")]()');
function runMemberWithinCap(fn, timeoutMs) {
  globalThis[memberCapKey] = fn;
  try {
    memberCapScript.runInThisContext({ timeout: timeoutMs });
  } finally {
    delete globalThis[memberCapKey];
  }
}
function capture(fn, options = {}) {
  const out = [];
  const err = [];
  const snap = snapshotProcess();
  const realOut = process.stdout.write;
  const realErr = process.stderr.write;
  const realExit = process.exit;
  let code = 0;
  let exiting = false;
  let frozen = false;

  const sink = (list) => (chunk, encoding, cb) => {
    if (!frozen) list.push(toBuffer(chunk, encoding));
    const done = typeof encoding === 'function' ? encoding : cb;
    if (typeof done === 'function') done();
    return true;
  };

  const addedExitListeners = () => {
    const previous = new Map();
    for (const listener of snap.events.get('exit') || []) {
      previous.set(listener, (previous.get(listener) || 0) + 1);
    }
    const added = [];
    for (const listener of process.rawListeners('exit')) {
      const count = previous.get(listener) || 0;
      if (count) previous.set(listener, count - 1);
      else added.push(listener);
    }
    return added;
  };

  const runExitListeners = (status, explicit) => {
    exiting = true;
    process.exitCode = status;
    try {
      for (const listener of addedExitListeners()) {
        listener.call(process, toStatus());
      }
      if (!frozen) code = toStatus();
    } catch (e) {
      if (!frozen) {
        // as node does: inside process.exit the status stands; on a natural end it is 1 unless a listener set one
        code = explicit || toStatus() !== status ? toStatus() : 1;
        err.push(Buffer.from(`${e && e.stack ? e.stack : e}\n`));
      }
    } finally {
      frozen = true;
    }
  };

  process.stdout.write = sink(out);
  process.stderr.write = sink(err);
  process.exit = function exit(...args) {
    if (frozen) throw new MemberExit(code);
    if (args.length !== 0) process.exitCode = args[0];
    code = toStatus();
    if (exiting) {
      frozen = true;
    } else {
      runExitListeners(code, true);
    }
    throw new MemberExit(code);
  };

  let timedOut = false;
  let threw = false; // fn itself threw (process.exit is not a throw)
  let capState = null;
  let restoreSyncChild = null;
  const memberBody = () => {
    try {
      const result = fn();
      if (capState && capState.cut) throw new MemberCapCut();
      if (!frozen) code = exitStatus(result);
    } catch (e) {
      if (e instanceof MemberCapCut || (capState && capState.cut)) throw e instanceof MemberCapCut ? e : new MemberCapCut();
      if (!frozen) {
        if (e instanceof MemberExit) {
          code = e.code;
        } else if (options.script) {
          threw = true;
          code = 1;
          err.push(Buffer.from(`${e && e.stack ? e.stack : e}\n`));
        } else {
          threw = true;
          code = 0;
          err.push(Buffer.from(`post-tool-chain: member fail-open: ${e && e.message ? e.message : e}\n`));
        }
      }
    }
    if (capState && capState.cut) throw new MemberCapCut();
    if (!frozen) runExitListeners(code, false);
    // An exit listener can swallow the sync-child cut (try/catch). The flag is the record; the same timeout path applies.
    if (capState && capState.cut) throw new MemberCapCut();
  };
  try {
    if (options.capMs) {
      capState = { cut: false, deadline: Date.now() + options.capMs };
      // require.cache was just purged, so a member that destructures the sync helpers at load binds these.
      restoreSyncChild = patchSyncChildProcess(capState);
    }
    if (options.capMs) runMemberWithinCap(memberBody, options.capMs);
    else memberBody();
  } catch (e) {
    if (e && e.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') {
      frozen = true;
      timedOut = true;
    } else if (e instanceof MemberCapCut || (capState && capState.cut)) {
      frozen = true;
      timedOut = true;
    } else throw e;
  } finally {
    if (restoreSyncChild) restoreSyncChild();
    process.stdout.write = realOut;
    process.stderr.write = realErr;
    process.exit = realExit;
    restoreProcess(snap);
  }
  return { code, out: Buffer.concat(out), err: Buffer.concat(err), timedOut, threw };
}

/**
 * runChain({ stdin, members?, load?, writeOut?, writeErr? }) -> exit status (highest member status).
 * `load(stem)` returns the member module (default: ./<stem>.js next to this file).
 * `writeOut` / `writeErr` take a Buffer (default: blocking fs.writeSync to fd 1 / 2).
 */
function runChain({ stdin, members = MEMBERS, load, writeOut, writeErr } = {}) {
  const loader = load || ((stem) => require(path.join(__dirname, `${stem}.js`)));
  const emitOut = writeOut || ((b) => writeAll(1, b));
  const emitErr = writeErr || ((b) => writeAll(2, b));
  const text = typeof stdin === 'string' ? stdin : '';
  const optInSet = optIn.loadOptInSet();
  const userConfig = members.some((stem) => optInSet.has(stem)) ? optIn.readUserConfig() : null;
  let status = 0;
  const held = []; // pure additionalContext objects, merged into one after the last member (BL-0304)
  for (const stem of members) {
    if (optInSet.has(stem) && !optIn.isEnabled(stem, { config: userConfig })) continue;
    const r = capture(() => {
      const mod = loader(stem);
      if (!mod || typeof mod.runHook !== 'function') throw new Error(`${stem} exports no runHook`);
      return mod.runHook(text);
    });
    if (!r.threw) require('./_shared/proc-row.js').member(stem); // ran in this process: named in the proc row
    const ctx = r.out.length ? parsePureContext(r.out) : null;
    if (ctx) held.push({ out: r.out, ...ctx });
    else if (r.out.length) emitOut(r.out);
    if (r.err.length) emitErr(r.err);
    if (r.code > status) status = r.code;
  }
  if (held.length === 1) emitOut(held[0].out);
  else if (held.length > 1) {
    const events = [...new Set(held.map((h) => h.event))];
    if (events.length === 1) {
      const merged = { hookSpecificOutput: { hookEventName: events[0], additionalContext: held.map((h) => h.text).join('\n') } };
      emitOut(Buffer.from(`${JSON.stringify(merged)}\n`));
    } else for (const h of held) emitOut(h.out); // mixed events cannot share one object: forward as is
  }
  return status;
}

// fd 0 first: the '/dev/stdin' PATH throws ENXIO on a socket stdin (upstream #6305); a failed read is ''.
function readStdin() {
  try { return fs.readFileSync(0, 'utf8'); }
  catch { try { return fs.readFileSync('/dev/stdin', 'utf8'); } catch { return ''; } }
}

// Formerly parallel PostToolUse registrations (reload-watch now registers separately via fleet-hook-run.sh), in registration order (the `--parallel` set). Only hooks that finish all
// their work synchronously belong here: the executor takes a returned load as completion, so a pending timer or I/O
// would be lost. subagent-refill, native-msg-flush and work-order-adopt keep their own hooks.json registration.
// context-budget and lease-progress-emit are members (FOLDED_MEMBERS): on the paths they take, everything they wait for is
// synchronous (spawnSync, capped per member), context-budget's exit listener is run by capture(), and the only
// processes they leave behind are detached (outbox drainer, seat auto-restart), which the chain's exit does not
// touch. They stay last, so a slow send holds no other member back. lease-progress-emit's PostToolUseFailure and
// SubagentStart registrations are unchanged.
const PARALLEL_MEMBERS = [
  'audit-log',
  'failure-escalation', 'opt-in-multiplexer', 'secret-output-redact',
  'suggest-compact', 'pm-output-cap', 'context-budget', 'lease-progress-emit'
];

// The two PostToolUse members that had their own registration. AUTOPILOT_HOOK_FOLD=0 (and AUTOPILOT_HOOK_CHAIN=0)
// puts them back: the chain leaves them out and their own hooks.json commands, which test the same two values, run
// them. Exactly one of the two sides runs a member.
const FOLDED_MEMBERS = ['context-budget', 'lease-progress-emit'];
const unfolded = (env) => env.AUTOPILOT_HOOK_FOLD === '0' || env.AUTOPILOT_HOOK_CHAIN === '0';

const PARALLEL_SPEC = {
  'audit-log': { matcher: '.*', timeoutMs: 60000, args: [] },
  'failure-escalation': { matcher: '.*', timeoutMs: 60000, args: [] },
  'opt-in-multiplexer': { matcher: '.*', timeoutMs: 590000, args: ['PostToolUse'] },
  'secret-output-redact': { matcher: 'Bash', timeoutMs: 5000, args: [] },
  'suggest-compact': { matcher: 'Write|Edit', timeoutMs: 60000, args: [] },
  'pm-output-cap': { matcher: 'Bash|mcp__.*', timeoutMs: 5000, args: [] },
  'context-budget': { matcher: '.*', timeoutMs: 60000, args: [] },
  'lease-progress-emit': { matcher: 'Bash', timeoutMs: 10000, args: [] }
};

// PreToolUse chain (`post-tool-chain.js --pre`): the synchronous guards that fire on Bash, in hooks.json order. Each keeps
// its own matcher and the timeout its former registration had (60 s where it had none). fleet-hook-run.sh guards
// (own binary + node fallback) and the Task/Agent, Write|Edit and Read|Grep guards keep their own registrations.
const bashPre = (matcher, timeoutMs = 60000) => ({ matcher, timeoutMs, args: [] });
const PRE_SPEC = {
  'opt-in-multiplexer': { matcher: '.*', timeoutMs: 5000, args: ['PreToolUse'] },
  'lease-progress-emit': bashPre('.*', 10000),
  'bash-workdir-prefix': bashPre('Bash', 5000),
  'cn-cli-outbound-guard': bashPre('Bash', 5000),
  'depth0-delegate-gate': bashPre('Bash', 5000),
  'claude-home-read-guard': bashPre('Read|Grep|Glob|Bash|Edit|Write|MultiEdit|NotebookEdit', 5000),
  'seat-test-direct-log': bashPre('Bash', 5000),
  'session-poll-warn': bashPre('CronCreate|ScheduleWakeup|Bash', 5000),
  'fleet-task-now': bashPre('Bash', 5000)
};
// literal list: scripts/check-hook-inventory.js reads it as text; post-tool-chain-pre.test.js pins it to PRE_SPEC's keys
const PRE_MEMBERS = [
  'opt-in-multiplexer', 'lease-progress-emit',
  'bash-workdir-prefix', 'cn-cli-outbound-guard', 'depth0-delegate-gate',
  'claude-home-read-guard', 'seat-test-direct-log', 'session-poll-warn',
  'fleet-task-now'
];
// hookcpu5: Bash-command prefilter. A PRE member that is registered for Bash but only acts on a command carrying certain
// words is not loaded or run at all when the command lacks them (module load + lex was the CPU). Each predicate is a
// NECESSARY condition: it is the member's own first gate (or a superset of it), tested on the command with quotes/backslashes
// removed so `f"leet" se'nd'` still counts. Every doubt runs the member. A skipped member writes no pass row.
// AUTOPILOT_PRE_PREFILTER=0 is the rollback switch.
const PRE_BASH_NEEDS = {
  'seat-test-direct-log': (c) => c.includes('bats') || c.includes('cargo') || c.includes('npm') || c.includes('yarn'),
  'session-poll-warn': (c) => c.includes('sleep') && (c.includes('while') || c.includes('until')),
  'fleet-task-now': (c) => c.includes('fleet') && c.includes('task') && c.includes('show'),
};
function preBashSkip(stem, toolName, command) {
  if (toolName !== 'Bash' || typeof command !== 'string' || process.env.AUTOPILOT_PRE_PREFILTER === '0') return false;
  const needs = PRE_BASH_NEEDS[stem];
  return !!needs && !needs(command.replace(/['"\\]/g, ''));
}
const DECISION_RANK = { deny: 3, ask: 2, allow: 1 };

const childProcess = require('child_process');
const { spawn } = childProcess;

// The vm cap cannot interrupt a blocking spawnSync / execFileSync / execSync. While a member runs under
// capMs, those three exports are the originals narrowed to the time still left (at least 1ms). Async spawn
// stays the original. Restored in capture's finally, including when the member throws or times out.
function patchSyncChildProcess(capState) {
  const cp = require('child_process');
  const saved = { spawnSync: cp.spawnSync, execFileSync: cp.execFileSync, execSync: cp.execSync };
  const call = (orig, kind) => function cappedSync(...args) {
    const remaining = capState.deadline - Date.now();
    if (remaining <= 0) {
      capState.cut = true;
      throw new MemberCapCut();
    }
    const copy = args.slice();
    // Options live in a fixed slot: execSync(command, options); spawnSync/execFileSync
    // (file, args, options) or (file, options) when the second argument is not an array.
    // An explicit undefined or null still occupies that slot — appending past it is ignored
    // (or, for execFileSync, a non-array second argument is the options and a third is dropped).
    const isOptionSlot = (value) => value === undefined || value === null || isPlainObject(value);
    let optIndex = -1;
    if (kind === 'exec') {
      if (copy.length >= 2 && isOptionSlot(copy[1])) optIndex = 1;
    } else if (copy.length >= 2 && isPlainObject(copy[1])) {
      optIndex = 1;
    } else if (copy.length >= 3 && isOptionSlot(copy[2])) {
      optIndex = 2;
    } else if (copy.length === 2 && !Array.isArray(copy[1]) && isOptionSlot(copy[1])) {
      optIndex = 1;
    }
    const given = optIndex >= 0 && isPlainObject(copy[optIndex]) ? copy[optIndex] : {};
    const callerTimeout = Number.isFinite(given.timeout) ? given.timeout : Infinity;
    const timeout = Math.max(1, Math.min(callerTimeout, Math.floor(remaining)));
    const imposed = callerTimeout > remaining;
    const opts = { ...given, timeout };
    if (opts.killSignal == null) opts.killSignal = 'SIGKILL';
    if (optIndex >= 0) copy[optIndex] = opts;
    else copy.push(opts);
    try {
      const result = orig.apply(this, copy);
      if (imposed && result && result.error && result.error.code === 'ETIMEDOUT') {
        capState.cut = true;
        throw new MemberCapCut();
      }
      return result;
    } catch (e) {
      if (e instanceof MemberCapCut) throw e;
      if (imposed && e && e.code === 'ETIMEDOUT') {
        capState.cut = true;
        throw new MemberCapCut();
      }
      throw e;
    }
  };
  cp.spawnSync = call(saved.spawnSync, 'spawn');
  cp.execFileSync = call(saved.execFileSync, 'execFile');
  cp.execSync = call(saved.execSync, 'exec');
  return () => {
    cp.spawnSync = saved.spawnSync;
    cp.execFileSync = saved.execFileSync;
    cp.execSync = saved.execSync;
  };
}
const CHAIN_MEMBERS = ['audit-log'];

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseObjects(out) {
  const text = out.toString('utf8').trim();
  if (!text) return [];
  try {
    const value = JSON.parse(text);
    return isPlainObject(value) ? [value] : null;
  } catch {
    const lines = text.split(/\r?\n/);
    if (lines.length < 2) return null;
    try {
      const values = lines.map((line) => JSON.parse(line));
      return values.every(isPlainObject) ? values : null;
    } catch {
      return null;
    }
  }
}

function mergeResults(results, event = 'PostToolUse') {
  const blockers = results.filter((r) => r.code === 2);
  if (event === 'PreToolUse' && blockers.length) {
    // exit 2 blocks the call and the host ignores stdout then: forward the blockers' stderr only
    return { code: 2, out: Buffer.alloc(0), err: Buffer.concat(blockers.map((r) => r.err)) };
  }
  const jsons = [];
  const plain = [];
  for (const result of results) {
    if (result.code !== 0) continue;
    const objects = parseObjects(result.out);
    if (objects === null) plain.push(result.out);
    else for (const object of objects) jsons.push({ result, object });
  }

  if (!jsons.length) {
    const code = blockers.length ? 2 : Math.max(0, ...results.map((r) => r.code));
    return {
      code,
      out: code === 2 ? Buffer.alloc(0) : Buffer.concat(plain),
      err: Buffer.concat((blockers.length ? blockers : results).map((r) => r.err))
    };
  }

  const err = Buffer.concat(results.flatMap((r) => {
    const output = r.code === 0 && parseObjects(r.out) === null ? [r.out] : [];
    return [r.err, ...output];
  }));

  if (!blockers.length && jsons.length === 1) {
    return { code: 0, out: jsons[0].result.out, err };
  }

  const merged = {};
  const joined = new Set(['systemMessage', 'reason', 'stopReason']);
  const join = (target, key, value) => {
    if (typeof value === 'string' && typeof target[key] === 'string') {
      target[key] += `\n${value}`;
    } else if (!(key in target)) {
      target[key] = value;
    }
  };

  for (const { object } of jsons) {
    for (const [key, value] of Object.entries(object)) {
      if (key === 'hookSpecificOutput' && isPlainObject(value)) {
        if (!isPlainObject(merged[key])) merged[key] = {};
        for (const [hookKey, hookValue] of Object.entries(value)) {
          if (hookKey === 'additionalContext') join(merged[key], hookKey, hookValue);
          else if (event === 'PreToolUse' && hookKey === 'permissionDecision' &&
                   (DECISION_RANK[hookValue] || 0) > (DECISION_RANK[merged[key][hookKey]] || 0)) {
            merged[key][hookKey] = hookValue; // deny > ask > allow, as the host resolves parallel hooks
            if ('permissionDecisionReason' in value) merged[key].permissionDecisionReason = value.permissionDecisionReason;
            else delete merged[key].permissionDecisionReason;
          }
          else if (!(hookKey in merged[key])) merged[key][hookKey] = hookValue;
        }
      } else if (joined.has(key)) {
        join(merged, key, value);
      } else if (key === 'decision' && value === 'block') {
        merged[key] = value;
      } else if (key === 'continue' && value === false) {
        merged[key] = value;
      } else if (key === 'stop_unknown' && value === true) {
        merged[key] = value;
      } else if (!(key in merged)) {
        merged[key] = value;
      }
    }
  }

  const capped = jsons.find(({ result, object }) =>
    result.stem === 'pm-output-cap' &&
    isPlainObject(object.hookSpecificOutput) &&
    Object.hasOwn(object.hookSpecificOutput, 'updatedToolOutput'));
  const redacted = jsons.find(({ result, object }) =>
    result.stem === 'secret-output-redact' &&
    isPlainObject(object.hookSpecificOutput) &&
    Object.hasOwn(object.hookSpecificOutput, 'updatedToolOutput'));
  if (capped && redacted) {
    const output = capped.object.hookSpecificOutput.updatedToolOutput;
    const redact = require('./_shared/secret-patterns.js').redactOutput;
    if (isPlainObject(output)) {
      const safe = { ...output };
      if (typeof safe.stdout === 'string') safe.stdout = redact(safe.stdout);
      if (typeof safe.stderr === 'string') safe.stderr = redact(safe.stderr);
      merged.hookSpecificOutput.updatedToolOutput = safe;
    }
  }

  // An output that could not be masked is replaced, whatever another member made of it.
  const cover = jsons.find(({ result }) => result.stem === INCOMPLETE_COVERS && result.incomplete);
  if (cover) merged.hookSpecificOutput.updatedToolOutput = cover.object.hookSpecificOutput.updatedToolOutput;

  for (const blocker of blockers) {
    merged.decision = 'block';
    const reason = blocker.err.toString('utf8').trim();
    if (reason) join(merged, 'reason', reason);
  }

  return { code: 0, out: Buffer.from(`${JSON.stringify(merged)}\n`), err };
}

// The chain's progress for the shell that started it: one line per step, a member's name or `done`. Without the
// argument, or when its number is not an open file, nothing is written.
function openProgress(args) {
  const FLAG = /^--progress-fd=(\d{1,3})$/;
  const argv = args.filter((a) => !FLAG.test(a));
  let fd = -1;
  for (const a of args) if (FLAG.test(a)) fd = Number(FLAG.exec(a)[1]);
  try { if (fd >= 0 && !fs.fstatSync(fd).isFile()) fd = -1; } catch { fd = -1; }
  const note = (step) => { try { if (fd >= 0) fs.writeSync(fd, `${step}\n`); } catch { /* record only */ } };
  return { argv, note };
}

// The hooks that must finish: an unfinished guard blocks the call, an unfinished output masking replaces the output.
const mustFinish = (stem) => INCOMPLETE_DENIES.has(stem) || stem === INCOMPLETE_COVERS;

// The verdict state of the members that must finish. Every change is one `=` line for the shell that
// started the chain, so that it knows whether a chain that died there has to block:
//   =hold <guard> <class>   not judged yet      =deny <guard> <class>   judged: block (or output rewritten)
//   =free                   all judged, none blocks
function guardTracker(stems, note, stdin) {
  // Every member's judged class is tracked, so a block row names the class of the path and never the path itself.
  // Only the members that must finish drive the `=` verdict lines and the unfinished replacement.
  const state = new Map(stems.map((s) => [s, { must: mustFinish(s), at: mustFinish(s) ? 'hold' : 'free', path_class: 'not_parsed', settled: false }]));
  let last = '';
  const publish = () => {
    let line = '=free';
    for (const at of ['deny', 'hold']) {
      const found = [...state].find(([, v]) => v.must && v.at === at);
      if (found) { line = `=${at} ${found[0]} ${found[1].path_class}`; break; }
    }
    if (line !== last) note(last = line);
  };
  publish();
  return {
    report(stem, seen) {
      const v = state.get(stem);
      if (!v || !seen) return;
      if (seen.settled) v.settled = true;
      if (/^[a-z_]{1,32}$/.test(seen.path_class || '')) v.path_class = seen.path_class;
      if (v.settled && v.at === 'hold') v.at = 'free';
      publish();
    },
    // The member's result as the chain uses it: a guard that did not finish blocks the call.
    // In observe mode (foundation seat, one of the two seat-cap guards) it must not block: the
    // row with rule `incomplete` is written once, by the runParallel results loop.
    settle(stem, r) {
      const v = state.get(stem);
      if (!v) {
        // Not a must-finish guard: the result passes through as is.
        // In observe mode one that died anyway still leaves the flag below for the results loop;
        // these members have no settled report, so there is no "already judged" exception.
        if (seatCap.observeIncomplete(stem) && (r.timedOut || (r.code !== 0 && r.code !== 2))) {
          return { ...r, observedIncomplete: true };
        }
        return r;
      }
      let result = r;
      const unfinished = r.timedOut || (r.code !== 0 && r.code !== 2);
      if (!v.must && unfinished && seatCap.observeIncomplete(stem)) {
        // Tracked but not must-finish: the result passes through, as above; only the record flag is added.
        result = { ...r, observedIncomplete: true };
      } else if (v.must && unfinished && !v.settled) {
        const observe = seatCap.observeIncomplete(stem);
        const out = observe ? '' : (stem === INCOMPLETE_COVERS ? coverText(stdin) : denyText());
        result = {
          ...r,
          code: 0,
          out: Buffer.from(out),
          incomplete: observe ? undefined : { why: r.timedOut ? 'timeout' : 'crash', path_class: v.path_class },
          observedIncomplete: observe || undefined,
        };
      }
      v.at = result.code === 2 || /"permissionDecision"\s*:\s*"deny"|"updatedToolOutput"/.test(result.out.toString()) ? 'deny' : 'free';
      if (v.at === 'deny' && !result.incomplete && v.path_class !== 'not_parsed') result = { ...result, extra: { path_class: v.path_class } };
      publish();
      return result;
    },
    free() { state.clear(); publish(); }
  };
}

function coverText(stdin) {
  let payload = null;
  try { payload = JSON.parse(stdin); } catch { /* nothing to replace */ }
  const cover = require(`./${INCOMPLETE_COVERS}.js`).coverOutput(payload);
  return cover ? JSON.stringify(cover) : '';
}

// One member after another on this thread. Each keeps its own cap: the vm watchdog stops a busy member,
// its result is "timed out" (allow, except mustFinish) and the next one runs. A member's fd 0/1/2 calls are redirected for the whole loop.
function runExecutor(units, stdin, dir, results, note, guards) {
  const originalRead = fs.readFileSync;
  const originalWrite = fs.writeSync;
  const input = Buffer.from(stdin);
  fs.readFileSync = function (file, options) {
    if (file !== 0 && file !== '/dev/stdin') return originalRead.apply(this, arguments);
    const encoding = typeof options === 'string' ? options : options && options.encoding;
    return encoding ? input.toString(encoding) : Buffer.from(input);
  };
  fs.writeSync = function (fd, value, offset, length, position) {
    if (fd !== 1 && fd !== 2) return originalWrite.apply(this, arguments);
    let bytes;
    if (typeof value === 'string') {
      const encoding = typeof offset === 'string' ? offset :
        typeof length === 'string' ? length : 'utf8';
      bytes = Buffer.from(value, encoding);
    } else {
      const start = offset === undefined ? 0 : offset;
      const size = length === undefined ? value.byteLength - start : length;
      bytes = Buffer.from(value.buffer, value.byteOffset + start, size);
    }
    (fd === 1 ? process.stdout : process.stderr).write(bytes);
    return bytes.length;
  };
  try {
    for (const unit of units) {
      note(unit.stem);
      const start = Date.now();
      const script = path.join(dir, `${unit.stem}.js`);
      const argv = process.argv;
      let memberResult;
      // Every member may report: a block row names the class of the path (guard-progress.js), whatever the
      // member's unfinished handling is. Only must-finish members drive the verdict lines.
      globalThis[REPORTER] = (seen) => guards.report(unit.stem, seen);
      try {
        if (CHAIN_MEMBERS.includes(unit.stem)) {
          memberResult = capture(() => require(script).runHook(stdin), { capMs: unit.timeoutMs });
        } else {
          process.argv = [process.execPath, script, ...unit.args];
          memberResult = capture(() => {
            delete require.cache[script];
            require('module')._load(script, null, true);
            return process.exitCode || 0;
          }, { script: true, capMs: unit.timeoutMs });
        }
      } finally {
        process.argv = argv;
        delete globalThis[REPORTER];
      }
      if (!memberResult.threw) require('./_shared/proc-row.js').member(unit.stem); // ran in this process: named in the proc row
      if (memberResult.timedOut) {
        results[unit.index] = guards.settle(unit.stem, {
          stem: unit.stem,
          code: 0,
          ms: unit.timeoutMs,
          out: Buffer.alloc(0),
          err: Buffer.from(`post-tool-chain: ${unit.stem} timed out after ${unit.timeoutMs}ms\n`),
          timedOut: true
        });
        continue;
      }
      results[unit.index] = guards.settle(unit.stem, {
        stem: unit.stem,
        ms: Date.now() - start,
        code: memberResult.code,
        out: memberResult.out,
        err: memberResult.err
      });
    }
  } finally {
    fs.readFileSync = originalRead;
    fs.writeSync = originalWrite;
  }
}

// The cap's timer starts in arm(), after the members on this thread are done: while they hold the thread no result
// of this child can be read, and a timer that fires first would drop an answer the child already gave.
// That remaining-time wait (and its 1s floor) is only for that deferred arm. immediate starts the original
// timeoutMs as soon as the child is spawned — the AUTOPILOT_HOOK_CHAIN=0 path, where every member is a child.
function runMultiplexer(unit, stdin, dir, timeoutMs, immediate = false, onReport = null) {
  let arm;
  const done = new Promise((resolve) => {
    const started = Date.now();
    const out = [];
    const err = [];
    const child = spawn(process.execPath, [path.join(dir, `${unit.stem}.js`), ...unit.args, ...(onReport ? ['--progress-fd=3'] : [])], {
      stdio: ['pipe', 'pipe', 'pipe', ...(onReport ? ['pipe'] : [])],
      detached: true
    });
    let settled = false;
    let failed = false;
    let timer;
    const finish = (code, output = out, errors = err, timedOut = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ stem: unit.stem, code, out: Buffer.concat(output), err: Buffer.concat(errors), timedOut });
    };
    const killChild = () => {
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL');
      } catch {}
      for (const stream of child.stdio) {
        try { if (stream) stream.destroy(); } catch {}
      }
      try { child.unref(); } catch {}
      finish(0, [], [Buffer.from(`post-tool-chain: ${unit.stem} timed out after ${timeoutMs}ms\n`)], true);
    };
    const startTimer = (delay) => {
      if (settled || timer) return;
      timer = setTimeout(killChild, delay);
    };
    arm = () => startTimer(Math.max(timeoutMs - (Date.now() - started), 1000));
    if (immediate) startTimer(timeoutMs);
    child.stdout.on('data', (bytes) => out.push(bytes));
    child.stderr.on('data', (bytes) => err.push(bytes));
    child.stdin.on('error', () => {});
    if (onReport) {
      let text = '';
      child.stdio[3].on('error', () => {});
      child.stdio[3].on('data', (bytes) => {
        const lines = (text + bytes).split('\n');
        text = lines.pop();
        for (const line of lines) try { onReport(JSON.parse(line)); } catch { /* not a report */ }
      });
    }
    child.on('error', (error) => {
      failed = true;
      err.push(Buffer.from(`${error.stack}\n`));
    });
    child.on('close', (code) => finish(failed || code === null ? 1 : code));
    child.stdin.end(stdin);
  });
  return { done, arm };
}

// AUTOPILOT_HOOK_CHAIN=0 (exactly): rollback switch. Every selected member runs as its own node process again
// (the pre-chain shape), outputs merged by the same rules.
async function runParallel({ stdin, members, event = 'PostToolUse', note = () => {} }) {
  const SPEC = event === 'PreToolUse' ? PRE_SPEC : PARALLEL_SPEC;
  if (!members) members = event === 'PreToolUse' ? PRE_MEMBERS : PARALLEL_MEMBERS;
  const dir = process.env.AUTOPILOT_PTC_DIR || __dirname;
  let toolName = '';
  let bashCommand;
  let parsedInput = null;
  try {
    parsedInput = JSON.parse(stdin);
    toolName = parsedInput.tool_name || '';
    if (event === 'PreToolUse' && parsedInput.tool_input) bashCommand = parsedInput.tool_input.command;
  } catch { /* unreadable payload: only the '.*' members run */ }
  // The tool itself may have written to a task (accept, cancel, comment ...): a cached `task show` for any id in its
  // input predates that write, so drop it before any member reads (C2).
  if (event === 'PostToolUse' && /^(?:mcp__fleet__.*|Bash)$/.test(toolName)) {
    try {
      const input = JSON.parse(stdin).tool_input;
      require('../scripts/lib/task-show-cache.js').forgetTasksIn(input || {});
    } catch { /* unreadable payload */ }
  }
  const capText = process.env.AUTOPILOT_PTC_TIMEOUT_MS || '';
  const cap = /^[1-9]\d*$/.test(capText) ? Number(capText) : Infinity;
  const selected = members.filter((stem) =>
    !(event === 'PostToolUse' && FOLDED_MEMBERS.includes(stem) && unfolded(process.env))
    && new RegExp(`^(?:${SPEC[stem].matcher})$`).test(toolName));
  const optInSet = optIn.loadOptInSet();
  const userConfig = selected.some((stem) => optInSet.has(stem)) ? optIn.readUserConfig() : null;
  const lookup = require('./_shared/gate-registry.js').registry(dir);
  const { recordGate, gateResult } = require('./_shared/hook-log.js');
  const units = [];

  for (const stem of selected) {
    if (stem === 'opt-in-multiplexer' &&
        !require(path.join(dir, 'opt-in-multiplexer.js')).hasEnabled(event, toolName, parsedInput)) {
      continue;
    }
    if (optInSet.has(stem) && !optIn.isEnabled(stem, { config: userConfig })) {
      continue;
    }
    const action = lookup(stem);
    if (action.startsWith('skipped_')) {
      recordGate(stem, action, 0, stdin);
      continue;
    }
    if (event === 'PreToolUse' && preBashSkip(stem, toolName, bashCommand)) {
      if (action === 'run') recordGate(stem, 'allow', 0, stdin);
      continue;
    }
    units.push({ stem, ...SPEC[stem] });
  }

  const results = new Array(units.length);
  const guards = guardTracker(units.map((unit) => unit.stem), note, stdin);
  // Nothing runs on this thread: no result is held back, so the children keep their own timeout from the start.
  const immediate = process.env.AUTOPILOT_HOOK_CHAIN === '0' || units.every((unit) => unit.stem === 'opt-in-multiplexer');
  const executorUnits = [];
  const pending = [];
  const arms = [];
  for (let index = 0; index < units.length; index++) {
    const unit = units[index];
    const timeoutMs = Math.min(unit.timeoutMs, cap);
    if (unit.stem === 'opt-in-multiplexer' || process.env.AUTOPILOT_HOOK_CHAIN === '0') {
      const start = Date.now();
      const child = runMultiplexer(unit, stdin, dir, timeoutMs, immediate,
        (seen) => guards.report(unit.stem, seen));
      arms.push(child.arm);
      pending.push(child.done.then((result) => {
        results[index] = guards.settle(unit.stem, { ...result, ms: Date.now() - start });
      }));
    } else {
      executorUnits.push({ ...unit, index, timeoutMs });
    }
  }
  // The members that must finish go first, so that no other member can use up the chain's time before them. Results keep
  // the registration order.
  executorUnits.sort((a, b) => mustFinish(b.stem) - mustFinish(a.stem));
  if (pending.length && executorUnits.length) await new Promise((done) => setImmediate(done));
  runExecutor(executorUnits, stdin, dir, results, note, guards);
  if (pending.length) note(units.filter((unit, index) => !results[index]).map((unit) => unit.stem).join(',') || 'merge');
  for (const arm of arms) arm();
  await Promise.all(pending);
  note('merge');
  for (const { stem, code, out, ms, timedOut, incomplete, extra, observedIncomplete } of results) {
    // An observe guard that did not finish (timeout, crash) is recorded, never blocking: settle()
    // left observedIncomplete on the result (the conversion there already dropped the deny, so
    // the code below no longer shows the accident). A killed chain process keeps the shell's own
    // =hold verdict — no exception is made for it here.
    if (observedIncomplete) {
      seatCap.recordObserve({ hook: stem, rule: 'incomplete', would: 'deny', sub: !!(parsedInput && typeof parsedInput.agent_id === 'string' && parsedInput.agent_id) });
    }
    if (incomplete) {
      recordGate(stem, 'guard_incomplete', ms, stdin, undefined, incomplete);
      // The guard was stopped before it could remember the command itself. Bounded: it reads the files the command names.
      // A guard that did not finish blocks the call (mustFinish), so every one of them remembers the command: the
      // unchanged resend is stopped by the same check, within the same window. The mask is the exception: it only
      // withholds the output when it produced a replacement (masking on and something to mask); remembering the
      // command otherwise would stop an unchanged rerun as a resend although nothing was withheld from it.
      const withheld = stem !== INCOMPLETE_COVERS || /"updatedToolOutput"/.test(out.toString('utf8'));
      if (mustFinish(stem) && withheld) {
        capture(() => require('./claude-home-read-guard.js').rememberBlocked(JSON.parse(stdin)), { capMs: 1000 });
      }
    } else if (lookup(stem) === 'run') recordGate(stem, gateResult(code, out), ms, stdin, undefined, { ...extra, ...(timedOut ? { why: 'timeout' } : {}) });
  }
  // onWritten: the caller has handed the output over; the shell must not add a verdict of its own after that.
  return { ...mergeResults(results, event), onWritten: () => guards.free() };
}

module.exports = {
  MEMBERS, TOMBSTONED_MEMBERS, runChain, readStdin, capture, MemberExit, exitStatus,
  writeAll, openProgress, FOLDED_MEMBERS, PARALLEL_MEMBERS, PARALLEL_SPEC, PRE_MEMBERS, PRE_SPEC, PRE_BASH_NEEDS, preBashSkip, mergeResults, runParallel
};
