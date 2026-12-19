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
// XDG_RUNTIME_DIR 指到通過 private-dir walk 的位置（沙箱裡 /run、/tmp 的祖先映射成非本 uid，只有 /dev/shm 收）。
// 生产環境 XDG 或 /tmp/autopilot-<uid> 本來就過，telemetry 走同一基準。
const xdg = (() => {
  const probe = (d) => { try { fs.accessSync(d, fs.constants.W_OK); return d; } catch { return null; } };
  const pick = probe('/dev/shm') || probe(os.tmpdir()) || tmp;
  const dir = path.join(pick, `pm-reload-dedup-xdg-${process.pid}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
})();
const env = { AUTOPILOT_HANDOFF_READER: 'legacy', HOME: home, TMPDIR: process.env.TMPDIR || os.tmpdir(), XDG_RUNTIME_DIR: xdg, FLEET_ADDRESS: 'ns/c/pm--claude' };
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

  // 6. clear-events telemetry：清除首輪一列，resumeInjected=1；非 clear 來源不寫；寫入失敗不影響輸出。
  // 負對照：拿掉 pm-resume.js clear 分支的 append，這三組斷言會紅（6a 檔不存在、6b/6c 無列可驗）。
  // 6a. clear 首輪後多一列，欄位齊且 resumeInjected=1（注入行為不改：同一 env 下輸出仍各注入一次）。
  const telXdg = path.join(xdg, 'tel'); fs.mkdirSync(telXdg, { recursive: true });
  const telEnv = { ...env, XDG_RUNTIME_DIR: telXdg };
  const telLog = path.join(telXdg, 'autopilot', 'pm-resume', 'clear-events.jsonl');
  const telRows = () => fs.readFileSync(telLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const telOut = buildResumeBlock(payload, { env: telEnv, runner });
  assert.strictEqual(count(telOut, MARK), 1, 'telemetry: handoff still injected once');
  assert.strictEqual(count(telOut, 'RESUME_UNIQUE_MARK_77'), 1, 'telemetry: resume still injected once');
  const rows = telRows();
  assert.strictEqual(rows.length, 1, 'clear first turn: exactly one clear-events row');
  assert.strictEqual(rows[0].resumeInjected, 1, 'clear row: resumeInjected=1');
  assert.strictEqual(rows[0].handoffInjected, 1, 'clear row: handoffInjected=1 (pm full path)');
  assert.strictEqual(rows[0].seat, 'pm--claude', 'clear row: seat member');
  assert.strictEqual(rows[0].role, 'pm', 'clear row: role');
  assert.strictEqual(rows[0].source, 'clear', 'clear row: source');
  assert.strictEqual(rows[0].footer, 'clear', 'clear row: footer=clear (no omission, no err)');
  assert.strictEqual(typeof rows[0].at, 'number', 'clear row: at is a timestamp');
  // 6b. 非 clear 來源不寫（startup/resume/compact 皆然），且 clear 的列不因其他來源增加。
  for (const src of ['startup', 'resume', 'compact']) {
    buildResumeBlock({ source: src, session_id: `sd-${src}` }, { env: telEnv, runner });
  }
  assert.strictEqual(telRows().length, 1, 'non-clear sources write no clear-events row');
  // clear 且 skipHandoff（交接已由 SessionStart 注入）：handoffInjected=0。
  buildResumeBlock(payload, { env: telEnv, runner, skipHandoff: true });
  const rows2 = telRows();
  assert.strictEqual(rows2.length, 2, 'clear + skipHandoff: second row');
  assert.strictEqual(rows2[1].handoffInjected, 0, 'clear + skipHandoff: handoffInjected=0');
  assert.strictEqual(rows2[1].resumeInjected, 1, 'clear + skipHandoff: resumeInjected=1');
  // 6c. 目錄不可寫（pm-resume 被換成不可寫檔案）：try/catch 吞錯，注入輸出照常，不拋錯。
  const roXdg = path.join(xdg, 'ro');
  fs.mkdirSync(path.join(roXdg, 'autopilot'), { recursive: true });
  fs.writeFileSync(path.join(roXdg, 'autopilot', 'pm-resume'), 'not-a-dir', { mode: 0o444 });
  const roEnv = { ...env, XDG_RUNTIME_DIR: roXdg };
  const roOut = buildResumeBlock(payload, { env: roEnv, runner });
  assert.strictEqual(count(roOut, MARK), 1, 'unwritable dir: handoff still injected once');
  assert.strictEqual(count(roOut, 'RESUME_UNIQUE_MARK_77'), 1, 'unwritable dir: resume still injected once');
  assert(!fs.existsSync(path.join(roXdg, 'autopilot', 'pm-resume', 'clear-events.jsonl')), 'unwritable dir: no row, no throw');
  // 6d. 失败的 resume（非零结束码）不写列：append 在 status 检查之后，失败交付不得被读回当成注入。
  // telemetry 斷言的 xdg 基準同 xdg（沙箱裡 /dev/shm 的祖先過得了 private-dir walk，tmp 的過不了）。
  const flXdg = path.join(xdg, 'fail'); fs.mkdirSync(flXdg, { recursive: true });
  const flLog = path.join(flXdg, 'autopilot', 'pm-resume', 'clear-events.jsonl');
  const flOut = buildResumeBlock(payload, { env: { ...env, XDG_RUNTIME_DIR: flXdg }, runner: () => ({ status: 1, stdout: '', stderr: 'boom' }) });
  assert(!flOut.includes('RESUME_UNIQUE_MARK_77'), 'failed resume delivers no resume block');
  assert(!fs.existsSync(flLog), 'non-zero status: no clear-events row');
  // 6e. store mode（預設 reader）clear：storeHandoff 附加交接時 handoffInjected=1；無交接（kind=none）仍為 0。
  // xdg 基準同 xdg（沙箱裡 /dev/shm 的祖先過得了 private-dir walk，tmp 的過不了）。
  // store 檔用真 writer 寫（與 handoff-read-inject.test.js 同一put法）。
  const { write: writeHandoff } = require('../../scripts/handoff-write.js');
  const stXdg = path.join(xdg, 'store'); fs.mkdirSync(stXdg, { recursive: true });
  const stStore = path.join(stXdg, 'handoff-store');
  const stNote = { intent: '接續交接 P3，讀端合一之後做整合測試與換版', next_steps: [{ kind: 'act', text: '寫整合測試', ref: ID }], decisions: [], traps: [], open_questions: [] };
  const stW = writeHandoff({ seat: 'pm--claude', role: 'pm', trigger: 'manual', noteObj: stNote, env: { ...env, AUTOPILOT_HANDOFF_ROOT: stStore }, cwd: tmp, timeoutMs: 5000 });
  assert.strictEqual(stW.exit, 0, stW.error || 'store handoff write');
  const stLog = path.join(stXdg, 'autopilot', 'pm-resume', 'clear-events.jsonl');
  const stBase = { ...env, AUTOPILOT_HANDOFF_READER: 'store', AUTOPILOT_HANDOFF_ROOT: stStore, XDG_RUNTIME_DIR: stXdg };
  const stOut = buildResumeBlock(payload, { env: stBase, runner });
  assert(stOut.includes(`seat-handoff seat="pm--claude"`), 'store-mode clear: handoff block appended');
  const stRows = fs.readFileSync(stLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.strictEqual(stRows.length, 1, 'store-mode clear: one row');
  assert.strictEqual(stRows[0].handoffInjected, 1, 'store-mode clear: handoffInjected=1');
  assert.strictEqual(stRows[0].footer, 'clear', 'store-mode clear: footer=clear (capResumeSections sees no omission)');
  // 無交接檔：kind=none 不附加，handoffInjected 保持 0。（legacy dir 也指到空處，避免讀到全域交接。）
  const stNoneXdg = path.join(xdg, 'store-none'); fs.mkdirSync(stNoneXdg, { recursive: true });
  const stNoneDir = path.join(stNoneXdg, 'no-handoff'); fs.mkdirSync(stNoneDir, { recursive: true });
  buildResumeBlock(payload, { env: { ...stBase, AUTOPILOT_HANDOFF_ROOT: path.join(stNoneXdg, 'empty-store'), AUTOPILOT_MODEL_HANDOFF_DIR: stNoneDir, XDG_RUNTIME_DIR: stNoneXdg }, runner });
  const stNoneRows = fs.readFileSync(path.join(stNoneXdg, 'autopilot', 'pm-resume', 'clear-events.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.strictEqual(stNoneRows[0].handoffInjected, 0, 'store-mode clear, no handoff: handoffInjected=0');
  // 6f. footer 分類與 capFooter 收到的字串一致：溢位時 capFooter 見 capResumeSections 的「已省略 N 列」。
  // 舊式 clear 路徑（legacy reader、pm）：capFooter 收到的是 out。
  const cmXdg = path.join(xdg, 'cap-omit'); fs.mkdirSync(cmXdg, { recursive: true });
  buildResumeBlock(payload, { env: { ...env, XDG_RUNTIME_DIR: cmXdg }, runner: () => ({ status: 0, stdout: resumeOut + 'PLAN_GAPS 已省略 3 列\n', stderr: '' }) });
  const cmRows = fs.readFileSync(path.join(cmXdg, 'autopilot', 'pm-resume', 'clear-events.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.strictEqual(cmRows[0].footer, 'omit', 'clear-branch omission marker: footer=omit');
  // cap 路徑（store mode）：capFooter 收到的是 body（capResumeSections 之後），telemetry 分類同一字串。
  // 判別性 fixture：raw out 沒有省略標記，只有 cap 之後的 body 有——對 out 分類的舊做法會記成 clear。
  const ovXdg = path.join(xdg, 'ov'); fs.mkdirSync(ovXdg, { recursive: true });
  const ovRaw = ['UNLANDED 無', 'IN_FLIGHT (1)', `${ID} x`, 'NOTES', 'n '.repeat(400), 'n '.repeat(400), 'n '.repeat(400)].join('\n');
  assert(!/已省略 \d+ 列/.test(ovRaw), 'overflow fixture: raw out carries no omission marker');
  const ovOut = buildResumeBlock(payload, { env: { ...env, AUTOPILOT_HANDOFF_READER: 'store', XDG_RUNTIME_DIR: ovXdg }, runner: () => ({ status: 0, stdout: ovRaw, stderr: '' }) });
  assert(/已省略 \d+ 列/.test(ovOut), 'store-mode overflow fixture must overflow after capResumeSections');
  const ovRows = fs.readFileSync(path.join(ovXdg, 'autopilot', 'pm-resume', 'clear-events.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.strictEqual(ovRows[0].footer, 'omit', 'store-mode overflow: footer=omit');
  console.log('PASS: pm-resume-reload-dedup.test.js');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
  try { fs.rmSync(xdg, { recursive: true, force: true }); } catch { /* best effort */ }
}
