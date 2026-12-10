#!/usr/bin/env node
/**
 * operator-asks-page.js — read-only "operator asks tracker" page (fleet task 01M9DWZ67VWKWR9GSH0HWD0F2R).
 *
 * Why: an operator-initiated research was judged "not doing" by one seat and the PM accepted it; the operator found the
 * wrong premise hours later. This page puts every operator-initiated item in three sections so a direction change is
 * the first thing seen:
 *   1. direction changed (7 days): conclusion no-do/defer, cancelled/declined/merged, scope cut, or accepted without
 *      reaching live/used. Always on top; "無" when empty. Err on the side of listing too much.
 *   2. still running (or accepted with no live reading): seat, age of last evidence, > 24 h flagged.
 *   3. done (7 days) with a live reading / use evidence line.
 *
 * Operator-initiated = any of: task in the `fleet tasks --origin operator` list (origin_quote); a task with an operator
 * origin (`origin=operator` or `operator_msg:...`, regardless of requester); a task linked from the ask ledger
 * (askpm.jsonl `disposition` row with action=progress, task=<ulid>); a task whose title/body names an ask id (a-xxxxxxxx)
 * or cites an operator assignment/quote (e.g. 操作員交辦 / 操作員原話 / origin=operator / operator_msg:...). Ask-level supersede
 * dispositions also show in section 1.
 *
 * Inputs (all read-only, never opens a seat screen, transcript or ~/.claude):
 *   --tasks-json <file>   output of `fleet tasks --all --json` (default: run `fleet tasks --all --json`; FLEET_BIN overrides)
 *   --origin-json <file>  output of `fleet tasks --all --json --origin operator` (default: run it when --tasks-json absent)
 *   --asks <file>         the ask ledger askpm.jsonl (schema autopilot.askpm/1; rows kind ask|disposition|void). Default
 *                         lookup order (deduplicated): <AUTOPILOT_STATE_DIR>/askpm.jsonl, <XDG_STATE_HOME>/autopilot/askpm.jsonl,
 *                         <HOME>/.local/state/autopilot/askpm.jsonl, <HOME>/.autopilot/askpm.jsonl. Reports the actual path read
 *                         or every path tried when none was readable.
 *   --annotations <file>  JSON {"<task id>": "PM note"} shown on that task's rows
 *   --json [path]         structured JSON (schema autopilot.operator-asks/1) to stdout (or to path); primary output
 *   --now <iso>           clock override (tests)
 * JSON: {schema, generated_at, counts, ledger_read, ledger_path, ledger_tried, items:[{id, category: direction_changed|in_flight|done, summary,
 *   detail:{quote, verdict, reason, kind, seat, state, last_evidence_at, age_hours, stale, reading, note, via, ask_id}, related_tasks:[]}]}.
 *   id = `<ask id>:<task id>`, or `op:<task id>` with no ask id (ask-only rows: `<ask id>:ask`); stable across reruns; one item per id
 *   (precedence direction_changed > in_flight > done).
 * stdout (without --json): <= 10 line text summary. Exit 0 ok, 2 usage / unreadable input.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const DAY = 24 * 3600 * 1000;
const WINDOW_MS = 7 * DAY;
const STALE_MS = 24 * 3600 * 1000;
const QUOTE_LEN = 40;
const SCHEMA = 'autopilot.operator-asks/1';

// Direction-change keywords. Each one is load-bearing (negative control: drop one, its fixture goes red).
const KEYWORDS = ['不做', '暫緩', '延後', '不採用', '併入', 'supersede'];
// Scope shrink phrases.
const SCOPE_CUT = ['縮範圍', '縮小範圍', '範圍縮', '縮減範圍', '只做'];
const TERMINAL_BAD = new Set(['cancelled', 'declined']);
const ACTIVE_STATES = new Set(['open', 'queued', 'waiting', 'running', 'task_accepted', 'blocked_human', 'blocked', 'result_reported', 'suspect', 'lost', 'unknown']);
const REASON_HINT = /因為|因|理由|原因|解的|不對口|所以|由於|無法|不符/;
// Operator assignment / quote markers in task title or body (ignores bare "操作員" doc mentions and "非操作員...").
const OP_TITLE_BODY_RE = /(?<!非|不是)操作員(?:本人|本席)?(?:親口)?(?:交辦|指派|交代|指示|要求|原話|說|表示|提?問|回覆|答)|(?<!非|不是)操作員[^\n「『"“]{0,12}[：:]\s*[「『"“]|\boperator\s+(?:said|says|asked|requested|replied|told)\b|\borigin\s*[:=]\s*operator(?:$|\b|[_\s/-])|\boperator_msg:\S+/i;

function isOperatorOrigin(origin) {
  if (!origin) return false;
  if (typeof origin === 'string') return /^operator(?:$|_msg\b|[:=\s/-])/i.test(origin.trim());
  if (typeof origin === 'object') return isOperatorOrigin(origin.kind || origin.type || origin.source || origin.from);
  return false;
}

const ULID_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
function ulidTimeMs(id) {
  if (typeof id !== 'string' || !/^[0-9A-HJKMNP-TV-Z]{26}$/i.test(id)) return NaN;
  let t = 0;
  for (const c of id.slice(0, 10).toUpperCase()) t = t * 32 + ULID_ALPHABET.indexOf(c);
  return t;
}

function ms(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v) { const t = Date.parse(v); return Number.isFinite(t) ? t : null; }
  return null;
}

function clip(s, n) {
  const a = Array.from(String(s || '').replace(/\s+/g, ' ').trim());
  return a.length > n ? `${a.slice(0, n).join('')}…` : a.join('');
}

function memberOf(addr) { return String(addr || '').replace(/@.*$/, '').split('/').slice(-2).join('/') || '?'; }

function sentences(text) {
  return String(text || '').split(/[。\n；;]+/).map((s) => s.trim()).filter(Boolean);
}

/** Normalise one fleet task (full list row or slim origin row) to what this page needs. */
function normTask(t) {
  const stage = t.stage && typeof t.stage === 'object' ? t.stage : {};
  const comments = Array.isArray(t.comments) ? t.comments : [];
  const rulings = comments.filter((c) => /\[tag:ruling\b/.test(String(c.text || '')));
  const lastProg = Math.max(ms(t.last_progress_at) || 0, ms(t.last_progress_ms) || 0, ms(t.ended_at_ms) || 0, ms(t.done_at_ms) || 0) || null;
  return {
    id: t.task_id,
    title: String(t.title || ''),
    body: String(t.body || t.description || t.task || ''),
    state: t.state || 'unknown',
    requester: memberOf(t.requester_addr || t.requester),
    assignee: memberOf(t.assignee_addr || t.assignee),
    progress: String(t.progress || ''),
    stageName: stage.stage || null,
    stageUsed: stage.used || null,
    comments,
    rulings,
    createdMs: ms(t.created_at) || ulidTimeMs(t.task_id) || ms(t.dispatched_ms),
    lastEvidenceMs: lastProg,
    lastCommentMs: comments.reduce((m, c) => Math.max(m, ms(c.at) || 0), 0) || null,
    endedMs: ms(t.done_at_ms) || ms(t.ended_at_ms) || null,
    stateNote: String(t.state_note || ''),
    originQuote: t.origin_quote || null,
    origin: t.origin || null,
    parent: t.parent_task_id || null,
  };
}

/** The "Used:" line of a result (last valid one counts), null when absent. */
function usedLine(progress) {
  const lines = String(progress || '').split('\n').filter((l) => /^\s*Used:\s*\S/.test(l));
  return lines.length ? lines[lines.length - 1].trim() : null;
}

/** A live reading / use evidence: stage.used set, shipped/used stage, or a `Used: user|e2e` line. n/a does not count. */
function reading(t) {
  const u = usedLine(t.progress);
  if (u && /^Used:\s*(user|e2e)\b/i.test(u)) return u;
  if (t.stageUsed && t.stageUsed !== 'n/a') return `Used(stage): ${t.stageUsed}`;
  if (t.stageName === 'used' || t.stageName === 'shipped') return `stage: ${t.stageName}`;
  return null;
}

/** Text a verdict is read from: assignee conclusion (progress tail), PM rulings, state note. */
function verdictTexts(t) {
  const out = [];
  for (const c of t.rulings) out.push({ src: 'ruling', text: String(c.text || '') });
  if (t.stateNote) out.push({ src: 'state', text: t.stateNote });
  out.push({ src: 'result', text: t.progress.slice(-1500) });
  return out;
}

function findHit(t, words) {
  for (const v of verdictTexts(t)) {
    for (const s of sentences(v.text)) {
      const w = words.find((k) => s.toLowerCase().includes(k.toLowerCase()));
      if (w) return { word: w, sentence: s, text: v.text, src: v.src };
    }
  }
  return null;
}

function reasonFor(hit) {
  if (!hit) return '';
  const ss = sentences(hit.text);
  const i = ss.indexOf(hit.sentence);
  const own = hit.sentence;
  const m = own.match(/(?:因為|因|理由|原因)[:：,，]?(.+)$/);
  if (m) return clip(m[0], 80);
  const next = ss.slice(i + 1, i + 3).find((s) => REASON_HINT.test(s));
  if (next) return clip(next, 80);
  // reason often rides in the same sentence after the verdict: take the part after the first comma
  const parts = own.split(/[,，:：]/);
  if (parts.length > 1 && REASON_HINT.test(parts.slice(1).join(','))) return clip(parts.slice(1).join(','), 80);
  return '(結論未寫理由)';
}

/**
 * Section-1 verdict for one operator task, or null. `opts.keywords` / `opts.scopeCut` exist so the tests can remove one.
 */
function classifyChange(t, opts = {}) {
  const keywords = opts.keywords || KEYWORDS;
  const scopeCut = opts.scopeCut || SCOPE_CUT;
  if (TERMINAL_BAD.has(t.state)) {
    const hit = findHit(t, keywords);
    return { kind: `單${t.state === 'cancelled' ? '被取消' : ' declined'}`, verdict: hit ? clip(hit.sentence, 80) : `狀態 ${t.state}`, reason: hit ? reasonFor(hit) : (t.stateNote || '(未寫理由)') };
  }
  const hit = findHit(t, keywords);
  if (hit) return { kind: `結論含「${hit.word}」`, verdict: clip(hit.sentence, 80), reason: reasonFor(hit) };
  const cut = findHit(t, scopeCut);
  if (cut) return { kind: '範圍被縮', verdict: clip(cut.sentence, 80), reason: reasonFor(cut) };
  if ((t.state === 'done' || t.state === 'result_reported') && !reading(t)) {
    const stage = t.stageName || '無';
    return { kind: '驗收結單但未到 live/used', verdict: `${t.state}，stage=${stage}，無 Used 讀數`, reason: usedLine(t.progress) || '(結單未附 Used 行)' };
  }
  return null;
}

function parseAskRows(text) {
  const rows = [];
  for (const line of String(text || '').split('\n')) {
    if (!line.trim()) continue;
    try { const r = JSON.parse(line); if (r && r.schema === 'autopilot.askpm/1') rows.push(r); } catch { /* skip bad line */ }
  }
  return rows;
}

/** asks: Map ask_id -> {text, at}; links: Map task -> ask_id; supersedes: [{ask_id, by, at}]. Void asks are dropped. */
function indexAsks(rows) {
  const asks = new Map();
  const links = new Map();
  const supersedes = [];
  const voided = new Set(rows.filter((r) => r.kind === 'void' && r.ask_id).map((r) => r.ask_id));
  for (const r of rows) if (r.kind === 'ask' && r.ask_id && !voided.has(r.ask_id)) asks.set(r.ask_id, { text: r.text || '', at: r.at || null });
  for (const r of rows) {
    if (r.kind !== 'disposition' || !asks.has(r.ask_id)) continue;
    if (r.action === 'progress' && r.task) links.set(r.task, r.ask_id);
    if (r.action === 'supersede') supersedes.push({ ask_id: r.ask_id, by: r.superseded_by, at: r.at || r.ts || null });
  }
  return { asks, links, supersedes };
}

function quoteOf(title) {
  const m = String(title).match(/「([^」]{4,})」?/) || String(title).match(/「(.{4,})$/);
  return m ? m[1] : title;
}

function extractOperatorQuote(title, body) {
  for (const src of [body, title]) {
    for (const line of String(src || '').split(/\r?\n/)) {
      if (!OP_TITLE_BODY_RE.test(line)) continue;
      const q = line.match(/[「『"“]([^」』"”]{2,})[」』"”]/);
      if (q) return q[1].trim();
      const after = line.match(/操作員(?:本人|本席)?(?:親口)?(?:交辦|指派|交代|指示|要求|原話|說|表示|提?問|回覆|答)[：:]\s*(.+)$/);
      if (after && after[1].trim() && !/^(?:operator_msg:|origin\s*[:=])/i.test(after[1].trim())) return after[1].trim();
    }
  }
  return quoteOf(title);
}

/** Build the page model. All inputs plain data; `now` ms. */
function build({ tasks, originList, askRows, annotations, now }, opts = {}) {
  const ledger = indexAsks(askRows || []);
  const originQuotes = new Map((originList || []).map((o) => [o.task_id, o]));
  const byId = new Map();
  for (const t of tasks || []) byId.set(t.task_id, normTask(t));
  for (const o of originList || []) if (!byId.has(o.task_id)) byId.set(o.task_id, normTask(o));

  const opTasks = [];
  for (const t of byId.values()) {
    let quote = null; let askId = null; let via = null;
    const oq = originQuotes.get(t.id);
    if (oq) { quote = oq.origin_quote || t.originQuote || extractOperatorQuote(t.title, t.body); via = 'origin'; }
    else if (t.originQuote) { quote = t.originQuote; via = 'origin'; }
    else if (isOperatorOrigin(t.origin)) { quote = extractOperatorQuote(t.title, t.body); via = 'origin'; }
    if (ledger.links.has(t.id)) {
      askId = ledger.links.get(t.id);
      if (!quote) { quote = ledger.asks.get(askId).text; via = 'ledger'; }
    }
    if (!via) {
      const mt = t.title.match(/\ba-[0-9a-f]{8}\b/);
      const mb = !mt && t.body ? t.body.match(/\ba-[0-9a-f]{8}\b/) : null;
      const m = mt || mb;
      if (m) {
        askId = m[0];
        quote = ledger.asks.has(m[0]) ? ledger.asks.get(m[0]).text : extractOperatorQuote(t.title, t.body);
        via = mt ? 'title-ask-id' : 'body-ask-id';
      }
    }
    if (!via) {
      if (t.body && OP_TITLE_BODY_RE.test(t.body)) {
        quote = extractOperatorQuote(t.title, t.body);
        via = 'body-quote';
      } else if (t.title && OP_TITLE_BODY_RE.test(t.title)) {
        quote = extractOperatorQuote(t.title, '');
        via = 'title-mention';
      }
    }
    if (!via) continue;
    opTasks.push({ t, quote, askId, via });
  }

  const sec1 = []; const sec2 = []; const sec3 = [];
  const ann = annotations || {};
  for (const { t, quote, askId, via } of opTasks) {
    const eventMs = Math.max(t.endedMs || 0, t.lastCommentMs || 0, t.lastEvidenceMs || 0, t.createdMs || 0);
    const recent = now - eventMs <= WINDOW_MS;
    const base = { task: t.id, quote: clip(quote, QUOTE_LEN), seat: t.assignee, state: t.state, ask: askId, via, note: ann[t.id] || '' };
    const terminal = t.state === 'done' || t.state === 'cancelled' || t.state === 'declined' || t.state === 'failed';
    const change = recent ? classifyChange(t, opts) : null;
    if (change) sec1.push({ ...base, ...change });
    if (ACTIVE_STATES.has(t.state)) {
      const last = t.lastEvidenceMs;
      const age = last ? now - last : null;
      sec2.push({ ...base, lastEvidenceMs: last, ageMs: age, stale: age === null || age > STALE_MS, why: t.state === 'result_reported' ? '已回報待驗收' : '' });
    } else if (t.state === 'done' && recent) {
      const r = reading(t);
      if (r) sec3.push({ ...base, doneMs: t.endedMs, reading: clip(r, 90) });
      else sec2.push({ ...base, lastEvidenceMs: t.lastEvidenceMs, ageMs: t.lastEvidenceMs ? now - t.lastEvidenceMs : null, stale: false, why: '已結單但無上線讀數，不算做完' });
    }
    void terminal;
  }
  // ask-level supersede: the ask itself was replaced
  for (const s of ledger.supersedes) {
    const at = ms(s.at);
    if (at !== null && now - at > WINDOW_MS) continue;
    const a = ledger.asks.get(s.ask_id);
    sec1.push({ task: '', quote: clip(a.text, QUOTE_LEN), seat: '', state: 'ask-superseded', ask: s.ask_id, via: 'ledger', note: '', kind: 'ask 被新 ask 取代', verdict: `${s.ask_id} 由 ${s.by} 取代`, reason: '(帳本 supersede)' });
  }
  const order = (a, b) => (b.ageMs || 0) - (a.ageMs || 0);
  sec2.sort(order);
  sec3.sort((a, b) => (b.doneMs || 0) - (a.doneMs || 0));
  const items = []; const seen = new Set();
  const itemId = (r) => (r.ask ? `${r.ask}:${r.task || 'ask'}` : `op:${r.task}`);
  const push = (cat, r, summ) => {
    const id = itemId(r);
    if (seen.has(id)) return;
    seen.add(id);
    const age = r.ageMs === undefined || r.ageMs === null ? null : Number((r.ageMs / 3600000).toFixed(1));
    items.push({ id, category: cat, summary: summ, detail: { quote: r.quote, verdict: r.verdict || null, reason: r.reason || null, kind: r.kind || null, seat: r.seat || null, state: r.state, last_evidence_at: r.lastEvidenceMs ? new Date(r.lastEvidenceMs).toISOString() : null, age_hours: age, stale: r.stale === undefined ? null : r.stale, reading: r.reading || null, note: r.note || null, via: r.via, ask_id: r.ask || null }, related_tasks: r.task ? [r.task] : [] });
  };
  const readingOf = new Map(sec3.map((r) => [r.task, r.reading]));
  for (const r of sec1) push('direction_changed', { ...r, reading: readingOf.get(r.task) }, `${r.kind}：${r.quote}`);
  for (const r of sec2) push('in_flight', r, `${r.seat} ${r.stale ? '超過 24 小時無證據' : '進行中'}${r.why ? `（${r.why}）` : ''}：${r.quote}`);
  for (const r of sec3) push('done', r, `已做完：${r.quote}`);
  items.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { items, generated_at: new Date(now).toISOString(), counts: { operator_tasks: opTasks.length, changed: sec1.length, running: sec2.length, stale: sec2.filter((r) => r.stale).length, done: sec3.length }, changed: sec1, running: sec2, done: sec3, ledger: { asks: ledger.asks.size } };
}

function summary(model, meta) {
  const ledgerText = meta.ledgerRead
    ? ` ${model.ledger.asks} 則${meta.ledgerPath ? `（${meta.ledgerPath}）` : ''}`
    : `未讀到${Array.isArray(meta.ledgerTried) && meta.ledgerTried.length ? `（已試：${meta.ledgerTried.join('、')}）` : ''}`;
  const lines = [`操作員交辦追蹤 ${model.generated_at}：操作員單 ${model.counts.operator_tasks}，ask 帳本${ledgerText}`];
  lines.push(`方向被改 ${model.changed.length}${model.changed.length ? '：' : '（無）'}`);
  for (const r of model.changed.slice(0, 4)) lines.push(`  ${r.task || r.ask} ${r.kind} 「${r.quote}」`);
  if (model.changed.length > 4) lines.push(`  … 另 ${model.changed.length - 4} 件見 --json`);
  lines.push(`還在跑 ${model.running.length}，其中超過 24 小時無證據 ${model.counts.stale}`);
  lines.push(`近 7 天做完（有讀數）${model.done.length}`);
  return lines.slice(0, 10).join('\n') + '\n';
}

function runFleet(args) {
  const r = spawnSync(process.env.FLEET_BIN || 'fleet', args, { encoding: 'utf8', timeout: 50000, maxBuffer: 256 * 1024 * 1024 });
  if (r.error || r.status !== 0) throw new Error(`fleet ${args.join(' ')} failed: ${r.error ? r.error.message : (r.stderr || '').trim().split('\n')[0]}`);
  return JSON.parse(r.stdout);
}

function readJson(file, what) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { throw new Error(`cannot read ${what} ${file}: ${e.message}`); }
}

function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const need = () => { if (i + 1 >= argv.length) throw new Error(`missing value for ${a}`); return argv[++i]; };
    if (a === '--tasks-json') o.tasksJson = need();
    else if (a === '--origin-json') o.originJson = need();
    else if (a === '--asks') o.asks = need();
    else if (a === '--annotations') o.annotations = need();
    else if (a === '--now') o.now = need();
    else if (a === '--json') { o.json = true; if (argv[i + 1] && !argv[i + 1].startsWith('--')) o.jsonPath = argv[++i]; }
    else throw new Error(`unknown option ${a}`);
  }
  return o;
}

function askLedgerCandidates(explicitPath, env = process.env) {
  if (explicitPath) return [explicitPath];
  const e = env || {};
  const abs = (v) => (typeof v === 'string' && path.isAbsolute(v) ? v : '');
  const { stateDir } = require('./lib/state-dir');
  const home = abs(e.HOME) || os.homedir();
  const raw = [
    path.join(stateDir(e), 'askpm.jsonl'),
    abs(e.XDG_STATE_HOME) ? path.join(e.XDG_STATE_HOME, 'autopilot', 'askpm.jsonl') : null,
    path.join(home, '.local', 'state', 'autopilot', 'askpm.jsonl'),
    path.join(home, '.autopilot', 'askpm.jsonl'),
  ];
  const out = [];
  const seen = new Set();
  for (const p of raw) {
    if (!p) continue;
    const norm = path.resolve(p);
    if (seen.has(norm)) continue;
    seen.add(norm);
    out.push(p);
  }
  return out;
}

function readAskLedger(explicitPath, env = process.env) {
  const candidates = askLedgerCandidates(explicitPath, env);
  const tried = [];
  for (const f of candidates) {
    tried.push(f);
    try {
      const text = fs.readFileSync(f, 'utf8');
      return { rows: parseAskRows(text), ledgerRead: true, ledgerPath: f, ledgerTried: tried };
    } catch (e) {
      if (explicitPath) throw new Error(`cannot read asks ${f}: ${e.message}`);
    }
  }
  return { rows: [], ledgerRead: false, ledgerPath: null, ledgerTried: tried };
}

function main(argv, env = process.env) {
  const o = parseArgs(argv);
  const now = o.now ? Date.parse(o.now) : Date.now();
  if (!Number.isFinite(now)) throw new Error('bad --now');
  let tasks; let originList = [];
  if (o.tasksJson) {
    tasks = readJson(o.tasksJson, 'tasks');
    originList = o.originJson ? readJson(o.originJson, 'origin list') : [];
  } else {
    tasks = runFleet(['tasks', '--all', '--json']);
    originList = o.originJson ? readJson(o.originJson, 'origin list') : runFleet(['tasks', '--all', '--json', '--origin', 'operator']);
  }
  if (!Array.isArray(tasks)) throw new Error('tasks json is not an array');
  const { rows: askRows, ledgerRead, ledgerPath, ledgerTried } = readAskLedger(o.asks, env);
  const annotations = o.annotations ? readJson(o.annotations, 'annotations') : {};
  const model = build({ tasks, originList, askRows, annotations, now });
  const meta = { source: o.tasksJson ? `tasks-json ${path.basename(o.tasksJson)}` : 'fleet CLI', ledgerRead, ledgerPath, ledgerTried };
  if (o.json) {
    const body = `${JSON.stringify({ schema: SCHEMA, generated_at: model.generated_at, counts: model.counts, ledger_read: ledgerRead, ledger_path: ledgerPath, ledger_tried: ledgerTried, items: model.items }, null, 2)}\n`;
    if (o.jsonPath) fs.writeFileSync(o.jsonPath, body); else process.stdout.write(body);
    if (o.jsonPath) process.stdout.write(summary(model, meta));
  } else {
    process.stdout.write(summary(model, meta));
  }
  return 0;
}

if (require.main === module) {
  try { process.exit(main(process.argv.slice(2))); } catch (e) { process.stderr.write(`operator-asks-page: ${e.message}\n`); process.exit(2); }
}

module.exports = { build, classifyChange, normTask, reading, parseAskRows, summary, askLedgerCandidates, readAskLedger, isOperatorOrigin, OP_TITLE_BODY_RE, SCHEMA, KEYWORDS, SCOPE_CUT };
