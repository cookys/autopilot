#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { scanTranscriptLines, readScanOffset, writeScanOffset } = require('./lib/read-transcript-tail.js');
const markers = require('./lib/redo-on-reject-markers.json');
const pluginRoot = path.resolve(__dirname, '..');
const state = process.env.AUTOPILOT_STATE_DIR || path.join(os.homedir(), '.autopilot', 'state');
const member = value => String(value || '').split('/').pop().replace(/@.*$/, '').trim();

function run() {
  const payload = JSON.parse(fs.readFileSync(0, 'utf8'));
  const seat = member(process.env.AUTOPILOT_FLEET_ADDRESS || process.env.FLEET_ADDRESS || process.env.FLEET_MEMBER);
  if (payload.agent_id || !seat || !payload.transcript_path) return;
  const hash = crypto.createHash('sha256').update(payload.transcript_path).digest('hex');
  const offset = path.join(state, `redo-on-reject-${hash}.offset`);
  const pending = [];
  const seen = new Set();
  const scan = scanTranscriptLines(payload.transcript_path, readScanOffset(offset), line => {
    if (!line.includes('channel')) return;
    let row; try { row = JSON.parse(line); } catch { return; }
    if (row.type !== 'user') return;
    const content = row.message && row.message.content;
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
  for (const item of pending) {
    const stamp = path.join(state, `redo-on-reject-${item.task}.stamp`);
    try { if (Date.now() - fs.statSync(stamp).mtimeMs < 600000) continue; } catch {}
    if (processed >= 2) { remaining = true; break; }
    processed++;
    fs.writeFileSync(stamp, `${Date.now()}\n`, { mode: 0o600 });
    const result = spawnSync(process.env.FLEET_BIN || 'fleet', ['task', 'show', item.task, '--json'], { encoding: 'utf8', timeout: 2000 });
    if (result.status !== 0) continue;
    let task; try { const out = result.stdout; const data = JSON.parse(out.slice(out.indexOf('{'), out.lastIndexOf('}') + 1)); task = data.task || data; } catch { continue; }
    if (member(task.assignee) !== seat) continue;
    const dispatch = spawnSync(process.execPath, [process.env.REDO_DISPATCH || path.join(pluginRoot, 'scripts/redo-dispatch.js'), '--task', item.task, '--repo-root', payload.cwd || process.cwd(), '--detach'], { encoding: 'utf8', timeout: 2000 });
    if (dispatch.status !== 0) continue;
    let pid = null; try { const out = dispatch.stdout; pid = JSON.parse(out.slice(out.indexOf('{'), out.lastIndexOf('}') + 1)).pid ?? null; } catch {}
    fs.appendFileSync(path.join(state, 'redo-on-reject-audit.jsonl'), JSON.stringify({ time: new Date().toISOString(), task: item.task, pid, marker: item.marker }) + '\n', { mode: 0o600 });
  }
  if (!remaining) writeScanOffset(offset, scan.nextOffset);
}
try { run(); } catch { /* Stop must remain unblocked. */ }
