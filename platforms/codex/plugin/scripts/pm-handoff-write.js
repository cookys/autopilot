#!/usr/bin/env node
'use strict';
// Write a PM handoff snapshot from the current fleet resume. Never overwrites an existing non-empty handoff:
// that case writes `<name>.mech-<UTC>.md` beside it (atomic tmp+rename, 0600) and prints the path written.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { modelNotePath } = require('./lib/compaction-handoff.js');
const { bin } = require('./lib/fleet-task.js');
const { resolveSeatAddr } = require('./lib/seat-addr.js');
// Full address (ns/courier/member) when FLEET_ADDRESS gives one for this seat; legacy short name otherwise.
const SEAT = (opts) => resolveSeatAddr((opts && opts['--seat']) || 'pm--claude') || (opts && opts['--seat']) || 'pm--claude';
// The text arrives already redacted by the courier; no answer or an old fleet binary means none.
function lastOperator(seat) {
  // last_operator 是提示用的頭資訊，30 秒內的舊字可接受。
  const r = spawnSync(bin(), ['pm', 'resume', '--seat', seat, '--role', 'pm', '--check', '--json', '--max-age', '30'], { encoding: 'utf8', timeout: 2500 });
  try {
    const text = JSON.parse(r.stdout).last_operator.text;
    return typeof text === 'string' ? text.slice(-2000) : '';
  } catch { return ''; }
}

try {
  const args = process.argv.slice(2);
  const opts = {};
  for (let i = 0; i < args.length; i += 2) {
    if (!['--sid', '--seat', '--operator-file', '--resume-file', '--out'].includes(args[i]) || !args[i + 1]) throw new Error('invalid arguments');
    opts[args[i]] = args[i + 1];
  }
  if (!opts['--sid']) throw new Error('--sid required');
  let operator = opts['--operator-file'] ? fs.readFileSync(opts['--operator-file'], 'utf8').slice(-2000) : '';
  let resume;
  if (opts['--resume-file']) resume = fs.readFileSync(opts['--resume-file'], 'utf8');
  else {
    // 即時，因為 handoff 的未完成事項取自這份 IN_FLIGHT；讀舊表會把已結的單寫進接續檔。
    const r = spawnSync(bin(), ['pm', 'resume', '--seat', SEAT(opts), '--role', 'pm'], { encoding: 'utf8', timeout: 25000 });
    if (r.error || r.status !== 0) throw new Error('fleet pm resume failed');
    resume = r.stdout;
  }
  // --resume-file is the offline form: it never calls fleet.
  if (!operator && !opts['--resume-file']) operator = lastOperator(SEAT(opts));
  operator = operator || '（無）';
  const ids = new Set();
  const rows = [];
  for (const row of resume.split(/\r?\n/)) {
    for (const id of row.match(/(?<![0-9A-Za-z])[0-9A-HJKMNP-TV-Z]{26}(?![0-9A-Za-z])/g) || []) {
      if (!ids.has(id)) { ids.add(id); rows.push(`- ${id} ${row.slice(0, 80)}`); }
    }
  }
  const body = `## 目標\n（無）\n\n## 現況\n見未完成事項。\n\n## 已決事項(不重議)\n（無）\n\n## 下一步\n接續在途工作。若本輪已看到完整的 resume 區塊才不要重跑 fleet pm resume；沒看到、讀不到或被截斷，就跑 fleet pm resume。\n\n## 驗證方式\n重查任務及其驗證結果。\n\n## Read-order\n本 handoff 通常已由 SessionStart 注入；若本輪已看到 handoff 與 resume 區塊就不要重讀，沒看到或被截斷才讀。\n\n## 陷阱\n本檔為快照，狀態可能已改變。\n\n## 接續表\n\`\`\`yaml\noperator_thread: 無\nartifacts: 無\npending_rulings: 無\nsubagent_outputs: 無\ncard_notes:\n  executor: 無\n\`\`\`\n\n## 操作員最近說的話\n${operator || '（無）'}\n\n## 未完成事項\n${rows.join('\n') || '（無）'}\n`;
  let out = opts['--out'] || modelNotePath(opts['--sid'], {});
  fs.mkdirSync(path.dirname(out), { recursive: true, mode: 0o700 });
  // An existing non-empty file is the model's own hand-written (append-only) handoff: never overwrite it. The
  // mechanical snapshot goes to a new sibling `<name>.mech-<UTC>.md`, and the path actually written is printed.
  let existing = 0;
  try { existing = fs.statSync(out).size; } catch { /* absent */ }
  if (existing > 0) out = out.replace(/\.md$/, '') + `.mech-${new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}.md`;
  const tmp = `${out}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, body, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, out);
  process.stdout.write(`${out}\n`);
} catch (e) { process.stderr.write(`${e.message}\n`); process.exitCode = 1; }
