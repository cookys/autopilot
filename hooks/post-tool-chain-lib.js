'use strict';
/**
 * post-tool-chain-lib — run several PostToolUse observers in ONE node process (BL-0241, guard-port Phase 1).
 *
 * Registered in hooks/hooks.json (Phase 2) with argv intent-capture audit-log log-error; reload-watch and failure-escalation stay separate registrations. Plan:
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
const { parsePureContext } = require('./_shared/hook-output.js');
const optIn = require('./_shared/opt-in.js');

// Design A members, in hooks/hooks.json registration order (the five `.*` PostToolUse observers that
// precede opt-in-multiplexer.js). The chain's registered timeout must be the largest of theirs.
const MEMBERS = ['intent-capture', 'reload-watch', 'audit-log', 'log-error', 'failure-escalation'];

// Thrown by the swapped process.exit so a member that still calls process.exit directly ends only itself.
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

// Runs fn() with stdout/stderr/exit captured and process-wide state restored; returns { code, out, err }.
// 'exit' listeners the member added run before the restore, as they would in its own process.
// options.script: an uncaught error is that member's exit 1 (standalone behaviour) instead of fail-open.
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

  try {
    try {
      const result = fn();
      if (!frozen) code = exitStatus(result);
    } catch (e) {
      if (!frozen) {
        if (e instanceof MemberExit) {
          code = e.code;
        } else if (options.script) {
          code = 1;
          err.push(Buffer.from(`${e && e.stack ? e.stack : e}\n`));
        } else {
          code = 0;
          err.push(Buffer.from(`post-tool-chain: member fail-open: ${e && e.message ? e.message : e}\n`));
        }
      }
    }
    if (!frozen) runExitListeners(code, false);
  } finally {
    process.stdout.write = realOut;
    process.stderr.write = realErr;
    process.exit = realExit;
    restoreProcess(snap);
  }
  return { code, out: Buffer.concat(out), err: Buffer.concat(err) };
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

// Formerly parallel PostToolUse registrations (reload-watch and no-op-rerun-guard now register separately via fleet-hook-run.sh for fleet-hookq), in registration order (the `--parallel` set). Only hooks that finish all
// their work synchronously belong here: the executor takes a returned load as completion, so a pending timer or I/O
// would be lost. context-budget (own exit listener), subagent-refill, native-msg-flush, work-order-adopt and
// lease-progress-emit (async/spawning code in their require closure) keep their own hooks.json registration.
const PARALLEL_MEMBERS = [
  'intent-capture', 'audit-log', 'log-error',
  'failure-escalation', 'opt-in-multiplexer', 'secret-output-redact',
  'suggest-compact', 'pm-output-cap', 'pm-terminal-call-guard'
];

const PARALLEL_SPEC = {
  'intent-capture': { matcher: '.*', timeoutMs: 60000, args: [] },
  'audit-log': { matcher: '.*', timeoutMs: 60000, args: [] },
  'log-error': { matcher: '.*', timeoutMs: 60000, args: [] },
  'failure-escalation': { matcher: '.*', timeoutMs: 60000, args: [] },
  'opt-in-multiplexer': { matcher: '.*', timeoutMs: 590000, args: ['PostToolUse'] },
  'secret-output-redact': { matcher: 'Bash', timeoutMs: 5000, args: [] },
  'suggest-compact': { matcher: 'Write|Edit', timeoutMs: 60000, args: [] },
  'pm-output-cap': { matcher: 'Bash|mcp__.*', timeoutMs: 5000, args: [] },
  // Receipt check of a waive accept (PM ruling A): warns and audits, never blocks. Same script as
  // the pre gate in --post mode, so the wired-hook tally gains nothing.
  'pm-terminal-call-guard': { matcher: 'mcp__fleet__task_accept', timeoutMs: 5000, args: ['--post'] }
};

// PreToolUse chain (`post-tool-chain.js --pre`): the synchronous guards that fire on Bash, in hooks.json order. Each keeps
// its own matcher and the timeout its former registration had (60 s where it had none). fleet-hook-run.sh guards
// (own binary + node fallback) and the Task/Agent, Write|Edit and Read|Grep guards keep their own registrations.
const bashPre = (matcher, timeoutMs = 60000) => ({ matcher, timeoutMs, args: [] });
const PRE_SPEC = {
  'opt-in-multiplexer': { matcher: '.*', timeoutMs: 5000, args: ['PreToolUse'] },
  'lease-progress-emit': bashPre('.*', 10000),
  'foreman-guard': bashPre('Bash|Monitor', 5000),
  'pm-intake-c': bashPre('Bash|mcp__fleet__dispatch|mcp__fleet__send|mcp__fleet__reply|mcp__fleet__task_comment', 15000),
  'bash-workdir-prefix': bashPre('Bash', 5000),
  'pm-terminal-call-guard': bashPre('Bash|mcp__fleet__task_cancel|mcp__fleet__task_accept|mcp__fleet__task_reject', 5000),
  'class-close-guard': bashPre('Bash|mcp__fleet__task_result', 5000),
  'patrol-retire-guard': bashPre('Bash|CronDelete', 5000),
  'decision-gate-guard': bashPre('Bash|mcp__fleet__send', 5000),
  'decision-recall-guard': bashPre('Bash|mcp__fleet__send|mcp__fleet__reply', 8000),
  'cn-cli-outbound-guard': bashPre('Bash', 5000),
  'depth0-delegate-gate': bashPre('WebFetch|WebSearch|Read|Grep|Glob|Bash|Agent|Task|Skill'),
  'claude-home-read-guard': bashPre('Read|Grep|Glob|Bash|Edit|Write|MultiEdit|NotebookEdit', 5000),
  'lease-reclaim-guard': bashPre('.*', 5000)
};
// literal list: scripts/check-hook-inventory.js reads it as text; post-tool-chain-pre.test.js pins it to PRE_SPEC's keys
const PRE_MEMBERS = [
  'opt-in-multiplexer', 'lease-progress-emit', 'foreman-guard', 'pm-intake-c',
  'bash-workdir-prefix', 'pm-terminal-call-guard', 'class-close-guard', 'patrol-retire-guard',
  'decision-gate-guard', 'decision-recall-guard', 'cn-cli-outbound-guard', 'depth0-delegate-gate',
  'claude-home-read-guard', 'lease-reclaim-guard'
];
// hookcpu5: Bash-command prefilter. A PRE member that is registered for Bash but only acts on a command carrying certain
// words is not loaded or run at all when the command lacks them (module load + lex was the CPU, ~36 rows per window for
// decision-gate-guard / class-close-guard). Each predicate is a NECESSARY condition: it is the member's own first gate (or a
// superset of it), tested on the command with quotes/backslashes removed so `f"leet" se'nd'` still counts. Every doubt runs
// the member. A skipped member writes no pass row. AUTOPILOT_PRE_PREFILTER=0 is the rollback switch.
const PRE_BASH_NEEDS = {
  'decision-gate-guard': (c) => c.includes('fleet') && c.includes('send'),
  'decision-recall-guard': (c) => c.includes('fleet') && (c.includes('send') || c.includes('reply')),
  'class-close-guard': (c) => c.includes('fleet') && c.includes('task') && (c.includes('result') || c.includes('close')),
  'patrol-retire-guard': (c) => c.includes('systemctl'),
  'pm-intake-c': (c) => c.includes('fleet') || c.includes('open-decision')
};
function preBashSkip(stem, toolName, command) {
  if (toolName !== 'Bash' || typeof command !== 'string' || process.env.AUTOPILOT_PRE_PREFILTER === '0') return false;
  const needs = PRE_BASH_NEEDS[stem];
  return !!needs && !needs(command.replace(/['"\\]/g, ''));
}
const DECISION_RANK = { deny: 3, ask: 2, allow: 1 };

const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');
const { spawn } = require('child_process');
const CHAIN_MEMBERS = ['intent-capture', 'audit-log', 'log-error'];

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

  for (const blocker of blockers) {
    merged.decision = 'block';
    const reason = blocker.err.toString('utf8').trim();
    if (reason) join(merged, 'reason', reason);
  }

  return { code: 0, out: Buffer.from(`${JSON.stringify(merged)}\n`), err };
}

function workerBootstrap(data) {
  const originalRead = fs.readFileSync;
  const originalWrite = fs.writeSync;
  const input = Buffer.from(data.stdin);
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

  for (let i = 0; i < data.units.length; i++) {
    const unit = data.units[i];
    const start = Date.now();
    parentPort.postMessage({ start: i });
    const script = path.join(data.dir, `${unit.stem}.js`);
    let result;
    if (CHAIN_MEMBERS.includes(unit.stem)) {
      result = capture(() => require(script).runHook(data.stdin));
    } else {
      const argv = process.argv;
      try {
        process.argv = [process.execPath, script, ...unit.args];
        result = capture(() => {
          delete require.cache[script];
          require('module')._load(script, null, true);
          return process.exitCode || 0;
        }, { script: true });
      } finally {
        process.argv = argv;
      }
    }
    parentPort.postMessage({ done: i, ms: Date.now() - start, ...result });
  }
}

if (!isMainThread && workerData && workerData.ptc) {
  workerBootstrap(workerData.ptc);
}

function runExecutor(units, stdin, dir, results) {
  return new Promise((resolve) => {
    const launch = (first) => {
      if (first >= units.length) {
        resolve();
        return;
      }

      const remaining = units.slice(first);
      let worker;
      let current = 0;
      let timer;
      let retired = false;

      const fail = (error) => {
        if (retired) return;
        retired = true;
        clearTimeout(timer);
        const unit = remaining[current];
        if (unit) {
          const message = error && error.stack ? error.stack : String(error);
          results[unit.index] = {
            stem: unit.stem,
            code: 1,
            out: Buffer.alloc(0),
            err: Buffer.from(`${message}\n`)
          };
        }
        if (worker) worker.unref();
        launch(first + current + 1);
      };

      try {
        worker = new Worker(__filename, {
          workerData: { ptc: { stdin, dir, units: remaining } },
          stdout: true,
          stderr: true
        });
      } catch (error) {
        fail(error);
        return;
      }

      worker.stdout.resume();
      worker.stderr.resume();
      worker.on('message', (message) => {
        if (retired) return;
        if (message.start !== undefined) {
          if (message.start !== current || timer) return;
          const unit = remaining[current];
          timer = setTimeout(() => {
            if (retired) return;
            retired = true;
            results[unit.index] = {
              stem: unit.stem,
              code: 0, ms: unit.timeoutMs,
              out: Buffer.alloc(0),
              err: Buffer.from(`post-tool-chain: ${unit.stem} timed out after ${unit.timeoutMs}ms\n`)
            };
            worker.terminate();
            worker.unref();
            launch(first + current + 1);
          }, unit.timeoutMs);
        } else if (message.done !== undefined) {
          if (message.done !== current || !timer) return;
          clearTimeout(timer);
          timer = undefined;
          const unit = remaining[current];
          results[unit.index] = {
            stem: unit.stem,
            ms: message.ms,
            code: message.code,
            out: Buffer.from(message.out),
            err: Buffer.from(message.err)
          };
          current++;
          if (current === remaining.length) {
            retired = true;
            worker.unref();
            resolve();
          }
        }
      });
      worker.on('error', fail);
      worker.on('exit', (code) => {
        if (!retired) fail(new Error(`Executor worker exited before completing its units (code ${code})`));
      });
    };

    launch(0);
  });
}

function runMultiplexer(unit, stdin, dir, timeoutMs) {
  return new Promise((resolve) => {
    const out = [];
    const err = [];
    const child = spawn(process.execPath, [path.join(dir, `${unit.stem}.js`), ...unit.args], {
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true
    });
    let settled = false;
    let failed = false;
    const finish = (code, output = out, errors = err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ stem: unit.stem, code, out: Buffer.concat(output), err: Buffer.concat(errors) });
    };
    const timer = setTimeout(() => {
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL');
      } catch {}
      for (const stream of [child.stdout, child.stderr, child.stdin]) {
        try { if (stream) stream.destroy(); } catch {}
      }
      try { child.unref(); } catch {}
      finish(0, [], [Buffer.from(`post-tool-chain: ${unit.stem} timed out after ${timeoutMs}ms\n`)]);
    }, timeoutMs);
    child.stdout.on('data', (bytes) => out.push(bytes));
    child.stderr.on('data', (bytes) => err.push(bytes));
    child.stdin.on('error', () => {});
    child.on('error', (error) => {
      failed = true;
      err.push(Buffer.from(`${error.stack}\n`));
    });
    child.on('close', (code) => finish(failed || code === null ? 1 : code));
    child.stdin.end(stdin);
  });
}

// AUTOPILOT_HOOK_CHAIN=0 (exactly): rollback switch. Every selected member runs as its own node process again
// (the pre-chain shape), outputs merged by the same rules.
async function runParallel({ stdin, members, event = 'PostToolUse' }) {
  const SPEC = event === 'PreToolUse' ? PRE_SPEC : PARALLEL_SPEC;
  if (!members) members = event === 'PreToolUse' ? PRE_MEMBERS : PARALLEL_MEMBERS;
  const dir = process.env.AUTOPILOT_PTC_DIR || __dirname;
  let toolName = '';
  let bashCommand;
  try {
    const payload = JSON.parse(stdin);
    toolName = payload.tool_name || '';
    if (event === 'PreToolUse' && payload.tool_input) bashCommand = payload.tool_input.command;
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
    new RegExp(`^(?:${SPEC[stem].matcher})$`).test(toolName));
  const optInSet = optIn.loadOptInSet();
  const userConfig = selected.some((stem) => optInSet.has(stem)) ? optIn.readUserConfig() : null;
  const lookup = require('./_shared/gate-registry.js').registry(dir);
  const { recordGate, gateResult } = require('./_shared/hook-log.js');
  const units = [];

  for (const stem of selected) {
    if (stem === 'opt-in-multiplexer' &&
        !require(path.join(dir, 'opt-in-multiplexer.js')).hasEnabled(event, toolName)) {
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
  const executorUnits = [];
  const pending = [];
  for (let index = 0; index < units.length; index++) {
    const unit = units[index];
    const timeoutMs = Math.min(unit.timeoutMs, cap);
    if (unit.stem === 'opt-in-multiplexer' || process.env.AUTOPILOT_HOOK_CHAIN === '0') {
      const start = Date.now();
      pending.push(runMultiplexer(unit, stdin, dir, timeoutMs).then((result) => {
        results[index] = { ...result, ms: Date.now() - start };
      }));
    } else {
      executorUnits.push({ ...unit, index, timeoutMs });
    }
  }
  pending.push(runExecutor(executorUnits, stdin, dir, results));
  await Promise.all(pending);
  for (const { stem, code, out, ms } of results) {
    if (lookup(stem) === 'run') recordGate(stem, gateResult(code, out), ms, stdin);
  }
  return mergeResults(results, event);
}

module.exports = {
  MEMBERS, runChain, readStdin, capture, MemberExit, exitStatus,
  writeAll, PARALLEL_MEMBERS, PARALLEL_SPEC, PRE_MEMBERS, PRE_SPEC, PRE_BASH_NEEDS, preBashSkip, mergeResults, runParallel
};
