'use strict';
// scripts/lib/review-route-apply.js — apply the hub route table (route-table.js)
// to the reviewer seat of resolve-review-loop.sh.
//
//   node review-route-apply.js --impl-engine E --impl-runner R --impl-endpoint EP \
//       --orig-engine E --orig-runner R --orig-endpoint EP --has-reviewer-override 0|1 \
//       [--unqualified cursor,...]
//   stdout: one JSON line { applied, engine, runner, endpoint, line }
//     applied=true  -> engine/runner/endpoint is the first table engine that passed
//                      every eligibility check below; line is route-table.describe()
//                      for the lookup (carries the override id).
//     applied=false -> keep the configured seat; line is the fallback describe()
//                      (模型來源=備援（原因）) for the lookup, or a 讀不到 fallback
//                      when anything here failed. Never throws, never exits non-zero:
//                      a helper failure must never fail the resolver.
//
// Eligibility (the table never widens any existing gate):
//   - runner in the reviewer_runner allowed set, not in --unqualified;
//   - not on the operator exclusion list (lib/engine-exclude.js check);
//   - passes lib/pool-mech-route.js private-model-ok (private-lane data class);
//   - family differs from the implementer's (unknown family never counts);
//   - with --cn-models deny, not a Chinese-family engine.
// source='override' applies even over a repo `- override: reviewer` group;
// source='default' applies only when --has-reviewer-override is 0.
// Effort is untouched by the caller; endpoint is re-derived for local runners
// (cc-shim / anthropic-compatible) or cleared.
const { spawnSync } = require('child_process');
const path = require('path');

const ALLOWED = new Set(['codex', 'auto', 'agy', 'grok', 'cc-shim', 'anthropic-compatible', 'claude-native', 'kimi', 'cursor', 'opencode', 'qoderclicn']);
const LOCAL_RUNNERS = new Set(['cc-shim', 'anthropic-compatible']);

function fallbackLine(note) {
  try {
    const { describe } = require('./route-table');
    return describe({ source: 'fallback', note: note || '讀不到' });
  } catch {
    return '模型來源=備援（讀不到）';
  }
}

// Endpoint is always re-derived from the selected model: even when the runner
// matches the original seat, the original endpoint must not be reused (the
// model may belong to a different endpoint family). `orig` is kept only for
// call-site compatibility and is deliberately not consulted.
function deriveEndpoint(runner, model, orig) {
  if (!LOCAL_RUNNERS.has(runner)) return '';
  const m = String(model || '').toLowerCase();
  if (/minimax/.test(m)) return 'minimax';
  if (/glm|zhipu/.test(m)) return 'glm';
  if (/qwen/.test(m)) return 'qwen_local';
  if (/deepseek/.test(m)) return 'deepseek';
  if (/kimi|moonshot/.test(m)) return 'kimi';
  return '';
}

function runOk(cmd, args) {
  try {
    const r = spawnSync(process.execPath, [path.join(__dirname, cmd), ...args], { encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'ignore'] });
    return r && r.status === 0;
  } catch { return false; }
}

function eligible(engine, ctx) {
  if (!engine || typeof engine.runner !== 'string' || typeof engine.model !== 'string') return false;
  if (!ALLOWED.has(engine.runner) || ctx.unqualified.has(engine.runner)) return false;
  let fam;
  try { fam = require('./stage-write').familyOfEngine(engine.model); } catch { return false; }
  if (!fam || fam === 'unknown' || fam === ctx.implFamily) return false;
  // cn_models: deny (project knob): roster-overlay already ran, so the table engine is checked here.
  if (ctx.cnDeny && require('./engine-spelling').isChineseFamily(fam)) return false;
  const endpoint = deriveEndpoint(engine.runner, engine.model, ctx.orig);
  // engine-exclude check exits 0 on a HIT (excluded) and 1 when clear.
  try {
    const r = spawnSync(process.execPath, [path.join(__dirname, 'engine-exclude.js'), 'check', '--model', engine.model, '--runner', engine.runner], { encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'ignore'] });
    if (!r || r.status !== 1) return false;
  } catch { return false; }
  if (!runOk('pool-mech-route.js', ['private-model-ok', '--model', engine.model, ...(endpoint ? ['--endpoint', endpoint] : [])])) return false;
  return endpoint;
}

function main() {
  const args = {};
  const argv = process.argv.slice(2);
  for (let i = 0; i + 1 < argv.length; i += 2) args[argv[i]] = argv[i + 1];
  const implFamily = (() => { try { return require('./stage-write').familyOfEngine(args['--impl-engine'] || ''); } catch { return 'unknown'; } })();
  const ctx = {
    implFamily,
    cnDeny: args['--cn-models'] === 'deny',
    orig: { runner: args['--orig-runner'] || '', endpoint: args['--orig-endpoint'] || '' },
    unqualified: new Set(String(args['--unqualified'] || '').split(',').map((s) => s.trim()).filter(Boolean)),
  };
  let rt;
  try { rt = require('./route-table'); } catch { process.stdout.write(JSON.stringify({ applied: false, line: fallbackLine() }) + '\n'); return; }
  let result;
  try { result = rt.lookup('review'); } catch { process.stdout.write(JSON.stringify({ applied: false, line: fallbackLine() }) + '\n'); return; }
  if (!result || result.source === 'fallback' || !Array.isArray(result.engines) || result.engines.length === 0) {
    process.stdout.write(JSON.stringify({ applied: false, line: rt.describe(result || { source: 'fallback', note: '讀不到' }) }) + '\n');
    return;
  }
  if (result.source === 'default' && args['--has-reviewer-override'] === '1') {
    process.stdout.write(JSON.stringify({ applied: false, line: '模型來源=備援（repo override 群組優先）' }) + '\n');
    return;
  }
  for (const engine of result.engines) {
    const endpoint = eligible(engine, ctx);
    if (endpoint === false) continue;
    process.stdout.write(JSON.stringify({ applied: true, engine: engine.model, runner: engine.runner, endpoint, line: rt.describe(result) }) + '\n');
    return;
  }
  // Every table engine failed a gate: keep the configured seat, say so on stderr.
  process.stdout.write(JSON.stringify({ applied: false, line: '模型來源=備援（改派引擎未過本入口資格檢查）' }) + '\n');
}

module.exports = { deriveEndpoint };
if (require.main === module) { try { main(); } catch { process.stdout.write(JSON.stringify({ applied: false, line: fallbackLine() }) + '\n'); } }
