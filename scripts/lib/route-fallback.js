#!/usr/bin/env node
'use strict';
// route-fallback.js — CP dispatch fallback (PM ruling: local LLMs are off until a probe says otherwise).
//
// Chains (first choice wins again as soon as its probe is up; no table edit):
//   implementation / tests : glm -> sonnet -> astra
//   summary (non-private)  : local -> sonnet
//   research (non-private) : neon -> sonnet
//
// Local availability is GET <base>/v1/models, 2s budget. `glm` probes only
// AUTOPILOT_ENDPOINT_GLM_LOCAL_URL; `qwen` probes only
// AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL. Generic `local` accepts either of those
// or AUTOPILOT_LOCAL_LLM_BASES (comma-separated). No base means down.
// External availability is one fresh row in the HARNESS section of `fleet seats --quota`
// (every reported limit under 100; 5H "-" falls back to 7D; STALE is down).
// neon -> harness agy (not agyclaude); astra -> codex; sonnet -> claude or agyclaude.
//
// pick() returns {engine, line, error}. `line` is `Route-Fallback: <reason>` only when
// the engine is not the first choice. A probe throw sets error and leaves engine null
// so the caller can fail open. Tests pass `probe`. AUTOPILOT_ROUTE_PROBE_STUB is a JSON
// object of engine -> boolean, or the string "error".

const fs = require('fs');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

// Chains (first choice wins again as soon as its probe is up; no table edit). The chain
// values are DATA, not code: loadFallbackChain() (scripts/lib/fallback-chain.js) merges
// an operator file (AUTOPILOT_FALLBACK_CHAIN_FILE or $HOME/.autopilot/fallback-chain.json)
// over the builtin list in fallback-chain.js, the fallback of last resort.
const { loadFallbackChain, BUILTIN_CP_CHAINS: CHAINS } = require('./fallback-chain.js');

const ENGINE_RANK = Object.freeze({
  local: 0, glm: 0, qwen: 0,
  haiku: 1,
  sonnet: 2,
  neon: 3, astra: 3, grok: 3,
  opus: 4,
  fable: 5,
});

const TABLE_PATH = path.join(__dirname, 'routing-table.json');

function loadCpTypes() {
  const doc = JSON.parse(fs.readFileSync(TABLE_PATH, 'utf8'));
  if (!Array.isArray(doc.cp_types)) {
    throw new Error('routing-table.json cp_types missing');
  }
  return doc.cp_types;
}

function rankOfModel(model) {
  const s = String(model || '').toLowerCase();
  if (!s) return null;
  if (s.includes('fable')) return ENGINE_RANK.fable;
  if (s.includes('opus')) return ENGINE_RANK.opus;
  if (s.includes('astra') || s.includes('neon') || s.includes('grok') || s.includes('gemini')) return ENGINE_RANK.neon;
  if (s.includes('sonnet')) return ENGINE_RANK.sonnet;
  if (s.includes('haiku')) return ENGINE_RANK.haiku;
  if (s.includes('glm') || s.includes('qwen') || s === 'local') return ENGINE_RANK.local;
  return ENGINE_RANK.sonnet;
}

function localBases(env) {
  const listed = String(env.AUTOPILOT_LOCAL_LLM_BASES || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (listed.length) return listed;
  return ['AUTOPILOT_ENDPOINT_GLM_LOCAL_URL', 'AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL']
    .map((key) => String(env[key] || '').trim())
    .filter(Boolean);
}

function modelsUrl(base) {
  const clean = String(base).replace(/\/+$/, '');
  return clean.endsWith('/v1') ? `${clean}/models` : `${clean}/v1/models`;
}

// The GET runs in a child so its response callback is not stuck behind Atomics.wait
// on this event loop. timeoutMs is a caller-owned number, never taken from the URL.
function httpOk(base, timeoutMs) {
  let url;
  try { url = new URL(modelsUrl(base)); } catch { return false; }
  const budget = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.floor(timeoutMs) : 2000;
  const script = [
    "const http=require('http');const https=require('https');",
    "const url=new URL(process.argv[1]);",
    "const lib=url.protocol==='https:'?https:http;",
    "const req=lib.request(url,{method:'GET',headers:{accept:'application/json'}},(res)=>{",
    "res.resume();process.exit(res.statusCode===200?0:1);});",
    "req.on('error',()=>process.exit(1));",
    `req.setTimeout(${budget},()=>{req.destroy();process.exit(1);});`,
    "req.end();",
  ].join('');
  const result = spawnSync(process.execPath, ['-e', script, url.href], {
    timeout: budget + 500,
    encoding: 'utf8',
  });
  return result.status === 0;
}

function probeLocal(env, timeoutMs) {
  const bases = localBases(env);
  for (const base of bases) {
    if (httpOk(base, timeoutMs)) return true;
  }
  return false;
}

function parseHarnessQuota(text) {
  const lines = String(text || '').split(/\r?\n/);
  const start = lines.findIndex((line) => /^\s*HARNESS\b/.test(line));
  if (start < 0) {
    const err = new Error('HARNESS section missing from fleet seats --quota');
    err.code = 'PROBE';
    throw err;
  }
  const rows = [];
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) break;
    const parts = line.trim().split(/\s+/);
    if (parts.length < 6) continue;
    rows.push({
      harness: parts[0],
      five: parts[4],
      seven: parts[5],
      stale: /STALE/i.test(line),
    });
  }
  return rows;
}

function percent(token) {
  const m = /^(\d+)%$/.exec(token);
  return m ? Number(m[1]) : null;
}

function rowMatches(row, family) {
  if (family === 'agy') return row.harness === 'agy';
  if (family === 'codex') return row.harness === 'codex';
  if (family === 'claude') return row.harness === 'claude' || row.harness.startsWith('agyclaude');
  return false;
}

function harnessAvailable(rows, family) {
  return rows.some((row) => {
    if (!rowMatches(row, family) || row.stale) return false;
    const five = percent(row.five);
    const seven = percent(row.seven);
    if (five === null) return row.five === '-' && seven !== null && seven < 100;
    if (five >= 100) return false;
    if (seven !== null && seven >= 100) return false;
    return true;
  });
}

function familyFor(engine) {
  if (engine === 'neon') return 'agy';
  if (engine === 'astra') return 'codex';
  if (engine === 'sonnet' || engine === 'opus' || engine === 'fable' || engine === 'haiku') return 'claude';
  return null;
}

function readQuotaText() {
  let out;
  try {
    out = execFileSync('fleet', ['seats', '--quota'], {
      encoding: 'utf8',
      timeout: 15000,
      maxBuffer: 8 * 1024 * 1024,
    });
  } catch (e) {
    const status = e && e.status;
    const tail = String((e && e.stderr) || '').trim().split('\n').pop() || '';
    const err = new Error(`狀態未知：fleet seats --quota 讀失敗或截斷${status != null ? ` exit ${status}` : ''}${tail ? `（${tail}）` : ''}。補救：重跑 fleet seats --quota。`);
    err.status = status;
    throw err;
  }
  return out;
}

function pick(chain, probe) {
  if (!Array.isArray(chain) || chain.length === 0) {
    return { engine: null, line: null, error: null };
  }
  for (let i = 0; i < chain.length; i++) {
    let ok;
    try {
      ok = probe(chain[i]);
    } catch (error) {
      return { engine: null, line: null, error };
    }
    if (ok && typeof ok.then === 'function') {
      throw new Error('pick() probe must be synchronous; use advise()');
    }
    if (ok) {
      if (i === 0) return { engine: chain[i], line: null, error: null };
      return {
        engine: chain[i],
        line: `Route-Fallback: ${chain[0]} unavailable; using ${chain[i]}`,
        error: null,
      };
    }
  }
  return { engine: null, line: null, error: null };
}

async function pickAsync(chain, probe) {
  if (!Array.isArray(chain) || chain.length === 0) {
    return { engine: null, line: null, error: null };
  }
  for (let i = 0; i < chain.length; i++) {
    let ok;
    try {
      ok = await probe(chain[i]);
    } catch (error) {
      return { engine: null, line: null, error };
    }
    if (ok) {
      if (i === 0) return { engine: chain[i], line: null, error: null };
      return {
        engine: chain[i],
        line: `Route-Fallback: ${chain[0]} unavailable; using ${chain[i]}`,
        error: null,
      };
    }
  }
  return { engine: null, line: null, error: null };
}

function stubProbe(raw) {
  if (raw === 'error') {
    return () => { throw new Error('injected probe error'); };
  }
  const table = JSON.parse(raw);
  return (engine) => Boolean(table[engine]);
}

function namedLocalBase(engine, env) {
  if (engine === 'glm') return String(env.AUTOPILOT_ENDPOINT_GLM_LOCAL_URL || '').trim();
  if (engine === 'qwen') return String(env.AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL || '').trim();
  return '';
}

function makeProbe(env, quotaText) {
  const stub = env.AUTOPILOT_ROUTE_PROBE_STUB;
  if (stub) return stubProbe(stub);
  const localByEngine = new Map();
  let rows = null;
  return (engine) => {
    if (engine === 'glm' || engine === 'qwen') {
      if (!localByEngine.has(engine)) {
        const base = namedLocalBase(engine, env);
        localByEngine.set(engine, base ? httpOk(base, 2000) : false);
      }
      return localByEngine.get(engine);
    }
    if (engine === 'local') {
      if (!localByEngine.has(engine)) localByEngine.set(engine, probeLocal(env, 2000));
      return localByEngine.get(engine);
    }
    const family = familyFor(engine);
    if (!family) return false;
    if (!rows) rows = parseHarnessQuota(quotaText !== undefined ? quotaText : readQuotaText());
    return harnessAvailable(rows, family);
  };
}

const ROLE_TYPE = Object.freeze({
  planner: 'plan-review',
  reviewer: 'review',
  debugger: 'debug',
  implementer: 'implementation',
  author: 'implementation',
  researcher: 'research',
  'think-tank-role': 'research',
  'test-runner': 'tests',
  'ar-analyst': 'inventory',
  hands: 'implementation',
});

const HINTS = [
  [/architect|架構/, 'architecture'],
  [/plan-review|計畫審查/, 'plan-review'],
  [/research|研究/, 'research'],
  [/implement|實作/, 'implementation'],
  [/review|審查/, 'review'],
  [/debug|除錯/, 'debug'],
  [/\btests?\b|測試/, 'tests'],
  [/inventory|盤點/, 'inventory'],
  [/digest|summary|摘要/, 'summary'],
  [/\bops\b|維運/, 'ops'],
  [/report|回報/, 'report'],
];

function headText(prompt) {
  return String(prompt || '').split(/\r?\n/).slice(0, 12).join('\n');
}

function briefFacts(prompt) {
  const head = headText(prompt);
  const typeLine = head.match(/^Type:\s*(.+)$/im);
  let typeId = '';
  if (typeLine) {
    const raw = typeLine[1].trim();
    const known = loadCpTypes().find((row) => row.id === raw || row.type === raw);
    if (known) typeId = known.id;
    else {
      for (const [re, id] of HINTS) {
        if (re.test(raw)) { typeId = id; break; }
      }
    }
  }
  if (!typeId) {
    const role = head.match(/^Role:\s*([A-Za-z][\w-]*)/im);
    if (role && ROLE_TYPE[role[1].toLowerCase()]) typeId = ROLE_TYPE[role[1].toLowerCase()];
  }
  const closed = /closed[- ]spec|規格封閉/i.test(head);
  const priv = /data-class:\s*private/i.test(head) || /\btranscript\b/i.test(head) || /^Private:\s*yes/im.test(head);
  return { typeId, closed, priv };
}

function defaultEngines(row, facts) {
  if (row.id === 'implementation') return facts.closed ? ['glm'] : ['sonnet'];
  if (row.id === 'research') return facts.priv ? ['sonnet'] : ['neon'];
  if (row.id === 'summary') return facts.priv ? ['sonnet'] : ['local'];
  return Array.isArray(row.engines) ? row.engines : [];
}

function escalationDecision(prompt, model, advisedEngine) {
  const facts = briefFacts(prompt);
  if (!facts.typeId) return { needed: false, typeId: '' };
  const row = loadCpTypes().find((item) => item.id === facts.typeId);
  if (!row) return { needed: false, typeId: facts.typeId };
  const engines = defaultEngines(row, facts);
  if (engines.length === 0) return { needed: false, typeId: facts.typeId };
  let ceiling = Math.min(...engines.map((name) => ENGINE_RANK[name]));
  // The route advice already named a fallback engine because the default one is down: that engine is allowed.
  if (advisedEngine && ENGINE_RANK[advisedEngine] !== undefined) ceiling = Math.max(ceiling, ENGINE_RANK[advisedEngine]);
  const got = rankOfModel(model);
  const hasLine = /^Escalation:[ \t]*\S/m.test(String(prompt || ''));
  return {
    needed: got !== null && got > ceiling && !hasLine,
    typeId: facts.typeId,
    ceiling,
    got,
  };
}

function chainForBrief(prompt) {
  const facts = briefFacts(prompt);
  if (!facts.typeId) return null;
  if ((facts.typeId === 'summary' || facts.typeId === 'research') && facts.priv) return null;
  const chain = loadFallbackChain().chains[facts.typeId];
  return chain || null;
}

function advise(prompt, env, quotaText) {
  const chain = chainForBrief(prompt);
  if (!chain) return { engine: null, line: null, error: null };
  let probe;
  try {
    probe = makeProbe(env || process.env, quotaText);
  } catch (error) {
    return { engine: null, line: null, error };
  }
  return pick(chain, probe);
}

module.exports = {
  CHAINS,
  ENGINE_RANK,
  loadCpTypes,
  parseHarnessQuota,
  harnessAvailable,
  pick,
  pickAsync,
  makeProbe,
  probeLocal,
  briefFacts,
  escalationDecision,
  chainForBrief,
  advise,
  rankOfModel,
};

if (require.main === module) {
  const prompt = process.argv[2] || '';
  const model = process.argv[3] || '';
  const result = advise(prompt, process.env);
  const error = result.error ? String(result.error.message || result.error) : null;
  process.stdout.write(`${JSON.stringify({ engine: result.engine, line: result.line, error, escalation: escalationDecision(prompt, model) })}\n`);
}
