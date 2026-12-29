#!/usr/bin/env node
'use strict';

// Measure text SessionStart (source=compact) and PreCompact hooks put back into context.
// Each hook runs in a throwaway HOME and a throwaway git repo with one fixed payload.
// Tokens are inject bytes / 3.5. Paths and the hostname are rewritten to fixed
// placeholders before the count so a different worktree length does not move the number.
//
//   node scripts/compact-reinject-measure.js [--json] [--fixture realistic|empty]
//
// --fixture realistic (default): a temp HOME and repo with unanswered fleet messages, open
// tasks, a fake fleet CLI, worktrees, subagent records, and a handoff note. PreCompact runs
// first so SessionStart reads the checkpoint those hooks just wrote.
// --fixture empty: the old one-commit sandbox.
// --json: one JSON object on stdout. A one-line summary always goes to stderr.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const HOOKS_JSON = path.join(REPO_ROOT, 'hooks', 'hooks.json');
const SOURCE = 'compact';
const SESSION_ID = 'compact-measure-fixed';
const HOOK_TIMEOUT_MS = 20000;

function matcherHits(matcher, source) {
  if (matcher == null || matcher === '' || matcher === '*') return true;
  try {
    return new RegExp(`^(?:${matcher})$`).test(source);
  } catch {
    return false;
  }
}

function listedHooks(manifest) {
  const rows = [];
  for (const event of ['SessionStart', 'PreCompact']) {
    const groups = (manifest.hooks && manifest.hooks[event]) || [];
    for (const group of groups) {
      if (!matcherHits(group.matcher, SOURCE)) continue;
      for (const hook of group.hooks || []) {
        if (!hook || hook.type !== 'command' || typeof hook.command !== 'string') continue;
        rows.push({ event, command: hook.command, timeout: hook.timeout });
      }
    }
  }
  return rows;
}

function stemOf(command) {
  // Hook commands are wrapped as `--require=<root>/hooks/_shared/<preload>.js <root>/hooks/<hook>.js`.
  // Match the first /hooks/<name.ext> that is a direct file: the _shared preload lives in a
  // subdirectory (no dot before the next /), so it is skipped and we report the real hook, not _shared.
  const m = command.match(/\/hooks\/([^\/\s]+\.[A-Za-z0-9]+)/);
  return m ? m[1] : command;
}

function normalizeText(text, marks) {
  let s = String(text);
  const pairs = [
    [marks.cwd, '<cwd>'],
    [marks.home, '<home>'],
    [marks.pluginRoot, '<plugin>'],
    [marks.host, '<host>'],
  ].filter((p) => p[0]);
  pairs.sort((a, b) => b[0].length - a[0].length);
  for (const [from, to] of pairs) s = s.split(from).join(to);
  return s;
}

function injectText(stdout) {
  const raw = stdout.toString('utf8');
  try {
    const parsed = JSON.parse(raw);
    const fromHook = parsed && parsed.hookSpecificOutput && parsed.hookSpecificOutput.additionalContext;
    if (typeof fromHook === 'string') return { kind: 'additionalContext', text: fromHook };
    if (parsed && typeof parsed.additionalContext === 'string') return { kind: 'additionalContext', text: parsed.additionalContext };
    if (parsed && typeof parsed.additional_context === 'string') return { kind: 'additionalContext', text: parsed.additional_context };
  } catch { /* plain stdout is the injection */ }
  return { kind: 'stdout', text: raw };
}

function measureOne(row, marks) {
  const command = row.command.replace(/\$\{CLAUDE_PLUGIN_ROOT\}/g, marks.pluginRoot);
  const payload = {
    hook_event_name: row.event,
    session_id: SESSION_ID,
    source: SOURCE,
    cwd: marks.cwd,
    transcript_path: marks.transcript,
    model: 'measure-model',
  };
  const env = {
    PATH: marks.path || process.env.PATH || '/usr/bin:/bin',
    HOME: marks.home,
    TMPDIR: marks.tmpdir,
    LANG: 'C',
    CLAUDE_PLUGIN_ROOT: marks.pluginRoot,
    CLAUDE_PROJECT_DIR: marks.cwd,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    AUTOPILOT_PRICES_FETCH: '0',
    AUTOPILOT_UPDATE_CHECK: '0',
    ...(marks.env || {}),
  };
  const started = Date.now();
  const res = spawnSync('sh', ['-c', command], {
    input: JSON.stringify(payload),
    env,
    cwd: marks.cwd,
    timeout: HOOK_TIMEOUT_MS,
    maxBuffer: 8 * 1024 * 1024,
    encoding: 'utf8',
  });
  const stdout = res.stdout || '';
  const picked = injectText(stdout);
  const normalized = normalizeText(picked.text, marks);
  const bytes = Buffer.byteLength(normalized, 'utf8');
  const stdoutBytes = Buffer.byteLength(normalizeText(stdout.toString('utf8'), marks), 'utf8');
  return {
    event: row.event,
    hook: stemOf(row.command),
    command,
    kind: picked.kind,
    bytes,
    stdout_bytes: stdoutBytes,
    additional_context_bytes: picked.kind === 'additionalContext' ? bytes : 0,
    tokens: bytes / 3.5,
    exit_code: res.status,
    timed_out: Boolean(res.error && res.error.code === 'ETIMEDOUT'),
    ms: Date.now() - started,
  };
}

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

function measureId(n) {
  let x = n;
  let s = '';
  for (let i = 0; i < 26; i += 1) {
    s = CROCKFORD[x % 32] + s;
    x = Math.floor(x / 32);
  }
  return s;
}

function gitEnv(home) {
  return { ...process.env, HOME: home, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
}

function prepareEmpty(base, home, repo, tmpdir) {
  const git = (args) => spawnSync('git', ['-C', repo, ...args], { env: gitEnv(home), encoding: 'utf8' });
  git(['init', '-q']);
  git(['config', 'user.email', 'measure-fixture']);
  git(['config', 'user.name', 'measure']);
  fs.writeFileSync(path.join(repo, 'README.md'), 'measure fixture\n');
  git(['add', 'README.md']);
  git(['commit', '-q', '-m', 'measure']);
  const transcript = path.join(home, 'transcript.jsonl');
  fs.writeFileSync(transcript, JSON.stringify({
    type: 'user',
    message: { role: 'user', content: 'measure fixture turn' },
  }) + '\n');
  return { transcript, path: process.env.PATH || '/usr/bin:/bin', env: {} };
}

function prepareRealistic(base, home, repo, tmpdir) {
  const git = (args) => spawnSync('git', ['-C', repo, ...args], { env: gitEnv(home), encoding: 'utf8' });
  git(['init', '-q']);
  git(['config', 'user.email', 'measure-fixture']);
  git(['config', 'user.name', 'measure']);
  fs.writeFileSync(path.join(repo, 'README.md'), 'measure fixture\n');
  git(['add', 'README.md']);
  git(['commit', '-q', '-m', 'measure']);
  const headRef = (git(['symbolic-ref', '--short', 'HEAD']).stdout || 'main').trim() || 'main';
  const gitDir = path.join(repo, '.git');
  const common = fs.realpathSync(gitDir);
  for (let i = 1; i < 88; i += 1) {
    const name = `wt-${i}`;
    const wt = path.join(base, name);
    const meta = path.join(gitDir, 'worktrees', name);
    fs.mkdirSync(wt, { recursive: true });
    fs.mkdirSync(meta, { recursive: true });
    fs.writeFileSync(path.join(meta, 'HEAD'), `ref: refs/heads/${headRef}\n`);
    fs.writeFileSync(path.join(meta, 'commondir'), '../..\n');
    fs.writeFileSync(path.join(meta, 'gitdir'), `${wt}/.git\n`);
    fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${common}/worktrees/${name}\n`);
  }
  const lines = [];
  for (let i = 1; i <= 600; i += 1) {
    const wake = i <= 300;
    const id = measureId(i);
    const from = wake ? 'ns/courier/courier' : `ns/courier/peer${i}`;
    const kind = wake ? 'wake' : 'chat';
    const body = wake ? `patrol wake ${i}` : `please answer message ${i} about the open task`;
    lines.push(JSON.stringify({
      type: 'user',
      message: {
        role: 'user',
        content: `<channel source="fleet" from="${from}" message_id="${id}" kind="${kind}">${body}</channel>`,
      },
    }));
  }
  const transcript = path.join(home, 'transcript.jsonl');
  fs.writeFileSync(transcript, `${lines.join('\n')}\n`);
  const live = path.join(home, 'live');
  fs.mkdirSync(live, { recursive: true, mode: 0o700 });
  fs.chmodSync(live, 0o700);
  const agents = path.join(live, 'agents', SESSION_ID);
  fs.mkdirSync(agents, { recursive: true });
  const recent = new Date().toISOString();
  for (let i = 1; i <= 88; i += 1) {
    fs.writeFileSync(path.join(agents, `agent-${i}.json`), JSON.stringify({
      agent_id: `agent-${i}`,
      agent_type: 'implementer',
      last_tool_name: 'Bash',
      last_tool_at: recent,
    }));
  }
  const handoffDir = path.join(live, 'handoff');
  fs.mkdirSync(handoffDir, { recursive: true });
  const note = path.join(handoffDir, `${SESSION_ID}.md`);
  fs.writeFileSync(note, `# measure handoff\n${'work item stays on the card.\n'.repeat(40)}`);
  const old = new Date(Date.now() - 120000);
  fs.utimesSync(note, old, old);
  const tasks = [];
  for (let i = 1; i <= 50; i += 1) {
    tasks.push({
      task_id: measureId(1000 + i),
      state: i % 4 === 0 ? 'waiting' : 'running',
      title: `open task ${i} ${'detail '.repeat(8)}`.trim(),
      created_at: new Date(Date.now() - i * 60000).toISOString(),
    });
  }
  const stuck = [];
  for (let i = 1; i <= 24; i += 1) stuck.push(`STUCK ${measureId(2000 + i)} waiting on evidence ${'x'.repeat(80)}`);
  const resume = ['IN_FLIGHT', `${measureId(9)} still in flight`];
  for (let i = 0; i < 20; i += 1) resume.push('COUNTS 0 張');
  resume.push('HANDOFF 0 張', 'OVERFLOW 0 張', 'BALL 0 張', 'COUNTS 3 張', 'COUNTS 3 張');
  for (let i = 0; i < 8; i += 1) resume.push('fleet-courierd: warning: courier socket is stale; delivery delayed');
  const binDir = path.join(base, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const fleet = path.join(binDir, 'fleet');
  fs.writeFileSync(fleet, `#!/bin/sh
args="$*"
case "$args" in
  *"--mine"*"--json"*|*"--json"*"--mine"*)
    cat "$TASKS_JSON"
    ;;
  *"--stuck"*)
    cat "$STUCK_TXT"
    ;;
  whoami*|*"whoami"*)
    printf '%s\\n' 'address: ns/courier/member--claude'
    ;;
  *"pm resume"*)
    cat "$RESUME_TXT"
    ;;
  *)
    exit 0
    ;;
esac
`, { mode: 0o755 });
  const tasksFile = path.join(base, 'tasks.json');
  const stuckFile = path.join(base, 'stuck.txt');
  const resumeFile = path.join(base, 'resume.txt');
  fs.writeFileSync(tasksFile, JSON.stringify(tasks));
  fs.writeFileSync(stuckFile, `${stuck.join('\n')}\n`);
  fs.writeFileSync(resumeFile, `${resume.join('\n')}\n`);
  return {
    transcript,
    path: `${binDir}:${process.env.PATH || '/usr/bin:/bin'}`,
    env: {
      FLEET_ADDRESS: 'ns/courier/member--claude',
      AUTOPILOT_FLEET_ADDRESS: 'ns/courier/member--claude',
      AUTOPILOT_HANDOFF_READER: 'legacy',
      AUTOPILOT_LIVE_DIR: live,
      AUTOPILOT_MODEL_HANDOFF_DIR: handoffDir,
      AUTOPILOT_CHECKPOINT_FLEET: 'on',
      TASKS_JSON: tasksFile,
      STUCK_TXT: stuckFile,
      RESUME_TXT: resumeFile,
    },
  };
}

function prepareFixture(fixture) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'compact-reinject-'));
  const home = path.join(base, 'home');
  const repo = path.join(home, 'repo');
  const tmpdir = path.join(base, 'tmp');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(tmpdir, { recursive: true });
  const built = fixture === 'empty' ? prepareEmpty(base, home, repo, tmpdir) : prepareRealistic(base, home, repo, tmpdir);
  return {
    base, home, cwd: repo, tmpdir, transcript: built.transcript,
    pluginRoot: REPO_ROOT,
    host: os.hostname(),
    path: built.path,
    env: built.env,
    fixture: fixture === 'empty' ? 'empty' : 'realistic',
  };
}

function measureAll(fixture = 'realistic') {
  const manifest = JSON.parse(fs.readFileSync(HOOKS_JSON, 'utf8'));
  const marks = prepareFixture(fixture);
  try {
    const listed = listedHooks(manifest);
    // Realistic: PreCompact writes the checkpoint SessionStart injects. Empty keeps manifest order.
    const ordered = marks.fixture === 'realistic'
      ? [...listed.filter((row) => row.event === 'PreCompact'), ...listed.filter((row) => row.event !== 'PreCompact')]
      : listed;
    const hooks = ordered.map((row) => measureOne(row, marks));
    const totalBytes = hooks.reduce((n, row) => n + row.bytes, 0);
    return {
      source: SOURCE,
      fixture: marks.fixture,
      tokens_per_byte: 1 / 3.5,
      hooks,
      total_bytes: totalBytes,
      total_tokens: hooks.reduce((n, row) => n + row.tokens, 0),
    };
  } finally {
    fs.rmSync(marks.base, { recursive: true, force: true });
  }
}

function summaryLine(report) {
  const hooks = report.hooks.length;
  const tokens = Math.round(report.total_tokens);
  return `compact reinject: ${hooks} hooks, ${report.total_bytes} bytes, ${tokens} tokens`;
}

function fixtureArg(argv) {
  const i = argv.indexOf('--fixture');
  const name = i >= 0 ? argv[i + 1] : 'realistic';
  if (name !== 'realistic' && name !== 'empty') {
    process.stderr.write('fixture must be realistic or empty\n');
    process.exit(2);
  }
  return name;
}

function main() {
  const json = process.argv.includes('--json');
  const report = measureAll(fixtureArg(process.argv));
  process.stderr.write(summaryLine(report) + '\n');
  if (json) process.stdout.write(JSON.stringify(report) + '\n');
  else {
    for (const row of report.hooks) {
      process.stdout.write(`${row.event}\t${row.hook}\t${row.bytes}\t${Math.round(row.tokens)}\n`);
    }
    process.stdout.write(`TOTAL\t\t${report.total_bytes}\t${Math.round(report.total_tokens)}\n`);
  }
}

module.exports = { matcherHits, listedHooks, normalizeText, injectText, measureAll, summaryLine };

if (require.main === module) main();
