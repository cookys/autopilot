#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { scanTranscriptLines, readScanOffset, writeScanOffset } = require('./lib/read-transcript-tail.js');
const { seatFromAddress } = require('./lib/pm-resume.js');
const pluginRoot = path.resolve(__dirname, '..');
const state = process.env.AUTOPILOT_STATE_DIR || path.join(os.homedir(), '.autopilot', 'state');
const member = value => String(value || '').split('/').pop().replace(/@.*$/, '').trim();
// The gate is the ORIGINAL exact four states, matched without normalization (no-relaxation:
// 01M9SR06SA6PV9V5EFM8JR9RHA review fix). task_accepted/blocked_human were never admitted, and
// trim/lowercase normalization is not added: a widened set or a normalized match lets a redo
// dispatch through a state the frozen gate rejects.
// Ticket 01MAENGGG0APPDYKH2Y2QA0P0P narrows this gate further: `waiting` is no longer a redo
// state (item 3 — a waiting ticket is not re-dispatched; its wait is the assignee's own
// declaration). The frozen no-relaxation rule still holds for what remains: exact match, no
// trim/lowercase normalization, no other state added.
const REDO_STATES = ['open', 'running', 'queued'];
// Off switch (ticket 01MAENGGG0APPDYKH2Y2QA0P0P item 4): AUTOPILOT_REDO_ON_REJECT=off|0|false|no
// disables the whole hook during a release or maintenance window. The stop-aggregator C4 audit
// (AUTOPILOT_<STEM>) records the override; this hook honours it itself.
const OFF_VALUES = /^(off|0|false|no)$/i;
function switchedOff() {
  if (OFF_VALUES.test(String(process.env.AUTOPILOT_REDO_ON_REJECT || '').trim())) return true;
  // Same config path the rest of autopilot uses ($AUTOPILOT_CONFIG_FILE or ~/.autopilot/config.json).
  try {
    const file = process.env.AUTOPILOT_CONFIG_FILE || path.join(os.homedir(), '.autopilot', 'config.json');
    if (!fs.existsSync(file)) return false;
    const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    const v = cfg && typeof cfg === 'object' && cfg.hooks ? cfg.hooks['redo-on-reject'] : undefined;
    return v === false || (typeof v === 'string' && OFF_VALUES.test(v.trim()));
  } catch { return false; }
}
// The ONLY accepted trigger is the structured rejection notice the fleet system sends
// (courier task_wiring notify_reopen): channel tag message_id="reopen-<TASK>-<ms>" AND a body
// that starts "[fleet task <TASK>] reopened by the requester:". Both id slots must name the
// same ticket; the body is never scanned for ids (a human chat mentioning 退回 or quoting a
// notice no longer triggers — ticket 01MAENGGG0APPDYKH2Y2QA0P0P). The text, trimmed, must be
// exactly one such envelope from first to last: a quoted notice inside chat, or a body carrying
// another channel marker, is not a notice.
const TASK_ID = '[0-9A-HJKMNP-TV-Z]{26}';
const REOPEN_MSG_ID = new RegExp(`^reopen-(${TASK_ID})-\\d+$`, 'i');
const REOPEN_HEADER = new RegExp(`^\\s*\\[fleet task (${TASK_ID})\\] reopened by the requester:`);
// Each pending item carries a marker; the marker maps to the redo-dispatch --trigger value. The
// reopen notice marker is 'reopen_notice' but its trigger word is 'reopen'; the two new markers
// (dispatch_failed, review_fix) are their own trigger values.
const triggerFor = marker => marker === 'reopen_notice' ? 'reopen' : marker;
// PM 裁定 01MB204Z1MDRS8SY0G2RV6A6YK item 3: 環境退件不可觸發自動重派 — 身分修復前
// 重做只會把同一個環境錯誤重做三次。退件原因字串清單寫死在此：任何一行帶上這些
// token 一律不觸發 dispatch_failed（含 status=verify_failed 但 output 帶環境原因者，
// 環境 token 優先於 verify_failed）。verify_failed 本身是 dispatch-hetero 的測試／驗證
// 失敗終態（環境變體另有 verify_env_error/verify_inconclusive），故只剩無環境 token
// 的 verify_failed 才算測試失敗而觸發。boundary_rejected / precondition_failed
// status 行同理排除（原本就不匹配，但明列鎖死）。
const ENV_REJECT_REASONS = ['target_precommit_failed', 'boundary_rejected', 'precondition_failed', 'verify_env_error', 'verify_inconclusive', 'verify_timeout', 'engine_unavailable'];
const hasEnvReject = text => ENV_REJECT_REASONS.some(r => text.includes(r));
// JSON escape 寫法（_ 等）解碼後再比對，否則 escape 過的環境 token 繞過閘門。
const decodeJsonEscapes = text => text.replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));

function run() {
  if (switchedOff()) return;
  const payload = JSON.parse(fs.readFileSync(0, 'utf8'));
  const resolved = seatFromAddress(process.env.AUTOPILOT_FLEET_ADDRESS || process.env.FLEET_ADDRESS || process.env.FLEET_MEMBER || process.env.FLEET_SEAT);
  const seat = resolved && resolved.member.trim();
  if (payload.agent_id || !seat || !payload.transcript_path) return;
  const hash = crypto.createHash('sha256').update(payload.transcript_path).digest('hex');
  const seatHash = crypto.createHash('sha256').update(seat).digest('hex').slice(0, 12);
  const offset = path.join(state, `redo-on-reject-${hash}-${seatHash}.offset`);
  const firstScan = !fs.existsSync(offset);
  const cutoff = Date.now() - Number(process.env.REDO_ON_REJECT_FIRST_WINDOW_S ?? 900) * 1000;
  const skippedPath = `${offset}.skipped`;
  let skipped; try { skipped = new Set(JSON.parse(fs.readFileSync(skippedPath, 'utf8'))); } catch { skipped = new Set(); }
  const pending = [];
  const seen = new Set();
  const scan = scanTranscriptLines(payload.transcript_path, firstScan ? 0 : readScanOffset(offset), line => {
    // dispatch_failed: a dispatch result line (not a channel envelope) carrying a failure status
    // and a ticket ULID, scanned on the raw line before the channel filter. The fleet_task field
    // is preferred; else the first ULID on the line. No ticket id, no trigger. This detector runs
    // BEFORE the channel rows' JSON parse, so on the FIRST scan it applies the same timestamp
    // gate as those rows (01MAPPK3 review item 3): a line that is not JSON, carries no
    // parseable timestamp, or predates the cutoff is skipped. Later scans keep the raw shape.
    // PM 01MB204Z item 3 分流：只剩無環境 token 的 verify_failed（測試失敗）觸發；
    // target_precommit_failed / boundary_rejected / precondition_failed 等環境退件
    // （含 verify_failed 行帶環境原因）一律不觸發，見 ENV_REJECT_REASONS。
    if (/"status"\s*:\s*"(?:verify_failed|target_precommit_failed|boundary_rejected|precondition_failed)"/.test(decodeJsonEscapes(line)) && !hasEnvReject(decodeJsonEscapes(line))) {
      let fresh = !firstScan;
      if (firstScan) {
        let row = null; try { row = JSON.parse(line); } catch { row = null; }
        fresh = !!row && typeof row.timestamp === 'string' && Number.isFinite(Date.parse(row.timestamp)) && Date.parse(row.timestamp) >= cutoff;
      }
      if (fresh) {
        const ft = line.match(/"fleet_task"\s*:\s*"([0-9A-HJKMNP-TV-Z]{26})"/i);
        const found = ft ? ft[1] : (line.match(/[0-9A-HJKMNP-TV-Z]{26}/i) || [])[0];
        if (found) {
          const task = found.toUpperCase();
          const key = `${task}:dispatch_failed`;
          // The triggering line's text (bounded) rides to the redo dispatch as the context file.
          if (!seen.has(key)) { seen.add(key); pending.push({ task, marker: 'dispatch_failed', text: line.slice(0, 2000) }); }
        }
      }
    }
    if (!line.includes('channel')) return;
    let row; try { row = JSON.parse(line); } catch { return; }
    // 已知限制（PM 裁定 01M9SAGMRT）：首次掃描略過沒有 timestamp 的列；真實 transcript 的 user／queued_command 列都帶 timestamp。
    if (firstScan && (typeof row.timestamp !== 'string' || !Number.isFinite(Date.parse(row.timestamp)) || Date.parse(row.timestamp) < cutoff)) return;
    const content = row.type === 'user' ? row.message && row.message.content
      : row.type === 'attachment' && row.attachment && row.attachment.type === 'queued_command' && typeof row.attachment.prompt === 'string' ? row.attachment.prompt : null;
    const texts = typeof content === 'string' ? [content] : Array.isArray(content) ? content.filter(x => x && x.type === 'text').map(x => x.text) : [];
    for (const text of texts) {
      if (typeof text !== 'string') continue;
      // Anchor the envelope: after trimming, the WHOLE text must be exactly one
      // <channel …>…</channel> and nothing else. An unanchored scan finds a quoted notice
      // inside chat (lead-in text, a second envelope, trailing words) and treats it as a
      // real notice; the body must likewise carry no further channel marker.
      const envelope = /^<channel\b([^>]*)>([\s\S]*)<\/channel>$/.exec(text.trim());
      if (!envelope) continue;
      if (/<channel\b|<\/channel>/.test(envelope[2])) continue;
      const block = envelope;
      // review_fix: a channel message whose text carries a FIX-THEN-SHIP verdict and a ticket
      // ULID. No source requirement — the verdict may arrive from any reviewer channel. The
      // channel body (bounded) rides to the redo dispatch as the context file.
      if (block[2].includes('FIX-THEN-SHIP')) {
        const m = block[2].match(/[0-9A-HJKMNP-TV-Z]{26}/i);
        if (m) {
          const task = m[0].toUpperCase();
          const key = `${task}:review_fix`;
          if (!seen.has(key)) { seen.add(key); pending.push({ task, marker: 'review_fix', text: block[2].slice(0, 2000) }); }
        }
      }
      if (!/\bsource=["']fleet["']/.test(block[1])) continue;
      const msgId = (block[1].match(/\bmessage_id=(?:"([^"]*)"|'([^']*)')/) || [])[1] || (block[1].match(/\bmessage_id=(?:"([^"]*)"|'([^']*)')/) || [])[2] || '';
      const tagMatch = msgId.match(REOPEN_MSG_ID);
      if (!tagMatch) continue;
      const header = block[2].match(REOPEN_HEADER);
      // The tag's ticket and the body header's ticket must agree: a quoted or forwarded body
      // under a different message id is not a notice.
      if (!header || header[1].toUpperCase() !== tagMatch[1].toUpperCase()) continue;
      const task = tagMatch[1].toUpperCase();
      const redoKey = `${task}:reopen_notice`;
      if (!seen.has(redoKey)) { seen.add(redoKey); pending.push({ task, marker: 'reopen_notice' }); }
    }
  });
  fs.mkdirSync(state, { recursive: true, mode: 0o700 });
  let processed = 0;
  let remaining = false;
  let contextWriteFailed = false;
  const skip = (item, reason) => {
    skipped.add(`${item.task}:${item.marker}`);
    fs.writeFileSync(skippedPath, JSON.stringify([...skipped]), { mode: 0o600 });
    if (reason) fs.appendFileSync(path.join(state, 'redo-on-reject-audit.jsonl'), JSON.stringify({ time: new Date().toISOString(), task: item.task, marker: item.marker, trigger: triggerFor(item.marker), reason }) + '\n', { mode: 0o600 });
  };
  for (const item of pending) {
    if (skipped.has(`${item.task}:${item.marker}`)) continue;
    const stamp = path.join(state, `redo-on-reject-${seatHash}-${item.task}.stamp`);
    try { if (Date.now() - fs.statSync(stamp).mtimeMs < 600000) continue; } catch {}
    if (processed >= 1) { remaining = true; break; }
    processed++;
    const result = spawnSync(process.env.FLEET_BIN || 'fleet', ['task', 'show', item.task, '--json'], { encoding: 'utf8', timeout: 2000 });
    if (result.status !== 0) { skip(item, 'fleet-task-show-failed'); continue; }
    let task; try { const out = result.stdout; const data = JSON.parse(out.slice(out.indexOf('{'), out.lastIndexOf('}') + 1)); task = data.task || data; } catch { skip(item, 'fleet-task-show-invalid-json'); continue; }
    // Exact-match state gate, no normalization (the frozen gate; see REDO_STATES above).
    if (!REDO_STATES.includes(task.state)) {
      // 01MAENGGG0APPDYKH2Y2QA0P0P item 3: `waiting` is a deliberate exclusion, not an
      // unknown state — a waiting ticket's wait is the assignee's own declaration.
      skip(item, task.state === 'waiting' ? 'waiting' : `not-open:${task.state}`);
      continue;
    }
    if (member(task.assignee) !== seat) {
      skip(item);
      continue;
    }
    // Item 3: never redo while a dispatch for this ticket is still running. redo-dispatch.js
    // logs one result line per finished attempt in <state>/redo-dispatch/<task>-<ms>.log;
    // a log without that line is a live child.
    const redoDir = path.join(state, 'redo-dispatch');
    let running = false;
    try {
      for (const f of fs.readdirSync(redoDir)) {
        if (!f.startsWith(`${item.task}-`) || !f.endsWith('.log')) continue;
        const text = fs.readFileSync(path.join(redoDir, f), 'utf8');
        if (!/"ended_at_ms"\s*:/.test(text)) { running = true; break; }
      }
    } catch { /* no redo-dispatch dir: nothing running */ }
    if (running) { skip(item, 'dispatch-running'); continue; }
    // Item 3: a dependency predecessor that is not finished holds the redo. The P8 queue
    // rule (courier eval_after) releases a successor only when every `after` predecessor is
    // Done; a cancelled/failed/missing predecessor is broken, never released. The same
    // rule gates a redo here: read each predecessor's state (bounded) and hold on anything
    // not done. An unreadable predecessor holds too (fail-safe: no redo on unknown).
    const deps = Array.isArray(task.queue && task.queue.after) ? task.queue.after
      : Array.isArray(task.chain_after) ? task.chain_after : [];
    let depHold = null;
    for (const dep of deps) {
      if (typeof dep !== 'string' || !/^[0-9A-HJKMNP-TV-Z]{26}$/i.test(dep)) continue;
      const depId = dep.toUpperCase();
      let depState = null;
      try {
        const r = spawnSync(process.env.FLEET_BIN || 'fleet', ['task', 'show', depId, '--json'], { encoding: 'utf8', timeout: 2000 });
        if (r.status === 0) { const out = r.stdout; const data = JSON.parse(out.slice(out.indexOf('{'), out.lastIndexOf('}') + 1)); depState = (data.task || data).state; }
      } catch { /* fail-safe below */ }
      if (depState !== 'done') { depHold = depState === null ? `dep-unreadable:${depId}` : `dep-not-done:${depId}:${depState}`; break; }
    }
    if (depHold) { skip(item, depHold); continue; }
    // The triggering text rides to the redo dispatch as a context file (redo-dispatch puts it
    // in the brief's 觸發內容 section). reopen keeps the original shape: no context file.
    // A failed spawn leaves no residue: the file goes with it; the detached child deletes it
    // when the dispatch run ends.
    let contextFile = null;
    if (item.marker !== 'reopen_notice' && item.text) {
      const ctxDir = path.join(state, 'redo-trigger-context');
      try {
        fs.mkdirSync(ctxDir, { recursive: true, mode: 0o700 });
        contextFile = path.join(ctxDir, `${item.task}-${item.marker}-${Date.now()}.txt`);
        fs.writeFileSync(contextFile, item.text, { mode: 0o600 });
      } catch {
        // Fail closed: no dispatch, no stamp, and do not mark skipped — audit only, so the
        // next scan retries. reopen_notice has no context file and is unaffected.
        contextWriteFailed = true;
        try { fs.appendFileSync(path.join(state, 'redo-on-reject-audit.jsonl'), JSON.stringify({ time: new Date().toISOString(), task: item.task, marker: item.marker, trigger: triggerFor(item.marker), reason: 'context-write-failed' }) + '\n', { mode: 0o600 }); } catch {}
        continue;
      }
    }
    const dispatchArgs = ['--task', item.task, '--repo-root', payload.cwd || process.cwd(), '--trigger', triggerFor(item.marker), '--detach'];
    if (contextFile) dispatchArgs.push('--context-file', contextFile);
    const dispatch = spawnSync(process.execPath, [process.env.REDO_DISPATCH || path.join(pluginRoot, 'scripts/redo-dispatch.js'), ...dispatchArgs], { encoding: 'utf8', timeout: 2000 });
    if (dispatch.status !== 0) { if (contextFile) { try { fs.unlinkSync(contextFile); } catch {} } skip(item, 'redo-dispatch-failed'); continue; }
    skip(item);
    fs.writeFileSync(stamp, `${Date.now()}\n`, { mode: 0o600 });
    let pid = null; try { const out = dispatch.stdout; pid = JSON.parse(out.slice(out.indexOf('{'), out.lastIndexOf('}') + 1)).pid ?? null; } catch {}
    fs.appendFileSync(path.join(state, 'redo-on-reject-audit.jsonl'), JSON.stringify({ time: new Date().toISOString(), task: item.task, pid, marker: item.marker, trigger: triggerFor(item.marker) }) + '\n', { mode: 0o600 });
  }
  if (!remaining && !contextWriteFailed) {
    writeScanOffset(offset, scan.nextOffset);
    try { fs.unlinkSync(skippedPath); } catch {}
  }
}
try { run(); } catch { /* Stop must remain unblocked. */ }
