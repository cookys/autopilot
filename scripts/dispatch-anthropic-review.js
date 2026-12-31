#!/usr/bin/env node
// dispatch-anthropic-review.js — Direct HTTP Anthropic-compatible API reviewer dispatch.
//
// READ-ONLY reviewer: feeds a diff as TEXT in the prompt, POSTs to an Anthropic-compatible
// /v1/messages endpoint, parses VERDICT/FINDINGS. No CLI shim (not claude/cc-shim).
//
// OUTBOUND SECRET SCAN (Fleet-Task: 01MB03D9A5BFF7TQC13MYHFCZA): the assembled prompt —
// the --diff-file build or the --prompt-file passthrough, whatever postMessages actually
// sends — is scanned with scripts/lib/outbound-secret-scan.js after supplier-preflight and
// cnGate and before token resolution / the HTTP POST. SECRET categories only, no
// host-facts: this endpoint may be a loopback / plaintext-private local endpoint (the
// sibling rails also send local endpoints without host-facts) and this script carries no
// host-name-list contract. A refusal carries the first hit's line number and category
// only — never the matched text. If the scanner cannot be loaded (a standalone copy
// without scripts/lib) the prompt is sent unscanned with one stderr line — the same
// degrade-not-crash stance outbound-secret-scan.js takes for its own missing prefix list.
//
// USAGE:
//   scripts/dispatch-anthropic-review.js --model <name> --diff-file <file>
//       [--timeout-ms <ms>]   # default 300000 (5m)
//       [--base-url <url>]    # default ANTHROPIC_COMPATIBLE_BASE_URL,
//                             # AUTOPILOT_MINIMAX_BASE_URL, or https://api.minimax.io/anthropic
//       [--prompt-file <file>] # optional: exact message body to send instead of --diff-file
//       [--raw]               # when present, output raw model response text only
//       [--effort <v>]        # low|medium|high|xhigh|max -> body output_config.effort; omitted = no
//                             # output_config (endpoint default effort)
//       [--max-tokens <n>]    # response token cap (default 16384; thinking + verdict; large authoring
//                             # payloads need more — a truncated response fail-closes)
//       [--no-exam-lane]      # caller-confirmed general (non-exam) review: with no resolvable lane,
//                             # skip the lane and lane-gate supplier-preflight steps (operator/family
//                             # still run). Without it an unresolvable lane is checked fail-closed
//                             # (an unregistered private lane). A given --lane wins over this flag.
//
// AUTH (env only — never accepted as a CLI argument):
//   MINIMAX_API_KEY for minimax.io; ANTHROPIC_COMPATIBLE_AUTH_TOKEN for other
//   third-party compatible endpoints. This direct runner does not accept
//   ANTHROPIC_API_KEY/ANTHROPIC_AUTH_TOKEN; keep Claude/Anthropic auth on its
//   own adapter surface.
// Sent as Authorization: Bearer <token>. Provider-specific alternate auth
// schemes should be added behind explicit adapter configuration, not by default.
//
// OUTPUT: one JSON object on stdout (same shape as dispatch-review.sh):
//   { runner, model, status, verdict, findings, no_finding_proof, raw_log, error, usage }
// In --raw mode, outputs ONLY the raw model response text to stdout; NO review JSON.
//
// EXIT: 0 = reviewed ; 1 = no_verdict (HTTP/timeout/unparseable) ; 2 = precondition_failed

'use strict';

const fs = require('fs');
const http = require('http');
const https = require('https');
const os = require('os');
const path = require('path');
const { URL } = require('url');
const { loadEndpointsEnv, checkEndpointOverrides } = require(path.join(__dirname, 'lib', 'load-endpoints-env'));
const cnGate = require(path.join(__dirname, 'lib', 'cn-model-dispatch-gate'));
// Outbound secret scan of the assembled prompt before the HTTP POST (header: OUTBOUND
// SECRET SCAN). A standalone copy of scripts/ without lib/ cannot load the scanner:
// degrade to unscanned with one stderr line at scan time, never crash into an unreadable
// precondition (the scanner's own prefixListMissing stance).
let outboundScan = null;
try {
  outboundScan = require(path.join(__dirname, 'lib', 'outbound-secret-scan.js'));
} catch (_err) {
  outboundScan = null;
}

let sharedRedact = (text) => String(text);
try {
  const secretPatterns = require(path.join(__dirname, '..', 'hooks', '_shared', 'secret-patterns'));
  if (secretPatterns && typeof secretPatterns.redact === 'function') {
    sharedRedact = secretPatterns.redact;
  }
} catch (_err) {
  // Exact-token redaction below still protects runner auth if this script is copied standalone.
}

const { MESSAGES_EFFORT_WIRE_VALUES } = require('./lib/effort-scale');
// Fixed Chinese label aliases for the three anchored review field names (fleet task
// 01MAHB15Z5J0B876MW1Z67MVT2). ONE shared list — scripts/lib/review-field-aliases.json —
// also read by dispatch-review.sh's validate_review_block; labels are never re-listed here.
// Exact match only; the VERDICT value stays English-only (SHIP-AS-IS | FIX-THEN-SHIP) and the
// proof's checked/evidence/conclusion field names are not aliased. A missing or unreadable
// list degrades to English-only labels, the same fallback the shell reader applies.
let FIELD_ALIASES = { verdict: [], findings: [], no_finding_proof: [] };
try {
  const parsedAliases = JSON.parse(fs.readFileSync(path.join(__dirname, 'lib', 'review-field-aliases.json'), 'utf8'));
  const aliasList = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x) : []);
  FIELD_ALIASES = {
    verdict: aliasList(parsedAliases.verdict),
    findings: aliasList(parsedAliases.findings),
    no_finding_proof: aliasList(parsedAliases.no_finding_proof),
  };
} catch (_err) { /* English-only fallback, same as the shell reader */ }
// S2 gateway join (2026-11-14): the gateway joins request speed to fleet tasks by the
// X-Fleet-Task header; the allowlist + ULID check lives only here (lib/fleet-task-header.js).
const { HEADER_NAME: FLEET_TASK_HEADER_NAME, SOURCE_ENV: FLEET_TASK_SOURCE_ENV, resolveFleetTask, warnLine: fleetTaskWarnLine } = require('./lib/fleet-task-header');
const FLEET_TASK_ENDPOINT_ENV = 'AUTOPILOT_FLEET_TASK_ENDPOINT';

const RUNNER = 'anthropic-compatible';
// Live-probed on 2026-07-01: appending /v1/messages gives
// https://api.minimax.io/anthropic/v1/messages for MiniMax-M3.
const DEFAULT_BASE_URL = 'https://api.minimax.io/anthropic';
const DEFAULT_TIMEOUT_MS = 300000;
// Output budget covers thinking PLUS the verdict. A max-effort reviewer seat (GLM, MiniMax, ...)
// can spend a 4096 cap entirely on thinking and return HTTP 200 / stop_reason=max_tokens with no
// text block (peer-reported 2026-10-03). `--effort` only adds `output_config.effort` to the body; it
// never changes this cap, so the one cap serves every effort tier and is sized for the highest.
// No thinking field is ever sent. Override per call with --max-tokens.
const DEFAULT_MAX_TOKENS = 16384;
// Named failure: stop_reason=max_tokens with no text block. Still a failure (never a verdict).
const OUTPUT_BUDGET_EXHAUSTED = 'output_budget_exhausted';
const MAX_RESPONSE_BYTES = 1024 * 1024;

function printHelp() {
  const text = `dispatch-anthropic-review.js — Direct HTTP Anthropic-compatible reviewer dispatch.

USAGE:
  scripts/dispatch-anthropic-review.js --model <name> --diff-file <file>
      [--timeout-ms <ms>]   # default 300000 (5m)
      [--base-url <url>]    # default ANTHROPIC_COMPATIBLE_BASE_URL,
                            # AUTOPILOT_MINIMAX_BASE_URL, or https://api.minimax.io/anthropic
      [--endpoint <name>]   # optional named endpoint for fleet gateway allowlist check
      [--lane <name>]       # spend lane (else AUTOPILOT_REVIEW_LANE, else the caller
                            # repo origin lane, same as dispatch-hetero.sh check-lane).
                            # supplier-preflight refuses an undeclared lane or an
                            # unregistered remote supplier before any HTTP request
                            # (exit 3, status refused, reason supplier_preflight).
      [--spec-file <file>]  # optional task spec file included in outbound checks
      [--no-exam-lane]      # caller-confirmed general (non-exam) review: when no lane resolves,
                            # skip the lane and lane-gate preflight steps; operator/family still
                            # run. Without the flag an unresolvable lane is checked fail-closed
                            # (an unregistered private lane). A given --lane wins over this flag.

AUTH (env only — never accepted as a CLI argument):
  MINIMAX_API_KEY for minimax.io; ANTHROPIC_COMPATIBLE_AUTH_TOKEN for other
  third-party compatible endpoints. ANTHROPIC_API_KEY/ANTHROPIC_AUTH_TOKEN are
  intentionally not accepted by this direct runner.

OUTPUT: one JSON object on stdout (same shape as dispatch-review.sh).

EXIT: 0 = reviewed ; 1 = no_verdict ; 2 = precondition_failed ; 3 = supplier-preflight refused`;
  process.stdout.write(`${text}\n`);
}

function parseArgs(argv) {
  const out = {
    model: '',
    diffFile: '',
    specFile: '',
    promptFile: '',
    timeoutMs: DEFAULT_TIMEOUT_MS,
    maxTokens: DEFAULT_MAX_TOKENS,
    effort: '',
    baseUrl: '',
    tokenEnv: '',
    endpoint: '',
    lane: '',
    noExamLane: false,
    raw: false,
    help: false,
  };
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case '--model':
        out.model = argv[++i] || '';
        break;
      case '--diff-file':
        out.diffFile = argv[++i] || '';
        break;
      case '--spec-file':
        out.specFile = argv[++i] || '';
        break;
      case '--prompt-file':
        out.promptFile = argv[++i] || '';
        break;
      case '--timeout-ms':
        out.timeoutMs = Number(argv[++i]);
        break;
      case '--max-tokens':
        out.maxTokens = Number(argv[++i]);
        break;
      case '--effort':
        out.effort = argv[++i] || '';
        out.effortSupplied = true;
        break;
      case '--base-url':
        out.baseUrl = argv[++i] || '';
        break;
      case '--endpoint':
        out.endpoint = argv[++i] || '';
        break;
      case '--lane': {
        // A present --lane must be a non-empty value. Missing or "" must not fall
        // through to AUTOPILOT_REVIEW_LANE or laneFromRepo (fail-open).
        const v = argv[++i];
        if (v === undefined || String(v).trim() === '') {
          return { error: '--lane requires a non-empty value' };
        }
        out.lane = String(v).trim();
        break;
      }
      case '--no-exam-lane':
        out.noExamLane = true;
        break;
      case '--token-env': {
        // Require a non-empty value: a dangling `--token-env` (no arg) must NOT silently
        // fall back to hostname token resolution — that would be fail-open (gpt-5.5 R3).
        const v = argv[++i];
        if (v === undefined || v === '') {
          return { error: '--token-env requires a non-empty env-var NAME' };
        }
        out.tokenEnv = v;
        break;
      }
      case '--raw':
        out.raw = true;
        break;
      case '-h':
      case '--help':
        out.help = true;
        break;
      default:
        return { error: `unknown arg: ${arg}` };
    }
  }
  return out;
}

function isMiniMaxHostname(hostname) {
  return hostname === 'minimax.io' || hostname.endsWith('.minimax.io');
}

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function resolveToken(baseUrl, tokenEnv) {
  // --token-env <NAME> (from resolve-endpoint.sh): use THAT var INSTEAD OF the
  // hostname fallback. An unset/empty named token is a fail-closed error, NOT a
  // silent drop to MINIMAX_API_KEY/ANTHROPIC_COMPATIBLE_AUTH_TOKEN — that would
  // reintroduce the cross-token collision this design removes (spec R2 F2).
  if (tokenEnv) {
    if (!ENV_NAME_RE.test(tokenEnv)) {
      return { token: '', error: `invalid --token-env name: ${tokenEnv}` };
    }
    const token = process.env[tokenEnv] || '';
    return {
      token,
      error: token ? '' : `missing auth token in env (--token-env ${tokenEnv} is unset/empty)`,
    };
  }

  let hostname = '';
  try {
    hostname = new URL(baseUrl).hostname.toLowerCase();
  } catch (_err) {
    return { token: '', error: 'invalid base URL' };
  }

  if (isMiniMaxHostname(hostname)) {
    const token = process.env.MINIMAX_API_KEY || '';
    return {
      token,
      error: token ? '' : 'missing MiniMax auth token in env (set MINIMAX_API_KEY)',
    };
  }

  const token = process.env.ANTHROPIC_COMPATIBLE_AUTH_TOKEN || '';
  return {
    token,
    error: token ? '' : 'missing explicit compatible auth token in env (set ANTHROPIC_COMPATIBLE_AUTH_TOKEN for non-Anthropic third-party endpoints)',
  };
}

function resolveBaseUrl(cliBaseUrl) {
  const raw = cliBaseUrl
    || process.env.ANTHROPIC_COMPATIBLE_BASE_URL
    || process.env.AUTOPILOT_MINIMAX_BASE_URL
    || DEFAULT_BASE_URL;
  return raw.replace(/\/+$/, '');
}

function isLoopbackHostname(hostname) {
  return hostname === 'localhost'
    || hostname === '127.0.0.1'
    || hostname === '::1'
    || hostname === '[::1]';
}

function stripTrailingSlashes(url) {
  return String(url || '').replace(/\/+$/, '');
}

// Opt-in is per named endpoint and bound to that endpoint's URL. <NAME> matches
// resolve-endpoint.sh: AUTOPILOT_ENDPOINT_<UPPER>_URL / _TRANSPORT.
function endpointEnvSuffix(endpointName) {
  const name = String(endpointName || '');
  if (!/^[A-Za-z0-9_]+$/.test(name)) return '';
  return name.toUpperCase();
}

function boundPlaintextTransport(baseUrl, endpointName) {
  const suffix = endpointEnvSuffix(endpointName);
  if (!suffix) return '';
  const used = stripTrailingSlashes(baseUrl);
  const urlKey = `AUTOPILOT_ENDPOINT_${suffix}_URL`;
  if (Object.prototype.hasOwnProperty.call(process.env, urlKey)) {
    if (stripTrailingSlashes(process.env[urlKey]) !== used) return '';
    return process.env[`AUTOPILOT_ENDPOINT_${suffix}_TRANSPORT`] === 'plaintext-private'
      ? 'plaintext-private'
      : '';
  }
  // URL was not in this process (the resolver read it from the endpoints file).
  // Honour only the dispatcher's resolved class, and only for that resolved URL.
  const resolvedUrl = process.env.AUTOPILOT_REVIEW_RESOLVED_BASE_URL;
  if (resolvedUrl === undefined || stripTrailingSlashes(resolvedUrl) !== used) return '';
  return process.env.AUTOPILOT_REVIEW_RESOLVED_TRANSPORT === 'plaintext_private'
    ? 'plaintext-private'
    : '';
}

function validateBaseUrl(baseUrl, endpointName) {
  let parsed;
  try {
    parsed = new URL(baseUrl);
  } catch (err) {
    return `invalid base URL: ${err.message}`;
  }
  if (parsed.protocol === 'https:') {
    return '';
  }
  if (parsed.protocol === 'http:' && isLoopbackHostname(parsed.hostname)) {
    return '';
  }
  const transport = boundPlaintextTransport(baseUrl, endpointName);
  if (transport === 'plaintext-private') {
    let verdict = { safe: false };
    try {
      const localDeployment = require(path.join(__dirname, '..', 'src', 'engine', 'local-deployment.js'));
      verdict = localDeployment.classifyTransport(baseUrl, transport);
    } catch (_err) {
      verdict = { safe: false };
    }
    if (verdict && verdict.safe && verdict.class === 'plaintext_private') {
      return '';
    }
  }
  return 'base URL must use https:// unless it is an http:// loopback test endpoint; a non-loopback http:// endpoint is the cc-shim rail (--runner cc-shim), not this anthropic-compatible transport';
}

function resolveEndpointUrl(baseUrl) {
  const clean = baseUrl.replace(/\/+$/, '');
  if (clean.endsWith('/v1/messages')) {
    return clean;
  }
  if (clean.endsWith('/v1')) {
    return `${clean}/messages`;
  }
  return `${clean}/v1/messages`;
}

function readDiffFile(filePath) {
  if (!filePath) {
    return { error: '--diff-file is required and must be readable' };
  }
  try {
    if (!fs.statSync(filePath).isFile()) {
      return { error: '--diff-file must be a readable regular file' };
    }
    return { text: fs.readFileSync(filePath, 'utf8') };
  } catch (_err) {
    return { error: '--diff-file is required and must be readable' };
  }
}

function readPromptFile(filePath) {
  if (!filePath) {
    return { error: '--prompt-file is required when --raw is used' };
  }
  try {
    if (!fs.statSync(filePath).isFile()) {
      return { error: '--prompt-file must be a readable regular file' };
    }
    return { text: fs.readFileSync(filePath, 'utf8') };
  } catch (_err) {
    return { error: '--prompt-file is required and must be readable' };
  }
}

function buildPrompt(diffText) {
  return [
    'You are a code reviewer. Review ONLY the diff below for correctness, security, and',
    'completeness. Do NOT edit any file, do NOT create any project, do NOT run commands.',
    'Output your verdict in EXACTLY this format and nothing else:',
    'VERDICT: <SHIP-AS-IS | FIX-THEN-SHIP>',
    'FINDINGS: <one finding per line, or the single word none>',
    'NO-FINDING-PROOF: checked=<acceptance surfaces inspected>; evidence=<specific observations or test evidence>; conclusion=<why no MUST-FIX remains>',
    '',
    'Bounded convergence contract:',
    '- Deliver a bounded keep/cut list and a minimum shippable version, not an unbounded hunt for more defects.',
    '- Judge only against the supplied frozen specification and the actual current diff/baseline. Do not invent requirements, turn preferences or nitpicks into defects, or demand an ideal architecture.',
    '- Prefix every item MUST-FIX or CUT/FOLLOW-UP. MUST-FIX requires a concrete in-scope failure, its impact, and the smallest concrete remediation. CUT/FOLLOW-UP names optional hardening or aspiration and why it is excluded from the current version; it never blocks.',
    '- A MUST-FIX, Critical, or Major finding must also carry failure_scenario: one concrete reachable scenario (the input or state that leads to the wrong result).',
    '- An attack or edge case without a concrete failure and smallest concrete remediation is not a valid finding.',
    '- When the MUST-FIX list is empty and the supplied acceptance evidence passes, return SHIP-AS-IS. Do not prolong the loop with new wish-list items or renamed versions of requirements the current artifact already satisfies.',
    '- SHIP-AS-IS requires the exact anchored NO-FINDING-PROOF line shown above. Name the acceptance surfaces actually checked, concrete evidence observed, and the reason no MUST-FIX remains. Bare claims such as "none", "no findings", "looks good", or "all passed" are invalid. FIX-THEN-SHIP must omit this line.',
    '',
    'Diff under review:',
    '```',
    diffText,
    '```',
    '',
  ].join('\n');
}

function createRawLogPath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-anthropic-review-'));
  fs.chmodSync(dir, 0o700);
  const filePath = path.join(dir, 'raw.log');
  fs.writeFileSync(filePath, '', { mode: 0o600 });
  return filePath;
}

function appendRawLog(filePath, chunk) {
  fs.appendFileSync(filePath, chunk);
}

function redactForLog(value, token) {
  let result = sharedRedact(String(value));
  if (token) {
    result = result.split(token).join('<REDACTED>');
  }
  return result;
}

function jsonField(value) {
  if (value === null) return 'null';
  return JSON.stringify(value);
}

function emitResult(result) {
  const extra = [];
  if (result.reason) extra.push(`"reason": ${jsonField(result.reason)}`);
  if (result.step) extra.push(`"step": ${jsonField(result.step)}`);
  if (result.fieldAlias) extra.push('"field_alias": true');
  const tail = extra.length ? `, ${extra.join(', ')}` : '';
  process.stdout.write(
    `{ "runner": ${jsonField(result.runner)}, "model": ${jsonField(result.model)}, `
    + `"status": ${jsonField(result.status)}, "verdict": ${jsonField(result.verdict)}, `
    + `"findings": ${jsonField(result.findings)}, `
    + `"no_finding_proof": ${jsonField(result.no_finding_proof)}, `
    + `"raw_log": ${jsonField(result.raw_log)}, `
    + `"error": ${jsonField(result.error)}, `
    + `"usage": ${jsonField(result.usage)}${tail} }\n`,
  );
}

function diePrecondition(model, error) {
  emitResult({
    runner: RUNNER,
    model,
    status: 'precondition_failed',
    verdict: null,
    findings: '',
    no_finding_proof: null,
    raw_log: null,
    error,
    usage: null,
  });
  process.exit(2);
}

function dieNoVerdict(model, rawLog, error) {
  emitResult({
    runner: RUNNER,
    model,
    status: 'no_verdict',
    verdict: null,
    findings: '',
    no_finding_proof: null,
    raw_log: rawLog,
    error,
    usage: null,
  });
  process.exit(1);
}

function parseVerdict(text) {
  const lines = text.split(/\r?\n/);
  const verdictLines = [];
  const proofLines = [];
  let findingsIndex = -1;
  let inFence = false;
  let fieldAlias = false;

  // Anchored labels: English or a listed Chinese alias, half/full-width colon. Counting
  // comes FIRST: every anchored label line outside a code fence counts, whatever its
  // value (a second label line with a broken value is a duplicate verdict, never
  // ignored). Only when exactly one label line remains does the value check apply —
  // duplicates and broken values both fail closed with no verdict. The verdict VALUE
  // stays English-only and exact; a Chinese-labeled line sets fieldAlias for the
  // result JSON. Anything not in the shared alias list is not accepted (no fuzzy matching).
  // Longer aliases join first so prefix-shaped labels (發現 → 發現問題) cannot shadow.
  const byLenDesc = (arr) => [...arr].sort((a, b) => b.length - a.length);
  const verdictLabel = ['VERDICT', ...byLenDesc(FIELD_ALIASES.verdict)].join('|');
  const findingsLabel = ['FINDINGS', ...byLenDesc(FIELD_ALIASES.findings)].join('|');
  const proofLabel = ['NO-FINDING-PROOF', ...byLenDesc(FIELD_ALIASES.no_finding_proof)].join('|');
  const verdictLineRe = new RegExp(`^\\s*(${verdictLabel})(：|:)\\s*(SHIP-AS-IS|FIX-THEN-SHIP)\\s*$`);
  const verdictHeaderRe = new RegExp(`^\\s*(${verdictLabel})(：|:)`);
  const findingsHeaderRe = new RegExp(`^\\s*(${findingsLabel})(：|:)`);
  const findingsStripRe = new RegExp(`^\\s*(${findingsLabel})(：|:)\\s*`);
  const proofLineRe = new RegExp(`^(${proofLabel})(：|:)`);
  const proofStripRe = new RegExp(`^(${proofLabel})(：|:)\\s*`);
  const isChineseLabel = (line, labels) => labels.length > 0
    && new RegExp(`^\\s*(${labels.join('|')})(：|:)`).test(line);

  lines.forEach((line, index) => {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      return;
    }
    if (inFence) return;
    if (verdictHeaderRe.test(line)) {
      verdictLines.push(line);
      if (isChineseLabel(line, FIELD_ALIASES.verdict)) fieldAlias = true;
      return;
    }
    if (findingsIndex < 0 && findingsHeaderRe.test(line)) {
      findingsIndex = index;
      if (isChineseLabel(line, FIELD_ALIASES.findings)) fieldAlias = true;
      return;
    }
    if (proofLineRe.test(line)) {
      proofLines.push(line);
      if (isChineseLabel(line, FIELD_ALIASES.no_finding_proof)) fieldAlias = true;
    }
  });

  let verdict = '';
  if (verdictLines.length === 1 && verdictLineRe.test(verdictLines[0])) {
    if (/FIX-THEN-SHIP/i.test(verdictLines[0])) {
      verdict = 'FIX-THEN-SHIP';
    } else {
      verdict = 'SHIP-AS-IS';
    }
  }

  const hasFindings = findingsIndex >= 0;
  let findings = 'none';
  if (hasFindings) {
    const first = lines[findingsIndex].replace(findingsStripRe, '').trim();
    const collected = [];
    if (first) {
      collected.push(first);
    }
    let findingsFence = false;
    for (let i = findingsIndex + 1; i < lines.length; i++) {
      const line = lines[i];
      if (/^\s*```/.test(line)) {
        findingsFence = !findingsFence;
        continue;
      }
      if (!findingsFence && (verdictHeaderRe.test(line) || proofLineRe.test(line))) break;
      if (line.trim()) collected.push(line.trim());
    }
    findings = collected.length ? collected.join('\n') : 'none';
  }

  const noFindingProof = proofLines.length === 1
    ? proofLines[0].replace(proofStripRe, '').trim()
    : '';
  return {
    verdict,
    findings,
    hasFindings,
    proofLineCount: proofLines.length,
    noFindingProof,
    fieldAlias,
  };
}

function validateNoFindingProof(proof) {
  const match = /^checked=(.+);\s*evidence=(.+);\s*conclusion=(.+)$/.exec(proof);
  if (!match) return false;
  const tautologies = new Set([
    '',
    'none',
    'no finding',
    'no findings',
    'no must-fix',
    'no must-fix remains',
    'n/a',
    'na',
    'checked',
    'all passed',
    'looks good',
    'diff',
    'tests',
    'spec',
    'code',
    'acceptance criteria',
    'requirements satisfied',
  ]);
  return match.slice(1).every((value) => {
    const normalized = value.trim().toLowerCase().replace(/^[\s\p{P}]+|[\s\p{P}]+$/gu, '');
    return !tautologies.has(normalized);
  });
}

function extractResponseText(body) {
  if (typeof body === 'string') {
    return body;
  }
  if (!body || typeof body !== 'object') {
    return '';
  }
  if (typeof body.text === 'string') {
    return body.text;
  }
  if (Array.isArray(body.content)) {
    return body.content
      .map((block) => {
        if (!block || typeof block !== 'object') return '';
        if (block.type === 'text' && typeof block.text === 'string') return block.text;
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function isTruncatedResponse(body) {
  return !!(body && typeof body === 'object' && body.stop_reason === 'max_tokens');
}

function postMessages({ endpointUrl, token, model, prompt, timeoutMs, maxTokens, effort, endpointName, rawLog }) {
  const url = new URL(endpointUrl);
  const content = [{ type: 'text', text: prompt }];
  const payload = JSON.stringify({
    model,
    max_tokens: maxTokens,
    messages: [{ role: 'user', content }],
    ...(effort ? { output_config: { effort } } : {}),
  });
  const transport = url.protocol === 'https:' ? https : http;
  // S2: X-Fleet-Task only when the named endpoint is allowlisted and AUTOPILOT_UPSTREAM_TASK_ID
  // is a ULID; a gateway endpoint with a set-but-invalid id sends nothing and warns once on stderr.
  const effectiveEndpoint = endpointName !== undefined
    ? endpointName
    : (process.env[FLEET_TASK_ENDPOINT_ENV] || '');
  const fleetTask = resolveFleetTask(process.env[FLEET_TASK_SOURCE_ENV], effectiveEndpoint);
  if (!fleetTask.ok) process.stderr.write(`${fleetTaskWarnLine('dispatch-anthropic-review')}\n`);

  return new Promise((resolve, reject) => {
    const req = transport.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
          authorization: `Bearer ${token}`,
          'anthropic-version': '2023-06-01',
          connection: 'close',
          ...(fleetTask.id ? { [FLEET_TASK_HEADER_NAME]: fleetTask.id } : {}),
        },
      },
      (res) => {
        const chunks = [];
        let responseBytes = 0;
        let responseClosed = false;
        const failResponse = (err) => {
          if (responseClosed) return;
          responseClosed = true;
          reject(err);
          req.destroy(err);
        };
        res.on('data', (chunk) => {
          if (responseClosed) return;
          responseBytes += chunk.length;
          if (responseBytes > MAX_RESPONSE_BYTES) {
            failResponse(new Error(`response exceeded ${MAX_RESPONSE_BYTES} bytes`));
            return;
          }
          chunks.push(chunk);
        });
        res.on('error', (err) => {
          failResponse(err);
        });
        res.on('aborted', () => {
          failResponse(new Error('response aborted'));
        });
        res.on('end', () => {
          if (responseClosed) return;
          responseClosed = true;
          const rawBody = Buffer.concat(chunks).toString('utf8');
          appendRawLog(rawLog, `[http_status=${res.statusCode}]\n`);
          appendRawLog(rawLog, redactForLog(rawBody, token));
          if (res.statusCode < 200 || res.statusCode >= 300) {
            reject(new Error(`HTTP ${res.statusCode}`));
            return;
          }
          let parsed;
          try {
            parsed = JSON.parse(rawBody);
          } catch (err) {
            reject(new Error(`unparseable JSON response: ${err.message}`));
            return;
          }
          resolve(parsed);
        });
      },
    );

    const timer = setTimeout(() => {
      req.destroy(new Error('timeout'));
    }, timeoutMs);
    req.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    req.on('close', () => clearTimeout(timer));
    req.write(payload);
    req.end();
  });
}

async function main() {
  const args = parseArgs(process.argv);
  if (args.error) {
    diePrecondition('', args.error);
  }
  if (args.help) {
    printHelp();
    process.exit(0);
  }

  const rawMode = !!args.raw;
  const model = args.model;
  const failPrecondition = (error) => {
    if (rawMode) {
      process.stderr.write(`${error}\n`);
      process.exit(2);
    }
    diePrecondition(model || '', error);
  };
  const failNoVerdict = (rawLog, error) => {
    if (rawMode) {
      appendRawLog(rawLog, `\n[dispatch-anthropic-review: ${error}]\n`);
      process.exit(1);
    }
    dieNoVerdict(model, rawLog, error);
  };

  if (!model) {
    failPrecondition('--model is required');
  }

  // 來源檔在席位記憶目錄或對話紀錄底下：不送外部引擎。lib/outbound-secret-scan.js 的
  // privateSourcePath（直接 require 的函式，見上方 outboundScan）；三個輸入檔路徑都查
  // （沒給的略過），命中走既有前置失敗（diePrecondition，error 含路徑）。
  // 檢查函式不在（掃描檔遺失或太舊）就不送，和其他五個入口一致。
  if (!outboundScan || typeof outboundScan.privateSourcePath !== 'function') {
    failPrecondition('outbound-secret-scan: privateSourcePath unavailable, source paths cannot be checked');
  }
  for (const _osp of [args.diffFile, args.specFile, args.promptFile]) {
    if (!_osp) continue;
    const _hit = outboundScan.privateSourcePath(_osp);
    if (_hit) {
      failPrecondition(`outbound-secret-scan: 來源檔在席位記憶目錄或對話紀錄底下，不送外部引擎：${_hit}`);
    }
  }

  // Check command-line overrides against the authoritative managed file BEFORE loading env
  // into process.env, so a refusal leaves the caller's environment untouched.
  const overrideEndpoint = args.endpoint || process.env[FLEET_TASK_ENDPOINT_ENV] || '';
  const overrideCheck = checkEndpointOverrides({
    baseUrl: args.baseUrl,
    model,
    endpoint: overrideEndpoint,
  });
  if (overrideCheck.rejected) {
    process.stderr.write(`endpoint_override_refused: ${(overrideCheck.keys || []).join(' ')}\n`);
    failPrecondition(overrideCheck.error || overrideCheck.reason || 'endpoint_override_refused');
  }
  // Declared lane and registered supplier, before credentials or any HTTP request.
  {
    const { preflight } = require('./lib/supplier-preflight');
    const { resolveReviewLane } = require('./lib/review-path-lane');
    const lane = resolveReviewLane({ lane: args.lane, repoDir: process.cwd() });
    const spendUrl = resolveBaseUrl(args.baseUrl);
    const sp = preflight({
      model,
      endpoint: args.endpoint || '',
      baseUrl: spendUrl,
      lane,
      // Skipping the lane and lane-gate steps requires the caller to say so: --no-exam-lane means
      // "confirmed general review, not an exam lane, and the caller ran its own precheck". An
      // unresolvable lane WITHOUT the flag is checked fail-closed (an unregistered private lane) —
      // the behavior before skip-lane inference existed. A lane that IS given keeps the full check
      // (--lane wins).
      skipLane: args.noExamLane === true && !lane,
    });
    if (!sp.ok) {
      process.stderr.write(`${sp.reason}\n`);
      const step = sp.step || 'supplier';
      if (rawMode) {
        process.stdout.write(`${JSON.stringify({ status: 'refused', reason: 'supplier_preflight', step })}\n`);
        process.exit(3);
      }
      emitResult({
        runner: RUNNER,
        model,
        status: 'refused',
        verdict: null,
        findings: '',
        no_finding_proof: null,
        raw_log: null,
        error: sp.reason,
        usage: null,
        reason: 'supplier_preflight',
        step,
      });
      process.exit(3);
    }
  }

  // Gate the actual outbound brief before credentials are read or a runner is spawned.
  const cn = cnGate.check({
    runner: RUNNER,
    model,
    endpoint: args.endpoint || process.env[FLEET_TASK_ENDPOINT_ENV] || '',
    files: [args.promptFile, args.specFile].filter(Boolean),
    cwd: process.cwd(),
  });
  if (!cn.allowed) failPrecondition(cn.line);

  // Populate endpoint credential env from the authoritative managed file or legacy
  // ~/.autopilot/endpoints.env after the supplier and CN prechecks, before token/base-url
  // resolution. Only a refusal caused by the authoritative file aborts; a rejected legacy
  // file keeps its historical best-effort behavior (existing env credentials may continue).
  const loadedEndpoints = loadEndpointsEnv();
  if (loadedEndpoints && loadedEndpoints.rejected && loadedEndpoints.endpointSource === 'managed') {
    failPrecondition(loadedEndpoints.error || loadedEndpoints.reason || 'endpoints_env_rejected');
  }

  if (rawMode && !args.promptFile) {
    failPrecondition('--raw requires --prompt-file');
  }
  // --prompt-file is the transport surface for the shell's nonce-wrapped prompt and is ONLY
  // valid with --raw. Without --raw it would feed an arbitrary prompt to this script's own
  // (echo-prone) parseVerdict — the exact class of gap the nonce protocol closes. Bind the two
  // flags: the only prompt-file path is the raw passthrough; the legacy standalone path stays
  // --diff-file-only. (depth-0 qc, gpt-5.5 anthropic-review MAJOR)
  if (args.promptFile && !rawMode) {
    failPrecondition('--prompt-file requires --raw (the standalone path builds its prompt from --diff-file)');
  }

  let prompt = '';
  if (args.promptFile) {
    const promptFile = readPromptFile(args.promptFile);
    if (promptFile.error) {
      failPrecondition(promptFile.error);
    }
    prompt = promptFile.text;
  } else {
    const diff = readDiffFile(args.diffFile);
    if (diff.error) {
      failPrecondition(diff.error);
    }
    prompt = buildPrompt(diff.text);
  }

  // The assembled prompt is exactly what postMessages will send — both the --diff-file
  // build and the --prompt-file passthrough land here — so this one point covers both
  // (--spec-file feeds cnGate only and is never sent, so it is not scanned here). Runs
  // after supplier-preflight and cnGate, before token resolution and the HTTP POST.
  // Secret categories only (no host-facts; see the header). The refusal carries the
  // first hit's line number and category, never the matched text.
  if (outboundScan && typeof outboundScan.scanText === 'function') {
    const hits = outboundScan.scanText(prompt);
    if (hits.length > 0) {
      failPrecondition(`outbound_secret：line ${hits[0].line}: ${hits[0].category}`);
    }
  } else {
    process.stderr.write('outbound-secret-scan unavailable (lib/outbound-secret-scan.js not loadable next to this copy); prompt sent unscanned\n');
  }

  if (!Number.isFinite(args.timeoutMs) || args.timeoutMs <= 0) {
    failPrecondition('--timeout-ms must be a positive integer');
  }
  if (!Number.isInteger(args.maxTokens) || args.maxTokens <= 0 || args.maxTokens > 200000) {
    failPrecondition('--max-tokens must be a positive integer no greater than 200000');
  }

  if (args.effortSupplied && !MESSAGES_EFFORT_WIRE_VALUES.includes(args.effort)) {
    failPrecondition(`--effort must be one of ${MESSAGES_EFFORT_WIRE_VALUES.join('|')} (got: ${args.effort || '<empty>'})`);
  }

  const baseUrl = resolveBaseUrl(args.baseUrl);
  const endpointName = args.endpoint || process.env[FLEET_TASK_ENDPOINT_ENV] || '';
  const baseUrlError = validateBaseUrl(baseUrl, endpointName);
  if (baseUrlError) {
    failPrecondition(baseUrlError);
  }
  const { token, error: tokenError } = resolveToken(baseUrl, args.tokenEnv);
  if (!token) {
    failPrecondition(tokenError);
  }
  const endpointUrl = resolveEndpointUrl(baseUrl);
  const rawLog = createRawLogPath();

  let responseBody;
  try {
    responseBody = await postMessages({
      endpointUrl,
      token,
      model,
      prompt,
      timeoutMs: args.timeoutMs,
      maxTokens: args.maxTokens,
      effort: args.effort,
      endpointName,
      rawLog,
    });
  } catch (err) {
    if (err && err.code === 'VISION_REFUSED') {
      diePrecondition(model, err.message);
    }
    const msg = redactForLog(err && err.message ? err.message : String(err), token);
    appendRawLog(rawLog, `\n[dispatch-anthropic-review: request failed — ${msg}]\n`);
    failNoVerdict(rawLog, `request failed: ${msg}`);
  }

  const text = extractResponseText(responseBody);
  if (!text && isTruncatedResponse(responseBody)) {
    const msg = `${OUTPUT_BUDGET_EXHAUSTED}: stop_reason=max_tokens with no text block `
      + `(output budget ${args.maxTokens} consumed by thinking) — fail-closed, NOT a pass; raise --max-tokens`;
    appendRawLog(rawLog, `\n[dispatch-anthropic-review: ${msg}]\n`);
    // Raw mode (the dispatch-review.sh transport) has no JSON channel: stderr is captured by the shell.
    if (rawMode) process.stderr.write(`${msg}\n`);
    failNoVerdict(rawLog, msg);
  }
  if (!text) {
    appendRawLog(rawLog, '\n[dispatch-anthropic-review: empty or unparseable model text]\n');
    failNoVerdict(rawLog, 'empty or unparseable model response text');
  }
  if (isTruncatedResponse(responseBody)) {
    appendRawLog(rawLog, '\n[dispatch-anthropic-review: response stopped at max_tokens]\n');
    failNoVerdict(rawLog, 'response stopped at max_tokens — fail-closed, NOT a pass');
  }

  appendRawLog(rawLog, `\n[extracted_text]\n${redactForLog(text, token)}\n`);
  if (rawMode) {
    process.stdout.write(text);
    process.exit(0);
  }
  const {
    verdict,
    findings,
    hasFindings,
    proofLineCount,
    noFindingProof,
    fieldAlias,
  } = parseVerdict(text);
  if (verdict !== 'SHIP-AS-IS' && verdict !== 'FIX-THEN-SHIP') {
    failNoVerdict(
      rawLog,
      'no parseable VERDICT line (empty capture or unparseable response) — fail-closed, NOT a pass',
    );
  }
  if (!hasFindings) {
    failNoVerdict(rawLog, 'missing parseable FINDINGS line — fail-closed, NOT a pass');
  }
  if (verdict === 'SHIP-AS-IS') {
    if (proofLineCount !== 1) {
      failNoVerdict(rawLog, 'SHIP-AS-IS requires exactly one anchored NO-FINDING-PROOF line');
    }
    if (!validateNoFindingProof(noFindingProof)) {
      failNoVerdict(
        rawLog,
        'NO-FINDING-PROOF must contain non-tautological checked, evidence, and conclusion fields',
      );
    }
  } else if (proofLineCount !== 0) {
    failNoVerdict(rawLog, 'FIX-THEN-SHIP must omit NO-FINDING-PROOF');
  }

  emitResult({
    runner: RUNNER,
    model,
    status: 'reviewed',
    verdict,
    findings: redactForLog(findings || 'none', token),
    no_finding_proof: verdict === 'SHIP-AS-IS'
      ? redactForLog(noFindingProof, token)
      : null,
    raw_log: rawLog,
    error: null,
    usage: null,
    fieldAlias,
  });
  process.exit(0);
}

main().catch((err) => {
  diePrecondition('', err && err.message ? err.message : String(err));
});
