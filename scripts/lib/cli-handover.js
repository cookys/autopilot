'use strict';
// Cross-host handover: bundle a branch, upload via fleet, fetch + verify on
// the canonical repo. Transfer and verify only — never merge, push, switch,
// or touch HEAD, the index, the working tree, or any branch.
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MAX_BUNDLE = 50 * 1024 * 1024;
const HEX40 = /^[0-9a-f]{40}$/;
const HEX_ID = /^[0-9a-f]{16,64}$/;

function git(args) { return spawnSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }); }
function gitOk(args) {
  const r = git(args);
  return r.status === 0 ? (r.stdout || '').trim() : null;
}
function fleetBin() { return process.env.AUTOPILOT_FLEET_BIN || 'fleet'; }
function runFleet(args) {
  const r = spawnSync(fleetBin(), args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.error) return { status: 1, missing: r.error.code === 'ENOENT', error: r.error };
  return r;
}
function sha256File(p) { return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'); }
function usageError(msg) { console.error(`handover: ${msg}`); return 2; }
function fail(msg, r) { console.error(msg || (r && (r.stderr || r.stdout || '').trim()) || 'failed'); return 1; }

function parseArgs(argv, valued) {
  const pos = []; const opt = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') opt.json = true;
    else if (a === '--help' || a === '-h') return { help: true };
    else if (a.startsWith('--') && valued.includes(a.slice(2))) {
      if (argv[i + 1] === undefined) return { error: `missing value for ${a}` };
      opt[a.slice(2)] = argv[++i];
    } else if (a.startsWith('--')) return { error: `unknown option: ${a}` };
    else pos.push(a);
  }
  return { pos, opt };
}

function doSend(argv) {
  const { pos, opt, error, help } = parseArgs(argv, ['base', 'to', 'task']);
  if (help) { console.log(HELP); return 0; }
  if (error) return usageError(error);
  if (pos.length !== 1) return usageError('usage: autopilot handover send <branch> [--base <ref>] [--to <addr>] [--task <id>] [--json]');
  const branch = pos[0];
  if (branch.startsWith('-')) return usageError(`branch must not start with "-": ${branch}`);
  if (opt.base && opt.base.startsWith('-')) return usageError(`--base must not start with "-": ${opt.base}`);
  if (opt.to && opt.to.startsWith('-')) return usageError(`--to must not start with "-": ${opt.to}`);
  const head = gitOk(['rev-parse', '--verify', `${branch}^{commit}`]);
  if (!head || !HEX40.test(head)) return usageError(`branch does not resolve to a commit: ${branch}`);
  let base;
  if (opt.base) {
    base = gitOk(['rev-parse', '--verify', `${opt.base}^{commit}`]);
    if (!base || !HEX40.test(base)) return usageError(`--base does not resolve to a commit: ${opt.base}`);
  } else {
    const def = gitOk(['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']);
    if (!def) return usageError('no --base given and refs/remotes/origin/HEAD is not set');
    base = gitOk(['merge-base', branch, def]);
    if (!base) return usageError('cannot compute merge-base with remote default branch');
  }
  if (git(['merge-base', '--is-ancestor', base, head]).status !== 0)
    return usageError('--base is not an ancestor of the branch');
  const count = Number(gitOk(['rev-list', '--count', `${base}..${head}`]));
  if (!Number.isFinite(count) || count < 1) return usageError('no new commits on the branch');
  const repo = path.basename(gitOk(['rev-parse', '--show-toplevel']) || process.cwd());
  let tmp;
  try {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'autopilot-handover-'));
    const bundlePath = path.join(tmp, 'handover.bundle');
    const tmpRef = `refs/autopilot/handover/${crypto.randomBytes(8).toString('hex')}`;
    if (git(['update-ref', tmpRef, head]).status !== 0) return fail('git update-ref failed');
    let br;
    try { br = git(['bundle', 'create', bundlePath, tmpRef, `^${base}`]); }
    finally { git(['update-ref', '-d', tmpRef, head]); } // delete only if still this head
    if (br.status !== 0) return fail('git bundle create failed', br);
    if (git(['bundle', 'verify', bundlePath]).status !== 0) return fail('git bundle verify failed');
    const size = fs.statSync(bundlePath).size;
    if (size > MAX_BUNDLE) { console.error(`bundle too large: ${size} bytes; 先縮小範圍`); return 1; }
    const digest = sha256File(bundlePath);
    const up = runFleet(['upload', bundlePath, '--summary', `${repo} ${branch} ${count} commit(s)`]);
    if (up.missing) return fail(`fleet program not found: ${fleetBin()}`);
    if (up.status !== 0) return fail('fleet upload failed', up);
    const out = up.stdout || '';
    if (out.includes('--parts') || /\bparts?\s*[:=]?\s*\d+\s*\/\s*\d+/i.test(out))
      { console.error('fleet upload returned split parts; this version does not support --parts'); return 1; }
    const m = out.match(/([0-9a-f]{64})/);
    if (!m) return fail('fleet upload output contains no 64-hex fingerprint');
    if (m[1] !== digest) return fail('fleet upload fingerprint does not match local sha256');
    const names = git(['diff', '--name-only', `${base}..${head}`]);
    if (names.status !== 0) return fail('git diff --name-only failed', names);
    const fileCount = (names.stdout || '').split('\n').filter(Boolean).length;
    const id = digest.slice(0, 32);
    const lines = [`repo: ${repo}`, `branch: ${branch}`, `base: ${base.slice(0, 12)}`,
      `head: ${head}`, `commits: ${count}`, `files: ${fileCount}`, `handover: ${id}`,
      `autopilot handover take ${id} --head ${head} --base ${base}`];
    if (opt.task) lines.splice(1, 0, `task_id: ${opt.task}`);
    const text = lines.join('\n');
    let printed = false;
    if (opt.json) console.log(JSON.stringify({ repo, branch, base, head, commits: count, files: fileCount, id }));
    else { console.log(text); printed = true; }
    if (opt.to) {
      const sent = runFleet(['send', opt.to, text]);
      if (sent.missing || sent.status !== 0) {
        console.error('檔案已上傳，訊息沒送出');
        if (!printed) console.log(text); // let the operator paste it themselves
        return 1;
      }
    }
    return 0;
  } finally { if (tmp) fs.rmSync(tmp, { recursive: true, force: true }); }
}

function doTake(argv) {
  const { pos, opt, error, help } = parseArgs(argv, ['head', 'base']);
  if (help) { console.log(HELP); return 0; }
  if (error) return usageError(error);
  if (pos.length !== 1) return usageError('usage: autopilot handover take <id> --head <sha> [--base <sha>] [--json]');
  const id = pos[0];
  if (!HEX_ID.test(id)) return usageError('handover id must be 16-64 lowercase hex');
  if (!opt.head || !HEX40.test(opt.head)) return usageError('--head must be a 40-hex commit');
  if (opt.base !== undefined && !HEX40.test(opt.base)) return usageError('--base must be a 40-hex commit');
  const head = opt.head, base = opt.base;
  let tmp;
  try {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'autopilot-handover-'));
    const file = path.join(tmp, 'handover.bundle');
    const f = runFleet(['fetch', id, '--out', file]);
    if (f.missing) return fail(`fleet program not found: ${fleetBin()}`);
    if (f.status !== 0) return fail('fleet fetch failed', f);
    if (!fs.existsSync(file)) return fail('fleet fetch produced no file');
    if (!sha256File(file).startsWith(id)) return fail('fetched file sha256 does not match handover id');
    const heads = git(['bundle', 'list-heads', file]);
    if (heads.status !== 0) return fail('git bundle list-heads failed', heads);
    const entries = (heads.stdout || '').trim().split('\n').filter(Boolean);
    if (entries.length !== 1) return fail(`bundle must contain exactly one head, found ${entries.length}`);
    const headSha = entries[0].split(/\s+/)[0];
    if (headSha !== head) return fail(`bundle head ${headSha} does not match --head ${head}`);
    const v = git(['bundle', 'verify', file]);
    if (v.status !== 0) {
      const text = `${v.stdout || ''}\n${v.stderr || ''}`;
      const sec = text.split(/lacks these prerequisite commits:/i)[1] || '';
      const missing = sec.match(/[0-9a-f]{40}/);
      console.error('bundle verify failed (missing prerequisite commits); run: git fetch origin');
      if (missing) console.error(`missing prerequisite: ${missing[0]}`);
      return 1;
    }
    const ref = `refs/autopilot/handover/${head.slice(0, 12)}`;
    const existing = gitOk(['rev-parse', '--verify', '--quiet', ref]);
    if (existing && existing !== head) return fail(`${ref} already points to a different commit: ${existing}`);
    if (!existing && git(['fetch', '-q', file, `${head}:${ref}`]).status !== 0) return fail('git fetch of bundle failed');
    const count = Number(gitOk(base ? ['rev-list', '--count', `${base}..${head}`] : ['rev-list', '--count', head]) || 0);
    let stat = '';
    if (base) { const s = gitOk(['diff', '--stat', `${base}..${head}`]); if (s) stat = s.split('\n').filter(Boolean).pop() || ''; }
    const suggest = `handover/${head.slice(0, 12)}`;
    if (opt.json) console.log(JSON.stringify({ head, base: base || null, commits: count, ref }));
    else {
      console.log(`commits: ${count}`);
      if (stat) console.log(stat);
      console.log(base ? `git log --oneline ${base}..${head}` : `git log --oneline ${head}`);
      console.log(`git switch -c ${suggest} ${head}`);
      console.log('還沒合併；由這個 repo 的負責席審查後合併');
    }
    return 0;
  } finally { if (tmp) fs.rmSync(tmp, { recursive: true, force: true }); }
}

const HELP = `Usage: autopilot handover <send|take> [options]

Commands:
  send <branch> [--base <ref>] [--to <addr>] [--task <id>] [--json]
      Bundle <branch> since --base (default: merge-base with origin/HEAD),
      upload via fleet, and print the take command for the receiving seat.
  take <id> --head <sha> [--base <sha>] [--json]
      Fetch a handover bundle by id, verify its fingerprint and head, and
      import it as refs/autopilot/handover/<head-prefix>. No switch, merge
      or push.`;

function run(argv) {
  if (!argv.length || argv[0] === '--help' || argv[0] === '-h' || argv[0] === 'help') { console.log(HELP); return 0; }
  if (argv[0] === 'send') return doSend(argv.slice(1));
  if (argv[0] === 'take') return doTake(argv.slice(1));
  return usageError(`unknown handover command: ${argv[0]}`);
}
module.exports = { run, HELP };
if (require.main === module) process.exit(run(process.argv.slice(2)));
