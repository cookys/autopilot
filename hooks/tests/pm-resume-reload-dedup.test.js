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
  // 清除首輪、沒溢位：說不要重跑，不要求 --all。
  assert(once.includes('不要重跑 pm resume'), 'clear, no overflow: says do not re-run');
  assert(!/--all/.test(once), 'clear, no overflow: must not ask for --all');
  // 溢位（section 被省略）：不得寫「不要重跑」，要留補查指引。
  const big = ['IN_FLIGHT (1)', `${ID} x`, 'PLAN_GAPS (40)', ...Array.from({ length: 40 }, (_, i) => `GAP-${i} ${'w'.repeat(100)}`)].join('\n');
  const over = buildResumeBlock(payload, { env, runner: () => ({ status: 0, stdout: big, stderr: '' }), skipHandoff: true });
  assert(/已省略 \d+ 列/.test(over), 'fixture must overflow');
  assert(!over.includes('不要重跑'), 'overflow: must not say do not re-run');
  assert(over.includes('--all'), 'overflow: keeps the fetch-the-rest pointer');
  // compact：五行上限塞得進 800 時不附「其餘自己查」（8+8 / 20×100 都屬這條）。
  const bigRunner = () => ({ status: 0, stdout: ['IN_FLIGHT (20)', ...Array.from({ length: 20 }, (_, i) => `01M9DQ3B45GFMMX21QWG6Y0P${String(i).padStart(2, '0')} ${'v'.repeat(100)}`)].join('\n'), stderr: '' });
  const compact = buildResumeBlock({ source: 'compact', session_id: 'sd2' }, { env, runner: bigRunner });
  assert(!compact.includes('不要重跑') && !compact.includes('其餘自己查'), 'compact five-line slim fits: no overflow pointer');
  assert(!digestResume(big, { maxChars: 800 }).includes('不要重跑'), 'digest: no do-not-re-run');
  // 3. digest 沒超過 maxChars：不附「其餘自己查」。
  assert(!digestResume(resumeOut, { maxChars: 800 }).includes('其餘自己查'), 'digest within cap: no pointer');
  assert(digestResume(bigRunner().stdout, { maxChars: 800 }).includes('其餘自己查'), 'digest over cap: pointer');
  // 1. 溢位補查句帶實際 member/role，不留字面 <role>/<member>。
  assert(/--role pm --all/.test(over) && !/<role>|<member>|<你的席位>/.test(over), 'overflow footer carries real seat/role');
  // 2. err 有值：不出現「不要重跑」（clear 完整路徑與 cap 路徑皆然），也不與「先自己跑」並存。
  const errRunner = () => ({ status: 0, stdout: resumeOut, stderr: 'ERRLINE_X something degraded' });
  const withErr = buildResumeBlock(payload, { env, runner: errRunner });
  assert(withErr.includes('ERRLINE_X') && !withErr.includes('不要重跑'), 'clear (full path) + err: no do-not-re-run');
  const withErr2 = buildResumeBlock(payload, { env, runner: errRunner, skipHandoff: true });
  assert(withErr2.includes('ERRLINE_X') && !withErr2.includes('不要重跑'), 'clear (cap path) + err: no do-not-re-run');
  // 4. 清除完整路徑若 out 本身含「已省略 N 列」，同 capFooter 條件，不說不要重跑。
  const omitted = buildResumeBlock(payload, { env, runner: () => ({ status: 0, stdout: resumeOut + 'PLAN_GAPS 已省略 3 列\n', stderr: '' }) });
  assert(!omitted.includes('不要重跑') && omitted.includes('--all'), 'clear full path with omission marker: pointer, no do-not-re-run');
  // startup 溢位同樣保留補查指引。
  const startup = buildResumeBlock({ source: 'startup', session_id: 'sd3' }, { env, runner: () => ({ status: 0, stdout: big, stderr: '' }) });
  assert(!startup.includes('不要重跑') && startup.includes('--all'), 'startup overflow: pointer kept');
  assert(!/<role>|<member>/.test(startup), 'startup footer has no literal placeholders');

  // 4. 交接檔範本不再要求重查／重讀 resume。
  const rf = path.join(tmp, 'resume.txt'); fs.writeFileSync(rf, resumeOut);
  const out = path.join(tmp, 'out.md');
  const r = spawnSync('node', [path.join(__dirname, '../../scripts/pm-handoff-write.js'), '--sid', 'x', '--resume-file', rf, '--out', out, '--operator-file', rf], { env: { ...env, PATH: process.env.PATH }, encoding: 'utf8', timeout: 20000 });
  assert.strictEqual(r.status, 0, r.stderr);
  const body = fs.readFileSync(out, 'utf8');
  // 新舊句都要認得：無條件句、舊的「有看到區塊就不要重跑」句都不得出現。
  assert(!/不要重跑 fleet pm resume。|已由 SessionStart 各注入一次|若本輪已看到 resume 區塊就不要重跑|依 SessionStart 已載入/.test(body), 'snapshot must not hardcode or use the weaker condition');
  assert(/若本輪已看到完整的 resume 區塊才不要重跑/.test(body) && /沒看到、讀不到或被截斷，就跑 fleet pm resume/.test(body), 'conditional wording');

  // 5. 經過 session-start：舊式 reader 已注入交接（handoffInjected）時，resume 區塊不再帶第二份。
  const repo = path.join(tmp, 'repo'); fs.mkdirSync(repo);
  const g = (...a) => spawnSync('git', a, { cwd: repo, encoding: 'utf8', timeout: 20000 });
  g('init', '-q', '-b', 'main'); g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'x');
  fs.mkdirSync(path.join(home, '.autopilot', 'handoff'), { recursive: true });
  fs.writeFileSync(path.join(home, '.autopilot', 'config.json'), '{"handoff_inject":true}');
  const rhash = require('crypto').createHash('sha1').update(fs.realpathSync(repo)).digest('hex');
  const hb = '# LEGACY_HANDOFF_MARK_5C1\n';
  const hp = path.join(home, '.autopilot', 'handoff', `${rhash}.md`);
  fs.writeFileSync(hp, hb);
  fs.writeFileSync(path.join(home, '.autopilot', 'handoff', `${rhash}.meta.json`), JSON.stringify({ repo_root: fs.realpathSync(repo), written_at: new Date().toISOString(), session_id: 'sd9', body_bytes: hb.length, gen: require('crypto').createHash('sha1').update(hb).digest('hex') }));
  const fake = path.join(tmp, 'fleet'); fs.writeFileSync(fake, `#!/bin/sh\ncat <<'EOF'\n${resumeOut}EOF\n`, { mode: 0o755 });
  const sr = spawnSync('node', [path.join(__dirname, '../session-start.js')], {
    input: JSON.stringify({ source: 'clear', cwd: repo, session_id: 'sd9' }), encoding: 'utf8', timeout: 60000,
    env: { ...env, PATH: process.env.PATH, FLEET_BIN: fake, AUTOPILOT_MODEL_HANDOFF_DIR: hdir, CLAUDE_PLUGIN_ROOT: path.join(__dirname, '../..'), AUTOPILOT_HOOK_LOG: 'off' },
  });
  const ctx = (JSON.parse(sr.stdout || '{}').hookSpecificOutput || {}).additionalContext || '';
  assert(ctx.includes('RESUME_UNIQUE_MARK_77'), 'session-start: resume block present\n' + sr.stderr + ctx.slice(0, 300));
  assert.strictEqual(count(ctx, 'LEGACY_HANDOFF_MARK_5C1'), 1, 'session-start: legacy handoff once');
  assert.strictEqual(count(ctx, MARK), 0, 'session-start: model-note handoff not added a second time');
  console.log('PASS: pm-resume-reload-dedup.test.js');
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
