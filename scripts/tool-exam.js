#!/usr/bin/env node
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO_ROOT = path.join(__dirname, '..');
const BT = '`' + '``';
const HELP_TIMEOUT_MS = 20000;
const HELP_MAX = 4 * 1024 * 1024;
const HELP_CHARS = 8000;
const MODEL_TIMEOUT_MS = 180000;
const USAGE_KEYS = [
  'input_tokens',
  'output_tokens',
  'cache_creation_input_tokens',
  'cache_read_input_tokens',
];

function loadFixture(fixturePath) {
  const data = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
  if (!data || data.schema !== 'tool-exam-fixture/1' || !Array.isArray(data.tools)) {
    throw new Error('bad fixture: ' + fixturePath);
  }
  return data;
}

function buildPrompt(helpText, question) {
  return [
    'Tool --help:',
    String(helpText == null ? '' : helpText),
    '',
    'Question:',
    String(question == null ? '' : question),
    '',
    'Reply with exactly one shell command in a ' + BT + 'sh fenced block, nothing else. Do not run anything.',
  ].join('\n');
}

function extractCommand(text) {
  const s = String(text == null ? '' : text);
  const re = new RegExp('`{3}(?:sh|bash)?[^\\n]*\\n([\\s\\S]*?)`{3}', 'i');
  const m = re.exec(s);
  let body;
  if (m) {
    body = m[1];
  } else {
    const line = s.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 0);
    body = line || '';
  }
  return body.replace(/\s*\\\r?\n\s*/g, " ").trim();
}

function gradeAnswer(cmd, rules) {
  const failed = [];
  const command = String(cmd == null ? '' : cmd);
  for (const rule of rules || []) {
    let matched = false;
    try {
      matched = new RegExp(rule.re, rule.flags || '').test(command);
    } catch (err) {
      matched = false;
    }
    const forbidden = rule.not === true;
    const ok = forbidden ? !matched : matched;
    if (!ok) failed.push({ re: rule.re, class: rule.class });
  }
  return { pass: failed.length === 0, failed };
}

function summarize(questions) {
  const per_tool = {};
  let n = 0;
  let correct = 0;
  let tokensSum = 0;
  let tokensN = 0;
  for (const q of questions || []) {
    if (q.not_run) continue;
    if (!per_tool[q.tool]) {
      per_tool[q.tool] = {
        n: 0,
        correct: 0,
        first_try_correct_rate: 0,
        mean_attempts: 1,
        tokens_per_question: null,
        error_classes: {},
        _tok: 0,
        _tokN: 0,
      };
    }
    const row = per_tool[q.tool];
    row.n += 1;
    n += 1;
    if (q.pass) {
      row.correct += 1;
      correct += 1;
    } else if (q.failed && q.failed[0] && q.failed[0].class) {
      const c = q.failed[0].class;
      row.error_classes[c] = (row.error_classes[c] || 0) + 1;
    }
    if (typeof q.tokens === 'number' && !Number.isNaN(q.tokens)) {
      row._tok += q.tokens;
      row._tokN += 1;
      tokensSum += q.tokens;
      tokensN += 1;
    }
  }
  for (const row of Object.values(per_tool)) {
    row.first_try_correct_rate = row.n ? row.correct / row.n : 0;
    row.mean_attempts = row.n ? 1 : 0;
    row.tokens_per_question = row._tokN ? row._tok / row._tokN : null;
    delete row._tok;
    delete row._tokN;
  }
  return {
    per_tool,
    totals: {
      n,
      correct,
      first_try_correct_rate: n ? correct / n : 0,
      tokens_per_question: tokensN ? tokensSum / tokensN : null,
      tokens_total: tokensSum,
    },
  };
}

function captureHelp(tool) {
  if (!tool || !Array.isArray(tool.help_cmd) || tool.help_cmd.length === 0) {
    return { skipped: true, reason: 'no_help_cmd' };
  }
  const r = spawnSync(tool.help_cmd[0], tool.help_cmd.slice(1), {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: HELP_TIMEOUT_MS,
    maxBuffer: HELP_MAX,
  });
  const text = String(r.stdout || '') + String(r.stderr || '');
  if (r.error || r.status !== 0) return { skipped: true, reason: 'help_failed' };
  return { skipped: false, text: text.slice(0, HELP_CHARS) };
}

function usageTokens(usage) {
  if (!usage || typeof usage !== 'object') return null;
  let sum = 0;
  for (const key of USAGE_KEYS) {
    if (typeof usage[key] !== 'number' || Number.isNaN(usage[key])) return null;
    sum += usage[key];
  }
  return sum;
}

function parseModelJson(stdout) {
  const text = String(stdout || '').trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch (err) {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(text.slice(start, end + 1));
      } catch (err2) {
        return null;
      }
    }
    return null;
  }
}

// Allowlisted child env: sandbox HOME, plus the auth hints the seed wrapper needs (never printed or stored).
function childEnv(tmpHome, src) {
  const e = src || process.env;
  const env = { PATH: e.PATH || '', LANG: e.LANG || 'C.UTF-8', HOME: tmpHome };
  for (const k of ['CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_OAUTH_TOKEN', 'AUTOPILOT_TOKEN_SEAT']) {
    if (e[k]) env[k] = e[k];
  }
  return env;
}

function runModel(opts, prompt) {
  const runner = opts.runner || 'claude';
  const args = [
    '-p',
    '--model',
    opts.model,
    '--output-format',
    'json',
    '--tools',
    '',
    '--no-session-persistence',
  ];
  const cmd = opts.noSeed ? runner : process.execPath;
  const cmdArgs = opts.noSeed
    ? args
    : [path.join(REPO_ROOT, 'scripts/lib/seed-claude-config.js'), '--exec', '--', runner].concat(args);
  let tmpHome = null;
  try {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-exam-'));
    return spawnSync(cmd, cmdArgs, {
      cwd: REPO_ROOT,
      input: prompt,
      encoding: 'utf8',
      timeout: MODEL_TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
      env: childEnv(tmpHome),
    });
  } finally {
    if (tmpHome) fs.rmSync(tmpHome, { recursive: true, force: true });
  }
}

function stampUtc(date) {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
}

function safeModel(model) {
  return String(model).replace(/[^A-Za-z0-9._-]+/g, '_');
}

function printTable(result, outPath) {
  console.log('tool\tn\tcorrect\tfirst_try_correct_rate\ttokens_per_question');
  for (const [name, row] of Object.entries(result.per_tool)) {
    if (row.skipped) {
      console.log(name + '\tskipped\t' + row.reason);
      continue;
    }
    console.log([
      name,
      row.n,
      row.correct,
      row.first_try_correct_rate,
      row.tokens_per_question,
    ].join('\t'));
  }
  const t = result.totals;
  console.log([
    'TOTAL',
    t.n,
    t.correct,
    t.first_try_correct_rate,
    t.tokens_per_question,
  ].join('\t'));
  console.log(outPath);
}

function countQuestions(fixture) {
  let n = 0;
  for (const tool of fixture.tools) n += (tool.questions || []).length;
  return n;
}

function dryRun(opts) {
  const fixturePath = path.resolve(
    opts.fixture || path.join(REPO_ROOT, 'scripts/fixtures/tool-exam/questions.json')
  );
  const fixture = loadFixture(fixturePath);
  const nTools = fixture.tools.length;
  const nQ = countQuestions(fixture);
  console.log('tools: ' + nTools);
  console.log('questions: ' + nQ);
  const tool = fixture.tools[0];
  const q = tool && (tool.questions || [])[0];
  if (!tool || !q) {
    console.log('(no question)');
    return;
  }
  const help = captureHelp(tool);
  const helpText = help.skipped ? '(help skipped: ' + help.reason + ')' : help.text;
  console.log(buildPrompt(helpText, q.prompt));
}

function runExam(opts) {
  const fixturePath = path.resolve(
    opts.fixture || path.join(REPO_ROOT, 'scripts/fixtures/tool-exam/questions.json')
  );
  const fixture = loadFixture(fixturePath);
  const fixture_sha256 = crypto.createHash('sha256').update(fs.readFileSync(fixturePath)).digest('hex');
  const outDir = path.resolve(opts.out || path.join(REPO_ROOT, 'evidence/tool-exam'));
  const cap = opts.costCapUsd != null ? Number(opts.costCapUsd) : 0.5;
  const model = opts.model;
  const questions = [];
  const skipped = {};
  let cost = 0;
  let stopped = false;
  let costUnknown = false;
  let seen = 0;
  const answers = opts.answers ? JSON.parse(fs.readFileSync(opts.answers, 'utf8')) : null;

  for (const tool of fixture.tools) {
    const help = captureHelp(tool);
    if (help.skipped && !answers) {
      skipped[tool.name] = { skipped: true, reason: help.reason };
      continue;
    }
    for (const q of tool.questions || []) {
      if (opts.limit != null && seen >= opts.limit) break;
      if (cost >= cap || costUnknown) {
        stopped = true;
        questions.push({
          id: q.id,
          tool: tool.name,
          pass: false,
          command: null,
          tokens: null,
          failed: [],
          not_run: true,
        });
        continue;
      }
      seen += 1;
      const prompt = buildPrompt(help.skipped ? '(help skipped: ' + help.reason + ')' : help.text, q.prompt);
      if (opts.dumpPrompts) {
        fs.mkdirSync(opts.dumpPrompts, { recursive: true });
        fs.writeFileSync(path.join(opts.dumpPrompts, q.id + '.md'), prompt + '\n');
        continue;
      }
      if (answers) {
        // Offline grading: answers come from an external runner (e.g. an Agent-tool subagent); tokens are its usage figure.
        const a = answers[q.id] || {};
        const command = extractCommand(a.text != null ? a.text : a.command);
        const graded = gradeAnswer(command, q.rules);
        const tokens = typeof a.tokens === 'number' ? a.tokens : null;
        const arec = { id: q.id, tool: tool.name, pass: graded.pass, command, tokens, failed: graded.failed };
        if (tokens == null) arec.error = 'no_usage';
        questions.push(arec);
        continue;
      }
      const ran = runModel(opts, prompt);
      const rec = {
        id: q.id,
        tool: tool.name,
        pass: false,
        command: '',
        tokens: null,
        failed: [],
      };
      if (!ran || ran.error || ran.status !== 0) {
        rec.error = 'spawn_failed';
        rec.cost_unknown = true;
        stopped = true;
        costUnknown = true;
        const graded = gradeAnswer('', q.rules);
        rec.pass = graded.pass;
        rec.failed = graded.failed;
        questions.push(rec);
        continue;
      }
      const parsed = parseModelJson(ran.stdout);
      if (!parsed) {
        rec.error = 'bad_json';
        rec.cost_unknown = true;
        stopped = true;
        costUnknown = true;
      } else {
        if (typeof parsed.total_cost_usd === 'number' && !Number.isNaN(parsed.total_cost_usd)) {
          cost += parsed.total_cost_usd;
        } else {
          // cost unknown: fail closed, stop further paid calls
          rec.cost_unknown = true;
          stopped = true;
          costUnknown = true;
        }
        rec.command = extractCommand(parsed.result);
        const tokens = usageTokens(parsed.usage);
        if (tokens == null) {
          rec.tokens = null;
          rec.error = 'no_usage';
        } else {
          rec.tokens = tokens;
        }
      }
      const graded = gradeAnswer(rec.command, q.rules);
      rec.pass = graded.pass;
      rec.failed = graded.failed;
      questions.push(rec);
    }
  }

  if (opts.dumpPrompts) return { dumped: opts.dumpPrompts };
  const summary = summarize(questions);
  const per_tool = Object.assign({}, skipped, summary.per_tool);
  const tsDate = new Date();
  const result = {
    schema: 'tool-exam-result/1',
    model,
    ts: tsDate.toISOString(),
    fixture_sha256,
    cost_usd: cost,
    cost_unknown: costUnknown,
    stopped_at_cap: stopped,
    per_tool,
    questions,
    totals: summary.totals,
  };
  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, safeModel(model) + '-' + stampUtc(tsDate) + '.json');
  fs.writeFileSync(outPath, JSON.stringify(result, null, 2) + '\n');
  printTable(result, outPath);
  return { outPath, result };
}

function usageText() {
  return 'usage: node scripts/tool-exam.js --model <m> [--fixture PATH] [--out DIR] [--cost-cap-usd N] [--runner PATH] [--limit N] [--dry-run] [--dump-prompts DIR | --answers JSON]';
}

function parseArgs(argv) {
  const args = argv.slice(2);
  const opts = { costCapUsd: 0.5, runner: 'claude' };
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    function next() {
      if (i + 1 >= args.length) throw new Error('missing value for ' + a);
      i += 1;
      return args[i];
    }
    if (a === '--model') opts.model = next();
    else if (a === '--fixture') opts.fixture = next();
    else if (a === '--out') opts.out = next();
    else if (a === '--cost-cap-usd') opts.costCapUsd = Number(next());
    else if (a === '--runner') opts.runner = next();
    else if (a === '--limit') opts.limit = Number(next());
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--dump-prompts') opts.dumpPrompts = next();
    else if (a === '--answers') opts.answers = next();
    else if (a === '--help' || a === '-h') return { error: usageText() };
    else return { error: 'unknown arg ' + a };
  }
  if (!opts.model) return { error: 'missing --model\n' + usageText() };
  if (Number.isNaN(opts.costCapUsd)) return { error: 'bad --cost-cap-usd' };
  if (opts.limit != null && (!Number.isFinite(opts.limit) || opts.limit < 0)) {
    return { error: 'bad --limit' };
  }
  return { opts };
}

function main(argv) {
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    console.error(err.message);
    return 2;
  }
  if (parsed.error) {
    console.error(parsed.error);
    return 2;
  }
  if (parsed.opts.dryRun) {
    dryRun(parsed.opts);
    return 0;
  }
  runExam(parsed.opts);
  return 0;
}

module.exports = {
  captureHelp,
  loadFixture,
  buildPrompt,
  extractCommand,
  gradeAnswer,
  summarize,
  childEnv,
  runExam,
  main,
};

if (require.main === module) {
  process.exit(main(process.argv));
}
