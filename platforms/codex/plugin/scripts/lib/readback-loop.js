'use strict';

// scripts/lib/readback-loop.js — the execution half of the read-only readback rail
// (plan project/plans/2026-12-13-readonly-readback-rail.md §3–§5). It is the rail's own machinery:
// state under a scratch dir, the one model call, the prompt, and the result JSON.
//
// It deliberately does NOT restate any rule. Every judgement comes from scripts/lib/readback-gate.js:
//   checkArgv      — the per-slot allowlist over a model-requested argv (the only defence: the rail
//                    runs model-supplied argv outside any sandbox, so "the model has no tools" buys
//                    nothing here).
//   FLEET_READ_SHAPES — the two fixed fleet reads.
//   checkFamily    — same/unknown-family refusal (consumed by the bash rail).
//   validateVerdict — readback-verdict/1 schema (consumed by the bash rail).
//
// M3a (01M9QNQ3X119GC7M5ZQN438VKS) adds the per-item handin derivation on top of that: the prompt
// asks for criteria[].items[] ({n,text,reading,verdict:met|unmet|unreadable,evidence} per
// done-when item), and the result JSON carries items[], all_met (a complete card — no dropped,
// duplicate or absent row — where every row is "met" over a cited reading) and, on all_met only,
// handin_text. Exported for the tests: parseItems, allMet, buildHandinText, deriveHandin.
// NEGATIVE CONTROL for the test, never a mode: the allowlist is the rail's only protection, so
// removing it must turn the "out-of-allowlist argv is not executed" case red.
//
// Commands:
//   init       --state-file <f>
//   record-run --state-file <f> --argv-file <f> | --argv-json <j> --rc <n> --tail-file <f>
//   find-run   --state-file <f> --argv-file <f> | --argv-json <j> --rc <n>
//              [--live-reading <s> | --live-reading-file <f>]
//              record-only (no live reading): prints {"holds":true|false} — the run already holds
//              an execution of this argv (the rail skips the probe on a repeat).
//              live (with a live reading): prints {"found":true|false,"tail":"…"} — reuse only at
//              a verified identical revision
//   record-reject --state-file <f> --argv-file <f> --why <s>
//   prompt     --state-file <f> --task <id> --turn <n> --max-turns <n> --converge <0|1>
//              --fixed-reads-file <f> --out <f>
//   call-model --state-file <f> --base-url <u> --model <m> --lane <l> --task <id> --turn <n>
//              [--token-env <name>] [--token-file <f>] [--seat-line <x-fleet-seat line>]
//              --prompt-file <f> --out <f>
//              --seat-line is the lib's own `x-fleet-seat: <seat>` line (lib/fleet-task-header.js
//              --seat) or empty; it rides the request on the header line after x-lane, and an
//              empty/unparseable value sends no line (the request is byte-identical to before).
//   decide     --state-file <f> --task <id> --repo-root <d> --reply-file <f> --argv-file <f> --verdict-file <f>
//              prints "<kind>\t<why>"
//   take-verdict --state-file <f> --out <f>
//   result     --state-file <f> --task <id> --engine <m> --status <s> --turns <n> [--error <s>]
//
// Fleet-Task: 01M9P828VZBR934MBYR05SVS6K — Node >= 20.10, built-ins only.

const fs = require('fs');
const http = require('http');
const https = require('https');
const path = require('path');
const { parseSeatLine } = require('./fleet-task-header.js');
const { paramsFor, builtinParams } = require('./model-params.js');

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_TAIL_BYTES = 16 * 1024; // the fed-back reading is bounded; 40 lines is the plan's shape
const TAIL_LINES = 40;
// The output budget covers thinking PLUS the verdict JSON (same sizing as dispatch-anthropic-review.js's
// DEFAULT_MAX_TOKENS, 16384; was 4096 until 01M9QYW4XSG9YYVZ8RDM9Q79Y0: a thinking model (qwen 27b)
// spent a 4096 cap entirely on thinking and answered stop_reason=max_tokens with no text block).
// Override with AUTOPILOT_READBACK_MAX_TOKENS; a non-positive-safe-integer value falls back to the
// default (the agy-stream-json.js positiveSafeInt posture: a garbage override never disables the cap).
const DEFAULT_MAX_TOKENS = 16384;

function arg(argv, name) {
  const i = argv.indexOf(`--${name}`);
  if (i === -1) return '';
  const v = argv[i + 1];
  return v === undefined || v.startsWith('--') ? '' : v;
}
function argFile(argv, name) {
  const i = argv.indexOf(`--${name}`);
  if (i === -1) return '';
  const v = argv[i + 1];
  return v === undefined || v.startsWith('--') ? '' : v;
}

// ---- state --------------------------------------------------------------------------------------------

function readState(file) {
  try {
    const s = JSON.parse(fs.readFileSync(file, 'utf8'));
    return {
      commands_run: Array.isArray(s.commands_run) ? s.commands_run : [],
      rejected_requests: Array.isArray(s.rejected_requests) ? s.rejected_requests : [],
      verdict: s.verdict && typeof s.verdict === 'object' ? s.verdict : null,
    };
  } catch {
    return { commands_run: [], rejected_requests: [], verdict: null };
  }
}
function writeState(file, state) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(state));
  fs.renameSync(tmp, file);
}

// ---- argv helpers ------------------------------------------------------------------------------------

function argvFromFile(file) {
  if (!file) return [];
  try {
    const a = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(a) ? a : [];
  } catch {
    return [];
  }
}

// An argv the rail may hand to a child: a non-empty array of strings with no newline (a newline
// would let one slot look like two when it is echoed) and no NUL. The allowlist has already said
// yes; this only guards the exec boundary.
function execArgv(a) {
  if (!Array.isArray(a) || a.length === 0) return null;
  if (!a.every((x) => typeof x === 'string' && x !== '' && !x.includes('\0') && !/[\n\r]/.test(x))) return null;
  return a;
}

// Last N lines of the captured output, byte-bounded: the reading fed back to the model.
function tailOf(text) {
  const s = String(text == null ? '' : text);
  const cut = s.length > MAX_TAIL_BYTES ? s.slice(s.length - MAX_TAIL_BYTES) : s;
  const lines = cut.split('\n');
  const keep = lines.length > TAIL_LINES ? lines.slice(lines.length - TAIL_LINES) : lines;
  return keep.join('\n');
}

// ---- the one model call ------------------------------------------------------------------------------

// resolveEndpointUrl mirrors dispatch-anthropic-review.js: accept a full /v1/messages URL, a /v1
// base, or a bare base.
function resolveEndpointUrl(baseUrl) {
  const clean = String(baseUrl || '').replace(/\/+$/, '');
  if (clean.endsWith('/v1/messages')) return clean;
  if (clean.endsWith('/v1')) return `${clean}/messages`;
  return `${clean}/v1/messages`;
}

function extractText(body) {
  if (typeof body === 'string') return body;
  if (!body || typeof body !== 'object') return '';
  if (Array.isArray(body.content)) {
    return body.content
      .map((b) => (b && b.type === 'text' && typeof b.text === 'string' ? b.text : ''))
      .filter(Boolean)
      .join('\n');
  }
  if (typeof body.text === 'string') return body.text;
  return '';
}

// The max_tokens the request carries: AUTOPILOT_READBACK_MAX_TOKENS when it is a safe positive
// integer, else the model table's max_tokens, else the builtin qwen-local cap, else the
// default. Resolved per call so a test (or an operator) can pin the value without editing
// this file.
function resolveMaxTokens(env = process.env, model = '') {
  const raw = String(env.AUTOPILOT_READBACK_MAX_TOKENS == null ? '' : env.AUTOPILOT_READBACK_MAX_TOKENS).trim();
  if (/^[1-9][0-9]*$/.test(raw)) {
    const n = Number(raw);
    if (Number.isSafeInteger(n) && n > 0) return n;
  }
  try {
    const { readable, params } = paramsFor(model, { env });
    if (readable && params.max_tokens) return params.max_tokens;
  } catch {}
  const builtin = builtinParams(model);
  if (builtin && builtin.max_tokens) return builtin.max_tokens;
  return DEFAULT_MAX_TOKENS;
}

// Table (readable) or builtin effort for a model, else null: only a set value is sent.
function modelEffort(env = process.env, model = '') {
  try {
    const { readable, params } = paramsFor(model, { env });
    if (readable) return params.effort || null;
  } catch {}
  const builtin = builtinParams(model);
  return builtin && builtin.effort ? builtin.effort : null;
}

function resolveTimeoutMs(env = process.env, model = '') {
  try {
    const { readable, params } = paramsFor(model, { env });
    if (readable) return params.timeout_ms || 120000;
  } catch {}
  const builtin = builtinParams(model);
  return builtin && builtin.timeout_ms ? builtin.timeout_ms : 120000;
}

function postMessages({ baseUrl, token, tokenEnv, tokenFile, model, lane, seatLine, prompt, timeoutMs }) {
  const url = new URL(resolveEndpointUrl(baseUrl));
  // The local path is the one that carries x-lane through the fleet gateway (references/
  // hetero-dispatch.md): a hand-written local call without it is answered 401.
  const headers = {
    'content-type': 'application/json',
    'anthropic-version': '2023-06-01',
    // One request per call, connection closed after: a keep-alive socket left open by the rail would
    // hold the stub server (and any test harness) open past the run.
    connection: 'close',
  };
  if (lane) {
    headers['x-lane'] = String(lane).toLowerCase();
    // x-fleet-seat: the gateway also records which seat is in use. The rail resolved the seat
    // with the shared lib (lib/fleet-task-header.js --seat) and passes its line; the value is
    // re-validated here (parseSeatLine) so an unvalidated argument never becomes a header.
    // Unknown seat (empty/unparseable) -> no line: the request is byte-identical to before.
    // Only the local path carries x-lane, so only it carries the seat line.
    const seat = parseSeatLine(seatLine);
    if (seat) headers['x-fleet-seat'] = seat;
  }
  // The bearer is the raw token the caller already resolved (the local-gateway lane/endpoint
  // sources — dispatch-hetero keeps the bytes in-process the same way, in ANTHROPIC_AUTH_TOKEN),
  // else read from the env NAME resolve-endpoint.sh emitted (or, when the bearer came from
  // a _TOKEN_FILE credential, from the mode-600 file the rail staged): never from an
  // argument to the CLI, and never printed: a valueless local seat (registry no_token)
  // simply sends no authorization.
  let tok = typeof token === 'string' && token !== '' ? token : tokenEnv ? process.env[tokenEnv] || '' : '';
  if (!tok && tokenFile) {
    try {
      tok = fs.readFileSync(tokenFile, 'utf8').replace(/[\r\n]+$/, '');
    } catch {
      tok = '';
    }
  }
  if (tok) headers.authorization = `Bearer ${tok}`;
  const effort = modelEffort(process.env, model);
  const payload = JSON.stringify({
    model,
    max_tokens: resolveMaxTokens(process.env, model),
    ...(effort ? { output_config: { effort } } : {}),
    // No tools: the rail is the model's only pair of hands, so the reply must be text.
    messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
  });
  const transport = url.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = transport.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method: 'POST',
        headers: { ...headers, 'content-length': Buffer.byteLength(payload) },
      },
      (res) => {
        const chunks = [];
        let bytes = 0;
        let closed = false;
        const fail = (err) => {
          if (closed) return;
          closed = true;
          reject(err);
          req.destroy(err);
        };
        res.on('data', (c) => {
          bytes += c.length;
          if (bytes > MAX_RESPONSE_BYTES) return fail(new Error('response too large'));
          chunks.push(c);
        });
        res.on('error', fail);
        res.on('end', () => {
          if (closed) return;
          closed = true;
          const raw = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode < 200 || res.statusCode >= 300) {
            let detail = raw.split(/\r?\n/, 1)[0];
            if (tok) detail = detail.split(tok).join('[REDACTED]');
            detail = detail.replace(/\bBearer\s+[^\s"',}]+/gi, 'Bearer [REDACTED]')
              .replace(/\b(?:sk|api[_-]?key)[-_][A-Za-z0-9_-]+/gi, '[REDACTED]')
              .replace(/((?:api[_-]?key|token|authorization|password|secret)["']?\s*[:=]\s*["']?)[^\s"',}]+/gi, '$1[REDACTED]');
            detail = detail.slice(0, 1024);
            return reject(new Error(`HTTP ${res.statusCode}${detail ? `: ${detail}` : ''}`));
          }
          let parsed;
          try {
            parsed = JSON.parse(raw);
          } catch (err) {
            return reject(new Error(`unparseable JSON response: ${err.message}`));
          }
          resolve(parsed);
        });
      },
    );
    const timer = setTimeout(() => req.destroy(new Error('timeout')), timeoutMs);
    req.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    req.on('close', () => clearTimeout(timer));
    req.write(payload);
    req.end();
  });
}

// ---- the prompt -------------------------------------------------------------------------------------

// The judging rules live HERE (in the prompt the model reads), not only in the schema: a card that
// already names a wait whose target has not fired is keep_waiting with the target's current state,
// never send_back; and a non-matching criterion names the seat plus one runnable line.
function buildPrompt({ state, task, turn, maxTurns, converge, fixedReads, liveFacts }) {
  const lines = [
    'You are a READ-ONLY readback checker for ONE fleet task. You have no tools and no file access.',
    'The rail is your only pair of hands: it runs the read-only commands you ask for and feeds the',
    'results back. Reply with EXACTLY ONE JSON object and nothing else — no prose, no code fence.',
    '',
    `Turn ${turn} of ${maxTurns}. Task: ${task}.`,
  ];
  if (converge) {
    lines.push(
      'CONVERGENCE TURN — this is the LAST turn. Requests are NOT executed on this turn, so asking',
      'for more commands now yields no_verdict. Reply now with a readback-verdict/1 object: if the',
      'readings you have are not enough, say what is missing inside criteria[] instead.',
    );
  } else {
    lines.push(
      'Either ask for more read-only commands:',
      '  {"schema":"readback-decision/1","requests":[{"argv":["git","rev-parse","develop"]}]}',
      'or give the final verdict:',
      '  {"schema":"readback-verdict/1","task":"<the 26-char task id>","status":"verdict",',
      '   "turns":<this turn number>,',
      '   "commands_run":[{"argv":["…"],"rc":0,"tail":"<the reading you saw>"}],',
      '   "rejected_requests":[{"argv":["…"],"why":"<the refusal reason you were given>"}],',
      '   "criteria":[{"n":1,"text":"<done-when item text, VERBATIM>",',
      '               "reading":"<a reading you cite, VERBATIM, or the single word unparsed>",',
      '               "matches":true,"missing_step":null,',
      '               "items":[{"n":<done-when item number>,"text":"<the item text, VERBATIM>",',
      '                          "reading":"<a reading you cite for this item, VERBATIM, or the word',
      '                          unreadable when no reading covers it>","verdict":"met|unmet|unreadable",',
      '                          "evidence":"<the evidence ref for this item, or empty>"}],',
      '               "recommend":{"action":"deliverable|send_back|keep_waiting","waiting_on":null}}],',
      '   "summary":{"deliverable":0,"send_back":0,"keep_waiting":0,"named_waits":["task:01M9…@merged"]}}',
    );
  }
  lines.push(
    '',
    'PER-ITEM CHECK LIST — every done-when item from the fixed reading gets EXACTLY ONE entry in',
    'criteria[].items, in card order, n = the item number on the card:',
    '- text is the item VERBATIM; reading is a reading you cite for that item, or the single word',
    '  "unreadable" when nothing you were given covers it (do not guess a reading);',
    '- verdict is "met" | "unmet" | "unreadable" — the per-item call, independent of the top-level',
    '  matches flag; evidence is the evidence ref for that item, or "".',
    '- an item you cannot read is "unreadable", never "met".',
    '',
    'HOW TO JUDGE EACH DONE-WHEN CRITERION — apply all four to EVERY criterion:',
    '1. reading is a VERBATIM quote of a reading you were given, or the single word "unparsed".',
    '   Paraphrasing or improving a reading is a schema violation.',
    '2. If the card already names a wait (waiting_on / wait_kind) and that target is not finished and',
    '   its event has not arrived, set recommend.action = "keep_waiting" and put the target\'s CURRENT',
    '   STATE in waiting_on. Do NOT judge it send_back: a named wait that has not fired yet is not a',
    '   defect of the work.',
    '   If a waited-for release is LIVE, never keep waiting on that release: judge deliverable or',
    '   send_back from done_when, or name the next event.',
    '3. When a criterion does not match, missing_step names the seat that must act plus ONE runnable',
    '   line, e.g. "PM: fleet task accept 01M9… --check".',
    '4. waiting_on is typed: task:<26 id>[@merged] | card:d-xxxxxxxx | person:<addr> msg:<id> |',
    '   resource:… | external:… . keep_waiting with an empty or untyped waiting_on is refused.',
    '',
    'COMMANDS YOU MAY ASK FOR (any other argv is refused and NOT executed; a refusal is not a failure,',
    'just feed the reason back):',
    `  fleet task show ${task} --json`,
    `  fleet task done-when ${task} show`,
    '  git merge-base --is-ancestor <ref> <ref>',
    '  git log --oneline -n <1..50> <ref>|<ref>..<ref>',
    '  git rev-parse <ref>',
    '  sha256sum <repo-relative path>',
    '  readfile <repo-relative path>',
    '',
    '--- LIVE FACTS (rail-computed) ---',
    `HEAD: ${(liveFacts || {}).head || 'UNKNOWN'}`,
    ...((liveFacts || {}).releases || []).map((r) => `${r.ref} ${r.status}${r.status === 'LIVE' ? ' (是 HEAD 祖先)' : r.status === 'UNKNOWN' ? ' (sha 不存在或無法判定)' : ''}`),
    '--- fixed readings (rail-run, verbatim) ---',
    fixedReads,
  );
  const runs = state.commands_run || [];
  if (runs.length) {
    lines.push('--- rail-run results so far (verbatim) ---');
    for (const r of runs) {
      lines.push(`$ ${JSON.stringify(r.argv)} -> rc ${r.rc}`, r.tail || '');
    }
  }
  const rejects = state.rejected_requests || [];
  if (rejects.length) {
    lines.push('--- refused requests so far (NOT executed; reason) ---');
    for (const r of rejects) lines.push(`${JSON.stringify(r.argv)} -> ${r.why}`);
  }
  return `${lines.join('\n')}\n`;
}

// ---- the decision judge ------------------------------------------------------------------------------

// decide(): what the reply asks for. Returns the kind as the single line "<kind>\t<why>" the bash
// rail reads. A request is judged by checkArgv (or, under the mutant, approved wholesale).
function decide({ state, task, repoRoot, replyText, argvFile, verdictFile }) {
  const text = String(replyText == null ? '' : replyText).trim();
  // A model may wrap its object in a fence or lead with a sentence; take the first {...} block that
  // parses. Anything else is unparseable — fail-closed, never "matches".
  let obj = null;
  const start = text.indexOf('{');
  if (start !== -1) {
    for (let end = text.length; end > start; end = text.lastIndexOf('}', end - 1)) {
      try {
        obj = JSON.parse(text.slice(start, end + 1));
        break;
      } catch {
        // widen the search backwards
      }
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { kind: 'unparseable', why: 'no_json_object' };

  if (obj.schema === 'readback-decision/1' || Array.isArray(obj.requests)) {
    const requests = Array.isArray(obj.requests) ? obj.requests : [];
    const first = requests.find((r) => r && Array.isArray(r.argv));
    if (!first) return { kind: 'unparseable', why: 'decision_without_argv' };
    const argv = first.argv;
    const gate = require('./readback-gate');
    const r = gate.checkArgv(argv, { taskId: task, repoRoot });
    if (!r.ok) {
      // Write the REFUSED argv too: rejected_requests[] has to show the caller what was asked for
      // and not run, and the rail reads this file. It never reaches exec — the rail's `rejected`
      // branch records and continues without running anything.
      if (Array.isArray(argv)) fs.writeFileSync(argvFile, JSON.stringify(argv));
      return { kind: 'rejected', why: r.why || 'not_in_allowlist' };
    }
    fs.writeFileSync(argvFile, JSON.stringify(r.argv));
    return { kind: 'request', why: '' };
  }

  if (obj.schema === 'readback-verdict/1') {
    // The rail does not trust the model's own tally of what ran: commands_run[] in the emitted
    // result is the rail's record, so the model's copy is dropped here rather than double-counted.
    fs.writeFileSync(verdictFile, JSON.stringify(obj));
    state.verdict = obj;
    return { kind: 'verdict', why: '' };
  }
  return { kind: 'unparseable', why: `unknown_schema:${String(obj.schema || 'none')}` };
}

// ---- per-item handin derivation (M3a: 01M9QNQ3X119GC7M5ZQN438VKS) ------------------------------------
//
// The prompt asks the model for criteria[].items[], one row per done-when item. The result JSON
// derives from those rows: `items` (the rows as given) and `all_met` — true ONLY when EVERY card
// row is present exactly once, contiguous from 1, says "met" over a reading the model actually
// cites (never "", never "unreadable"), AND parseItems dropped no raw row. Fail-closed, never
// "met": an absent item, a gap in the numbering, a duplicate n, a malformed row, an unreadable
// verdict, a missing array and an empty array are all false. On all_met only, `handin_text`
// renders the per-item readings plus one `Used:` template line with seat and timestamp left as
// placeholders.

const VERDICTS = new Set(['met', 'unmet', 'unreadable']);

function parseItems(criteria) {
  const rows = [];
  const seen = new Set();
  for (const c of Array.isArray(criteria) ? criteria : []) {
    for (const it of Array.isArray(c && c.items) ? c.items : []) {
      if (!it || typeof it !== 'object') continue;
      const n = Number(it.n);
      // The rail's own record, not the model's: only the five contract fields survive, malformed
      // rows (no positive integer n, bad verdict) are dropped, and duplicate n keeps the first.
      // Fail-closed lives in deriveHandin, which counts the raw rows (countRawItems) and refuses
      // all_met whenever any row did not survive this filter.
      if (!Number.isInteger(n) || n < 1 || !VERDICTS.has(it.verdict)) continue;
      if (seen.has(n)) continue;
      seen.add(n);
      rows.push({
        n,
        text: typeof it.text === 'string' ? it.text : '',
        reading: typeof it.reading === 'string' ? it.reading : '',
        verdict: it.verdict,
        evidence: typeof it.evidence === 'string' ? it.evidence : '',
      });
    }
  }
  rows.sort((a, b) => a.n - b.n);
  return rows;
}

// How many raw item rows the criteria carried in total — the denominator parseItems' output is
// checked against. Every entry under every criteria[].items counts, including rows parseItems
// cannot carry: a criterion without an items array contributes nothing (there are no rows to drop).
// M3A2: the silent skip of a non-array items is harmless because deriveHandin refuses the whole
// card before this count can certify — a defined non-array items fails incompleteCriteria.
function countRawItems(criteria) {
  let n = 0;
  for (const c of Array.isArray(criteria) ? criteria : []) {
    if (Array.isArray(c && c.items)) n += c.items.length;
  }
  return n;
}

// all_met is true only over a COMPLETE card: n contiguous from 1 (no absent item, no renumbering),
// every row "met", and every "met" backed by a reading the model actually cites — an empty reading
// or the word "unreadable" is not a met (prompt contract: "an item you cannot read is
// \"unreadable\", never \"met\"").
//
// M3A2 fail-closed guard (01M9QNQ3X119GC7M5ZQN438VKS): the card is whole only when EVERY
// criterion contributed its rows — criteria is an array, every entry is an object, no entry
// carries a DEFINED non-array items (null, a single item object instead of a list), and the
// parsed row count reaches the criteria count (a trailing criterion that omits items leaves
// the card short). A surviving subset never certifies all_met or emits handin_text: on an
// incomplete card deriveHandin keeps the base shape — all_met false, handin_text null, items[]
// left as the rows that did parse so a caller can read the gap.
function incompleteCriteria(criteria, items) {
  if (!Array.isArray(criteria)) return true;
  // Every criterion carries its own non-empty items list: a total count can hide one
  // criterion with two rows next to another with none.
  if (criteria.some((c) => !c || typeof c !== 'object' || !Array.isArray(c.items) || c.items.length === 0)) {
    return true;
  }
  return items.length < criteria.length;
}
function allMet(items) {
  return (
    Array.isArray(items) &&
    items.length > 0 &&
    items.every(
      (x, i) =>
        x &&
        x.n === i + 1 &&
        x.verdict === 'met' &&
        typeof x.reading === 'string' &&
        x.reading.trim() !== '' &&
        x.reading.trim() !== 'unreadable',
    )
  );
}

// The handin template. Seat and time stay placeholders: the rail has neither, and inventing either
// would put an unverifiable claim into the hand-in.
function buildHandinText(items) {
  const lines = items.map((x) => `${x.n}. [${x.verdict}] ${x.text} — reading: ${x.reading || 'unreadable'}`);
  lines.push('Used: user <seat> <evidence> <UTC>');
  return lines.join('\n');
}

// The result-JSON derivation used by the `result` command (and exported for the tests): fold the
// verdict's criteria[].items into the M3a fields. Returns the base shape on EVERY path so a caller
// never reads an absent field: items [], all_met false, handin_text null unless all_met.
// Fail-closed over an incomplete card: any raw row parseItems did not carry (non-object entry, no
// positive integer n, unknown verdict, duplicate n) keeps all_met false — a surviving subset is
// never certified as the whole card; a missing item shows up as a non-contiguous n run that
// allMet refuses. M3A2 adds the criterion-level guard: a non-array criteria, a non-object criteria
// entry, or a defined non-array items (null, a single object) on ANY criterion also keeps all_met
// false — the card never arrived whole, so no subset of it certifies.
function deriveHandin(state, status) {
  const base = { items: [], all_met: false, handin_text: null };
  if (status !== 'verdict' || !state || !state.verdict) return base;
  const criteria = state.verdict.criteria;
  const items = parseItems(criteria);
  const out = { ...base, items };
  if (!incompleteCriteria(criteria, items) && countRawItems(criteria) === items.length && allMet(items)) {
    out.all_met = true;
    out.handin_text = buildHandinText(items);
  }
  return out;
}

module.exports = {
  parseItems,
  allMet,
  buildHandinText,
  deriveHandin,
  resolveMaxTokens,
  modelEffort,
  resolveTimeoutMs,
  taskRevisionOf,
  findRun,
  resolveEndpointUrl,
  postMessages,
  extractText,
};

// An identical read asked for twice inside ONE run is served from the run's own record. The key is
// argv slots + rc + VERIFIED REVISION IDENTITY: identical argv and rc alone do not establish that
// the reading is the same — a task can change revision between turns while the argv stays fixed,
// and serving that stale record is a missed delivery. So the caller hands over the CURRENT reading
// (--live-reading / --live-reading-file, from a live re-probe of the read shape) and reuse is
// allowed only when the stored record's reading and the live reading carry the same verified
// revision. A revision readable on both sides must match; an unreadable one falls through to a
// real exec (a fresh read is always safe, a stale serve never is). The exception is a successful
// EMPTY record with an empty live reading: rc 0 pins success on both sides, so the hit is signalled
// (found, tail '') instead of being re-spawned as an ambiguous miss.
//
// REVISION IDENTITY (d16-revision-source / d16-revision-reversion):
//   - The revision is parsed from the AUTHORITATIVE task payload (JSON top-level "revision" field),
//     never by regex over raw text. A nested parent revision staying constant while the task's own
//     revision changes must not read as the same record.
//   - Only the LATEST execution matching argv+rc is considered for reuse. Under successive
//     revisions A→B→A the historical A row must not be served: the latest execution (B) is the
//     current reading, and a re-probe returning A means the revision changed, so a fresh exec runs.
//   - Readings WITHOUT a trustworthy revision field (e.g. done-when text) require exact payload
//     equality for reuse — the payload itself is the identity.
//
// PHASES (the rail calls find-run twice per request turn, d16-duplicate-spawn):
//   1. record-only (no --live-reading): answers whether the record holds an execution of this
//      argv at all. The rail uses this to skip the probe — a repeat of an argv the run already
//      holds must not spawn twice, and the check runs against the stored reading alone.
//   2. live (with --live-reading): the revision gate against the live reading the probe produced.
function taskRevisionOf(text) {
  const s = String(text == null ? '' : text);
  // The rail captures `fleet task show --json` with 2>&1, so courier warning lines can precede the
  // JSON. Find the authoritative task payload (first {...} block) and parse its top-level revision.
  const start = s.indexOf('{'), end = s.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const obj = JSON.parse(s.slice(start, end + 1));
    if (obj && typeof obj.revision === 'string') return obj.revision;
  } catch {}
  return null;
}
// The LATEST execution matching argv+rc, or null. Under successive revisions A→B→A the historical
// A row is never the answer: only the most recent execution is the current reading (d16-revision-reversion).
function latestRun(state, argv, rc) {
  let latest = null;
  for (const r of (state && state.commands_run) || []) {
    if (!r || !Array.isArray(r.argv) || r.argv.length !== argv.length) continue;
    if (!r.argv.every((x, i) => x === argv[i])) continue;
    if (Number(r.rc) !== Number(rc)) continue;
    latest = r; // keep walking: the LAST match is the latest execution
  }
  return latest;
}
function findRun(state, argv, rc, liveReading) {
  const isTaskShowJson = argv.length === 5 && argv[0] === 'fleet' && argv[1] === 'task' && argv[2] === 'show' && argv[4] === '--json';
  const liveRev = isTaskShowJson ? taskRevisionOf(liveReading) : null;
  const liveEmpty = String(liveReading == null ? '' : liveReading).trim() === '';
  const r = latestRun(state, argv, rc);
  if (!r) return null;
  const storedRev = isTaskShowJson ? taskRevisionOf(r.tail) : null;
  const storedEmpty = String(r.tail == null ? '' : r.tail).trim() === '';
  // The empty-hit case first: rc 0 pins success on both sides, so a successful EMPTY reading is
  // a verified hit (found, tail '') — cache presence is signalled independently of the payload,
  // never re-spawned as an ambiguous miss.
  if (liveEmpty && storedEmpty && Number(rc) === 0) return r;
  if (liveRev != null && storedRev != null) {
    if (liveRev === storedRev) return r;
    return null; // both readable and different: a changed revision never reuses
  }
  // A read shape that carries no revision field on either side (e.g. done-when) has no revision
  // identity to verify: the payload itself is the identity, so reuse requires an EXACT match of
  // the full readings. A payload that changed is a changed reading and never reuses.
  if (liveRev == null && storedRev == null) {
    if (String(r.tail == null ? '' : r.tail) === String(liveReading == null ? '' : liveReading)) return r;
    return null;
  }
  // One side carries a readable revision and the other does not: the readings are not the same
  // shape of evidence, so never reuse.
  return null;
}

// ---- commands ---------------------------------------------------------------------------------------

function main(argv) {
  const cmd = argv[0];
  const stateFile = argFile(argv, 'state-file');
  if (!stateFile) throw new Error('--state-file is required');

  if (cmd === 'init') {
    writeState(stateFile, { commands_run: [], rejected_requests: [], verdict: null });
    return;
  }

  const state = readState(stateFile);

  if (cmd === 'record-run') {
    const argvJson = arg(argv, 'argv-json');
    const a = argvJson ? JSON.parse(argvJson) : argvFromFile(argFile(argv, 'argv-file'));
    const tailFile = argFile(argv, 'tail-file');
    const tail = tailFile ? tailOf(fs.readFileSync(tailFile, 'utf8')) : '';
    // D16 (execution-record-loss): commands_run is the EXECUTION HISTORY — every actual execution
    // is stored, including a repeat whose argv+rc match an earlier row (two failed attempts with
    // different diagnostics are two rows; dedupe here would lose the evidence). The dedupe lives
    // BEFORE the spawn, in the rail's find-run lookup, never in the recorder.
    state.commands_run.push({
      argv: Array.isArray(a) ? a : [],
      rc: Number(arg(argv, 'rc') || 0),
      tail,
    });
    writeState(stateFile, state);
    return;
  }

  // D16: find-run answers whether the run already holds this exact read at the SAME revision
  // (argv slots, rc, and a revision identity verified against the live reading the caller hands
  // over with --live-reading / --live-reading-file). Two phases (d16-duplicate-spawn):
  //   - record-only (no live reading): the rail asks whether the record holds an execution of this
  //     argv AT ALL, to decide whether a probe is needed at all. Prints {"holds":true|false}.
  //   - live (with --live-reading): the revision gate against the probe's reading. Prints one JSON:
  //       {"found":true,"tail":"…"}  — reuse the stored reading; do NOT re-spawn (an empty tail with
  //                                    found=true is a successful EMPTY read, still a hit)
  //       {"found":false}            — no verified hit; the caller spawns for real
  // A non-zero rc argument never reuses: the caller re-spawns and records the fresh attempt.
  if (cmd === 'find-run') {
    const a = argvFromFile(argFile(argv, 'argv-file')) || (arg(argv, 'argv-json') ? JSON.parse(arg(argv, 'argv-json')) : []);
    const rcN = Number(arg(argv, 'rc') || 0);
    const liveFile = argFile(argv, 'live-reading-file');
    // A provided-but-EMPTY live reading (an empty successful probe) is still the live phase: the
    // flag's PRESENCE decides, not its value (arg() cannot tell '' from absent).
    const hasLive = !!(liveFile || argv.includes('--live-reading'));
    if (!hasLive) {
      // Record-only phase: answers whether the run holds an execution of this argv (no probe needed).
      // The key is "found" so the rail reads one key from both phases: found=true here means the
      // record HOLDS the argv (a hit is decided by the revision gate in the live phase, or by the
      // record alone when the caller passes no live reading — see the rail).
      const holds = rcN === 0 && !!latestRun(state, Array.isArray(a) ? a : [], rcN);
      process.stdout.write(JSON.stringify({ found: holds }));
      process.stdout.write('\n');
      return;
    }
    const liveReading = liveFile ? fs.readFileSync(liveFile, 'utf8') : arg(argv, 'live-reading');
    const hit = rcN === 0 ? findRun(state, Array.isArray(a) ? a : [], rcN, liveReading) : null;
    process.stdout.write(JSON.stringify(hit ? { found: true, tail: String(hit.tail == null ? '' : hit.tail) } : { found: false }));
    process.stdout.write('\n');
    return;
  }

  if (cmd === 'record-reject') {
    const a = argvFromFile(argFile(argv, 'argv-file'));
    state.rejected_requests.push({ argv: Array.isArray(a) ? a : [], why: arg(argv, 'why') || 'not_in_allowlist' });
    writeState(stateFile, state);
    return;
  }

  if (cmd === 'prompt') {
    const fixedFile = argFile(argv, 'fixed-reads-file');
    const fixed = fixedFile && fs.existsSync(fixedFile) ? fs.readFileSync(fixedFile, 'utf8') : '';
    const prompt = buildPrompt({
      state,
      task: arg(argv, 'task'),
      turn: Number(arg(argv, 'turn') || 1),
      maxTurns: Number(arg(argv, 'max-turns') || 6),
      converge: arg(argv, 'converge') === '1',
      fixedReads: fixed,
      liveFacts: argFile(argv, 'live-facts-file') ? JSON.parse(fs.readFileSync(argFile(argv, 'live-facts-file'), 'utf8')) : {},
    });
    fs.writeFileSync(argFile(argv, 'out'), prompt);
    return;
  }

  if (cmd === 'call-model') {
    const promptFile = argFile(argv, 'prompt-file');
    const prompt = fs.readFileSync(promptFile, 'utf8');
    return postMessages({
      baseUrl: arg(argv, 'base-url'),
      tokenEnv: arg(argv, 'token-env'),
      tokenFile: arg(argv, 'token-file'),
      model: arg(argv, 'model'),
      lane: arg(argv, 'lane'),
      seatLine: arg(argv, 'seat-line'),
      prompt,
      timeoutMs: resolveTimeoutMs(process.env, arg(argv, 'model')),
    }).then((body) => {
      const text = extractText(body);
      // A thinking model that spends the whole output budget on thinking blocks answers
      // stop_reason=max_tokens with a thinking-only content and NO text: extractText is '' and the
      // reply was truncated, not unparseable. Fail this call non-zero with the named reason on
      // stderr (the rail reads it into the terminal error); never write an empty reply file that
      // the decide step would mislabel unparseable_reply. Same failure shape as
      // dispatch-anthropic-review.js's output_budget_exhausted.
      if (!text && body && typeof body === 'object' && body.stop_reason === 'max_tokens') {
        const outTok =
          body.usage && Number.isInteger(body.usage.output_tokens) ? body.usage.output_tokens : 'unknown';
        throw new Error(
          `reply_truncated_in_thinking: stop_reason=max_tokens with no text block ` +
            `(output_tokens=${outTok}, budget=${resolveMaxTokens(process.env, arg(argv, 'model'))}); raise AUTOPILOT_READBACK_MAX_TOKENS`,
        );
      }
      fs.writeFileSync(argFile(argv, 'out'), text);
    });
  }

  if (cmd === 'decide') {
    const replyFile = argFile(argv, 'reply-file');
    const text = fs.existsSync(replyFile) ? fs.readFileSync(replyFile, 'utf8') : '';
    const r = decide({
      state,
      task: arg(argv, 'task'),
      repoRoot: arg(argv, 'repo-root'),
      replyText: text,
      argvFile: argFile(argv, 'argv-file'),
      verdictFile: argFile(argv, 'verdict-file'),
    });
    if (r.kind === 'verdict') writeState(stateFile, state);
    process.stdout.write(`${r.kind}\t${r.why}\n`);
    return;
  }

  if (cmd === 'take-verdict') {
    fs.writeFileSync(argFile(argv, 'out'), state.verdict ? JSON.stringify(state.verdict) : '');
    return;
  }

  if (cmd === 'result') {
    const status = arg(argv, 'status') || 'no_verdict';
    // A refusal can happen before the scratch exists (bad arguments, a cloud seat, an unlisted
    // engine): the state file is then absent, and an absent state means an empty run, not a
    // failure to emit. Only the verdict path needs a state file.
    //
    // summary{} is part of the §4 shape on EVERY path, including no_verdict: a caller reads the
    // tallies to decide what to do, and an absent field is not a zero. On a non-verdict path the
    // tallies are derived from the criteria actually carried (empty), never invented.
    const emptySummary = () => ({ deliverable: 0, send_back: 0, keep_waiting: 0, named_waits: [] });
    const out = {
      schema: 'readback-verdict/1',
      task: arg(argv, 'task'),
      status,
      engine: arg(argv, 'engine') || null,
      turns: Number(arg(argv, 'turns') || 0),
      criteria: [],
      items: [],
      all_met: false,
      handin_text: null,
      summary: emptySummary(),
      commands_run: state.commands_run,
      rejected_requests: state.rejected_requests,
      error: arg(argv, 'error') || null,
    };
    // criteria[], summary and the M3a handin fields are carried ONLY from a verdict the library
    // accepted. The bash rail ran validateVerdict before calling this with status "verdict"; this
    // re-check keeps a malformed document from ever reaching a caller as if it were a judgement.
    if (status === 'verdict' && state.verdict) {
      const gate = require('./readback-gate');
      if (gate.validateVerdict(state.verdict).ok) {
        out.criteria = state.verdict.criteria || [];
        out.summary = state.verdict.summary;
        Object.assign(out, deriveHandin(state, status));
      } else {
        out.status = 'no_verdict';
      }
    }
    process.stdout.write(`${JSON.stringify(out)}\n`);
    return;
  }

  throw new Error(`unknown command: ${cmd || '(none)'}`);
}

if (require.main === module) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`readback-loop: ${err && err.message ? err.message : String(err)}\n`);
    process.exit(1);
  }
}
