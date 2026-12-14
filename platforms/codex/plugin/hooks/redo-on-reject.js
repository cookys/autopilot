#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { scanTranscriptLines, readScanOffset, writeScanOffset } = require('./lib/read-transcript-tail.js');
const markers = require('./lib/redo-on-reject-markers.json');
const { seatFromAddress } = require('./lib/pm-resume.js');
const pluginRoot = path.resolve(__dirname, '..');
const state = process.env.AUTOPILOT_STATE_DIR || path.join(os.homedir(), '.autopilot', 'state');
const member = value => String(value || '').split('/').pop().replace(/@.*$/, '').trim();
// The only task states a redo dispatch may act on: the task is still in flight for this assignee.
// Everything else (done, failed, cancelled, result_reported, merged_awaiting_release, …) is
// closed-or-handed-off and must not enter the redo queue (01M9SR06SA6PV9V5EFM8JR9RHA).
const REDO_STATES = new Set(['open', 'task_accepted', 'running', 'queued', 'waiting', 'blocked_human']);

function run() {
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
    if (!line.includes('channel')) return;
    let row; try { row = JSON.parse(line); } catch { return; }
    // 已知限制（PM 裁定 01M9SAGMRT）：首次掃描略過沒有 timestamp 的列；真實 transcript 的 user／queued_command 列都帶 timestamp。
    if (firstScan && (typeof row.timestamp !== 'string' || !Number.isFinite(Date.parse(row.timestamp)) || Date.parse(row.timestamp) < cutoff)) return;
    const content = row.type === 'user' ? row.message && row.message.content
      : row.type === 'attachment' && row.attachment && row.attachment.type === 'queued_command' && typeof row.attachment.prompt === 'string' ? row.attachment.prompt : null;
    const texts = typeof content === 'string' ? [content] : Array.isArray(content) ? content.filter(x => x && x.type === 'text').map(x => x.text) : [];
    for (const text of texts) {
      if (typeof text !== 'string') continue;
      for (const block of text.matchAll(/<channel\b([^>]*)>([\s\S]*?)<\/channel>/g)) {
        if (!/\bsource=["']fleet["']/.test(block[1])) continue;
        const body = block[2];
        const marker = markers.find(m => body.toLowerCase().includes(m.toLowerCase()));
        if (!marker) continue;
        for (const id of body.matchAll(/\b[0-9A-HJKMNP-TV-Z]{26}\b/gi)) {
          const task = id[0].toUpperCase();
          if (!seen.has(task)) { seen.add(task); pending.push({ task, marker }); }
        }
      }
    }
  });
  fs.mkdirSync(state, { recursive: true, mode: 0o700 });
  let processed = 0;
  let remaining = false;
  const skip = (item, reason) => {
    skipped.add(item.task);
    fs.writeFileSync(skippedPath, JSON.stringify([...skipped]), { mode: 0o600 });
    if (reason) fs.appendFileSync(path.join(state, 'redo-on-reject-audit.jsonl'), JSON.stringify({ time: new Date().toISOString(), task: item.task, marker: item.marker, reason }) + '\n', { mode: 0o600 });
  };
  for (const item of pending) {
    if (skipped.has(item.task)) continue;
    const stamp = path.join(state, `redo-on-reject-${seatHash}-${item.task}.stamp`);
    try { if (Date.now() - fs.statSync(stamp).mtimeMs < 600000) continue; } catch {}
    if (processed >= 1) { remaining = true; break; }
    processed++;
    const result = spawnSync(process.env.FLEET_BIN || 'fleet', ['task', 'show', item.task, '--json'], { encoding: 'utf8', timeout: 2000 });
    if (result.status !== 0) { skip(item, 'fleet-task-show-failed'); continue; }
    let task; try { const out = result.stdout; const data = JSON.parse(out.slice(out.indexOf('{'), out.lastIndexOf('}') + 1)); task = data.task || data; } catch { skip(item, 'fleet-task-show-invalid-json'); continue; }
    // 先比對單狀態再進重派佇列（01M9SR06SA6PV9V5EFM8JR9RHA）：已結的單（done/failed/cancelled/…，
    // 含 result_reported 與 merged_awaiting_release 之外的任何非進行中狀態）不進重派。
    // 白名單外的狀態一律不派，audit 記 not-open:<state>，避免新狀態字串漏進佇列。
    // 變數名避開外層的 state（AUTOPILOT_STATE_DIR）：for 塊內的 const 會遮蔽整個塊，
    // 同名會讓塊前面用 state 組 stamp 路徑的程式碼踩到 TDZ。
    const taskState = String(task.state || '').trim().toLowerCase();
    if (!REDO_STATES.has(taskState)) {
      skip(item, `not-open:${taskState || 'unknown'}`);
      continue;
    }
    if (member(task.assignee) !== seat) {
      skip(item);
      continue;
    }
    const dispatch = spawnSync(process.execPath, [process.env.REDO_DISPATCH || path.join(pluginRoot, 'scripts/redo-dispatch.js'), '--task', item.task, '--repo-root', payload.cwd || process.cwd(), '--detach'], { encoding: 'utf8', timeout: 2000 });
    if (dispatch.status !== 0) { skip(item, 'redo-dispatch-failed'); continue; }
    skip(item);
    fs.writeFileSync(stamp, `${Date.now()}\n`, { mode: 0o600 });
    let pid = null; try { const out = dispatch.stdout; pid = JSON.parse(out.slice(out.indexOf('{'), out.lastIndexOf('}') + 1)).pid ?? null; } catch {}
    fs.appendFileSync(path.join(state, 'redo-on-reject-audit.jsonl'), JSON.stringify({ time: new Date().toISOString(), task: item.task, pid, marker: item.marker }) + '\n', { mode: 0o600 });
  }
  if (!remaining) {
    writeScanOffset(offset, scan.nextOffset);
    try { fs.unlinkSync(skippedPath); } catch {}
  }
}
try { run(); } catch { /* Stop must remain unblocked. */ }
