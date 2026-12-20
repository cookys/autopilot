'use strict';

// Pre-open gate for operator cards (M1/M2/M5) and the self-approve exit (M3).
// The gate runs on every open. AUTOPILOT_CARD_PREGATE=off skips it only for an open that carries none of
// --tier / --scope / --hangar-path (unrelated tests). Missing --tier/--scope/--hangar-path is not refused:
// omitted --tier defaults to 2, omitted --scope is inferred from --category, omitted --hangar-path stays empty.
// Precedent loading is loadPrecedentCards(); tests stub it with OPEN_DECISION_PRECEDENT_JSON
// and OPEN_DECISION_FLEET_BIN. Waiting-state clear is clearLaneWaiting(); tests stub it
// with OPEN_DECISION_CLEAR_WAITING_HOOK (an executable given the task id).

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const RED_LINE_ANCHORS = path.join(__dirname, '..', '..', 'references', 'red-line-anchors.txt');
const TASK_ID = /^[0-9A-HJKMNP-TV-Z]{26}$/;

function overreachActive(ex, env = process.env) {
  if (ex.tier !== undefined || ex.scope !== undefined || ex['hangar-path'] !== undefined) return true;
  return env.AUTOPILOT_CARD_PREGATE !== 'off';
}

// Decide-card open no longer requires these flags. Fill what can be inferred; leave the rest empty.
function fillOpenDefaults(ex) {
  if (ex.category === 'public-visibility') ex.category = 'public-release';
  if (ex.tier === undefined || String(ex.tier).trim() === '') ex.tier = '2'; // default 2: omitted tier is not a lane-self 0/1 refusal
  if (ex.scope === undefined || String(ex.scope).trim() === '') {
    if (ex.category === 'public-release' || ex.category === 'presence') ex.scope = 'external';
    else if (ex.category && ex.category !== 'identity') ex.scope = 'fleet-internal'; // identity scope is not inferred: allow-list needs the caller's own --scope
  }
}

function readRedLineAnchors(env = process.env) {
  const file = env.OPEN_DECISION_RED_LINE_ANCHORS || RED_LINE_ANCHORS;
  try {
    const lines = fs.readFileSync(file, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
    if (lines.length === 0) return { error: file };
    return { file, anchors: lines };
  } catch (_e) {
    return { error: file };
  }
}

function redLineAnchorError(notAuthorized, env = process.env) {
  const raw = typeof notAuthorized === 'string' ? notAuthorized.trim() : '';
  const at = raw.indexOf(':');
  const id = (at < 0 ? raw : raw.slice(0, at)).trim().toLowerCase();
  if (id !== 'red-line') return null;
  const cite = at < 0 ? '' : raw.slice(at + 1);
  const list = readRedLineAnchors(env);
  if (list.error) {
    return { code: 7, message: `open-decision: 拒絕開卡：紅線錨點白名單讀不到（${list.error}），fail closed；沒有寫入任何東西` };
  }
  const hit = list.anchors.find((a) => cite.split(/[^A-Za-z0-9_-]+/).includes(a));
  if (!hit) {
    return { code: 7, message: `open-decision: 拒絕開卡：--not-authorized red-line: 必須引用白名單錨點（${list.anchors.join('、')}）；沒有寫入任何東西` };
  }
  return null;
}

// 'none' 或以「機隊沒有路徑」開頭的說明文字，都表示機隊沒有路徑（需操作員本人到場）。
function noHangarPath(v) {
  if (typeof v !== 'string') return false;
  const t = v.trim();
  return t === 'none' || /^none\s*[:：]/.test(t) || t.startsWith('機隊沒有路徑');
}

function dispatchLine(ex) {
  const how = ex['hangar-path'] && !noHangarPath(ex['hangar-path']) ? ex['hangar-path'] : 'lane-or-hangar does this itself';
  const who = ex.executor || 'ns/cc/hangar--claude';
  return `派工：fleet dispatch --assignee ${who} -- ${how}`;
}

function parseFleetShow(id, stdout) {
  const text = String(stdout || '');
  try {
    const j = JSON.parse(text);
    return Object.assign({ id }, j);
  } catch (_e) { /* text */ }
  const pick = (k) => {
    const m = text.match(new RegExp(`(?:^|\\n)\\s*${k}\\s*[:=]\\s*(\\S+)`));
    return m ? m[1] : '';
  };
  return { id, answer_id: pick('answer_id') || pick('answer-id'), host: pick('host'), asset: pick('asset'), action: pick('action'), status: pick('status') || 'answered' };
}

// -> { cards } | { error }
function loadPrecedentCards(env = process.env) {
  const cards = [];
  if (env.OPEN_DECISION_PRECEDENT_JSON) {
    try {
      const parsed = JSON.parse(fs.readFileSync(env.OPEN_DECISION_PRECEDENT_JSON, 'utf8'));
      if (Array.isArray(parsed)) cards.push(...parsed);
    } catch (e) {
      return { error: `precedent file unreadable (${e.message})` };
    }
  } else {
    const bin = env.OPEN_DECISION_FLEET_BIN || 'fleet';
    const list = spawnSync(bin, ['decision', 'list', '--all'], { encoding: 'utf8', timeout: 20000 });
    if (list.error || list.status !== 0) return { error: 'fleet decision list --all failed' };
    const ids = [...new Set([...String(list.stdout).matchAll(/\bd-[0-9a-f]{8}\b/g)].map((m) => m[0]))];
    for (const id of ids) {
      const show = spawnSync(bin, ['decision', 'show', id], { encoding: 'utf8', timeout: 20000 });
      if (show.error || show.status !== 0) return { error: `fleet decision show ${id} failed` };
      cards.push(parseFleetShow(id, show.stdout));
    }
  }
  const ledger = env.AUTOPILOT_GO_LEDGER || env.OPEN_DECISION_GO_LEDGER;
  if (ledger) {
    let raw;
    try { raw = fs.readFileSync(ledger, 'utf8'); } catch (e) { return { error: `go-ledger unreadable (${e.message})` }; }
    for (const line of raw.split('\n')) {
      const p = line.split('\t');
      if (p[0] !== 'precedent' || p.length < 5) continue;
      cards.push({ answer_id: p[1], host: p[2], asset: p[3], action: p[4], id: p[5] || '' });
    }
  }
  return { cards };
}

function precedentHit(ex, env = process.env) {
  const host = String(ex.host || '').trim().toLowerCase();
  const asset = String(ex.asset || '').trim().toLowerCase();
  const action = String(ex.action || '').trim().toLowerCase();
  if (!host || !asset || !action) return null;
  const loaded = loadPrecedentCards(env);
  if (loaded.error) return { error: loaded.error };
  for (const c of loaded.cards) {
    if (String(c.host || '').trim().toLowerCase() !== host) continue;
    if (String(c.asset || '').trim().toLowerCase() !== asset) continue;
    if (String(c.action || '').trim().toLowerCase() !== action) continue;
    const answer = c.answer_id || c.answerId || '';
    if (!answer) continue; // only a card with a recorded answer is a precedent; open, withdrawn or dismissed ones are not
    return { id: c.id || '', answer_id: answer };
  }
  return null;
}

// -> null | { code, message }
function preOpenOverreach(args, ex, env = process.env) {
  if (!overreachActive(ex, env)) return null;
  const anchor = redLineAnchorError(args['not-authorized'], env);
  if (anchor) return anchor;
  fillOpenDefaults(ex);
  // Omitted --tier/--scope stay allowed (defaults fill them). A supplied value that is not in the allow-list is refused.
  const badGate = [];
  if (!['0', '1', '2'].includes(String(ex.tier))) badGate.push(`--tier 0|1|2（收到 "${ex.tier}"）`);
  if (ex.scope !== undefined && String(ex.scope).trim() !== '' && !['fleet-internal', 'external'].includes(ex.scope)) {
    badGate.push(`--scope fleet-internal|external（收到 "${ex.scope}"）`);
  }
  if (badGate.length) {
    return { code: 7, message: `open-decision: 拒絕開卡：開卡前閘欄位無效 ${badGate.join('、')}；沒有寫入任何東西` };
  }
  const hangarGiven = typeof ex['hangar-path'] === 'string' && Boolean(ex['hangar-path'].trim());
  const items = Array.isArray(ex['execution-item']) ? ex['execution-item'] : [];
  if (ex.category === 'presence' && (args.kind !== 'step' || items.length > 0 || (args.option && args.option.length))) {
    return { code: 7, message: `open-decision: 拒絕開卡：presence 只能 --kind step，不得夾帶其他執行項；沒有寫入任何東西\n${dispatchLine(ex)}` };
  }
  // --device/--location/--screen-text/--verification stay optional: the step --question is enough for a person to act.
  // --cookys-path-tried stays optional: missing evidence must not block the card; a provided id is still checked for shape.
  if ((ex.category === 'presence' || args.kind === 'step') && ex.category !== 'identity' && hangarGiven && noHangarPath(ex['hangar-path'])) {
    const dev = typeof ex.device === 'string' ? ex.device.trim() : '';
    if (!(dev.startsWith('physical:') || dev.startsWith('實體'))) {
      const tried = ex['cookys-path-tried'];
      if (typeof tried === 'string' && tried.trim() && !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(tried.trim())) {
        return { code: 7, message: `open-decision: 拒絕開卡：--cookys-path-tried 必須是 26 碼 Crockford id（單號或訊息 id）。先派 hangar 走 cookys→sudo 試，拿失敗實證再開卡；沒有寫入任何東西` };
      }
    }
  }
  const nab = ex['not-answered-before'];
  const hit = precedentHit(ex, env);
  if (hit && hit.error) {
    return { code: 7, message: `open-decision: 拒絕開卡：先例比對失敗（${hit.error}），fail closed；沒有寫入任何東西` };
  }
  if (hit && !(typeof nab === 'string' && nab.trim())) {
    return { code: 7, message: `open-decision: 拒絕開卡：先例已答 ${hit.answer_id}（卡 ${hit.id || 'go-ledger'}）。要重開請加 --not-answered-before <為何不同>；沒有寫入任何東西` };
  }
  // 七類之一且機隊沒有路徑（hangar-path=none）：這類卡依規則本來就要給操作員，tier 0、1 也要能開卡（PM 擴範圍，單 01M9341W9T）。
  const sevenNoPath = ['money', 'identity', 'presence', 'goal', 'public-release', 'unbackable-loss', 'authority'].includes(ex.category) && hangarGiven && noHangarPath(ex['hangar-path']);
  // 改目標、授權或擴權只有操作員能決定（11-15 卡第 4、7 類），跟操作本身的 tier 無關（單 01M99E517D 第 1 項）。
  // 類別是 lane 自己填的標籤，單靠它不能放行：goal 卡的越權邊界必須是 goal-change，authority 卡必須是
  // scope-expansion（hetero 審查 pmtooldefects g1：把唯讀比對改標成 goal 就能繞過 tier 擋）。
  const naRaw = typeof args['not-authorized'] === 'string' ? args['not-authorized'].trim() : '';
  const naId = (naRaw.indexOf(':') < 0 ? naRaw : naRaw.slice(0, naRaw.indexOf(':'))).trim().toLowerCase();
  const ownerOnlyCategory = (ex.category === 'goal' && naId === 'goal-change') || (ex.category === 'authority' && naId === 'scope-expansion');
  // tier 只擋破壞性。會改變外部看得到的東西，或要操作員本人動手（scope=external，或 public-release／presence／money／identity），不論 tier 都要能開卡。
  // goal／authority 仍只靠上面的 ownerOnlyCategory（必須配對 goal-change／scope-expansion）。unbackable-loss 不在此列。
  const externalOrOwnerCategory = ex.scope === 'external' || ['public-release', 'presence', 'money', 'identity'].includes(ex.category);
  if ((ex.tier === '0' || ex.tier === '1') && !sevenNoPath && !ownerOnlyCategory && !externalOrOwnerCategory) {
    const why = ex.tier === '0' ? 'tier 0（可丟棄或可重建，lane 自己處理）' : 'tier 1（可回復，lane 自己處理）';
    return { code: 7, message: `open-decision: 拒絕開卡：${why}；沒有寫入任何東西\n${dispatchLine(ex)}\n這樣寫就會過：node scripts/open-decision.js open --category public-release --scope external --tier 1 ...（改變外部看得到的東西、或要操作員本人動手時用；純機隊內部可回復的事請照上一行派工）` };
  }
  const signals = typeof ex.signals === 'string' ? ex.signals.split(',').map((s) => s.trim()).filter(Boolean) : [];
  if (ex.scope === 'fleet-internal' && ex.token === 'existing') {
    return { code: 7, message: `open-decision: 拒絕開卡：fleet-internal 既有 token，lane/hangar 原樣處理，不開操作員卡；沒有寫入任何東西\n${dispatchLine(ex)}` };
  }
  if (hangarGiven && ex.scope === 'fleet-internal' && signals.length === 1 && signals[0] === 'none') {
    return { code: 7, message: `open-decision: 拒絕開卡：fleet-internal 且 signals=none，lane 自己裁；沒有寫入任何東西\n${dispatchLine(ex)}` };
  }
  if (ex.scope === 'fleet-internal' && hangarGiven && !noHangarPath(ex['hangar-path'])) {
    return { code: 7, message: `open-decision: 拒絕開卡：fleet-internal 已有 hangar 路徑；沒有寫入任何東西\n${dispatchLine(ex)}` };
  }
  return null;
}

function clearLaneWaiting(taskId, env = process.env) {
  const hook = env.OPEN_DECISION_CLEAR_WAITING_HOOK;
  if (hook) {
    const r = spawnSync(hook, [taskId], { encoding: 'utf8' });
    if (r.error || r.status !== 0) return { ok: false, error: (r.stderr || r.error || 'clear waiting failed').toString().trim() };
    return { ok: true };
  }
  const bin = env.OPEN_DECISION_FLEET_BIN || 'fleet';
  const r = spawnSync(bin, ['task', 'progress', taskId, 'working'], { encoding: 'utf8', timeout: 20000 });
  if (r.error || r.status !== 0) return { ok: false, error: (r.stderr || 'fleet task progress failed').toString().trim() };
  return { ok: true };
}

function selfApprove(ex, env = process.env) {
  const task = ex.task;
  const rule = ex['rule-ref'];
  const assignee = ex.assignee;
  if (!TASK_ID.test(String(task || ''))) return { code: 2, message: 'self-approve needs --task <26-char fleet task id>' };
  if (typeof rule !== 'string' || !rule.trim()) return { code: 2, message: 'self-approve needs --rule-ref <ref>' };
  if (typeof assignee !== 'string' || !/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(assignee)) return { code: 2, message: 'self-approve needs --assignee namespace/courier/member' };
  const ledger = ex['go-ledger'] || env.AUTOPILOT_GO_LEDGER || env.OPEN_DECISION_GO_LEDGER;
  const daily = ex['daily-summary'] || env.AUTOPILOT_OPERATOR_DAILY || env.OPEN_DECISION_OPERATOR_DAILY;
  if (!ledger) return { code: 2, message: 'self-approve needs --go-ledger or AUTOPILOT_GO_LEDGER' };
  if (!daily) return { code: 2, message: 'self-approve needs --daily-summary or AUTOPILOT_OPERATOR_DAILY' };
  const cleared = clearLaneWaiting(task, env);
  if (!cleared.ok) return { code: 4, message: `self-approve: waiting state not cleared: ${cleared.error}` };
  const line = `self-approve\t${new Date().toISOString()}\t${task}\t${rule.trim()}\t${assignee}\n`;
  fs.mkdirSync(path.dirname(path.resolve(ledger)), { recursive: true });
  fs.mkdirSync(path.dirname(path.resolve(daily)), { recursive: true });
  fs.appendFileSync(ledger, line);
  fs.appendFileSync(daily, `${task} ${rule.trim()} ${assignee}\n`);
  return { code: 0, message: `self-approve ${task}` };
}

module.exports = {
  overreachActive, fillOpenDefaults, readRedLineAnchors, redLineAnchorError, loadPrecedentCards, precedentHit, preOpenOverreach, clearLaneWaiting, selfApprove, dispatchLine,
};
