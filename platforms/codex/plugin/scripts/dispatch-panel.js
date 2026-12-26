#!/usr/bin/env node
'use strict';

/*
 * dispatch-panel.js — parallel consultant barrier with fail-closed de-identification.
 *
 * Usage:
 *   node scripts/dispatch-panel.js --prompt-file F --seat <runner>:<model>[:<effort>] ... --out-dir D [--timeout 15m] [--author-cmd <path>] [--allow-same-family] [--fleet-task <id>] [--lane <name>] [--base-url <url>] [--dry-run]
 *
 * Flow (fail-closed before any disk write or model call):
 *   1. Read F once into memory; empty, binary, or unreadable -> exit 4.
 *   2. Run `fleet directory` (10 s timeout) to collect courier, member, and host names;
 *      non-zero exit, timeout, parse failure, or zero names -> exit 4.
 *   3. Scan in-memory prompt with `ar-redact.js`, `personal-data-redact.js` /
 *      `personal-data-patterns.js` (leak-guard host/LAN/email/home/secret rules), and
 *      the `fleet directory` identifier list; any hit, scanner error, or missing rule
 *      file -> exit 4, print rule ids only, write nothing, run zero seats.
 *   4. Resolve seats and refuse duplicate allowed families before writing; --allow-same-family warns and overrides.
 *      Only then: refuse a symlinked D, create or chmod D to 0700, write D/prompt.txt (0600).
 *   5. Per seat: resolve aliases, check `cn-model-dispatch-gate.js` + known runner/model/family;
 *      barred or unknown seats become {status:'barred'} in panel.json and are never spawned.
 *   6. Spawn `dispatch-author.sh` concurrently for allowed seats, each in a fresh empty 0700
 *      temp cwd with §2.5 scrubbed env (ANTHROPIC_BASE_URL, ANTHROPIC_MODEL,
 *      ANTHROPIC_DEFAULT_*, OPENAI_BASE_URL, OPENAI_API_BASE removed); output lands at
 *      D/<i>-<name>.out with <name> reduced to [a-z0-9.-].
 *      A failed or timed-out seat's engine output, when there is any, is kept at D/<i>-<name>.raw (raw_path).
 *      A failed or timed-out seat's stderr, when non-empty, is kept at D/<i>-<name>.stderr (stderr_path).
 *   7. Wait via `wait-dispatch-results.js`; write D/panel.json (schema autopilot.panel/1);
 *      print one summary line.
 *
 * Test seams:
 *   --author-cmd <path> / AUTOPILOT_DISPATCH_AUTHOR_BIN   override dispatch-author.sh
 *   AUTOPILOT_FLEET_BIN                                   override fleet binary (default: fleet on PATH)
 *   AUTOPILOT_WAIT_RESULTS_BIN                            override wait-dispatch-results.js
 *
 * Exit codes:
 *   0  panel.json written (all seats completed or timed out with complete:false)
 *   2  usage / CLI argument error
 *   3  supplier-preflight refused before any seat spawn (status refused,
 *      reason supplier_preflight, step). Lane is --lane, else AUTOPILOT_REVIEW_LANE,
 *      else the caller repo origin lane (same inference as dispatch-hetero.sh).
 *   4  fail-closed refusal (unreadable/empty prompt, fleet directory failure,
 *      de-identification hit or scanner/rule-file error, or symlinked --out-dir)
 *
 * Node >= 20.10, built-ins only.
 */

const crypto = require('crypto');
const fs = require('fs');
const { createEmitter } = require('./lib/agent-event-emit');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { findSameFamilyVote } = require('./lib/review-family-gate');

const { CLAUDE_CLI_ALIASES: SEAT_CLAUDE_ALIASES, isClaudeNativeModel } = require('./lib/seat-model-id');
const { readTrioSnapshot, renameModel, runnerDefaultModel } = require('./lib/model-pool');
const NONCQ_POOLS = require('./lib/noncq-pools.json');
const PACE_ROLES = require('./lib/routing-table').pace();

const SELF_DIR = __dirname;
const DEFAULT_TIMEOUT = '15m';
const FLEET_TIMEOUT_MS = 10000;
const EFFORTS = new Set(['default', 'low', 'medium', 'high', 'xhigh', 'max']);
const SUPPORTED_RUNNERS = new Set([
  'codex',
  'agy',
  'grok',
  'kimi',
  'cc-shim',
  'anthropic-compatible',
  'claude-native',
  'cursor',
]);
// The agy short names (older configs still spell them) no longer carry a literal
// default model: hydrogen is an implementer seat, carbon a reviewer seat, and the
// default comes from the fleet pool's runner_defaults via
// runnerDefaultModel('agy', <role>), renamed through the fleet table before output
// (Fleet-Task 01MAPY2SXRVQSA1C3FJ4W1CZZQ). The MODEL_ALIASES literals below stay
// only as the fallback for a fleet document that lists no agy runner_defaults.
const AGY_SHORT_NAME_ROLES = Object.freeze({ hydrogen: 'implementer', carbon: 'reviewer' });
const RUNNER_ALIASES = Object.freeze({
  'codex-cli': { runner: 'codex' },
  'grok-cli': { runner: 'grok' },
  agyclaude: { runner: 'agy' },
  hydrogen: { runner: 'agy', role: AGY_SHORT_NAME_ROLES.hydrogen },
  carbon: { runner: 'agy', role: AGY_SHORT_NAME_ROLES.carbon },
  glm: { runner: 'cc-shim', endpoint: 'glm' },
  minimax: { runner: 'cc-shim', endpoint: 'minimax' },
  deepseek: { runner: 'anthropic-compatible', endpoint: 'deepseek' },
  qwen_local: { runner: 'cc-shim', endpoint: 'qwen_local' },
});
const MODEL_ALIASES = Object.freeze({
  hydrogen: 'gemini-4-hydrogen-high',
  carbon: 'gemini-4-neon-high',
  astra: 'gpt-6.3-astra', // rollback: set back to 'gpt-6.2-astra'
});
const CLAUDE_CLI_ALIASES = new Set(SEAT_CLAUDE_ALIASES);
const ALLOWED_FAMILIES = new Set(['anthropic', 'openai', 'google', 'xai']);

// No single repo-wide JSON registry lists every non-CN (runner, model) pair:
// scripts/lib/noncq-pools.json + scripts/lib/routing-table.json (pace) cover pace-managed pools,
// scripts/lib/seat-model-id.js owns claude-native, and the entries below cover the remaining
// runner models from project-config-template/review-loop-config.md, check-context-window.js,
// data-class-policy.json, and lib/cursor-model.sh.
const SUPPLEMENTAL_MODELS_BY_RUNNER = Object.freeze({
  codex: [
    'gpt-6.3-astra',
    'gpt-6.2-astra', // rollback target named on the astra default above, accepted but not default
    'gpt-6-astra',
    'gpt-6.1-sol',
    'gpt-6-sol',
    'gpt-6-luna',
    'gpt-5.6-sol',
    'gpt-5.6-luna',
    'gpt-5.6-terra',
    'gpt-5.5',
    'gpt-5.4-mini',
    'gpt-5.3-codex-spark',
  ],
  agy: [
    'gemini-4-carbon-high',
    'gemini-4-carbon-medium',
    'gemini-4-carbon-low',
    'gemini-4-hydrogen-high',
    'gemini-4-hydrogen-medium',
    'gemini-4-hydrogen-low',
    'gemini-helium-low',
    'gemini-helium-medium',
    'gemini-helium-high',
    'gemini-helium-xhigh',
    'gemini-4-neon-high',
    'gemini-4-neon-medium',
    'gemini-4-neon-low',
    'claude-opus-5-5-medium',
    'claude-opus-5-5-high',
    'claude-opus-5-5-low',
    'claude-opus-5-5',
    'claude-sonnet-5-5',
    'claude-haiku-5-5',
  ],
  grok: [
    'grok-4.7',
    'grok-4.6',
    'grok-4.5',
    'grok-build',
    'grok-composer-2.5-fast',
  ],
  cursor: [
    'cursor-grok-4.6-low',
    'cursor-grok-4.6-medium',
    'cursor-grok-4.6-high',
    'cursor-grok-4.6-xhigh',
    'cursor-grok-4.6-low-fast',
    'cursor-grok-4.6-medium-fast',
    'cursor-grok-4.6-high-fast',
    'cursor-grok-4.6-xhigh-fast',
    'gpt-5.3-codex',
    'gpt-5.3-codex-low',
    'gpt-5.3-codex-high',
    'gpt-5.3-codex-xhigh',
    'gpt-5.3-codex-fast',
    'gpt-5.3-codex-low-fast',
    'gpt-5.3-codex-high-fast',
    'gpt-5.3-codex-xhigh-fast',
  ],
});

function buildKnownModelsByRunner() {
  const byRunner = new Map();
  const add = (runner, model) => {
    if (typeof runner !== 'string' || typeof model !== 'string') return;
    const r = runner.trim();
    const m = model.trim().toLowerCase();
    if (!r || !m) return;
    if (!byRunner.has(r)) byRunner.set(r, new Set());
    byRunner.get(r).add(m);
  };

  for (const entry of Object.values(NONCQ_POOLS || {})) {
    if (entry && typeof entry === 'object') add(entry.runner, entry.model);
  }
  for (const entry of Object.values((PACE_ROLES && PACE_ROLES.pools) || {})) {
    if (entry && typeof entry === 'object') add(entry.runner, entry.model);
  }
  for (const entry of ((PACE_ROLES && PACE_ROLES.fallback && PACE_ROLES.fallback.reviewer) || [])) {
    if (entry && typeof entry === 'object') add(entry.runner, entry.model);
  }
  const roleModels = (PACE_ROLES && PACE_ROLES.role_models) || {};
  for (const map of Object.values(roleModels)) {
    if (!map || typeof map !== 'object') continue;
    for (const [key, model] of Object.entries(map)) {
      const pool = Object.values(NONCQ_POOLS || {}).find((p) => p && p.key === key);
      if (pool) add(pool.runner, model);
    }
  }
  for (const [runner, models] of Object.entries(SUPPLEMENTAL_MODELS_BY_RUNNER)) {
    for (const model of models) add(runner, model);
  }
  return byRunner;
}

const KNOWN_MODELS_BY_RUNNER = buildKnownModelsByRunner();

function attachTrioReceipt(panelDoc) {
  const trio = readTrioSnapshot(process.env.AUTOPILOT_TRIO_SNAPSHOT);
  if (!trio) return;
  panelDoc.trio = {
    source: trio.source,
    version: trio.version,
    type: trio.type,
    seats: trio.seats,
  };
}

function snapshotTrioSeats() {
  const trio = readTrioSnapshot(process.env.AUTOPILOT_TRIO_SNAPSHOT);
  return trio ? trio.seats : [];
}

function isKnownModelForRunner(runner, model) {
  if (typeof runner !== 'string' || typeof model !== 'string') return false;
  const norm = model.trim().toLowerCase();
  if (!norm) return false;
  if (snapshotTrioSeats().some((seat) => seat && String(seat.runner) === runner && String(seat.model).trim().toLowerCase() === norm)) {
    return true;
  }
  if (runner === 'claude-native') return isClaudeNativeModel(norm);
  const models = KNOWN_MODELS_BY_RUNNER.get(runner);
  return Boolean(models && models.has(norm));
}

function usageText() {
  return 'usage: dispatch-panel.js --prompt-file F --seat <runner>:<model>[:<effort>] ... --out-dir D [--timeout 15m] [--author-cmd <path>] [--allow-same-family] [--fleet-task <id>] [--lane <name>] [--base-url <url>] [--dry-run]\n'
    + 'Lane defaults to AUTOPILOT_REVIEW_LANE or the caller repo origin (dispatch-hetero check-lane). supplier-preflight runs before any seat spawn; refusal exits 3.\n';
}

function fail(code, msg) {
  process.stderr.write(`dispatch-panel: ${msg}\n`);
  process.exit(code);
}

function parseTimeout(raw) {
  const s = String(raw || '').trim();
  const m = /^(\d+(?:\.\d+)?)(s|m|h)?$/i.exec(s);
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) return null;
  const unit = (m[2] || 's').toLowerCase();
  const mult = unit === 'h' ? 3600 : unit === 'm' ? 60 : 1;
  const secs = n * mult;
  const authorStr = m[2] ? `${m[1]}${unit}` : `${m[1]}s`;
  return { secs, authorStr };
}

function parseSeat(spec) {
  if (typeof spec !== 'string' || !spec) return null;
  const parts = spec.split(':');
  if (parts.length < 2) return null;
  const runner = parts[0].trim();
  if (!runner) return null;
  let model = '';
  let effort = '';
  if (parts.length === 2) {
    model = parts[1].trim();
  } else if (parts.length === 3) {
    model = parts[1].trim();
    effort = parts[2].trim();
  } else {
    const last = parts[parts.length - 1].trim();
    if (EFFORTS.has(last)) {
      effort = last;
      model = parts.slice(1, -1).join(':').trim();
    } else {
      model = parts.slice(1).join(':').trim();
    }
  }
  if (!model) return null;
  if (effort && !EFFORTS.has(effort)) return null;
  return { raw: spec, runner, model, effort };
}

function parseArgs(argv) {
  const opts = {
    promptFile: '',
    outDir: '',
    timeout: DEFAULT_TIMEOUT,
    authorCmd: process.env.AUTOPILOT_DISPATCH_AUTHOR_BIN || path.join(SELF_DIR, 'dispatch-author.sh'),
    seats: [],
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '-h' || a === '--help') {
      process.stdout.write(usageText());
      process.exit(0);
    }
    const next = () => {
      if (i + 1 >= argv.length) fail(2, `${a} requires a value`);
      i += 1;
      return argv[i];
    };
    if (a === '--prompt-file') opts.promptFile = next();
    else if (a === '--out-dir') opts.outDir = next();
    else if (a === '--timeout') opts.timeout = next();
    else if (a === '--author-cmd') opts.authorCmd = next();
    else if (a === '--fleet-task') opts.fleetTask = next();
    else if (a === '--lane') {
      const v = String(next()).trim();
      if (!v) fail(2, '--lane requires a non-empty value');
      opts.lane = v;
    }
    else if (a === '--base-url') opts.baseUrl = next();
    else if (a === '--allow-same-family') opts.allowSameFamily = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--seat') {
      const parsed = parseSeat(next());
      if (!parsed) fail(2, 'invalid --seat format (expected <runner>:<model>[:<effort>])');
      opts.seats.push(parsed);
    } else {
      fail(2, `unknown argument: ${a}`);
    }
  }
  if (!opts.promptFile) fail(2, '--prompt-file is required');
  if (!opts.outDir) fail(2, '--out-dir is required');
  if (opts.seats.length === 0) fail(2, 'at least one --seat is required');
  const parsedTimeout = parseTimeout(opts.timeout);
  if (!parsedTimeout) fail(2, `invalid --timeout value: ${opts.timeout}`);
  opts.timeoutSpec = parsedTimeout;
  return opts;
}

function readPromptOnce(promptFile) {
  let st;
  try {
    st = fs.statSync(promptFile);
  } catch (err) {
    fail(4, `unreadable prompt file (${err.code || err.message})`);
  }
  if (!st.isFile()) fail(4, 'prompt path is not a regular file');
  let buf;
  try {
    buf = fs.readFileSync(promptFile);
  } catch (err) {
    fail(4, `unreadable prompt file (${err.code || err.message})`);
  }
  if (buf.length === 0 || buf.includes(0)) fail(4, 'prompt file is empty or binary');
  const text = buf.toString('utf8');
  if (text.trim().length === 0) fail(4, 'prompt file is empty');
  return text;
}

const DIRECTORY_ID_KEYS = new Set([
  'member', 'courier', 'namespace', 'host', 'hostname', 'name', 'address', 'account',
]);
// 01MA9TWV05DSHPEXW4SCC672YY (2026-12-20 incident): whole-word matching of every
// directory name blocked ordinary design prompts containing role words like
// "pm", "lab", "ts", or "rollout-train" (also directory member/service names).
// Only true identifiers block now: full namespace/courier/member addresses and
// courier names (the host-account segment of the directory). Single-segment
// member and namespace names no longer block; hostnames, IPs, and emails keep
// their own leak-guard rules (unchanged).
const DIRECTORY_GENERIC_WORDS = new Set([
  'fleet', 'live', 'api', 'claude', 'grok', 'codex', 'agy', 'chatgpt', 'scoreboard',
]);
const DIRECTORY_NET_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}|(?<![0-9])(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)(?![0-9])/g;
const DIRECTORY_SKIP_KEYS = new Set([
  'labels', 'channels', 'message_kinds', 'state', 'liveness', 'schema',
  'courier_online', 'tasks',
]);
const DIRECTORY_CONTAINER_KEYS = new Set([
  'members', 'couriers', 'hosts', 'entries', 'directory', 'peers', 'nodes',
]);
const DIRECTORY_STRUCTURAL_KEYS = new Set([
  ...DIRECTORY_CONTAINER_KEYS,
  ...DIRECTORY_SKIP_KEYS,
  'info', 'declared', 'observed',
]);
// Fleet address shape (references/peer-addressing.md): ns/courier/member. An
// identifier matching this three-segment shape is a full address and blocks as
// a whole. The kind is recorded at extraction time from the field the value sat
// in ('courier' key, 'name'/'address' key); two-segment compounds are not full
// addresses and never block on their own.
const DIRECTORY_ADDRESS_RE = /^[^/\s]+\/[^/\s]+\/[^/\s]+/;
const BLOCKING_KINDS = new Set(['address', 'courier', 'net']);

// The one blocking predicate for the fleet-directory identifier list (exported
// for tests, used by scanInMemory). Only 'address' (full three-segment),
// 'courier' (the host-account segment), and 'net' (email/IPv4 found anywhere in
// the directory) block; 'name' (single-segment members, namespaces, hosts, map
// keys) never blocks — those are ordinary words in design prompts
// (01MA9TWV05DSHPEXW4SCC672YY). Negative control: matching every identifier
// whole-word here is the old behavior and blocks ordinary words.
function isFleetDirectoryIdentifier(text, identifiers) {
  for (const { name, kind } of identifiers || []) {
    if (!BLOCKING_KINDS.has(kind)) continue;
    const re = new RegExp(`(?<![A-Za-z0-9_])${escapeRe(name)}(?![A-Za-z0-9_])`, 'i');
    if (re.test(text)) return true;
  }
  return false;
}

// Returns [{ name, kind }] with kind 'address' | 'courier' | 'net' | 'name'.
// The kind records where the value sat (a three-segment value, a 'courier'
// field, an email/IPv4 hit, or anything else) so isFleetDirectoryIdentifier can
// block only true identifiers; 'name' entries are recorded but never block.
function extractDirectoryIdentifiers(doc) {
  if (doc === null || typeof doc !== 'object') return null;
  const entries = new Map(); // name -> strongest kind seen
  const rank = { name: 0, courier: 1, address: 2, net: 3 };
  const add = (val, kind) => {
    if (typeof val !== 'string') return;
    const s = val.trim();
    if (s.length < 2) return;
    const prev = entries.get(s);
    if (prev === undefined || rank[kind] > rank[prev]) entries.set(s, kind);
    // Split only legacy '@' compositions (member@courier); slash-composed
    // addresses stay whole so their segments never become bare identifiers.
    if (!s.includes('/') && s.includes('@')) {
      for (const seg of s.split('@')) {
        const part = seg.trim();
        if (part.length >= 2 && !entries.has(part)) entries.set(part, 'name');
      }
    }
  };
  const visit = (node, allowStringItems = false) => {
    if (Array.isArray(node)) {
      for (const item of node) {
        if (allowStringItems && typeof item === 'string') add(item, 'name');
        else visit(item);
      }
      return;
    }
    if (!node || typeof node !== 'object') return;
    for (const [k, v] of Object.entries(node)) {
      const lower = k.toLowerCase();
      if (DIRECTORY_SKIP_KEYS.has(lower)) continue;
      if (DIRECTORY_ID_KEYS.has(lower)) {
        if (typeof v === 'string') {
          add(v, DIRECTORY_ADDRESS_RE.test(v.trim()) ? 'address' : lower === 'courier' ? 'courier' : 'name');
        } else if (v && typeof v === 'object') visit(v, true);
        continue;
      }
      if (DIRECTORY_CONTAINER_KEYS.has(lower) && v && typeof v === 'object' && !Array.isArray(v)) {
        for (const [mapKey, mapVal] of Object.entries(v)) {
          if (!DIRECTORY_STRUCTURAL_KEYS.has(mapKey.toLowerCase()) && !Array.isArray(mapVal)) {
            add(mapKey, 'name');
          }
          if (mapVal && typeof mapVal === 'object') visit(mapVal);
        }
        continue;
      }
      if (v && typeof v === 'object') visit(v, DIRECTORY_CONTAINER_KEYS.has(lower));
    }
  };
  visit(doc, true);
  // Emails and IPv4 addresses are identifiers wherever they sit, skipped subtrees included.
  for (const hit of JSON.stringify(doc).match(DIRECTORY_NET_RE) || []) add(hit, 'net');
  const out = [];
  for (const [name, kind] of entries) {
    if (DIRECTORY_GENERIC_WORDS.has(name)) continue;
    out.push({ name, kind });
  }
  return out;
}

function loadFleetIdentifiers() {
  const fleetBin = process.env.AUTOPILOT_FLEET_BIN || 'fleet';
  let res = spawnSync(fleetBin, ['directory', '--json'], {
    encoding: 'utf8',
    timeout: FLEET_TIMEOUT_MS,
    maxBuffer: 8 * 1024 * 1024,
  });
  if (!res.error && res.status !== 0 && /--json/i.test(res.stderr || '')) {
    res = spawnSync(fleetBin, ['directory'], {
      encoding: 'utf8',
      timeout: FLEET_TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
    });
  }
  if (res.error) {
    fail(4, `fleet directory failed (${res.error.code || res.error.message})`);
  }
  if (res.status !== 0) {
    fail(4, `fleet directory exited ${res.status}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(String(res.stdout || '').trim());
  } catch {
    fail(4, 'fleet directory output is not valid JSON');
  }
  const ids = extractDirectoryIdentifiers(parsed);
  if (!ids || ids.length === 0) {
    fail(4, 'fleet directory returned zero identifiers');
  }
  return ids;
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function scanInMemory(promptText, identifiers) {
  const ruleIds = new Set();
  try {
    const ar = require('./ar-redact');
    const personalRedact = require('./lib/personal-data-redact');
    const patterns = require('./lib/personal-data-patterns');

    const arRes = ar.sanitize([{ text: promptText }], undefined, false);
    if (!arRes || !arRes.counts || typeof arRes.counts !== 'object') {
      throw new Error('ar-redact returned invalid result');
    }
    for (const [k, n] of Object.entries(arRes.counts)) {
      if (n > 0) ruleIds.add(k);
    }

    const prRes = personalRedact.redactText(promptText);
    if (!prRes || !Array.isArray(prRes.hits)) {
      throw new Error('redact-personal returned invalid result');
    }
    for (const h of prRes.hits) {
      if (h && (h.kind || h.category)) ruleIds.add(h.kind || h.category);
    }

    const patternHits = patterns.findAll(promptText);
    if (!Array.isArray(patternHits)) {
      throw new Error('personal-data-patterns returned invalid result');
    }
    for (const h of patternHits) {
      if (h && (h.kind || h.category)) ruleIds.add(h.kind || h.category);
    }
  } catch (err) {
    fail(4, `scanner_error (${err && err.code ? err.code : 'scanner_failed'})`);
  }

  // 01MA9TWV05DSHPEXW4SCC672YY: block via the one predicate — full three-segment
  // addresses, courier names, and emails/IPv4; bare single-segment names pass.
  if (isFleetDirectoryIdentifier(promptText, identifiers)) {
    ruleIds.add('fleet_directory_identifier');
  }

  if (ruleIds.size > 0) {
    fail(4, `blocked by rules: ${[...ruleIds].sort().join(', ')}`);
  }
}

function prepareOutDirAndPrompt(rawOutDir, promptText) {
  const outDir = path.resolve(rawOutDir);
  let st = null;
  try {
    st = fs.lstatSync(outDir);
  } catch (err) {
    if (!err || err.code !== 'ENOENT') fail(4, `cannot inspect out-dir (${err.code || err.message})`);
  }
  if (st) {
    if (st.isSymbolicLink()) fail(4, 'out-dir must not be a symbolic link');
    if (!st.isDirectory()) fail(4, 'out-dir exists and is not a directory');
    try {
      fs.chmodSync(outDir, 0o700);
    } catch (err) {
      fail(4, `cannot chmod out-dir (${err.code || err.message})`);
    }
  } else {
    try {
      fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
      fs.chmodSync(outDir, 0o700);
    } catch (err) {
      fail(4, `cannot create out-dir (${err.code || err.message})`);
    }
  }
  const verify = fs.lstatSync(outDir);
  if (verify.isSymbolicLink() || !verify.isDirectory()) {
    fail(4, 'out-dir is invalid after creation');
  }

  const promptPath = path.join(outDir, 'prompt.txt');
  let pSt = null;
  try {
    pSt = fs.lstatSync(promptPath);
  } catch { /* absent */ }
  if (pSt && pSt.isSymbolicLink()) fail(4, 'prompt.txt must not be a symbolic link');
  fs.writeFileSync(promptPath, promptText, { mode: 0o600 });
  fs.chmodSync(promptPath, 0o600);
  return { outDir, promptPath };
}

function resolveSeat(parsedSeat, promptPath, cwd = path.dirname(promptPath)) {
  const cnGate = require('./lib/cn-model-dispatch-gate');
  const rawRunner = parsedSeat.runner;
  const alias = Object.prototype.hasOwnProperty.call(RUNNER_ALIASES, rawRunner.toLowerCase())
    ? RUNNER_ALIASES[rawRunner.toLowerCase()]
    : null;
  const runner = alias ? alias.runner : rawRunner;
  const endpoint = (alias && alias.endpoint) || parsedSeat.endpoint || runner;
  const rawModel = parsedSeat.model;
  let model = rawModel;
  if (rawModel.toLowerCase() === 'astra') {
    const fromFeed = snapshotTrioSeats().find((seat) => seat && seat.seat === 'astra' && seat.model);
    model = fromFeed ? String(fromFeed.model) : (MODEL_ALIASES.astra || rawModel);
  } else {
    const short = rawModel.toLowerCase();
    if (AGY_SHORT_NAME_ROLES[short]) {
      // Fleet pool default for the short name's role, renamed through the fleet
      // table; the MODEL_ALIASES literal only covers a fleet doc without agy.
      model = renameModel('agy', runnerDefaultModel('agy', AGY_SHORT_NAME_ROLES[short]) || MODEL_ALIASES[short]).model;
    } else {
      const modelAlias = MODEL_ALIASES[short];
      model = modelAlias || rawModel;
    }
  }

  if (!SUPPORTED_RUNNERS.has(runner)) {
    return { allowed: false, runner, model, endpoint, effort: parsedSeat.effort, reason: 'unknown_runner' };
  }

  let family = cnGate.familyOf(runner, model, endpoint);
  if (family === 'unknown' && runner === 'claude-native' && CLAUDE_CLI_ALIASES.has(model.toLowerCase())) {
    family = 'anthropic';
  }

  let gateRes;
  try {
    gateRes = cnGate.check({
      runner,
      model,
      endpoint,
      files: [promptPath],
      env: process.env,
      cwd,
    });
  } catch {
    return { allowed: false, runner, model, endpoint, effort: parsedSeat.effort, reason: 'cn_gate_error' };
  }

  if (!gateRes || !gateRes.allowed) {
    return {
      allowed: false,
      runner,
      model,
      endpoint,
      effort: parsedSeat.effort,
      reason: (gateRes && gateRes.cls) || 'barred',
    };
  }
  if (!ALLOWED_FAMILIES.has(family)) {
    return { allowed: false, runner, model, endpoint, effort: parsedSeat.effort, reason: 'unknown_or_barred_family' };
  }
  if (!isKnownModelForRunner(runner, model)) {
    return { allowed: false, runner, model, endpoint, effort: parsedSeat.effort, reason: 'unknown_model' };
  }
  return { allowed: true, runner, model, endpoint: (alias && alias.endpoint) || parsedSeat.endpoint || '', effort: parsedSeat.effort, family };
}

function sanitizeOutName(model) {
  const reduced = String(model || '')
    .toLowerCase()
    .replace(/[^a-z0-9.-]+/g, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/^[.-]+|[.-]+$/g, '');
  return reduced || 'seat';
}

// Claude Code sets CLAUDECODE=1. resolve-dispatch.sh / dispatch-panel.js /
// hetero-panel.sh had no chair-harness probe, so this env var is the chair test.
function chairIsClaudeHarness(env = process.env) {
  return String(env.CLAUDECODE || '') === '1';
}

function isClaudeFamilySeat(resolved) {
  if (!resolved || !resolved.allowed) return false;
  if (resolved.runner === 'claude-native') return true;
  if (resolved.family === 'anthropic') return true;
  return isClaudeNativeModel(resolved.model);
}

function agentModelFor(model) {
  const m = String(model || '').toLowerCase();
  if (m === 'fable' || m.startsWith('claude-fable')) return 'fable';
  if (m === 'opus' || m.startsWith('claude-opus')) return 'opus';
  if (m === 'sonnet' || m.startsWith('claude-sonnet')) return 'sonnet';
  if (m === 'haiku' || m.startsWith('claude-haiku')) return 'haiku';
  return 'none';
}

function inSessionRouteLine(model, effort, promptPath, outPath) {
  const eff = effort ? String(effort) : 'unset';
  return `route=in-session-agent model=${model} effort=${eff} agent_model=${agentModelFor(model)} exact=unverified prompt=${promptPath} out=${outPath}`;
}

// Chair Agent dispatch of the printed prompt= path is gated by dispatch-model-guard:
// first non-blank line must be Engine:, and opus/fable still need Model-Reason in the
// first 8 lines. trio-seat stays in that window as a routing hint, never as line 1.
const SELF_REPORT_INSTRUCTION = '回覆檔最後一行請寫：actual_model: <你在自己系統資訊中看到的完整型號 ID>；不知道就寫 actual_model: unknown。';
const ACTUAL_MODEL_LINE_RE = /^[ \t]*actual_model[ \t]*:[ \t]*(.*?)[ \t]*$/i;

function rewriteInSessionSeatBrief(existing, model) {
  const raw = String(existing == null ? '' : existing);
  const lines = raw.split('\n');
  let firstIdx = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].trim().length > 0) {
      firstIdx = i;
      break;
    }
  }
  if (firstIdx < 0 || !/^Engine:/.test(lines[firstIdx])) {
    lines.unshift(`Engine: ${model}`);
  }
  const head = lines.slice(0, 8);
  const inserts = [];
  if (!head.some((line) => /^trio-seat:/.test(line))) inserts.push(`trio-seat: ${model}`);
  if (!head.some((line) => /^Model-Reason:[ \t]*\S/.test(line))) {
    inserts.push(`Model-Reason: hetero-panel in-session ${model} seat`);
  }
  if (inserts.length > 0) lines.splice(1, 0, ...inserts);
  let brief = lines.join('\n');
  if (!brief.includes(SELF_REPORT_INSTRUCTION)) {
    const base = brief.endsWith('\n') ? brief : `${brief}\n`;
    brief = `${base}\n${SELF_REPORT_INSTRUCTION}\n`;
  }
  return brief;
}

function extractActualModelLine(text) {
  const raw = String(text == null ? '' : text);
  const lines = raw.split('\n');
  let lastIdx = -1;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (lines[i].trim().length > 0) {
      lastIdx = i;
      break;
    }
  }
  if (lastIdx < 0) return { found: false, actual: '', cleaned: raw };
  const m = ACTUAL_MODEL_LINE_RE.exec(lines[lastIdx]);
  if (!m) return { found: false, actual: '', cleaned: raw };
  const actual = m[1].trim();
  const kept = lines.slice();
  kept.splice(lastIdx, 1);
  return { found: true, actual, cleaned: kept.join('\n') };
}

function normalizeModelForCompare(value) {
  return String(value == null ? '' : value)
    .trim()
    .replace(/(?:\s*\[[^\]]*\])+\s*$/, '')
    .trim()
    .toLowerCase();
}

function analyzeSeatModelReport(record, expectedModel) {
  let found = false;
  let reported = '';
  if (record && record.status === 'ok' && typeof record.out_path === 'string' && record.out_path) {
    try {
      const raw = fs.readFileSync(record.out_path, 'utf8');
      const parsed = extractActualModelLine(raw);
      found = parsed.found;
      reported = parsed.actual;
      if (found) {
        const cleanPath = record.out_path.replace(/\.out$/, '.verdict.out');
        const target = cleanPath === record.out_path ? `${record.out_path}.verdict` : cleanPath;
        writeAtomic(target, parsed.cleaned, 0o600);
        record.out_path = target;
        record.bytes = Buffer.byteLength(parsed.cleaned, 'utf8');
      }
    } catch {
      found = false;
      reported = '';
    }
  }
  const value = String(reported || '').trim();
  const hasActual = found && value !== '' && value.toLowerCase() !== 'unknown';
  let modelResult = 'unreported';
  if (hasActual) {
    const expectedNorm = normalizeModelForCompare(expectedModel);
    const actualNorm = normalizeModelForCompare(value);
    modelResult = expectedNorm && actualNorm && expectedNorm === actualNorm ? 'match' : 'mismatch';
  }
  record.expected_model = expectedModel || null;
  record.actual_model = hasActual ? value : null;
  record.model_result = modelResult;
  return { actual: hasActual ? value : 'none', result: modelResult };
}

function reportSeatModel(record, expectedModel, print) {
  const expected = expectedModel || 'none';
  const verdict = analyzeSeatModelReport(record, expectedModel);
  if (print && record && record.status === 'ok') {
    const seat = record.seat || '';
    process.stdout.write(
      `seat-model seat=${seat} expected=${expected} actual=${verdict.actual} result=${verdict.result} source=self_report\n`,
    );
    if (verdict.result === 'mismatch') {
      process.stderr.write(
        `dispatch-panel: 警告：seat=${seat} 回報型號 ${verdict.actual} 與指定型號 ${expected} 不符\n`,
      );
    }
  }
  return verdict;
}

function safeOutPath(outDir, index, model) {
  const fileName = `${index}-${sanitizeOutName(model)}.out`;
  const target = path.resolve(outDir, fileName);
  const rel = path.relative(outDir, target);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    fail(4, 'output path escaped out-dir');
  }
  return target;
}

function buildChildEnv() {
  const env = { ...process.env };
  delete env.ANTHROPIC_BASE_URL;
  delete env.ANTHROPIC_MODEL;
  delete env.OPENAI_BASE_URL;
  delete env.OPENAI_API_BASE;
  // Quiet would suppress the manifest stderr line the timeout raw-log path reads.
  delete env.DISPATCH_QUIET;
  for (const key of Object.keys(env)) {
    if (key.startsWith('ANTHROPIC_DEFAULT_')) delete env[key];
  }
  return env;
}

function redactSeatError(rawLine) {
  if (!rawLine) return '';
  let text = String(rawLine);
  try {
    const ar = require('./ar-redact');
    const arRes = ar.sanitize([{ text }], undefined, false);
    if (arRes && Array.isArray(arRes.messages) && arRes.messages[0] && typeof arRes.messages[0].text === 'string') {
      text = arRes.messages[0].text;
    }
  } catch { /* best-effort redaction */ }
  try {
    const personalRedact = require('./lib/personal-data-redact');
    const prRes = personalRedact.redactText(text);
    if (prRes && typeof prRes.text === 'string') {
      text = prRes.text;
    }
  } catch { /* best-effort redaction */ }
  return text.slice(0, 200);
}

function writeAtomic(filePath, content, mode = 0o600) {
  const dir = path.dirname(filePath);
  const tmp = path.join(dir, `.${path.basename(filePath)}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  fs.writeFileSync(tmp, content, { mode });
  fs.chmodSync(tmp, mode);
  fs.renameSync(tmp, filePath);
}

function extractSeatOutput(stdoutBuf) {
  const text = stdoutBuf.toString('utf8');
  const trimmed = text.trim();
  if (trimmed.startsWith('{')) {
    let obj = null;
    let isJson = false;
    try {
      obj = JSON.parse(trimmed);
      isJson = true;
    } catch {
      isJson = false;
    }
    if (isJson && obj && typeof obj === 'object' && typeof obj.status === 'string'
        && (Object.prototype.hasOwnProperty.call(obj, 'raw_log') || obj.status === 'authored')) {
      if (obj.status !== 'authored') {
        // Failed seats keep whatever the engine said (e.g. an unframed answer, status truncated).
        let rawBuf = Buffer.alloc(0);
        try {
          if (fs.statSync(obj.raw_log).isFile()) rawBuf = fs.readFileSync(obj.raw_log);
        } catch { /* no raw log (precondition failures have none) */ }
        return { envelopeOk: false, bytesBuf: Buffer.alloc(0), rawBuf };
      }
      if (typeof obj.raw_log !== 'string' || obj.raw_log.trim() === '') {
        return { envelopeOk: false, bytesBuf: Buffer.alloc(0) };
      }
      try {
        const st = fs.statSync(obj.raw_log);
        if (!st.isFile()) return { envelopeOk: false, bytesBuf: Buffer.alloc(0) };
        const bytesBuf = fs.readFileSync(obj.raw_log);
        if (!bytesBuf || bytesBuf.length === 0) return { envelopeOk: false, bytesBuf: Buffer.alloc(0) };
        return { envelopeOk: true, bytesBuf };
      } catch {
        return { envelopeOk: false, bytesBuf: Buffer.alloc(0) };
      }
    }
  }
  return { envelopeOk: true, bytesBuf: stdoutBuf };
}

function spawnWaitResults(waitBin, resultsDir, expectKeys, timeoutSecs, ack = false) {
  return new Promise((resolve, reject) => {
    const args = [waitBin, '--results-dir', resultsDir, '--timeout', String(timeoutSecs), '--poll', '0.1', '--json'];
    for (const k of expectKeys) args.push('--expect', k);
    if (ack) args.push('--ack');
    const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    const errChunks = [];
    child.stdout.on('data', (d) => chunks.push(d));
    child.stderr.on('data', (d) => errChunks.push(d));
    child.on('error', (err) => reject(err));
    child.on('close', (code) => {
      const stdout = Buffer.concat(chunks).toString('utf8');
      const stderr = Buffer.concat(errChunks).toString('utf8');
      if (code !== 0 && code !== 1) {
        reject(new Error(`wait-dispatch-results exited ${code}: ${stderr.trim()}`));
        return;
      }
      try {
        resolve(JSON.parse(stdout));
      } catch (err) {
        reject(new Error(`wait-dispatch-results invalid JSON: ${err.message}`));
      }
    });
  });
}

async function runPanel(opts, outDir, promptPath) {
  const waitBin = process.env.AUTOPILOT_WAIT_RESULTS_BIN || path.join(SELF_DIR, 'wait-dispatch-results.js');
  let resultsDir;
  const runId = `panel-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;

  const tempDirs = new Set();
  const activeChildren = new Map();
  const timedOutKeys = new Set();
  let cleaned = false;

  const killChildTree = (child, sig) => {
    if (!child || !child.pid) return;
    try { process.kill(-child.pid, sig); } catch { /* not group leader or gone */ }
    try { child.kill(sig); } catch { /* already gone */ }
  };

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    for (const child of activeChildren.values()) {
      killChildTree(child, 'SIGKILL');
    }
    activeChildren.clear();
    for (const d of tempDirs) {
      try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  };

  const onSig = (sig) => {
    cleanup();
    process.exit(sig === 'SIGINT' ? 130 : 143);
  };
  process.once('exit', cleanup);
  process.once('SIGINT', onSig);
  process.once('SIGTERM', onSig);

  try {
    resultsDir = path.join(outDir, `${runId}.results`);
    fs.mkdirSync(resultsDir, { mode: 0o700 });
    fs.chmodSync(resultsDir, 0o700);
    const resolvedSeats = opts.seats.map((s) => {
      const seatCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-panel-cwd-'));
      fs.chmodSync(seatCwd, 0o700);
      tempDirs.add(seatCwd);
      const seatPrompt = path.join(seatCwd, 'brief.md');
      fs.copyFileSync(promptPath, seatPrompt);
      fs.chmodSync(seatPrompt, 0o600);
      return { parsed: s, seatCwd, seatPrompt, resolved: resolveSeat(s, seatPrompt, seatCwd) };
    });

    const childEnv = buildChildEnv();
    const expectKeys = [];
    const seatKeyMap = new Map();
    const seatMeta = [];

    for (let i = 0; i < resolvedSeats.length; i += 1) {
      const { parsed, resolved, seatCwd, seatPrompt } = resolvedSeats[i];
      if (!resolved.allowed) {
        seatMeta.push({
          index: i,
          barred: true,
          useInSession: false,
          expectedModel: resolved.model,
          record: {
            seat: parsed.raw,
            status: 'barred',
            rc: null,
            out_path: null,
            bytes: 0,
          },
        });
        continue;
      }

      const stage = `seat-${i}`;
      const expectKey = `${runId}.${stage}`;
      expectKeys.push(expectKey);

      const outPath = safeOutPath(outDir, i, resolved.model);
      const useInSession = chairIsClaudeHarness() && isClaudeFamilySeat(resolved);
      if (useInSession) {
        const existing = fs.readFileSync(seatPrompt, 'utf8');
        const rewritten = rewriteInSessionSeatBrief(existing, resolved.model);
        if (rewritten !== existing) {
          fs.writeFileSync(seatPrompt, rewritten, { mode: 0o600 });
        }
        process.stdout.write(`${inSessionRouteLine(resolved.model, resolved.effort, path.resolve(seatPrompt), outPath)}\n`);
      }

      if (opts.dryRun) {
        seatMeta.push({
          index: i,
          barred: false,
          useInSession,
          expectedModel: resolved.model,
          record: {
            seat: parsed.raw,
            status: 'dry-run',
            rc: 0,
            out_path: outPath,
            bytes: 0,
          },
        });
        continue;
      }

      const resultFile = path.join(resultsDir, `${expectKey}.result.json`);
      const exitFile = path.join(resultsDir, `${expectKey}.exit`);
      const outChunks = [];
      const errChunks = [];
      seatKeyMap.set(expectKey, { index: i, seat: parsed.raw, outPath, errChunks });
      seatMeta.push({ index: i, barred: false, useInSession, expectKey, seat: parsed.raw, expectedModel: resolved.model });

      let child;
      if (useInSession) {
        const waiter = `
'use strict';
const fs = require('fs');
const outPath = process.argv[1];
const resultFile = process.argv[2];
const exitFile = process.argv[3];
const seat = process.argv[4];
function writeAtomic(filePath, content) {
  const tmp = filePath + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, filePath);
}
function land() {
  let st;
  try { st = fs.statSync(outPath); } catch { return false; }
  if (!st.isFile()) return false;
  let buf;
  try { buf = fs.readFileSync(outPath); } catch { return false; }
  if (buf.length === 0) return false;
  const record = {
    seat,
    status: 'ok',
    rc: 0,
    out_path: outPath,
    bytes: buf.length,
  };
  writeAtomic(resultFile, JSON.stringify(record) + '\\n');
  writeAtomic(exitFile, String(record.rc));
  process.exit(record.rc);
}
if (!land()) fs.watchFile(outPath, { interval: 100 }, () => { land(); });
`;
        child = spawn(process.execPath, ['-e', waiter, outPath, resultFile, exitFile, parsed.raw], {
          cwd: seatCwd,
          env: childEnv,
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } else {
        const args = [
          '--runner', resolved.runner,
          '--model', resolved.model,
          '--prompt-file', seatPrompt,
          '--timeout', opts.timeoutSpec.authorStr,
        ];
        // Seats run in a non-git temp cwd, so the author's Fleet-Task gate cannot see the caller's task.
        if (opts.fleetTask) args.push('--fleet-task', opts.fleetTask);
        if (resolved.effort) args.push('--effort', resolved.effort);
        if (resolved.endpoint) args.push('--endpoint', resolved.endpoint);
        child = spawn(opts.authorCmd, args, {
          cwd: seatCwd,
          env: childEnv,
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      }
      activeChildren.set(expectKey, child);
      child.stdout.on('data', (d) => outChunks.push(d));
      child.stderr.on('data', (d) => errChunks.push(d));

      let settled = false;
      const finishSeat = (code) => {
        if (settled) return;
        settled = true;
        activeChildren.delete(expectKey);
        if (cleaned || timedOutKeys.has(expectKey)) return;
        if (useInSession) {
          if (fs.existsSync(resultFile) && fs.existsSync(exitFile)) return;
          const rc = typeof code === 'number' ? code : 1;
          const record = {
            seat: parsed.raw,
            status: 'failed',
            rc,
            out_path: null,
            bytes: 0,
          };
          writeAtomic(resultFile, JSON.stringify(record) + '\n', 0o600);
          writeAtomic(exitFile, String(rc), 0o600);
          return;
        }
        const rc = typeof code === 'number' ? code : 1;
        const { envelopeOk, bytesBuf, rawBuf } = extractSeatOutput(Buffer.concat(outChunks));
        const ok = rc === 0 && envelopeOk;
        let finalOutPath = null;
        let finalBytes = 0;
        if (ok) {
          writeAtomic(outPath, bytesBuf, 0o600);
          finalOutPath = outPath;
          finalBytes = bytesBuf.length;
        }
        const record = {
          seat: parsed.raw,
          status: ok ? 'ok' : 'failed',
          rc,
          out_path: finalOutPath,
          bytes: finalBytes,
        };
        if (!ok) {
          if (rawBuf && rawBuf.length > 0) {
            record.raw_path = outPath.replace(/\.out$/, '.raw');
            writeAtomic(record.raw_path, rawBuf, 0o600);
          }
          const errBuf = Buffer.concat(errChunks);
          if (errBuf.length > 0) {
            record.stderr_path = outPath.replace(/\.out$/, '.stderr');
            writeAtomic(record.stderr_path, errBuf, 0o600);
          }
          const rawErr = errBuf.toString('utf8');
          const nonEmptyLines = rawErr.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0);
          const errMarkerRe = /^(?:error|fatal|err!|dispatch-author)\b[:\s]?/i;
          const markerLine = [...nonEmptyLines].reverse().find((l) => errMarkerRe.test(l));
          const chosenLine = markerLine || nonEmptyLines[nonEmptyLines.length - 1] || '';
          if (chosenLine) {
            record.error = redactSeatError(chosenLine.slice(0, 300));
          }
        }
        writeAtomic(resultFile, JSON.stringify(record) + '\n', 0o600);
        writeAtomic(exitFile, String(rc), 0o600);
      };

      child.on('error', () => finishSeat(1));
      child.on('close', (code) => finishSeat(code));
    }

    if (opts.dryRun) {
      const finalSeats = seatMeta.map((m) => {
        if (m.useInSession) reportSeatModel(m.record, m.expectedModel, false);
        return m.record;
      });
      const panelDoc = {
        schema: 'autopilot.panel/1',
        seats: finalSeats,
        complete: true,
        dry_run: true,
      };
      attachTrioReceipt(panelDoc);
      const panelPath = path.join(outDir, 'panel.json');
      writeAtomic(panelPath, JSON.stringify(panelDoc, null, 2) + '\n', 0o600);
      process.stdout.write(`panel: dry-run ${finalSeats.length} seats -> ${panelPath}\n`);
      return;
    }

    let waitResult = { complete: true, done: [], missing: [] };
    if (expectKeys.length > 0) {
      waitResult = await spawnWaitResults(waitBin, resultsDir, expectKeys, opts.timeoutSpec.secs);
    }

    const missingSet = new Set(Array.isArray(waitResult.missing) ? waitResult.missing : []);
    for (const key of missingSet) {
      timedOutKeys.add(key);
      const child = activeChildren.get(key);
      if (child) {
        killChildTree(child, 'SIGTERM');
        setTimeout(() => killChildTree(child, 'SIGKILL'), 200).unref();
      }
    }

    const finalSeats = seatMeta.map((m) => {
      if (m.barred || m.record) return m.record;
      if (missingSet.has(m.expectKey)) {
        const record = {
          seat: m.seat,
          status: 'timeout',
          rc: null,
          out_path: null,
          bytes: 0,
        };
        const mapped = seatKeyMap.get(m.expectKey);
        const errBuf = mapped ? Buffer.concat(mapped.errChunks) : Buffer.alloc(0);
        if (mapped && errBuf.length > 0) {
          record.stderr_path = mapped.outPath.replace(/\.out$/, '.stderr');
          writeAtomic(record.stderr_path, errBuf, 0o600);
        }
        const rawErr = errBuf.toString('utf8');
        const line = rawErr.split(/\r?\n/).find((l) => l.startsWith('dispatch-author: '));
        const mm = line && line.match(/^dispatch-author: run_id=\S+ manifest=(.*) \(watch: scripts\/dispatch-status\.js --run \S+\)$/);
        if (mm && mm[1] !== 'none') {
          try {
            const manifest = JSON.parse(fs.readFileSync(mm[1], 'utf8'));
            let logPath = manifest.log_path;
            // codex writes stdout only when it finishes; its in-progress transcript is on stderr (aux_log).
            if (manifest.log_format === 'codex-chrome' && manifest.aux_log && fs.statSync(logPath).size === 0) {
              logPath = manifest.aux_log;
            }
            const st = fs.statSync(logPath);
            if (st.isFile() && st.size > 0) {
              record.raw_path = mapped.outPath.replace(/\.out$/, '.raw');
              writeAtomic(record.raw_path, fs.readFileSync(logPath), 0o600);
            }
          } catch { /* missing manifest or log: leave the timeout record unchanged */ }
        }
        return record;
      }
      const rf = path.join(resultsDir, `${m.expectKey}.result.json`);
      return JSON.parse(fs.readFileSync(rf, 'utf8'));
    });
    for (let i = 0; i < finalSeats.length; i += 1) {
      if (seatMeta[i] && seatMeta[i].useInSession) {
        reportSeatModel(finalSeats[i], seatMeta[i].expectedModel, true);
      }
    }

    const readKeys = seatMeta.filter(m => !m.barred && !missingSet.has(m.expectKey)).map(m => m.expectKey);
    if (readKeys.length) await spawnWaitResults(waitBin, resultsDir, readKeys, 0, true);

    const complete = Boolean(waitResult.complete);
    const panelDoc = {
      schema: 'autopilot.panel/1',
      seats: finalSeats,
      complete,
    };
    attachTrioReceipt(panelDoc);
    const panelPath = path.join(outDir, 'panel.json');
    writeAtomic(panelPath, JSON.stringify(panelDoc, null, 2) + '\n', 0o600);

    const counts = { ok: 0, failed: 0, timeout: 0, barred: 0 };
    for (const s of finalSeats) counts[s.status] = (counts[s.status] || 0) + 1;
    process.stdout.write(
      `panel: ${counts.ok}/${finalSeats.length} ok, ${counts.failed} failed, ${counts.timeout} timeout, ${counts.barred} barred, complete=${complete} -> ${panelPath}\n`,
    );
  } finally {
    process.removeListener('exit', cleanup);
    process.removeListener('SIGINT', onSig);
    process.removeListener('SIGTERM', onSig);
    cleanup();
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const panelRunner = (opts.seats && opts.seats[0] && opts.seats[0].runner) || 'claude';
  const _aeeEmitter = createEmitter({ role: 'panel', runner: panelRunner });
  _aeeEmitter.accepted();
  process.on('exit', (code) => _aeeEmitter.ended(code));
  const promptText = readPromptOnce(opts.promptFile);
  const identifiers = loadFleetIdentifiers();
  scanInMemory(promptText, identifiers);
  const collision = findSameFamilyVote(opts.seats, (seat) => {
    const resolved = resolveSeat(seat, path.resolve(opts.promptFile));
    return resolved.allowed ? resolved.family : '';
  });
  if (collision) {
    const message = `same_family_vote: ${collision.first.raw} and ${collision.second.raw} (${collision.family})`;
    if (!opts.allowSameFamily) fail(4, message);
    process.stderr.write(`dispatch-panel: warning: ${message}\n`);
  }
  // supplier-preflight on every seat that would be spawned, before any write or author process.
  {
    const { preflight } = require('./lib/supplier-preflight');
    const { resolveReviewLane } = require('./lib/review-path-lane');
    const lane = resolveReviewLane({ lane: opts.lane || '', repoDir: process.cwd() });
    for (const seat of opts.seats) {
      const resolved = resolveSeat(seat, path.resolve(opts.promptFile));
      if (!resolved.allowed) continue;
      // A Claude CLI alias (fable, opus, ...) is a bare name the family table does not hold: check it as claude-<alias>.
      const cliAlias = resolved.runner === 'claude-native' && CLAUDE_CLI_ALIASES.has(String(resolved.model || '').toLowerCase());
      const sp = preflight({
        model: cliAlias ? `claude-${String(resolved.model).toLowerCase()}` : resolved.model,
        endpoint: resolved.endpoint || '',
        baseUrl: opts.baseUrl || '',
        lane,
      });
      if (!sp.ok) {
        const step = sp.step || 'supplier';
        process.stderr.write(`${sp.reason}\n`);
        process.stdout.write(`${JSON.stringify({ status: 'refused', reason: 'supplier_preflight', step })}\n`);
        process.exit(3);
      }
    }
  }
  const { outDir, promptPath } = prepareOutDirAndPrompt(opts.outDir, promptText);
  await runPanel(opts, outDir, promptPath);
}

if (require.main === module) {
  main().catch((err) => {
    fail(4, err && err.message ? err.message : String(err));
  });
}

module.exports = {
  resolveSeat,
  sanitizeOutName,
  safeOutPath,
  isKnownModelForRunner,
  extractDirectoryIdentifiers,
  isFleetDirectoryIdentifier,
  extractSeatOutput,
};
