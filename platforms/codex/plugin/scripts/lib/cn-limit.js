#!/usr/bin/env node
'use strict';
const fs = require('fs');

function isCodeBrief(text) { return /^任務類型：\s*純程式碼/m.test(String(text || '')); }
function cnLimitReason(seat, { cwd, code } = {}) {
  const s = seat || {};
  if (process.env.AUTOPILOT_TEST_CN_GATE_OFF === '1') return '';
  if (!/minimax|kimi|moonshot/i.test([s.runner, s.model, s.endpoint].join(' '))) return '';
  if (!require('./cn-model-dispatch-gate').CN_REPO_ALLOWLIST.includes(require('./game-repo-gate').repoSlugOf(cwd))) return 'MiniMax、Kimi 只限 fleet、autopilot';
  if (!code) return 'MiniMax、Kimi 只限純程式碼任務（任務書寫「任務類型：純程式碼」）';
  return '';
}

if (require.main === module) {
  if (process.argv[2] !== 'check') process.exitCode = 2;
  else {
    const args = process.argv.slice(3);
    const get = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
    const runner = get('--runner'); const model = get('--model'); const endpoint = get('--endpoint');
    const cwd = get('--cwd'); const promptFile = get('--prompt-file');
    let code = false;
    try { code = isCodeBrief(fs.readFileSync(promptFile, 'utf8')); } catch {}
    const reason = cnLimitReason({ runner, model, endpoint }, { cwd, code });
    if (reason) { process.stderr.write(reason + '\n'); process.exitCode = 3; }
  }
}
module.exports = { isCodeBrief, cnLimitReason };
