'use strict';
// 清除後首輪：resume 輸出與交接內容各只注入一次，首輪提示不再要求重跑 --all 或重讀交接。
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { buildResumeBlock, digestResume } = require('../lib/pm-resume.js');

const count = (s, sub) => s.split(sub).length - 1;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-reload-dedup-'));
const home = path.join(tmp, 'home');
const hdir = path.join(tmp, 'handoff');
fs.mkdirSync(home, { recursive: true });
fs.mkdirSync(hdir, { recursive: true });
process.env.AUTOPILOT_MODEL_HANDOFF_DIR = hdir;
const MARK = 'HANDOFF_UNIQUE_MARK_9F3A';
fs.writeFileSync(path.join(hdir, 's.md'), `## 目標\n${MARK}\n`);
const ID = '01M9DQ3B45GFMMX21QWG6Y0P4J';
const resumeOut = `UNLANDED 無\nIN_FLIGHT (1)\n${ID} RESUME_UNIQUE_MARK_77\n`;
const runner = () => ({ status: 0, stdout: resumeOut, stderr: '' });
const env = { AUTOPILOT_HANDOFF_READER: 'legacy', HOME: home, TMPDIR: process.env.TMPDIR || os.tmpdir(), FLEET_ADDRESS: 'ns/c/pm--claude' };
const payload = { source: 'clear', session_id: 'sd1' };

try {
  // 1. 未被 SessionStart 其他路徑注入時，交接與 resume 各一次。
  const once = buildResumeBlock(payload, { env, runner });
  assert.strictEqual(count(once, MARK), 1, 'handoff once');
  assert.strictEqual(count(once, 'RESUME_UNIQUE_MARK_77'), 1, 'resume once');
  // 2. SessionStart 已另行注入交接（skipHandoff）：此處不得再帶一份。
  const skipped = buildResumeBlock(payload, { env, runner, skipHandoff: true });
  assert.strictEqual(count(skipped, MARK), 0, 'handoff not injected twice');
  assert.strictEqual(count(skipped, 'RESUME_UNIQUE_MARK_77'), 1, 'resume still once');
  // 3. 首輪提示不再要求 --all 或重跑 resume。
  assert(!/pm resume[^\n]*--all/.test(digestResume(resumeOut)), 'digest must not ask for --all');
  assert(!/--all/.test(once), 'clear block must not ask for --all');
  // 4. 交接檔範本不再要求重查／重讀 resume。
  const rf = path.join(tmp, 'resume.txt'); fs.writeFileSync(rf, resumeOut);
  const out = path.join(tmp, 'out.md');
  const r = spawnSync('node', [path.join(__dirname, '../../scripts/pm-handoff-write.js'), '--sid', 'x', '--resume-file', rf, '--out', out, '--operator-file', rf], { env: { ...env, PATH: process.env.PATH }, encoding: 'utf8', timeout: 20000 });
  assert.strictEqual(r.status, 0, r.stderr);
  const body = fs.readFileSync(out, 'utf8');
  assert(!/重查 fleet pm resume|再讀 fleet pm resume/.test(body), 'handoff template must not ask to re-run/re-read resume');
  console.log('PASS: pm-resume-reload-dedup.test.js');
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
