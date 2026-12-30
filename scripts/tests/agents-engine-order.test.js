'use strict';
// Fleet-Task: 01MB00Q4N1XYQC8Z3HES2QKA5Y — engine-routing single path.
//
// Every agents/*.md and skills/*/SKILL.md body must route engine selection only
// through scripts/dispatch.js or scripts/resolve-dispatch.sh, with the order
// pointed only at scripts/lib/routing-table.json (foreman_order /
// implementer_order). No body hardcodes engine/model lists, a custom routing
// source table, or a hardcoded engine order.
//
// This test is read-only: it never modifies scripts/lib/routing-table.json or
// references/model-routing.md (the latter is sync-model-routing.sh's canonical
// output and is out of scope for this ticket — only agents/ and skills/*/SKILL.md
// change).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const root = path.resolve(__dirname, '../..');

const ROUTING_TABLE = 'scripts/lib/routing-table.json';
const REF_MODEL_ROUTING = 'references/model-routing.md';

// A body is compliant when it routes through one of the sanctioned paths, or
// carries the standard 「不選引擎」note for files that do not pick engines.
const ROUTER_MARKERS = ['resolve-dispatch.sh', 'dispatch.js', '不選引擎'];

// Hardcoded engine-selection patterns forbidden in any scanned body.
//  - model:*  the engine/model string list from the ticket.
//  - source:* routing-source strings that point at a table other than
//             scripts/lib/routing-table.json.
//  - order:*  hardcoded engine-order phrasings.
const PATTERNS = [
  { id: 'model:gpt-6.1-terra', re: /gpt-6\.1-terra/i },
  { id: 'model:gemini-helium', re: /gemini-helium/i },
  { id: 'model:glimmer-1.5', re: /glimmer-1\.5/i },
  { id: 'model:grok-4', re: /grok-4/i },
  { id: 'model:MiniMax-M', re: /MiniMax-M/i },
  { id: 'model:kimi-code', re: /kimi-code/i },
  { id: 'model:qwen4', re: /qwen4/i },
  { id: 'model:glm-5', re: /glm-5/i },
  { id: 'model:claude-sonnet-5-6', re: /claude-sonnet-5-6/i },
  { id: 'model:sonnet 5.6', re: /sonnet\s*5\.6/i },
  { id: 'source:model-routing-config.md', re: /model-routing-config\.md/ },
  { id: 'source:references/model-routing.md', re: /references\/model-routing\.md/ },
  {
    id: 'order:先用...engine',
    re: /先用[^\n]*?(grok|cursor|terra|claude|sonnet|gemini|gpt|glm|kimi|qwen|minimax|codex|agy|opencode)/i,
  },
  { id: 'order:grok..terra', re: /grok[^。\n]*?terra/i },
];

// Legitimate exceptions kept by the ticket's (c) classification, registered per
// file+pattern. The reason states why the hit is not engine selection.
// Narrow: `permittedLine` must be the complete, exact text (trimmed) of the
// ONLY body line that hits the pattern in that file; any other hit — including
// extra text appended to that line — is an offender.
const ALLOW = [
  {
    file: 'agents/foreman-slim.md',
    pattern: 'order:grok..terra',
    permittedLine: '- 只經 `scripts/dispatch.js` 或 `scripts/resolve-dispatch.sh` 派工；工頭與實作的引擎順序只在 `scripts/lib/routing-table.json` 的 `foreman_order` / `implementer_order`（resolve-dispatch 依額度與 local_first 決定，先本機）。不自己挑引擎、不在本檔寫死引擎名單（不列 grok/cursor/terra/sonnet 等具體模型名）。',
    reason: '不是選引擎：該行是負例，明令本檔「不列 grok/cursor/terra/sonnet 等具體模型名」，本身不選引擎也不指順序（順序只指 routing-table.json）。',
  },
];

// Body = file text after the YAML frontmatter (opening --- to the next ---).
// The frontmatter may legitimately name a model (model: claude-sonnet-5-6 is a
// Claude Code subagent host setting), so the scan starts after the closing ---.
function bodyOf(text) {
  const m = text.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/);
  return m ? text.slice(m[0].length) : text;
}

function bodyOfRel(rel) {
  return bodyOf(fs.readFileSync(path.join(root, rel), 'utf8'));
}

// Returns the ids of every forbidden pattern that hits the body.
function scanBody(body) {
  return PATTERNS.filter((p) => p.re.test(body)).map((p) => p.id);
}

function scannedFiles() {
  const files = [];
  for (const name of fs.readdirSync(path.join(root, 'agents'))) {
    if (name.endsWith('.md')) files.push(`agents/${name}`);
  }
  for (const dir of fs.readdirSync(path.join(root, 'skills'))) {
    const rel = `skills/${dir}/SKILL.md`;
    if (fs.existsSync(path.join(root, rel))) files.push(rel);
  }
  return files;
}

function sha256Rel(rel) {
  return crypto.createHash('sha256').update(fs.readFileSync(path.join(root, rel))).digest('hex');
}

// Integrity anchors captured at module load: the test itself must leave these
// files untouched (ticket obligation 4).
const INTEGRITY_AT_LOAD = { [ROUTING_TABLE]: sha256Rel(ROUTING_TABLE), [REF_MODEL_ROUTING]: sha256Rel(REF_MODEL_ROUTING) };

test('scan function hits a synthesized hardcoded sample (negative control)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-engine-order-'));
  try {
    const sample = [
      '---',
      'name: sample',
      '---',
      '',
      '# Sample',
      '',
      'Dispatch first to gpt-6.1-terra, then gemini-helium.',
      '不需要機隊工具的工頭先用 grok / cursor grok / terra 裡有額度的。',
      'Defaults live in references/model-routing.md.',
      'Try grok first with ample quota remaining on this seat before falling back to terra.',
      'Grok first, then terra.',
    ].join('\n');
    const file = path.join(dir, 'sample.md');
    fs.writeFileSync(file, sample, 'utf8');
    const hits = scanBody(bodyOf(fs.readFileSync(file, 'utf8')));
    for (const id of ['model:gpt-6.1-terra', 'model:gemini-helium', 'order:先用...engine', 'order:grok..terra', 'source:references/model-routing.md']) {
      assert.ok(hits.includes(id), `sample body should be flagged for ${id}; got [${hits.join(', ')}]`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('no unregistered hardcoded engine-routing pattern in any agents/*.md or skills/*/SKILL.md body', () => {
  const offenders = [];
  for (const rel of scannedFiles()) {
    const body = bodyOfRel(rel);
    for (const id of scanBody(body)) {
      const entry = ALLOW.find((e) => e.file === rel && e.pattern === id);
      if (!entry) {
        offenders.push(`${rel}: ${id}`);
        continue;
      }
      // Narrow allowlist: exactly one matching line, and it must be the
      // permitted line verbatim; any other occurrence of the pattern is an
      // offender.
      const re = PATTERNS.find((p) => p.id === id).re;
      const matching = body.split('\n').filter((line) => re.test(line));
      if (matching.length !== 1 || matching[0].trim() !== entry.permittedLine.trim()) {
        offenders.push(`${rel}: ${id} (allowed occurrence missing or extra hits)`);
      }
    }
  }
  assert.deepStrictEqual(offenders, [], `unregistered hardcoded routing hits: ${offenders.join('; ')}`);
});

test('every scanned body routes through the sanctioned path or carries the 不選引擎 note', () => {
  const missing = [];
  for (const rel of scannedFiles()) {
    const body = bodyOfRel(rel);
    if (!ROUTER_MARKERS.some((m) => body.includes(m))) missing.push(rel);
  }
  assert.deepStrictEqual(missing, [], `bodies with no resolver/dispatch reference and no 不選引擎 note: ${missing.join(', ')}`);
});

test('ALLOW entries are live: file scanned and pattern registered', () => {
  const files = new Set(scannedFiles());
  const ids = new Set(PATTERNS.map((p) => p.id));
  for (const entry of ALLOW) {
    assert.ok(files.has(entry.file), `ALLOW file ${entry.file} is not a scanned file`);
    assert.ok(ids.has(entry.pattern), `ALLOW pattern ${entry.pattern} is not a registered pattern`);
    assert.ok(entry.reason.includes('不是選引擎'), `ALLOW reason for ${entry.file} must state why it is not engine selection`);
    assert.ok(bodyOfRel(entry.file).includes(entry.permittedLine), `ALLOW permittedLine for ${entry.file} not found in body`);
  }
});

test('foreman names the required routing-table order fields', () => {
  const body = bodyOfRel('agents/foreman.md');
  for (const needle of ['scripts/lib/routing-table.json', 'foreman_order', 'implementer_order']) {
    assert.ok(body.includes(needle), `agents/foreman.md body must reference ${needle}`);
  }
});

test('the test itself leaves routing-table.json and references/model-routing.md untouched', () => {
  assert.strictEqual(sha256Rel(ROUTING_TABLE), INTEGRITY_AT_LOAD[ROUTING_TABLE], 'routing-table.json changed by the test');
  assert.strictEqual(sha256Rel(REF_MODEL_ROUTING), INTEGRITY_AT_LOAD[REF_MODEL_ROUTING], 'references/model-routing.md changed by the test');
});
