'use strict';
// PM profile: in-flight work from `fleet pm resume`, the operator's last words, git state.
const crypto = require('crypto');
const store = require('../handoff-store.js');
const { resolveSeatAddr } = require('../seat-addr.js');
const { fleet, quota, cutSections, gitSource, inFlightSource, ID_RE, clipBytes } = require('./common.js');
const { lastOperatorResult } = require('./worker.js');

const sha16 = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 16);

function computeWorkCursor(rows) {
  const items = (rows || []).map((line) => String(line).trim()).filter(Boolean).sort();
  return `${sha16(items.join('\n'))}:${items.length}`;
}

const SECTIONS = [['IN_FLIGHT', 20], ['UNLANDED', 10], ['NEEDS_REPLY', 10], ['AWAITING_MY_ACCEPT', 10]];

function lastSentences(text, maxChars = 300, maxSentences = 5) {
  const tail = String(text || '').slice(-maxChars);
  const parts = tail.split(/(?<=[。！？!?.\n])/).map((s) => s.trim()).filter(Boolean);
  return parts.slice(-maxSentences).join(' ');
}

function collect({ seat, timeoutMs, resumeTimeoutMs, cwd, env, sessionId, transcriptPath }) {
  const o = { timeoutMs, cwd, env, sessionId };
  // Full address (ns/courier/member) to the courier; a short name that cannot be completed stays as given.
  seat = resolveSeatAddr(seat, env || process.env) || seat;
  const sources = {};
  let hubTruncated = false;
  const openIds = [];

  // 即時，因為 open_ids 與 work_cursor 取自這份 IN_FLIGHT；讀舊表會把已結的單當成仍在途。
  let r = fleet(['pm', 'resume', '--seat', seat, '--role', 'pm'], { ...o, timeoutMs: resumeTimeoutMs || timeoutMs || 15000 });
  const parts = seat.split('/');
  const cacheSeat = parts[parts.length - 1];
  const address = parts.length === 3 ? seat : null;
  // 查單失敗或回的是過期快取時，hub 把狀態印在輸出裡（exit 仍可能為 0、stdout 仍可能帶舊段）：
  // 看到「task query 失敗」或「快取過期」就整段判讀不到、不解析段。只認這兩個標記字樣，
  // 不依賴括號裡的錯誤文字（會改）。ref 驗證因此降為警告，筆記照常收下。
  const failMark = ['task query 失敗', '快取過期'].filter((m) => String(r.stdout || '').includes(m)).join('、');
  const failed = (!r.ok && !r.stdout) || failMark;
  let cached = null;
  if (failed) {
    cached = store.readResumeCache(cacheSeat, address, env);
    if (cached) r = { ...r, stdout: cached.stdout };
  } else if (r.ok) {
    store.writeResumeCache(cacheSeat, address, r.stdout, env);
    cached = null;
  }
  if (failed && !cached && !r.stdout) {
    sources.fleet_resume = { status: 'unavailable', reason: r.reason };
  } else if (failed && !cached) {
    sources.fleet_resume = { status: 'unavailable', reason: failMark };
  } else {
    hubTruncated = /已截斷/.test(r.stdout);
    const secs = cutSections(r.stdout);
    const data = {};
    for (const [name, limit] of SECTIONS) {
      const s = secs[name];
      if (!s) { data[name] = { total: 0, shown: 0, rows: [], absent: true }; continue; }
      const q = quota(s.rows, limit);
      if (s.count !== null && s.count > q.total) q.total = s.count;
      data[name] = q;
    }
    // open_ids 收全部四段的單號（不只 IN_FLIGHT）：衝突比對與 ref 驗證靠它，漏段就是誤報來源
    for (const [name] of cached ? [] : SECTIONS) {
      const rows = secs[name] ? secs[name].rows.join('\n') : '';
      for (const m of rows.match(ID_RE) || []) if (!openIds.includes(m)) openIds.push(m);
    }
    sources.fleet_resume = { status: cached ? 'cached' : r.ok ? 'ok' : 'partial', ...(cached ? { observed_at: cached.observed_at, reason: failMark || r.reason } : r.ok ? { observed_at: (store.readResumeCache(cacheSeat, address, env) || {}).observed_at } : { reason: r.reason }), sections: data };
  }

  // last_operator 是提示用的頭資訊，30 秒內的舊字可接受。
  const c = fleet(['pm', 'resume', '--seat', seat, '--role', 'pm', '--check', '--json', '--max-age', '30'], o);
  if (!c.ok) sources.operator = { status: 'unavailable', reason: c.reason };
  else {
    try {
      const j = JSON.parse(c.stdout);
      sources.operator = { status: 'ok', last_operator: lastSentences(j.last_operator) };
    } catch { sources.operator = { status: 'unavailable', reason: 'bad json' }; }
  }

  sources.git = gitSource(o);
  sources['在途'] = inFlightSource(o);
  const infRows = sources.fleet_resume.status !== 'cached' && sources.fleet_resume.sections ? sources.fleet_resume.sections.IN_FLIGHT.rows : [];
  const workCursor = computeWorkCursor(infRows);
  const inf = sources.fleet_resume.sections ? sources.fleet_resume.sections.IN_FLIGHT.total : 'n/a';
  const summary = clipBytes(`pm in_flight=${inf} branch=${sources.git.branch || 'n/a'}`, 160);
  // last_operator still comes from the hub check above; a supplied transcriptPath
  // is only validated (same own-session/readable/user-message rules as worker).
  const op = lastOperatorResult(transcriptPath, sessionId);
  return { sources, hub_truncated: hubTruncated, open_ids: openIds.slice(0, 50), work_cursor: workCursor, summary, last_operator: sources.operator.last_operator || '', ...(op.error ? { last_operator_error: op.error } : {}) };
}

module.exports = { collect, lastSentences, computeWorkCursor };
