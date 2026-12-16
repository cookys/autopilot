'use strict';
// executor-repo-edit-guard — PreToolUse(Edit|Write|NotebookEdit): a subagent whose dispatch
// brief says `Role: executor` is denied an edit inside any git working tree; outside one
// (the /tmp case) it is allowed; the main line (no agent_id) and every other role are
// untouched; an unreadable brief fails open with one stderr note.
// Every case runs in a fresh sandbox tmp dir (TEST_TMP-style mkdtemp); the live HOME,
// ~/.claude and the real fleet are never touched. No fleet spawn: the hook reads transcripts
// from disk only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const HOOK = path.resolve(__dirname, '..', 'executor-repo-edit-guard.js');
const { briefRole, gitRootOf } = require(HOOK);

// One sandbox per test: a HOME, a guard-stats/hook-log state dir (both off/explicit tmp),
// and a fake Claude project dir holding the session's subagent transcripts.
function sandbox() {
  // Canonicalize: gitRootOf resolves through fs.realpathSync, so on a host whose TMPDIR
  // traverses a symlink (macOS /var -> /private/var) the expected <dir>/.git paths must be
  // realpath'd too, or the gitRootOf unit assertions fail on a pure path mismatch.
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'executor-repo-edit-')));
  const env = {
    PATH: process.env.PATH || '/usr/bin:/bin',
    HOME: dir,
    XDG_STATE_HOME: path.join(dir, 'state'),
    AUTOPILOT_HOOK_LOG: 'off', // never write the real hook-log.jsonl
    AUTOPILOT_GUARD_STATS: 'off', // never write the real guard-stats.jsonl
    AUTOPILOT_GATE_MODE_LOG: path.join(dir, 'gate-mode.jsonl'),
    AUTOPILOT_GATE_DENY_LOG: path.join(dir, 'gate-deny.jsonl'),
  };
  return { dir, env };
}

// The fixture builder's record shape: first user record = the dispatch brief, as written by
// hooks/tests/lib/subagent-budget-fixture.js.
function writeBrief(proj, sessionId, agentId, briefLines) {
  const dir = path.join(proj, sessionId, 'subagents');
  fs.mkdirSync(dir, { recursive: true });
  const main = path.join(proj, `${sessionId}.jsonl`);
  if (!fs.existsSync(main)) fs.writeFileSync(main, '');
  const rows = [JSON.stringify({
    type: 'user', agentId, isSidechain: true,
    message: { role: 'user', content: briefLines.join('\n') },
  })];
  fs.writeFileSync(path.join(dir, `agent-${agentId}.jsonl`), `${rows.join('\n')}\n`);
}

function payloadFor(opts) {
  const p = {
    session_id: opts.sessionId,
    transcript_path: path.join(opts.proj, opts.sessionId, 'main.jsonl'),
    cwd: opts.cwd,
    tool_name: opts.tool || 'Edit',
    tool_input: opts.input,
  };
  // A subagent's own tool call carries agent_id AND points transcript_path at its own
  // agent-<id>.jsonl (the harness layout awaiting-owner.js/subagent-budget.js document);
  // the dispatcher-style layout (main transcript path) is covered separately below.
  if (opts.agentId) {
    p.agent_id = opts.agentId;
    p.transcript_path = path.join(opts.proj, opts.sessionId, 'subagents', `agent-${opts.agentId}.jsonl`);
  }
  return p;
}

function runHook(payload, env, cwd, hookPath) {
  return spawnSync(process.execPath, [hookPath || HOOK], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    timeout: 15000,
    env: { ...env },
    cwd,
  });
}

const EXEC_BRIEF = [
  'Role: executor',
  'Engine: qwen4-a3b',
  'Lane: autopilot',
  'Fleet-Task: 01M9ZJR3RAX0SF567MGW9FM3WD',
  'Do not modify repository files.',
];

// A bare git repo in a sandbox dir (no commits needed; .git is all the hook looks for).
function makeRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(dir, '.git'));
  return dir;
}

// ---- done_when case 1: executor 子代理在 repo 內 Edit 被擋 ------------------------------------
test('executor subagent editing inside a git repo is denied (Edit, Write, NotebookEdit)', () => {
  const { dir, env } = sandbox();
  const proj = path.join(dir, 'proj');
  const repo = makeRepo(path.join(dir, 'repo'));
  writeBrief(proj, 'sess1', 'agent1', EXEC_BRIEF);

  for (const [tool, input] of [
    ['Edit', { file_path: path.join(repo, 'src', 'a.js') }],
    ['Write', { file_path: path.join(repo, 'src', 'b.js') }],
    ['NotebookEdit', { notebook_path: path.join(repo, 'nb.ipynb') }],
  ]) {
    const res = runHook(payloadFor({ proj, sessionId: 'sess1', agentId: 'agent1', cwd: repo, tool, input }), env);
    assert.equal(res.status, 2, `${tool} in repo denied with exit 2 (got ${res.status})`);
    assert.match(res.stderr, /executor-repo-edit-guard/);
    assert.match(res.stderr, /Role: executor/);
    assert.match(res.stderr, /修正：/); // gateHint fix sentence present
    assert.match(res.stderr, /參閱：hooks\/README\.md/); // gateHint doc reference present
  }
  // A deny row lands in the sandboxed deny log (never the real one).
  const denyLog = path.join(dir, 'gate-deny.jsonl');
  assert.ok(fs.existsSync(denyLog), 'deny log written in sandbox');
  const rows = fs.readFileSync(denyLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(rows.length, 3);
  assert.ok(rows.every((r) => r.gate === 'executor-repo-edit-guard' && r.rule === 'executor-edit-in-repo'));
  // The row carries no raw path, only its sha256 prefix (16 hex).
  assert.ok(rows.every((r) => /^[0-9a-f]{16}$/.test(r.hit_sha)));
});

// ---- done_when case 2: 在 /tmp 放行 ----------------------------------------------------------
test('executor subagent writing outside any git repo (/tmp sandbox) is allowed', () => {
  const { dir, env } = sandbox();
  const proj = path.join(dir, 'proj');
  // A dir tree with NO .git anywhere above it inside the sandbox; the payload cwd is inside it.
  const outside = path.join(dir, 'sandbox-work');
  fs.mkdirSync(outside, { recursive: true });
  writeBrief(proj, 'sess2', 'agent2', EXEC_BRIEF);

  const res = runHook(payloadFor({
    proj, sessionId: 'sess2', agentId: 'agent2', cwd: outside,
    tool: 'Write', input: { file_path: path.join(outside, 'out.txt') },
  }), env);
  assert.equal(res.status, 0, `outside repo allowed (got ${res.status}, stderr: ${res.stderr})`);
  assert.equal(res.stderr, '', 'no stderr noise on the allow path');
});

// ---- done_when case 3: 主線 Edit 不受影響 -----------------------------------------------------
test('main-line Edit (no agent_id) inside a git repo is untouched', () => {
  const { dir, env } = sandbox();
  const repo = makeRepo(path.join(dir, 'repo'));
  const res = runHook({
    session_id: 'sess3',
    transcript_path: path.join(dir, 'proj', 'sess3', 'main.jsonl'),
    cwd: repo,
    tool_name: 'Edit',
    tool_input: { file_path: path.join(repo, 'src', 'a.js') },
    // no agent_id: the main thread
  }, env);
  assert.equal(res.status, 0, `main line untouched (got ${res.status}, stderr: ${res.stderr})`);
  assert.equal(res.stderr, '');
});

// A subagent whose brief is NOT executor: allowed even inside the repo.
test('non-executor subagent role editing inside a repo is allowed', () => {
  const { dir, env } = sandbox();
  const proj = path.join(dir, 'proj');
  const repo = makeRepo(path.join(dir, 'repo'));
  writeBrief(proj, 'sess4', 'agent4', ['Role: reviewer', 'Lane: autopilot', 'read-only review']);
  const res = runHook(payloadFor({
    proj, sessionId: 'sess4', agentId: 'agent4', cwd: repo,
    tool: 'Edit', input: { file_path: path.join(repo, 'src', 'a.js') },
  }), env);
  assert.equal(res.status, 0, `reviewer allowed (got ${res.status}, stderr: ${res.stderr})`);
});

// Fail open: the subagent transcript file is missing -> allow + one stderr note.
test('unreadable brief fails open with a stderr note', () => {
  const { dir, env } = sandbox();
  const proj = path.join(dir, 'proj');
  const repo = makeRepo(path.join(dir, 'repo'));
  // No transcript written at all for agent-missing.
  const res = runHook(payloadFor({
    proj, sessionId: 'sess5', agentId: 'agent-missing', cwd: repo,
    tool: 'Edit', input: { file_path: path.join(repo, 'src', 'a.js') },
  }), env);
  assert.equal(res.status, 0, `fail open allowed (got ${res.status})`);
  assert.match(res.stderr, /fail open/i);
});

// Dispatcher-style layout: transcript_path is the session's MAIN transcript (not the subagent's
// own); the subagents dir is <dirname>/<session_id>/subagents. Same deny must fire.
test('dispatcher-style transcript_path (main transcript) also denies', () => {
  const { dir, env } = sandbox();
  const proj = path.join(dir, 'proj');
  const repo = makeRepo(path.join(dir, 'repo'));
  writeBrief(proj, 'sess5b', 'agent5b', EXEC_BRIEF);
  const res = runHook({
    session_id: 'sess5b',
    transcript_path: path.join(proj, 'sess5b', 'main.jsonl'), // main transcript, not agent-*.jsonl
    agent_id: 'agent5b',
    cwd: repo,
    tool_name: 'Edit',
    tool_input: { file_path: path.join(repo, 'src', 'a.js') },
  }, env);
  assert.equal(res.status, 2, `dispatcher layout denied (got ${res.status}, stderr: ${res.stderr})`);
});

// Review round 1 (main-transcript-subagents-path): the standard Claude Code main-transcript
// layout is <proj>/<session_id>.jsonl (writeBrief writes exactly that at line 40); the
// subagents dir is its sibling <proj>/<session_id>/subagents. dirname(<proj>/<sid>.jsonl) is
// <proj>, so the guard must resolve <dirname>/<basename-without-.jsonl>/subagents too.
test('plain main transcript <proj>/<sid>.jsonl resolves the subagents dir and denies', () => {
  const { dir, env } = sandbox();
  const proj = path.join(dir, 'proj');
  const repo = makeRepo(path.join(dir, 'repo'));
  writeBrief(proj, 'sess5b', 'agent5b', EXEC_BRIEF);
  const res = runHook({
    session_id: 'sess5b',
    transcript_path: path.join(proj, 'sess5b.jsonl'), // standard main-transcript layout
    agent_id: 'agent5b',
    cwd: repo,
    tool_name: 'Edit',
    tool_input: { file_path: path.join(repo, 'src', 'a.js') },
  }, env);
  assert.equal(res.status, 2, `plain main transcript denied (got ${res.status}, stderr: ${res.stderr})`);
});

// A subagent with no agent_id-style transcript layout at all (transcript_path unreadable) still
// fails open rather than denying.
test('subagent with unusable transcript_path fails open inside a repo', () => {
  const { dir, env } = sandbox();
  const repo = makeRepo(path.join(dir, 'repo'));
  const res = runHook({
    session_id: 'sess6',
    transcript_path: path.join(dir, 'does-not-exist', 'main.jsonl'),
    agent_id: 'agent6',
    cwd: repo,
    tool_name: 'Edit',
    tool_input: { file_path: path.join(repo, 'src', 'a.js') },
  }, env);
  assert.equal(res.status, 0, `fail open allowed (got ${res.status})`);
  assert.match(res.stderr, /fail open/i);
});

// Gate mode `off` knob: nothing happens even for the deny case.
test('AUTOPILOT_EXECUTOR_REPO_EDIT_GUARD=off disables the gate', () => {
  const { dir, env } = sandbox();
  const proj = path.join(dir, 'proj');
  const repo = makeRepo(path.join(dir, 'repo'));
  writeBrief(proj, 'sess7', 'agent7', EXEC_BRIEF);
  const res = runHook(payloadFor({
    proj, sessionId: 'sess7', agentId: 'agent7', cwd: repo,
    tool: 'Edit', input: { file_path: path.join(repo, 'src', 'a.js') },
  }), { ...env, AUTOPILOT_EXECUTOR_REPO_EDIT_GUARD: 'off' });
  assert.equal(res.status, 0, `off knob allows (got ${res.status})`);
  assert.equal(res.stderr, '');
});

// Gate mode `log` (via the gate-modes table env override): the deny message goes to stderr,
// the tool still runs (exit 0), and a gate-mode row is recorded.
test('gate mode log records and allows instead of blocking', () => {
  const { dir, env } = sandbox();
  const proj = path.join(dir, 'proj');
  const repo = makeRepo(path.join(dir, 'repo'));
  writeBrief(proj, 'sess8', 'agent8', EXEC_BRIEF);
  const res = runHook(payloadFor({
    proj, sessionId: 'sess8', agentId: 'agent8', cwd: repo,
    tool: 'Edit', input: { file_path: path.join(repo, 'src', 'a.js') },
  }), { ...env, AUTOPILOT_GATE_MODE_EXECUTOR_REPO_EDIT_GUARD: 'log' });
  assert.equal(res.status, 0, `log mode allows (got ${res.status})`);
  assert.match(res.stderr, /executor-repo-edit-guard/);
  const rows = fs.readFileSync(path.join(dir, 'gate-mode.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].gate, 'executor-repo-edit-guard');
  assert.equal(rows[0].mode, 'log');
});

// Relative target paths resolve against payload.cwd (the hook's own cwd is irrelevant).
test('relative file_path resolves against payload.cwd', () => {
  const { dir, env } = sandbox();
  const proj = path.join(dir, 'proj');
  const repo = makeRepo(path.join(dir, 'repo'));
  writeBrief(proj, 'sess9', 'agent9', EXEC_BRIEF);
  const res = runHook(payloadFor({
    proj, sessionId: 'sess9', agentId: 'agent9', cwd: repo,
    tool: 'Edit', input: { file_path: 'src/relative.js' },
  }), env);
  assert.equal(res.status, 2, `relative path in repo denied (got ${res.status})`);
});

// Unit: the Role regex is the same one dispatch-model-guard uses (first 12 lines).
test('briefRole matches dispatch-model-guard semantics', () => {
  assert.equal(briefRole('Role: executor\nLane: x'), 'executor');
  assert.equal(briefRole('Engine: sonnet\nrole: EXECUTOR'), 'executor'); // case-insensitive
  assert.equal(briefRole(`a\nb\nc\nd\ne\nf\ng\nh\ni\nj\nk\nl\nRole: executor`), ''); // beyond line 12
  assert.equal(briefRole('no role here'), '');
});

// Unit: gitRootOf finds a .git file or dir up the tree, and null when there is none.
test('gitRootOf walks up for .git', () => {
  const { dir } = sandbox();
  const repo = makeRepo(path.join(dir, 'repo'));
  const deep = path.join(repo, 'a', 'b', 'c');
  fs.mkdirSync(deep, { recursive: true });
  assert.equal(gitRootOf(deep), path.join(repo, '.git'));
  // A worktree-style .git FILE also counts.
  const wt = path.join(dir, 'wt');
  fs.mkdirSync(wt, { recursive: true });
  fs.writeFileSync(path.join(wt, '.git'), 'gitdir: /elsewhere\n');
  assert.equal(gitRootOf(path.join(wt, 'x')), path.join(wt, '.git'));
});

// Review round 1 (git-root-symlink-new-file): realpathSync of a NEW file under a symlink into
// a repo fails (missing leaf) and the old code walked the unresolved literal path, missing the
// repo entirely. The guard must resolve the nearest existing ancestor through the symlink.
test('new file under a symlink into a git repo resolves to the repo', () => {
  const { dir } = sandbox();
  const repo = makeRepo(path.join(dir, 'repo'));
  const repoSub = path.join(repo, 'sub');
  fs.mkdirSync(repoSub, { recursive: true });
  fs.symlinkSync(repoSub, path.join(dir, 'link'));
  const missing = path.join(dir, 'link', 'new.js'); // leaf does not exist
  assert.equal(fs.realpathSync(gitRootOf(missing)), fs.realpathSync(path.join(repo, '.git')),
    'gitRootOf follows the symlinked dir for a missing leaf');
  // End-to-end: the hook denies the executor Write through the symlink.
  const { env } = sandbox();
  const proj = path.join(dir, 'proj');
  writeBrief(proj, 'sessSy1', 'agentSy1', EXEC_BRIEF);
  const res = runHook(payloadFor({
    proj, sessionId: 'sessSy1', agentId: 'agentSy1', cwd: dir,
    tool: 'Write', input: { file_path: missing },
  }), env);
  assert.equal(res.status, 2, `symlinked repo subdir write denied (got ${res.status}, stderr: ${res.stderr})`);
});

test('relative symlink target resolves from the real parent before denying executor writes', () => {
  const { dir, env } = sandbox();
  makeRepo(path.join(dir, 'repo'));
  const parent = path.join(dir, 'a', 'b');
  const other = path.join(dir, 'other');
  fs.mkdirSync(parent, { recursive: true });
  fs.mkdirSync(other);
  fs.symlinkSync(other, path.join(parent, 'via'));
  fs.symlinkSync('../repo', path.join(other, 'to-repo'));
  const proj = path.join(dir, 'proj');
  writeBrief(proj, 'sessRelative', 'agentRelative', EXEC_BRIEF);
  const res = runHook(payloadFor({
    proj, sessionId: 'sessRelative', agentId: 'agentRelative', cwd: dir,
    tool: 'Write', input: { file_path: path.join(parent, 'via', 'to-repo', 'new.js') },
  }), env);
  assert.equal(res.status, 2, `relative symlink write denied (got ${res.status}, stderr: ${res.stderr})`);
});

// A dangling symlink into a repo (/tmp/out.js -> <repo>/new.js): following the link leaf lands
// inside the repo even though the link target does not exist; the guard must not fail open.
test('dangling symlink into a git repo resolves to the repo', () => {
  const { dir, env } = sandbox();
  const repo = makeRepo(path.join(dir, 'repo'));
  fs.symlinkSync(path.join(repo, 'new.js'), path.join(dir, 'out.js')); // target missing
  const proj = path.join(dir, 'proj');
  writeBrief(proj, 'sessSy2', 'agentSy2', EXEC_BRIEF);
  assert.ok(gitRootOf(path.join(dir, 'out.js')), 'unresolvable dangling symlink fails closed');
  const res = runHook(payloadFor({
    proj, sessionId: 'sessSy2', agentId: 'agentSy2', cwd: dir,
    tool: 'Write', input: { file_path: path.join(dir, 'out.js') },
  }), env);
  assert.equal(res.status, 2, `dangling symlink write denied (got ${res.status}, stderr: ${res.stderr})`);
});

// Review round 2 (git-root-chain-full-path): the ancestor walk used to push FULL paths into
// its chain and re-join them onto the realpath'd ancestor (`path.join(real, chain[i])`), which
// corrupts the walk for every missing file: writing <dir>/out.txt when <dir>/<dir>/.git exists
// used to resolve to <dir>/<dir>/out.txt and walk the WRONG subtree, denying a write outside
// the repo. Missing components cannot contain `.git`, so the .git walk starts at the realpath'd
// ancestor and only the missing leaf is re-joined.
test('missing file beside a nested .git walk stays outside the repo (no false deny)', () => {
  const { dir } = sandbox();
  const repo = makeRepo(path.join(dir, 'repo'));
  const sandboxDir = path.join(dir, 'sandbox');
  fs.mkdirSync(sandboxDir, { recursive: true });
  makeRepo(path.join(sandboxDir, 'sandbox')); // <dir>/sandbox/sandbox/.git exists
  const missing = path.join(sandboxDir, 'out.txt'); // sibling of the nested repo root
  assert.equal(gitRootOf(missing), null,
    `gitRootOf(<missing>) must be null when no ancestor carries .git (got ${gitRootOf(missing)})`);
  assert.equal(gitRootOf(path.join(repo, 'nope')), path.join(repo, '.git'),
    'a missing file inside a real repo still walks up to its .git');
});

// Review round 2 (git-root-lexical-dotdot-bypass): POSIX opens a path by resolving symlinks
// component by component BEFORE `..`, so <sandbox>/outside/link/../f.js with
// link -> <repo>/sub opens <repo>/f.js. `path.resolve()` used to collapse `<symlink>/..`
// lexically first, checking <sandbox>/outside/f.js (outside the repo) and allowing the write.
// The guard must realpath the un-collapsed path first.
test('lexical <symlink>/.. resolves through the symlink before denying (repo hit)', () => {
  const { dir, env } = sandbox();
  const repo = makeRepo(path.join(dir, 'repo'));
  const repoSub = path.join(repo, 'sub');
  fs.mkdirSync(repoSub, { recursive: true });
  const sandboxRoot = path.join(dir, 'sandbox');
  const outside = path.join(sandboxRoot, 'outside');
  fs.mkdirSync(outside, { recursive: true });
  fs.symlinkSync(repoSub, path.join(outside, 'link'));
  const proj = path.join(dir, 'proj');
  writeBrief(proj, 'sessDD1', 'agentDD1', EXEC_BRIEF);
  // POSIX opens <sandbox>/outside/link/../f.js as <repo>/f.js — inside the repo. The path is
  // built by string concat, NOT path.join: path.join collapses `link/..` lexically, which
  // would erase the very bypass under test.
  const uncollapsed = `${outside}/link/../f.js`;
  const res = runHook(payloadFor({
    proj, sessionId: 'sessDD1', agentId: 'agentDD1', cwd: dir,
    tool: 'Write', input: { file_path: uncollapsed },
  }), env);
  assert.equal(res.status, 2, `symlink-then-dotdot write into the repo denied (got ${res.status}, stderr: ${res.stderr})`);
});

// Review round 2 (git-root-lexical-dotdot-bypass, unit half): gitRootOf must resolve the
// un-collapsed path itself — <sandbox>/outside/link/../f.js -> <repo>/f.js -> the repo's .git.
test('gitRootOf resolves a lexical <symlink>/.. through the symlink', () => {
  const { dir } = sandbox();
  const repo = makeRepo(path.join(dir, 'repo'));
  const repoSub = path.join(repo, 'sub');
  fs.mkdirSync(repoSub, { recursive: true });
  const sandboxRoot = path.join(dir, 'sandbox');
  const outside = path.join(sandboxRoot, 'outside');
  fs.mkdirSync(outside, { recursive: true });
  fs.symlinkSync(repoSub, path.join(outside, 'link'));
  // String concat, not path.join: path.join would collapse `link/..` lexically.
  const resolved = gitRootOf(`${outside}/link/../f.js`);
  assert.ok(resolved, `gitRootOf must find the repo for the un-collapsed path (got ${resolved})`);
  assert.equal(fs.realpathSync(resolved), fs.realpathSync(path.join(repo, '.git')),
    'gitRootOf resolves the symlinked component before the dotdot');
});

// Review round 2 (brief-candidate-dir-shadow): briefOf used to stop at the first candidate
// `subagents` directory that EXISTS, without checking that `agent-<id>.jsonl` is inside it.
// With an unrelated empty <proj>/subagents present next to the standard layout
// <proj>/<sid>.jsonl + <proj>/<sid>/subagents/agent-<id>.jsonl, the hook got ENOENT at the
// first dir and failed open, allowing an executor edit in a repo.
test('shadowed empty subagents dir does not hide the standard-layout brief', () => {
  const { dir, env } = sandbox();
  const proj = path.join(dir, 'proj');
  const repo = makeRepo(path.join(dir, 'repo'));
  writeBrief(proj, 'sessShadow', 'agentShadow', EXEC_BRIEF); // writes <proj>/<sid>.jsonl + <proj>/<sid>/subagents/
  fs.mkdirSync(path.join(proj, 'subagents'), { recursive: true }); // an unrelated, empty candidate dir
  const res = runHook({
    session_id: 'sessShadow',
    transcript_path: path.join(proj, 'sessShadow.jsonl'), // standard main-transcript layout
    agent_id: 'agentShadow',
    cwd: repo,
    tool_name: 'Edit',
    tool_input: { file_path: path.join(repo, 'src', 'a.js') },
  }, env);
  assert.equal(res.status, 2, `standard-layout brief found despite shadowing dir (got ${res.status}, stderr: ${res.stderr})`);
});

// ---- negative control (repo convention, evidence-discipline §58) --------------------------------
// Strip the deny decision from a COPY of the hook (the exit-2 branch becomes a pass-through):
// the executor deny case must go green (allow), proving the deny above comes from the rule,
// not from the harness, the fixture or an unrelated failure. Red-before-green: run this test
// against the mutated copy first — it passes only because the strip removed the deny.
test('negative control: stripping the deny decision lets the executor case through', () => {
  const src = fs.readFileSync(HOOK, 'utf8');
  const mutated = src.replace(
    /process\.exit\(2\);/,
    '// NEGATIVE CONTROL: deny decision stripped\n    return;',
  );
  assert.notEqual(mutated, src, 'deny exit was not found to strip');
  // The copy lives in hooks/ (not hooks/tests/) so its relative requires still resolve —
  // the same location the dispatch-model-guard negative control uses.
  const copy = path.join(path.dirname(HOOK), `.executor-repo-edit-guard-neg-${process.pid}.js`);
  fs.writeFileSync(copy, mutated);
  try {
    const { dir, env } = sandbox();
    const proj = path.join(dir, 'proj');
    const repo = makeRepo(path.join(dir, 'repo'));
    writeBrief(proj, 'sess10', 'agent10', EXEC_BRIEF);
    const payload = payloadFor({
      proj, sessionId: 'sess10', agentId: 'agent10', cwd: repo,
      tool: 'Edit', input: { file_path: path.join(repo, 'src', 'a.js') },
    });
    // The mutated COPY must ALLOW the exact payload the real hook denies.
    const res = runHook(payload, env, undefined, copy);
    assert.equal(res.status, 0, `stripped copy allows the executor case (got ${res.status}, stderr: ${res.stderr})`);
    // And the real hook, same payload, denies — the difference is exactly the stripped rule.
    const real = runHook(payload, env);
    assert.equal(real.status, 2, 'real hook still denies the same payload');
  } finally {
    fs.rmSync(copy, { force: true });
  }
});

// A link target can itself contain a symlink in an intermediate component.
test('intermediate symlink inside a link target reaches the repo', () => {
  const { dir } = sandbox();
  const repo = makeRepo(path.join(dir, 'repo'));
  fs.mkdirSync(path.join(repo, 'sub'));
  fs.symlinkSync(repo, path.join(dir, 'inner'));
  fs.symlinkSync(path.join(dir, 'inner', 'sub'), path.join(dir, 'outer'));
  assert.equal(gitRootOf(path.join(dir, 'outer', 'new.js')), path.join(repo, '.git'));
});

test('relative symlink chain reaches the repo for a missing target', () => {
  const { dir } = sandbox();
  const repo = makeRepo(path.join(dir, 'repo'));
  fs.mkdirSync(path.join(repo, 'sub'));
  fs.symlinkSync('repo', path.join(dir, 'first'));
  fs.symlinkSync('first/sub', path.join(dir, 'second'));
  assert.equal(gitRootOf(path.join(dir, 'second', 'new.js')), path.join(repo, '.git'));
});

test('missing target suffix is joined once after resolving the ancestor', () => {
  const { dir } = sandbox();
  const repo = makeRepo(path.join(dir, 'repo'));
  fs.symlinkSync(repo, path.join(dir, 'link'));
  assert.equal(gitRootOf(path.join(dir, 'link', 'missing', 'new.js')), path.join(repo, '.git'));
  assert.equal(gitRootOf(path.join(dir, 'missing', 'new.js')), null);
});

test('dotdot in a missing suffix denies executor writes outside a repo', () => {
  const { dir, env } = sandbox();
  const proj = path.join(dir, 'proj');
  writeBrief(proj, 'sessMissingDot', 'agentMissingDot', EXEC_BRIEF);
  const target = `${dir}/missing/../new.js`;
  assert.ok(gitRootOf(target), 'ambiguous missing suffix fails closed');
  const res = runHook(payloadFor({
    proj, sessionId: 'sessMissingDot', agentId: 'agentMissingDot', cwd: dir,
    tool: 'Write', input: { file_path: target },
  }), env);
  assert.equal(res.status, 2, `missing suffix with dotdot denied (got ${res.status})`);
});
