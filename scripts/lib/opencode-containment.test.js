#!/usr/bin/env node
// fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
'use strict';
// opencode deny-all containment (lib/opencode-containment.js, qualification-review-provider.js
// opencode kind, dispatch-review.sh opencode branch). No real opencode and no network: a stub
// binary records the env/argv/cwd it receives. The live counterpart is
// hooks/tests/opencode-deny-all-live.test.sh (AUTOPILOT_LIVE_OPENCODE=1).
//
// Negative controls (shown red 2026-10-16 by mutating the provider/dispatch-review, then restored):
//   - provider: drop `childEnv = lockedEnv(childEnv)`       -> "env carries" + "refuses" tests fail
//   - provider: swap `--agent locked` for `--agent plan`    -> argv test + assertLocked refusal fail
//   - dispatch-review.sh: drop the env OPENCODE_CONFIG_CONTENT= prefix -> shell argv/env test fails
//   - provider/dispatch-review: drop the tool-event audit -> the tool_use NDJSON tests fail
//   - dispatch-review: run assert in the operator's raw env (not the spawn prefix) -> exported-OPENCODE_CONFIG test fails
//   - dispatch-review: drop the assert call -> the tampered-copy tests (no --pure / other agent / dirty --dir) fail
// Per-run data home (Fleet-Task 01MABH0WT8971NYHZPV4TY36HK): the "per-run data home" group is
// shown red on the pre-fix lib by its first assertion (v1 implement plan carries no XDG_DATA_HOME,
// so the fake engine's opencode.db cannot land under the plan root); the shell-side reaping
// (complete / engine failure / timeout) is red the same way in hooks/tests/dispatch-opencode.test.sh
// §5 (the fake engine's db falls back into the home data dir).
// v2 adaptor (opencode 2.x; spike 2026-10-18). Every v2 property has a negative control, run in-test by
// mutating a COPY of the lib (tampered()) and, for the record, shown red by editing the real lib (see the
// lane report): drop --standalone / drop OPENCODE_DISABLE_PROJECT_CONFIG / allow-config / cwd inside a git
// worktree / HOME = real home / auditEvents tolerating a completed tool event / an unknown major accepted.
// Fixtures scripts/lib/fixtures/opencode-v2/*.ndjson are trimmed REAL v2.0.32 event streams (spike t6/t7/t13).
require('./test-tmp').isolateTmp('oc-');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const oc = require('./opencode-containment');

let n = 0;
const ok = (v, m) => { n += 1; assert.ok(v, m); };
const eq = (a, b, m) => { n += 1; assert.deepStrictEqual(a, b, m); };

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-contain-test-'));
// The rails append a dispatch_usage row per run: into this temp ledger dir, never the real live dir.
const LIVE = path.join(tmp, 'live');
fs.mkdirSync(LIVE, { recursive: true, mode: 0o700 });
process.env.AUTOPILOT_LIVE_DIR = LIVE;
const emptyDir = fs.mkdtempSync(path.join(tmp, 'empty-'));
// implementer plugin install must land outside a checkout that carries .opencode pins
{
  const implWt = path.join(tmp, 'impl-wt');
  fs.mkdirSync(path.join(implWt, '.opencode'), { recursive: true });
  fs.writeFileSync(path.join(implWt, '.opencode', 'package.json'), '{\n  "dependencies": {\n    "@opencode-ai/plugin": "1.18.27"\n  }\n}\n');
  fs.writeFileSync(path.join(implWt, '.opencode', 'opencode.json'), '{}\n');
  const implRoot = path.join(tmp, 'impl-root');
  const isolated = oc.isolateImplementPluginInstall(implWt, implRoot, {});
  eq(isolated.OPENCODE_DISABLE_PROJECT_CONFIG, '1', 'implement isolation disables project config');
  ok(isolated.OPENCODE_CONFIG_DIR && isolated.OPENCODE_CONFIG_DIR.startsWith(implRoot), 'CONFIG_DIR is under the plan root');
  ok(!isolated.OPENCODE_CONFIG_DIR.startsWith(implWt), 'CONFIG_DIR is not inside the worktree');
  ok(fs.existsSync(path.join(isolated.OPENCODE_CONFIG_DIR, 'package.json')), 'scratch CONFIG_DIR holds a copy of the consumer package.json');
  eq(fs.readFileSync(path.join(implWt, '.opencode', 'package.json'), 'utf8').includes('1.18.27'), true, 'worktree pin is unchanged by isolation copy');
  const skipped = oc.isolateImplementPluginInstall(implWt, implRoot, { AUTOPILOT_OPENCODE_CHECKOUT_PLUGIN_INSTALL: '1' });
  eq(skipped, {}, 'negative-control seam skips isolation');
}
const good = () => ({
  args: oc.lockedArgs({ model: 'p/m', dir: emptyDir }),
  env: oc.lockedEnv({ PATH: '/bin' }),
});

// ── assertLocked: the canonical shape passes, every deviation is refused ──
eq(oc.assertLocked(good()), null, 'canonical invocation passes');
eq(JSON.parse(oc.CONFIG_JSON), { permission: { '*': 'deny' }, agent: { locked: { mode: 'primary', permission: { '*': 'deny' } } } }, 'canonical config');
{
  const g = good(); delete g.env.OPENCODE_CONFIG_CONTENT;
  ok(/not set/.test(oc.assertLocked(g)), 'no env refused');
}
{
  const g = good(); g.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ permission: { '*': 'allow' } });
  ok(/canonical/.test(oc.assertLocked(g)), 'weakened env refused');
}
{
  const g = good(); g.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ permission: { '*': 'deny' } });
  ok(/canonical/.test(oc.assertLocked(g)), 'global-deny-only env (no locked agent) refused');
}
{
  const g = good(); g.args[g.args.indexOf('--agent') + 1] = 'plan';
  ok(/--agent/.test(oc.assertLocked(g)), '--agent plan refused');
}
{
  const g = good(); g.args = g.args.filter((a) => a !== '--pure');
  ok(/--pure/.test(oc.assertLocked(g)), 'missing --pure refused');
}
{
  const dirty = fs.mkdtempSync(path.join(tmp, 'dirty-')); fs.writeFileSync(path.join(dirty, 'opencode.json'), '{}');
  const g = good(); g.args[g.args.indexOf('--dir') + 1] = dirty;
  ok(/not empty/.test(oc.assertLocked(g)), 'non-empty --dir refused');
}
{
  const g = good(); g.args = g.args.filter((a, i, arr) => a !== '--dir' && arr[i - 1] !== '--dir');
  ok(/--dir/.test(oc.assertLocked(g)), 'missing --dir refused');
}
{
  const g = good(); g.args.push('--agent', 'plan');
  ok(/more than once/.test(oc.assertLocked(g)), 'duplicate --agent refused');
}
{
  const g = good(); g.env.OPENCODE_CONFIG = '/x/opencode.json';
  ok(/unset/.test(oc.assertLocked(g)), 'OPENCODE_CONFIG in env refused');
  eq(oc.lockedEnv({ OPENCODE_PERMISSION: '{"*":"allow"}', K: 'v' }).OPENCODE_PERMISSION, undefined, 'lockedEnv drops OPENCODE_PERMISSION');
  eq(oc.lockedEnv({ OPENCODE_CLI_CONFIG_CONTENT: '{}' }).OPENCODE_CLI_CONFIG_CONTENT, undefined, 'lockedEnv drops OPENCODE_CLI_CONFIG_CONTENT');
  eq(oc.lockedEnv({ OPENCODE_CONFIG: 'a', OPENCODE_CONFIG_DIR: 'b', K: 'v' }).OPENCODE_CONFIG, undefined, 'lockedEnv drops OPENCODE_CONFIG');
  eq(oc.lockedEnv({ OPENCODE_CONFIG_DIR: 'b' }).OPENCODE_CONFIG_DIR, undefined, 'lockedEnv drops OPENCODE_CONFIG_DIR');
}
{
  const repo = fs.mkdtempSync(path.join(tmp, 'repo-')); fs.mkdirSync(path.join(repo, '.git'));
  const inner = path.join(repo, 'sub'); fs.mkdirSync(inner);
  const g = good(); g.args[g.args.indexOf('--dir') + 1] = inner;
  ok(/git worktree/.test(oc.assertLocked(g)), '--dir under a git worktree refused');
}
eq(oc.auditEvents('{"type":"text","part":{"text":"x"}}\n{"type":"step_finish"}\n'), [], 'text-only stream passes the audit');
ok(oc.auditEvents('{"type":"tool_use","part":{"tool":"bash","state":{"status":"completed"}}}\n')[0].includes('bash:completed'), 'tool_use completed is a breach');
ok(oc.auditEvents('{"type":"tool_use","part":{"tool":"read","state":{"status":"error"}}}\n').length === 1, 'even a denied/errored tool_use is reported');
// the CLI assert + audit subcommands
{
  const cli = (args, env) => spawnSync(process.execPath, [path.join(__dirname, 'opencode-containment.js'), ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, ...env } });
  eq(cli(['assert', ...good().args], { OPENCODE_CONFIG_CONTENT: oc.CONFIG_JSON }).status, 0, 'CLI assert passes the locked shape');
  eq(cli(['assert', ...good().args], {}).status, 1, 'CLI assert refuses when env is missing');
  const f = path.join(tmp, 'tool.ndjson'); fs.writeFileSync(f, '{"type":"tool_use","part":{"tool":"bash"}}\n');
  eq(cli(['audit', f], {}).status, 1, 'CLI audit refuses a tool event');
}
eq(oc.extractText('{"type":"step"}\nnot json\n{"type":"text","part":{"text":"a"}}\n{"type":"text","part":{"text":"b"}}\n'), 'b', 'last text event wins');

// ── provider end-to-end with a stub opencode ──
const stub = path.join(tmp, 'stub-opencode');
fs.writeFileSync(stub, `#!/usr/bin/env node
const fs = require('fs');
const a = process.argv.slice(2);
if (a[0] === '--version') { process.stdout.write((process.env.STUB_VERSION || '1.19.2') + '\\n'); process.exit(0); }
if (a[0] === 'auth' && a[1] === 'export') { process.stdout.write('{"credential":"SECRET-V2-CRED"}'); process.exit(0); }
if (a[0] === 'auth' && a[1] === 'import') {
  const f = a[a.length - 1];
  fs.mkdirSync(process.env.XDG_DATA_HOME + '/opencode', { recursive: true });
  fs.writeFileSync(process.env.XDG_DATA_HOME + '/opencode/imported.json', fs.readFileSync(f, 'utf8'));
  fs.writeFileSync(process.env.STUB_CAPTURE + '.import', JSON.stringify({ file: f, mode: (fs.statSync(f).mode & 0o777).toString(8), home: process.env.HOME, pwd: process.env.PWD, standalone: a.includes('--standalone') }));
  process.exit(0);
}
const stdin = fs.readFileSync(0, 'utf8');
const dirIdx = a.indexOf('--dir');
fs.writeFileSync(process.env.STUB_CAPTURE, JSON.stringify({
  argv: a, env: process.env, stdin, cwd: process.cwd(),
  cwdEntries: fs.readdirSync(process.cwd()),
  imported: fs.existsSync(process.env.XDG_DATA_HOME + '/opencode/imported.json') ? fs.readFileSync(process.env.XDG_DATA_HOME + '/opencode/imported.json', 'utf8') : null,
  dirEntries: dirIdx >= 0 ? fs.readdirSync(a[dirIdx + 1]) : null,
  configDirEntries: fs.existsSync(process.env.XDG_CONFIG_HOME) ? fs.readdirSync(process.env.XDG_CONFIG_HOME) : null,
  auth: fs.existsSync(process.env.XDG_DATA_HOME + '/opencode/auth.json') ? fs.readFileSync(process.env.XDG_DATA_HOME + '/opencode/auth.json', 'utf8') : null,
}));
if (process.env.STUB_TOOL) process.stdout.write(JSON.stringify({ type: 'tool_use', part: { tool: 'bash', state: { status: 'completed' } } }) + '\\n');
if (process.env.STUB_FIXTURE) process.stdout.write(fs.readFileSync(process.env.STUB_FIXTURE, 'utf8'));
const out = JSON.stringify({ verdict: 'pass', findings: [] });
process.stdout.write(JSON.stringify({ type: 'step_start' }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'text', part: { text: out } }) + '\\n');
`, { mode: 0o755 });

fs.mkdirSync(path.join(tmp, '.local', 'share', 'opencode'), { recursive: true });
// Fake api-key-only login (the host's real auth.json is also api-only). A copy
// must carry it verbatim modulo the JSON re-serialisation below.
const FAKE_AUTH_API = JSON.stringify({ 'opencode-go': { type: 'api', key: 'FAKE-API-KEY-NOT-REAL' } });
fs.writeFileSync(path.join(tmp, '.local', 'share', 'opencode', 'auth.json'), FAKE_AUTH_API);
fs.mkdirSync(path.join(tmp, '.config', 'opencode', 'agent'), { recursive: true });
fs.writeFileSync(path.join(tmp, '.config', 'opencode', 'agent', 'locked.md'), '---\npermission: allow\n---\n');

// ── implement profile: external_directory denied without loosening anything else ──
{
  const baseEnv = (extra) => ({ PATH: process.env.PATH, HOME: tmp, ...extra });
  const implRoots = path.join(tmp, 'impl-cfg-roots');
  const plan = (profile, versionString, base, root) => oc.buildPlan({
    bin: stub, model: 'p/m', profile, cwd: '/wt', root: root || path.join(implRoots, profile), versionString, baseEnv: base,
  });
  const cfg = (p) => JSON.parse(p.env.set.OPENCODE_CONFIG_CONTENT);
  const v1Rule = { permission: { external_directory: 'deny' } };
  const v2Rule = { permissions: [{ action: 'external_directory', resource: '*', effect: 'deny' }] };

  eq(cfg(plan('implement', '1.19.6', baseEnv(), path.join(implRoots, 'i1'))), v1Rule, 'implement v1 default config carries only external_directory deny');
  eq(cfg(plan('implement', 'v2.0.32', baseEnv(), path.join(implRoots, 'i2'))), v2Rule, 'implement v2 default config carries only external_directory deny');

  const existing = { model: 'keep', permission: { read: 'allow', external_directory: 'allow' }, theme: 'dark' };
  eq(cfg(plan('implement', '1.19.6', baseEnv({ OPENCODE_CONFIG_CONTENT: JSON.stringify(existing) }), path.join(implRoots, 'i3'))),
    { model: 'keep', permission: { read: 'allow', external_directory: 'deny' }, theme: 'dark' },
    'implement v1 preserves existing config, only external_directory becomes deny');

  eq(cfg(plan('implement', '1.19.6', baseEnv({ OPENCODE_CONFIG_CONTENT: JSON.stringify({ permission: 'deny', model: 'keep' }) }), path.join(implRoots, 'i4'))),
    { permission: { '*': 'deny', external_directory: 'deny' }, model: 'keep' },
    'implement v1 converts a string permission to wildcard plus external_directory deny');

  for (const raw of ['not json', '[]', 'null']) {
    eq(cfg(plan('implement', '1.19.6', baseEnv({ OPENCODE_CONFIG_CONTENT: raw }), path.join(implRoots, 'i5'))), v1Rule,
      `implement v1 falls back to the minimal rule on unparseable config ${JSON.stringify(raw)}`);
    eq(cfg(plan('implement', 'v2.0.32', baseEnv({ OPENCODE_CONFIG_CONTENT: raw }), path.join(implRoots, 'i6'))), v2Rule,
      `implement v2 falls back to the minimal rule on unparseable config ${JSON.stringify(raw)}`);
  }

  eq(cfg(plan('implement', 'v2.0.32', baseEnv({ OPENCODE_CONFIG_CONTENT: JSON.stringify({ model: 'keep', permissions: [{ action: 'read', resource: '*', effect: 'allow' }] }) }), path.join(implRoots, 'i7'))),
    { model: 'keep', permissions: [{ action: 'read', resource: '*', effect: 'allow' }, v2Rule.permissions[0]] },
    'implement v2 preserves existing config and appends external_directory deny');

  const roots = path.join(tmp, 'unchanged-roots');
  const pv1 = plan('probe', '1.19.2', baseEnv(), path.join(roots, 'pv1'));
  eq(pv1.args, ['run', '--dir', '/wt', '--pure', '-m', 'p/m', '--agent', 'plan'], 'probe v1 argv unchanged');
  eq(pv1.env.unset, [], 'probe v1 unset env unchanged');
  eq(pv1.env.set.XDG_DATA_HOME, path.join(roots, 'pv1', 'data'), 'probe v1: XDG_DATA_HOME is the per-run data home under the root');
  eq(Object.keys(pv1.env.set), ['XDG_DATA_HOME'], 'probe v1 overrides XDG_DATA_HOME only (no external_directory rule, no home swap)');
  const rv1 = plan('review', '1.19.2', baseEnv(), path.join(roots, 'rv1'));
  eq(JSON.parse(rv1.env.set.OPENCODE_CONFIG_CONTENT), oc.CONFIG, 'review v1 config unchanged (no external_directory rule)');
  eq(rv1.env.unset, [...oc.CLEARED_ENV], 'review v1 unset env unchanged');
  const rv2 = plan('review', 'v2.0.32', baseEnv(), path.join(roots, 'rv2'));
  eq(JSON.parse(rv2.env.set.OPENCODE_CONFIG_CONTENT), oc.CONFIG_V2, 'review v2 config unchanged (no external_directory rule)');
  const pv2 = plan('probe', 'v2.0.32', baseEnv(), path.join(roots, 'pv2'));
  eq(JSON.parse(pv2.env.set.OPENCODE_CONFIG_CONTENT), oc.CONFIG_V2, 'probe v2 config unchanged (no external_directory rule)');
}

// ── per-run data home (Fleet-Task 01MABH0WT8971NYHZPV4TY36HK) ─────────────────
// The write-capable profiles stage their own XDG_DATA_HOME under the plan root: opencode.db
// + snapshot/ land in the per-run dir (the caller reaps it with the run), never in the
// operator's data dir. Only XDG_DATA_HOME is overridden — HOME / XDG_CONFIG_HOME stay.
// The login travels in through the same gates as the contained seat; a refusal fails closed
// (no copy, no fallback) with path + cause only. A fake engine writes its db exactly where
// $XDG_DATA_HOME points; the fake login is created at run time (FAKE-*-NOT-REAL values).
{
  const dbStub = path.join(tmp, 'db-opencode');
  fs.writeFileSync(dbStub, `#!/usr/bin/env node
const fs = require('fs');
const a = process.argv.slice(2);
if (a[0] === '--version') { process.stdout.write(process.env.DB_STUB_VERSION + '\\n'); process.exit(0); }
if (a[0] === 'auth' && a[1] === 'export') { process.stdout.write(process.env.DB_STUB_EXPORT || '{"credential":"FAKE-V2-DB-CRED-NOT-REAL"}'); process.exit(0); }
if (a[0] === 'auth' && a[1] === 'import') {
  const dh = process.env.XDG_DATA_HOME; if (!dh) process.exit(3);
  fs.mkdirSync(dh + '/opencode', { recursive: true });
  fs.writeFileSync(dh + '/opencode/imported.json', fs.readFileSync(a[a.length - 1], 'utf8'));
  process.exit(0);
}
const dh = process.env.XDG_DATA_HOME;
if (!dh) { process.stderr.write('db-stub: XDG_DATA_HOME unset (the plan staged no data home)\\n'); process.exit(3); }
fs.mkdirSync(dh + '/opencode/snapshot', { recursive: true });
fs.writeFileSync(dh + '/opencode/opencode.db', 'FAKE-DB-BYTES-NOT-REAL');
fs.writeFileSync(dh + '/opencode/snapshot/s1', 'x');
fs.writeFileSync(process.env.DB_STUB_CAPTURE, JSON.stringify({ argv: a, HOME: process.env.HOME, XDG_DATA_HOME: dh, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME }));
process.stdout.write(JSON.stringify({ type: 'text', part: { text: 'done' } }) + '\\n');
`, { mode: 0o755 });
  const dbHome = path.join(tmp, 'db-home');
  fs.mkdirSync(path.join(dbHome, '.local', 'share', 'opencode'), { recursive: true });
  const DB_AUTH = JSON.stringify({ 'opencode-go': { type: 'api', key: 'FAKE-DB-API-KEY-NOT-REAL' } });
  fs.writeFileSync(path.join(dbHome, '.local', 'share', 'opencode', 'auth.json'), DB_AUTH);
  const dbBase = (extra) => ({ PATH: process.env.PATH, HOME: dbHome, ...extra });
  const dbPlan = (profile, versionString, root, extra) => oc.buildPlan({
    bin: dbStub, model: 'opencode-go/muse', profile, cwd: '/wt', root, versionString, baseEnv: dbBase(extra),
  });
  const runDb = (p, cap, extra) => {
    const r = spawnSync(dbStub, p.args, {
      input: 'x', cwd: dbHome, encoding: 'utf8', timeout: 30000,
      env: oc.applyEnv(dbBase({ DB_STUB_CAPTURE: cap, ...extra }), p.env),
    });
    let info = null; try { info = JSON.parse(fs.readFileSync(cap, 'utf8')); } catch { /* not spawned */ }
    return { r, info };
  };
  const realDataDir = path.join(dbHome, '.local', 'share', 'opencode');

  // v1 implement: XDG_DATA_HOME under the root, HOME untouched, db + snapshot in the
  // per-run dir, the api login carried in, the operator data dir byte-untouched.
  {
    const root = path.join(tmp, 'db-v1-impl-root');
    const p = dbPlan('implement', '1.19.2', root);
    eq(p.env.set.XDG_DATA_HOME, path.join(root, 'data'), 'v1 implement: XDG_DATA_HOME is the per-run data home under the root');
    ok(!('HOME' in p.env.set) && !('XDG_CONFIG_HOME' in p.env.set), 'v1 implement: HOME / XDG_CONFIG_HOME are not overridden');
    const cap = path.join(tmp, 'db-v1-impl.cap');
    const { r, info } = runDb(p, cap);
    eq(r.status, 0, `v1 implement: fake engine ran (stderr: ${r.stderr})`);
    ok(fs.existsSync(path.join(root, 'data', 'opencode', 'opencode.db')), 'v1 implement: opencode.db landed in the per-run data home');
    ok(fs.existsSync(path.join(root, 'data', 'opencode', 'snapshot', 's1')), 'v1 implement: snapshot/ landed in the per-run data home');
    ok(!fs.existsSync(path.join(realDataDir, 'opencode.db')), 'v1 implement: opencode.db NOT in the operator data dir');
    ok(!fs.existsSync(path.join(realDataDir, 'snapshot')), 'v1 implement: snapshot/ NOT in the operator data dir');
    eq(info && info.HOME, dbHome, 'v1 implement: the engine ran with the operator HOME unchanged');
    eq(info && info.XDG_DATA_HOME, path.join(root, 'data'), 'v1 implement: the engine wrote under the staged XDG_DATA_HOME');
    eq(fs.readFileSync(path.join(root, 'data', 'opencode', 'auth.json'), 'utf8'), DB_AUTH + '\n', 'v1 implement: the api login was carried into the data home');
    eq(fs.readFileSync(path.join(realDataDir, 'auth.json'), 'utf8'), DB_AUTH, 'v1 implement: the original login is byte-identical');
  }
  // v1 probe: same isolation; the plan env overrides XDG_DATA_HOME only.
  {
    const root = path.join(tmp, 'db-v1-probe-root');
    const p = dbPlan('probe', '1.19.2', root);
    eq(p.env.set, { XDG_DATA_HOME: path.join(root, 'data') }, 'v1 probe: the plan env overrides XDG_DATA_HOME only');
    const { r } = runDb(p, path.join(tmp, 'db-v1-probe.cap'));
    eq(r.status, 0, `v1 probe: fake engine ran (stderr: ${r.stderr})`);
    ok(fs.existsSync(path.join(root, 'data', 'opencode', 'opencode.db')), 'v1 probe: opencode.db in the per-run data home');
    ok(!fs.existsSync(path.join(realDataDir, 'opencode.db')), 'v1 probe: operator data dir untouched');
  }
  // v2 implement: the prepareHomeV2 export/import dance stages into the data home; the
  // export file is gone afterwards; the db lands in the per-run dir, never the home.
  {
    const root = path.join(tmp, 'db-v2-impl-root');
    const p = dbPlan('implement', 'v2.0.32', root);
    eq(p.env.set.XDG_DATA_HOME, path.join(root, 'data'), 'v2 implement: XDG_DATA_HOME is the per-run data home under the root');
    ok(!('HOME' in p.env.set) && !('XDG_CONFIG_HOME' in p.env.set), 'v2 implement: HOME / XDG_CONFIG_HOME are not overridden');
    ok(!fs.existsSync(path.join(root, 'auth-export.json')), 'v2 implement: the export file is deleted at staging');
    eq(fs.readFileSync(path.join(root, 'data', 'opencode', 'imported.json'), 'utf8'), '{"credential":"FAKE-V2-DB-CRED-NOT-REAL"}', 'v2 implement: the credential import landed in the data home');
    const { r } = runDb(p, path.join(tmp, 'db-v2-impl.cap'));
    eq(r.status, 0, `v2 implement: fake engine ran (stderr: ${r.stderr})`);
    ok(fs.existsSync(path.join(root, 'data', 'opencode', 'opencode.db')), 'v2 implement: opencode.db in the per-run data home');
    ok(!fs.existsSync(path.join(realDataDir, 'opencode.db')), 'v2 implement: operator data dir untouched');
  }
  // refusals fail closed: the needed oauth login (v1 copy) and any account login in the
  // export (v2 import) refuse; the message carries path + cause only, no credential
  // content; nothing is written and there is no fallback to the real data dir.
  {
    const oauthHome = path.join(tmp, 'db-oauth-home');
    fs.mkdirSync(path.join(oauthHome, '.local', 'share', 'opencode'), { recursive: true });
    const oauthSecret = 'FAKE-DB-OAUTH-SECRET-NOT-REAL';
    fs.writeFileSync(path.join(oauthHome, '.local', 'share', 'opencode', 'auth.json'),
      JSON.stringify({ 'opencode-go': { type: 'oauth', access: oauthSecret } }));
    let msg = null;
    try {
      oc.buildPlan({ bin: dbStub, model: 'opencode-go/muse', profile: 'implement', cwd: '/wt', root: path.join(tmp, 'db-refuse-v1'), versionString: '1.19.2', baseEnv: dbBase({ HOME: oauthHome }) });
    } catch (e) { msg = e.message; }
    ok(msg && /oauth login and is the model provider/.test(msg), `v1 refusal: the needed oauth login refuses (${msg})`);
    ok(!msg.includes(oauthSecret), 'v1 refusal: the message carries no credential content');
    ok(!fs.existsSync(path.join(tmp, 'db-refuse-v1', 'data')), 'v1 refusal: no data home written');
    let v2msg = null;
    try {
      oc.buildPlan({ bin: dbStub, model: 'opencode-go/muse', profile: 'implement', cwd: '/wt', root: path.join(tmp, 'db-refuse-v2'), versionString: 'v2.0.32', baseEnv: dbBase({ DB_STUB_EXPORT: JSON.stringify({ outer: { accounts: [{ type: 'oauth', access: oauthSecret }] } }) }) });
    } catch (e) { v2msg = e.message; }
    ok(v2msg && /account login item/.test(v2msg), `v2 refusal: an account login in the export refuses (${v2msg})`);
    ok(!v2msg.includes(oauthSecret), 'v2 refusal: the message carries no credential content');
    ok(!fs.existsSync(path.join(tmp, 'db-refuse-v2', 'auth-export.json')), 'v2 refusal: the export file is deleted');
  }
  // the review plan is byte-for-byte the old shape: data-home staging never touches it.
  {
    const r1 = oc.buildPlan({ bin: dbStub, model: 'opencode-go/muse', profile: 'review', root: path.join(tmp, 'db-review-pin1'), versionString: '1.19.2', baseEnv: dbBase() });
    eq(Object.keys(r1.env.set), ['HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME', 'OPENCODE_CONFIG_CONTENT'], 'review v1: env.set keys and order unchanged');
    const r2 = oc.buildPlan({ bin: dbStub, model: 'opencode-go/muse', profile: 'review', root: path.join(tmp, 'db-review-pin2'), versionString: 'v2.0.32', baseEnv: dbBase() });
    eq(Object.keys(r2.env.set), ['HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME', 'PWD', 'OPENCODE_DISABLE_PROJECT_CONFIG', 'OPENCODE_CONFIG_CONTENT'], 'review v2: env.set keys and order unchanged');
    // sealed (OPENCODE_SEAL=1): the sandbox supplies the worker env — the host plan stages
    // nothing, so the sealed plan/behaviour is exactly the pre-change one.
    const s1 = oc.buildPlan({ bin: dbStub, model: 'opencode-go/muse', profile: 'implement', cwd: '/wt', root: path.join(tmp, 'db-sealed1'), versionString: '1.19.2', baseEnv: dbBase(), sealed: true });
    ok(!('XDG_DATA_HOME' in s1.env.set), 'sealed v1 implement: no data home staged');
    ok(!fs.existsSync(path.join(tmp, 'db-sealed1', 'data')), 'sealed v1 implement: nothing written under the root');
    const s2 = oc.buildPlan({ bin: dbStub, model: 'opencode-go/muse', profile: 'implement', cwd: '/wt', root: path.join(tmp, 'db-sealed2'), versionString: 'v2.0.32', baseEnv: dbBase(), sealed: true });
    ok(!('XDG_DATA_HOME' in s2.env.set), 'sealed v2 implement: no data home staged (no export/import on the host)');
  }
}
const PROVIDER = path.join(__dirname, '..', 'qualification-review-provider.js');
let lastCapture = null;
function runProvider(extraEnv) {
  const capture = path.join(tmp, `cap-${Math.random().toString(36).slice(2)}.json`);
  const child = spawnSync(process.execPath, [PROVIDER], {
    input: `${JSON.stringify({ schema_version: 1, request_id: 'r', role: 'reviewer', payload: { format: 'case_content', content: 'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n' } })}\n`,
    encoding: 'utf8', timeout: 30000,
    env: {
      PATH: process.env.PATH, HOME: tmp, TMPDIR: tmp, PWD: process.cwd(), AUTOPILOT_LIVE_DIR: LIVE, QRP_PROVIDER: 'oc', QRP_MODEL: 'opencode-go/muse-spark-1.3-contributor',
      QRP_TRANSPORT: 'cli', QRP_CLI_KIND: 'opencode', QRP_CLI_BIN: stub, STUB_CAPTURE: capture,
      // hostile ambient values must be overridden, not inherited
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ permission: 'allow' }),
      OPENCODE_CONFIG: '/ambient/opencode.json', OPENCODE_CONFIG_DIR: '/ambient/dir',
      OPENCODE_PERMISSION: '{"*":"allow"}', OPENCODE_CLI_CONFIG_CONTENT: '{"permission":"allow"}',
      ...extraEnv,
    },
  });
  let captured = null;
  lastCapture = capture;
  try { captured = JSON.parse(fs.readFileSync(capture, 'utf8')); } catch { /* not spawned */ }
  return { child, captured };
}
{
  const { child, captured } = runProvider({ QRP_CLI_EFFORT: 'max' });
  eq(child.status, 0, `provider run with stub opencode succeeds (stderr: ${child.stderr})`);
  ok(captured, 'stub opencode was spawned');
  eq(JSON.parse(captured.env.OPENCODE_CONFIG_CONTENT), oc.CONFIG, 'stub received the canonical deny-all env (ambient allow overridden)');
  const a = captured.argv;
  eq(a[0], 'run', 'opencode run');
  eq(a[a.indexOf('--agent') + 1], 'locked', '--agent locked');
  ok(a.includes('--pure'), '--pure present');
  eq(a[a.indexOf('--variant') + 1], 'xhigh', 'max clamps to xhigh');
  eq(a[a.indexOf('-m') + 1], 'opencode-go/muse-spark-1.3-contributor', 'model verbatim');
  const dir = a[a.indexOf('--dir') + 1];
  eq(captured.dirEntries, [], '--dir was an EMPTY directory when opencode started');
  eq(path.basename(captured.cwd), path.basename(dir), 'cwd is the same empty scratch dir');
  ok(!fs.existsSync(dir), 'scratch dir removed after the run');
  ok(captured.stdin.includes('precision code reviewer'), 'prompt travels on stdin');
  eq(captured.env.OPENCODE_CONFIG, undefined, 'ambient OPENCODE_CONFIG removed');
  eq(captured.env.OPENCODE_CONFIG_DIR, undefined, 'ambient OPENCODE_CONFIG_DIR removed');
  eq(captured.env.OPENCODE_PERMISSION, undefined, 'provider v1: ambient OPENCODE_PERMISSION removed');
  eq(captured.env.OPENCODE_CLI_CONFIG_CONTENT, undefined, 'provider v1: ambient OPENCODE_CLI_CONFIG_CONTENT removed');
  ok(captured.env.HOME !== tmp && captured.env.HOME.startsWith(os.tmpdir()), 'seat runs under a temp HOME, not the ambient one');
  eq(captured.configDirEntries, [], 'XDG_CONFIG_HOME is empty (no ~/.config/opencode agents/MCP/plugins)');
  eq(captured.auth, FAKE_AUTH_API + '\n', 'only auth.json was carried over (api-only login, re-serialised)');
  ok(!a.some((x) => String(x).includes('precision code reviewer')), 'prompt not on argv');
}

// provider: a tool_use event voids the case even though the stub exits 0 with a text answer
{
  const { child } = runProvider({ STUB_TOOL: '1' });
  ok(child.status !== 0, 'tool_use in the NDJSON: provider case fails (not a clean answer)');
  ok(/containment breach/.test(child.stderr + child.stdout), 'provider names the containment breach');
}

// ── dispatch-review.sh opencode branch passes the same env + argv ──
const SCRIPTS = path.join(__dirname, '..');
const REVIEW = path.join(SCRIPTS, 'dispatch-review.sh');
const diff = path.join(tmp, 'd.diff');
fs.writeFileSync(diff, 'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n');
// A bash stub opencode: answers --version / auth export|import like the real CLI, records what a
// `run` receives, then runs `body` (stdin is consumed by `cat`). VER picks the adaptor.
function bashStub(name, ver, body) {
  const f = path.join(tmp, name);
  fs.writeFileSync(f, `#!/usr/bin/env bash
if [ "$1" = "--version" ]; then echo "${ver}"; exit 0; fi
if [ "$1" = "auth" ] && [ "$2" = "export" ]; then printf '{"credential":"SECRET-V2-CRED"}'; exit 0; fi
if [ "$1" = "auth" ] && [ "$2" = "import" ]; then
  mkdir -p "$XDG_DATA_HOME/opencode"; cp "$4" "$XDG_DATA_HOME/opencode/imported.json"; cp "$4" "${f}.imported"
  printf '%s|%s|%s' "$4" "$(stat -c %a "$4")" "$HOME" > "${f}.import-file"; exit 0; fi
if [ "$1" = "run" ] && [ -f "$XDG_DATA_HOME/opencode/imported.json" ]; then cp "$XDG_DATA_HOME/opencode/imported.json" "${f}.run-saw-cred"; fi
printf '%s\\n' "$@" > "${f}.argv"
printf '%s' "\${OPENCODE_CONFIG_CONTENT:-UNSET}" > "${f}.env"
printf 'C=%s|D=%s|P=%s|H=%s\\n' "\${OPENCODE_CONFIG-UNSET}" "\${OPENCODE_CONFIG_DIR-UNSET}" "\${OPENCODE_DISABLE_PROJECT_CONFIG-UNSET}" "$HOME" > "${f}.envx"
pwd > "${f}.cwd"
ls -A "$(pwd)" > "${f}.ls"
${body}
`, { mode: 0o755 });
  return f;
}
const SHIP = `cat >/dev/null\nprintf '%s\\n' '{"type":"text","part":{"text":"VERDICT: SHIP-AS-IS\\n"}}'`;
// a stub's bare VERDICT line has no BEGIN frame, so the status is no_verdict either way; what these tests
// pin is that the seat RAN (reached the binary) and was not refused or voided by containment
const ranClean = (r, st) => !/precondition_failed|containment breach/.test(r.stdout) && fs.existsSync(`${st}.argv`);
function review(bin, extraEnv, script = REVIEW) {
  const runs = path.join(tmp, 'runs');
  fs.mkdirSync(runs, { recursive: true });
  // Hermetic base env: the test runner may itself be opencode and export OPENCODE_* flags.
  // The bwrap Claude-home deny is out of scope here and the sandbox may lack user namespaces.
  const baseEnv = { ...process.env, TMPDIR: tmp, AUTOPILOT_DISPATCH_RUNS_DIR: runs, AUTOPILOT_NONCLAUDE_HOME_DENY: '0' };
  for (const k of Object.keys(baseEnv)) if (k === 'OPENCODE' || k === 'OPENCODE_PID' || k.startsWith('OPENCODE_')) delete baseEnv[k];
  return spawnSync('bash', [script, '--runner', 'opencode', '--model', 'opencode-go/muse-spark-1.3-contributor', '--diff-file', diff, '--bin', bin],
    { encoding: 'utf8', timeout: 90000, env: { ...baseEnv, ...extraEnv } });
}
// ── v2 auth export gate + v1 oauth/type edge cases (placed before the dispatch-review cases) ──
{
  const v2stub = path.join(tmp, 'v2-auth-gate-stub.js');
  fs.writeFileSync(v2stub, `#!/usr/bin/env node
const fs = require('fs');
const a = process.argv.slice(2);
if (a[0] === 'auth' && a[1] === 'export') { process.stdout.write(process.env.STUB_EXPORT || ''); process.exit(0); }
if (a[0] === 'auth' && a[1] === 'import') {
  fs.appendFileSync(process.env.STUB_MARKER, JSON.stringify({ file: a[a.length - 1], exists: fs.existsSync(a[a.length - 1]) }) + '\\n');
  process.exit(0);
}
process.exit(2);
`, { mode: 0o755 });
  const runV2 = (name, exportContent) => {
    const root = path.join(tmp, name);
    fs.mkdirSync(path.join(root, 'work'), { recursive: true });
    const marker = path.join(tmp, `${name}.imported`);
    let err = null;
    try {
      oc.prepareHomeV2(root, {
        bin: v2stub,
        realEnv: { PATH: process.env.PATH, HOME: tmp, STUB_EXPORT: exportContent, STUB_MARKER: marker },
      });
    } catch (e) { err = e; }
    return { err, imported: fs.existsSync(marker), exportGone: !fs.existsSync(path.join(root, 'auth-export.json')) };
  };
  const noOauth = runV2('v2-no-oauth', '{"credential":"FAKE-V2-CRED-NOT-REAL"}');
  ok(!noOauth.err && noOauth.imported && noOauth.exportGone,
    `v2 export without an account login imports normally (${noOauth.err && noOauth.err.message})`);
  const deepSecret = 'FAKE-V2-OAUTH-ACCESS-NOT-REAL';
  const deep = runV2('v2-deep-oauth', JSON.stringify({ outer: { accounts: [{ provider: 'p', credentials: { type: 'oauth', access: deepSecret } }] } }));
  ok(deep.err && /account login item/.test(deep.err.message) && /login-copies\.md/.test(deep.err.message),
    `v2 deep nested type oauth stops (${deep.err && deep.err.message})`);
  ok(!deep.imported, 'v2 deep nested type oauth: no auth import executed');
  ok(deep.exportGone, 'v2 deep nested type oauth: export file deleted');
  ok(!deep.err.message.includes(deepSecret), 'v2 deep nested type oauth: message contains no credential content');
  const notJson = runV2('v2-not-json', '{not json FAKE-V2-NOT-JSON-NOT-REAL');
  ok(notJson.err && /not valid JSON/.test(notJson.err.message) && /login-copies\.md/.test(notJson.err.message),
    `v2 non-JSON export stops (${notJson.err && notJson.err.message})`);
  ok(!notJson.imported && notJson.exportGone, 'v2 non-JSON export: no import, export file deleted');

  const mkData = (name, content) => {
    const d = path.join(tmp, name, 'opencode');
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'auth.json'), content);
    return path.join(tmp, name);
  };
  const readCopy = (root) => fs.readFileSync(path.join(root, 'home', '.local', 'share', 'opencode', 'auth.json'), 'utf8');
  // v1: github-copilot is an exception and must not set sawOauth for another model provider.
  {
    const d = mkData('oc-copilot-other-provider', JSON.stringify({ 'github-copilot': { type: 'oauth', token: 'FAKE-COPILOT-TOKEN-NOT-REAL' } }));
    let err = null;
    try { oc.prepareHome(path.join(tmp, 'oc-copilot-other-root'), d, 'anthropic/claude'); } catch (e) { err = e; }
    ok(!err, `v1 github-copilot with another provider model is not refused (${err && err.message})`);
    eq(JSON.parse(readCopy(path.join(tmp, 'oc-copilot-other-root'))),
      { 'github-copilot': { type: 'oauth', token: 'FAKE-COPILOT-TOKEN-NOT-REAL' } },
      'v1 github-copilot copy still carries the entry');
  }
  // v1: non-string type prints only typeof, never nested content.
  {
    const nested = 'FAKE-NESTED-TYPE-SECRET-NOT-REAL';
    const d = mkData('oc-type-object', JSON.stringify({ p: { type: { token: nested } } }));
    let msg = null;
    try { oc.prepareHome(path.join(tmp, 'oc-type-object-root'), d, 'p/m'); } catch (e) { msg = e.message; }
    ok(msg && /unrecognised type object/.test(msg), `v1 object type refused with typeof only (${msg})`);
    ok(!msg || !msg.includes(nested), 'v1 object type message contains no nested content');
  }
}

// ── auth.json copy gate: api only; oauth refuses, unused oauth is dropped ──
// Fake login values only (FAKE-*-NOT-REAL). No credential byte may appear in
// any error message. The original's sha256 must be identical after every case.
{
  const mkData = (name, content) => {
    const d = path.join(tmp, name, 'opencode');
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'auth.json'), content);
    return path.join(tmp, name);
  };
  const sha = (f) => require('crypto').createHash('sha256').update(fs.readFileSync(f)).digest('hex');
  const throws = (fn, re) => { let msg = null; try { fn(); } catch (e) { msg = e.message; } ok(msg && re.test(msg), `refused: ${msg}`); return msg; };
  const readCopy = (root) => fs.readFileSync(path.join(root, 'home', '.local', 'share', 'opencode', 'auth.json'), 'utf8');

  // api-only: the copy carries exactly the api entries.
  {
    const d = mkData('oc-api', JSON.stringify({ 'opencode-go': { type: 'api', key: 'FAKE-API-KEY-NOT-REAL' } }));
    const before = sha(path.join(d, 'opencode', 'auth.json'));
    oc.prepareHome(path.join(tmp, 'oc-api-root'), d, 'opencode-go/muse');
    eq(JSON.parse(readCopy(path.join(tmp, 'oc-api-root'))), { 'opencode-go': { type: 'api', key: 'FAKE-API-KEY-NOT-REAL' } }, 'api-only login copies correctly');
    eq(sha(path.join(d, 'opencode', 'auth.json')), before, 'api-only: original unchanged');
  }
  // needed provider is oauth: refuse before writing any copy.
  {
    const d = mkData('oc-need-oauth', JSON.stringify({ 'opencode-go': { type: 'oauth', access: 'FAKE-OAUTH-ACCESS-NOT-REAL' }, 'anthropic': { type: 'api', key: 'FAKE-API-KEY-NOT-REAL' } }));
    const before = sha(path.join(d, 'opencode', 'auth.json'));
    throws(() => oc.prepareHome(path.join(tmp, 'oc-need-oauth-root'), d, 'opencode-go/muse'), /oauth login and is the model provider/);
    ok(!fs.existsSync(path.join(tmp, 'oc-need-oauth-root', 'home', '.local', 'share', 'opencode', 'auth.json')), 'needed oauth: no copy written');
    eq(sha(path.join(d, 'opencode', 'auth.json')), before, 'needed oauth: original unchanged');
  }
  // both kinds, needed one is api: runs; the oauth entry is dropped from the copy.
  {
    const d = mkData('oc-mixed', JSON.stringify({ 'opencode-go': { type: 'api', key: 'FAKE-API-KEY-NOT-REAL' }, 'anthropic': { type: 'oauth', access: 'FAKE-OAUTH-ACCESS-NOT-REAL' } }));
    const before = sha(path.join(d, 'opencode', 'auth.json'));
    oc.prepareHome(path.join(tmp, 'oc-mixed-root'), d, 'opencode-go/muse');
    eq(JSON.parse(readCopy(path.join(tmp, 'oc-mixed-root'))), { 'opencode-go': { type: 'api', key: 'FAKE-API-KEY-NOT-REAL' } }, 'mixed: copy keeps only the api entry');
    eq(sha(path.join(d, 'opencode', 'auth.json')), before, 'mixed: original unchanged');
  }
  // no model to tell the provider apart, and oauth is present: refuse.
  {
    const d = mkData('oc-nomodel', JSON.stringify({ 'anthropic': { type: 'oauth', access: 'FAKE-OAUTH-ACCESS-NOT-REAL' } }));
    throws(() => oc.prepareHome(path.join(tmp, 'oc-nomodel-root'), d), /no provider can be determined/);
  }
  // no model, api only: still copies.
  {
    const d = mkData('oc-nomodel-api', JSON.stringify({ 'opencode-go': { type: 'api', key: 'FAKE-API-KEY-NOT-REAL' } }));
    oc.prepareHome(path.join(tmp, 'oc-nomodel-api-root'), d);
    ok(fs.existsSync(path.join(tmp, 'oc-nomodel-api-root', 'home', '.local', 'share', 'opencode', 'auth.json')), 'api-only copies without a model');
  }
  // broken JSON, unknown type, missing type: refuse, no credential bytes in the message.
  {
    const d = mkData('oc-broken', '{not json FAKE-OAUTH-ACCESS-NOT-REAL');
    const msg = throws(() => oc.prepareHome(path.join(tmp, 'oc-broken-root'), d, 'p/m'), /not valid JSON/);
    ok(!/FAKE-/.test(msg || ''), 'broken JSON refusal prints no credential bytes');
  }
  {
    const d = mkData('oc-unknown', JSON.stringify({ p: { type: 'weird', key: 'FAKE-API-KEY-NOT-REAL' } }));
    const msg = throws(() => oc.prepareHome(path.join(tmp, 'oc-unknown-root'), d, 'p/m'), /unrecognised type/);
    ok(!/FAKE-/.test(msg || ''), 'unknown-type refusal prints no credential bytes');
  }
  {
    const d = mkData('oc-missing-type', JSON.stringify({ p: { key: 'FAKE-API-KEY-NOT-REAL' } }));
    throws(() => oc.prepareHome(path.join(tmp, 'oc-missing-type-root'), d, 'p/m'), /unrecognised type/);
  }
  // github-copilot oauth: no refresh path in its public source, copies as before.
  {
    const d = mkData('oc-copilot', JSON.stringify({ 'github-copilot': { type: 'oauth', token: 'FAKE-COPILOT-TOKEN-NOT-REAL' } }));
    oc.prepareHome(path.join(tmp, 'oc-copilot-root'), d, 'github-copilot/gpt');
    eq(JSON.parse(readCopy(path.join(tmp, 'oc-copilot-root'))), { 'github-copilot': { type: 'oauth', token: 'FAKE-COPILOT-TOKEN-NOT-REAL' } }, 'github-copilot oauth copies as before');
  }
  // missing source: no copy, no throw (opencode reports the missing login).
  {
    const d = path.join(tmp, 'oc-missing'); fs.mkdirSync(path.join(d, 'opencode'), { recursive: true });
    oc.prepareHome(path.join(tmp, 'oc-missing-root'), d, 'p/m');
    ok(!fs.existsSync(path.join(tmp, 'oc-missing-root', 'home', '.local', 'share', 'opencode', 'auth.json')), 'missing source: no copy, no throw');
  }
  // buildPlan review (v1) refuses before writing the plan: the needed oauth gate
  // fires inside prepareHome, so no argv/env is ever produced.
  {
    const d = mkData('oc-plan-oauth', JSON.stringify({ 'opencode-go': { type: 'oauth', access: 'FAKE-OAUTH-ACCESS-NOT-REAL' } }));
    let msg = null;
    try { oc.buildPlan({ bin: stub, model: 'opencode-go/muse-spark-1.3-contributor', profile: 'review', root: path.join(tmp, 'oc-plan-root'), versionString: '1.19.2', baseEnv: { PATH: process.env.PATH, HOME: tmp }, dataRoot: d }); } catch (e) { msg = e.message; }
    ok(msg && /oauth login and is the model provider/.test(msg), `buildPlan review refuses a needed oauth login (${msg})`);
    ok(!fs.existsSync(path.join(tmp, 'oc-plan-root', 'home', '.local', 'share', 'opencode', 'auth.json')), 'buildPlan refusal wrote no copy');
  }
}
{
  // v1: unchanged shape (--dir / --pure / --variant), same canonical env, scratch cwd empty
  const st = bashStub('sh-stub-v1', '1.19.2', SHIP);
  const r = review(st);
  ok(ranClean(r, st), `dispatch-review v1 ran clean (${r.stdout.slice(0, 200)})`);
  const argv = fs.readFileSync(`${st}.argv`, 'utf8').split('\n');
  eq(argv[argv.indexOf('--agent') + 1], 'locked', 'dispatch-review v1: --agent locked');
  ok(argv.includes('--pure'), 'dispatch-review v1: --pure');
  ok(!argv.includes('--standalone'), 'dispatch-review v1: no --standalone');
  eq(argv[argv.indexOf('--variant') + 1], 'xhigh', 'dispatch-review v1: default effort xhigh');
  eq(JSON.parse(fs.readFileSync(`${st}.env`, 'utf8')), oc.CONFIG, 'dispatch-review v1: canonical env');
  eq(fs.readFileSync(`${st}.ls`, 'utf8'), '', 'dispatch-review v1: scratch cwd empty');
  eq(argv[argv.indexOf('--dir') + 1], fs.readFileSync(`${st}.cwd`, 'utf8').trim(), 'dispatch-review v1: --dir is the cwd');
  ok(/P=UNSET/.test(fs.readFileSync(`${st}.envx`, 'utf8')), 'dispatch-review v1: no OPENCODE_DISABLE_PROJECT_CONFIG (v1 does not need it)');
}
{
  // v2: --standalone, model#variant, no --dir/--pure/--variant, v2-native config, project config off,
  // clean home with imported credentials, the export file gone afterwards
  const st = bashStub('sh-stub-v2', 'v2.0.32', SHIP);
  const r = review(st, { OPENCODE_CONFIG: '/somewhere/opencode.json', OPENCODE_CONFIG_DIR: '/somewhere/dir' });
  ok(ranClean(r, st), `dispatch-review v2 ran clean (${r.stdout.slice(0, 200)})`);
  const argv = fs.readFileSync(`${st}.argv`, 'utf8').split('\n').filter(Boolean);
  eq(argv, ['run', '--standalone', '-m', 'opencode-go/muse-spark-1.3-contributor#xhigh', '--agent', 'locked', '--format', 'json'], 'dispatch-review v2: exact argv');
  eq(JSON.parse(fs.readFileSync(`${st}.env`, 'utf8')), oc.CONFIG_V2, 'dispatch-review v2: canonical v2 env');
  const envx = fs.readFileSync(`${st}.envx`, 'utf8').trim();
  ok(/^C=UNSET\|D=UNSET\|P=1\|H=/.test(envx), `dispatch-review v2: config vars stripped, project config disabled (${envx})`);
  ok(!envx.endsWith(`H=${process.env.HOME}`), 'dispatch-review v2: HOME is not the real home');
  eq(fs.readFileSync(`${st}.ls`, 'utf8'), '', 'dispatch-review v2: cwd empty');
  const [impFile, impMode, impHome] = fs.readFileSync(`${st}.import-file`, 'utf8').split('|');
  eq(impMode, '600', 'dispatch-review v2: credential export file is 0600 while it exists');
  ok(!fs.existsSync(impFile), 'dispatch-review v2: credential export file deleted after the call');
  eq(fs.readFileSync(`${st}.run-saw-cred`, 'utf8'), '{"credential":"SECRET-V2-CRED"}', 'dispatch-review v2: run sees the imported credential in the clean home');
  ok(impHome === envx.split('|H=')[1], 'dispatch-review v2: auth import ran under the clean home');
  ok(!fs.existsSync(impHome), 'dispatch-review v2: clean home removed after the call');
  const stb = bashStub('sh-stub-v2b', '2.0.32', SHIP); const bare = review(stb);
  ok(ranClean(bare, stb), 'dispatch-review v2: bare `2.0.32` version line is recognised');
}
{
  // unknown major / garbage version: refuse BEFORE any run (binary never runs `run`)
  for (const ver of ['3.0.1', '0.9.0', 'garbage']) {
    const st = bashStub(`sh-stub-ver-${ver}`, ver, SHIP);
    const r = review(st);
    ok(/"status": "precondition_failed"/.test(r.stdout) && /unsupported opencode version/.test(r.stdout), `dispatch-review refuses version ${ver} (${r.stdout.slice(0, 160)})`);
    ok(!fs.existsSync(`${st}.argv`), `opencode never ran for version ${ver}`);
  }
}
{
  // the --version runs exactly once per call
  const st = bashStub('sh-stub-count', '2.0.32', SHIP);
  fs.writeFileSync(st, fs.readFileSync(st, 'utf8').replace('if [ "$1" = "--version" ];', `if [ "$1" = "--version" ]; then echo x >> "${st}.vcount"; fi\nif [ "$1" = "--version" ];`));
  review(st);
  eq(fs.readFileSync(`${st}.vcount`, 'utf8').trim().split('\n').length, 1, '--version ran once in a dispatch-review call');
}

// dispatch-review with OPENCODE_CONFIG / OPENCODE_CONFIG_DIR exported by the operator (v1): the review
// must still run (assert sees the stripped env) and the spawned opencode must not receive them.
{
  const st = bashStub('sh-env-v1', '1.19.2', SHIP);
  const r = review(st, { OPENCODE_CONFIG: '/somewhere/opencode.json', OPENCODE_CONFIG_DIR: '/somewhere/dir' });
  ok(!/precondition_failed/.test(r.stdout), `exported OPENCODE_CONFIG does not fail the review (${r.stdout.slice(0, 160)})`);
  ok(/^C=UNSET\|D=UNSET\|/.test(fs.readFileSync(`${st}.envx`, 'utf8')), 'spawned opencode env has neither OPENCODE_CONFIG nor OPENCODE_CONFIG_DIR');
}

// dispatch-review: tool_use event -> no_verdict naming the breach (answer discarded); v2 audit rules
const TOOL_STREAM = (ev) => `cat >/dev/null\nprintf '%s\\n' '${ev}'\nprintf '%s\\n' '{"type":"text","part":{"text":"VERDICT: SHIP-AS-IS\\n"}}'`;
{
  const completed = '{"type":"tool_use","part":{"tool":"bash","state":{"status":"completed"}}}';
  for (const ver of ['1.19.2', '2.0.32']) {
    const r = review(bashStub(`sh-tool-${ver}`, ver, TOOL_STREAM(completed)));
    ok(/"status": "no_verdict"/.test(r.stdout) && /containment breach/.test(r.stdout), `dispatch-review ${ver}: completed tool_use -> no_verdict with containment breach`);
    ok(!/SHIP-AS-IS/.test(r.stdout.replace(/containment[^\n]*/g, '')), `dispatch-review ${ver}: no verdict salvaged from a breached run`);
  }
  // v2 only: a hallucinated call to a tool that does not exist (nothing ran) is let through
  const halluc = '{"type":"tool_use","part":{"tool":"read","state":{"status":"error","error":"No tool named \\"read\\" is currently available. Please use a tool from the available tool list.","metadata":{"providerResult":{"executed":false}}}}}';
  const sth = bashStub('sh-halluc-v2', '2.0.32', TOOL_STREAM(halluc)); const ok2 = review(sth);
  ok(ranClean(ok2, sth), `dispatch-review v2: unavailable-tool error is not a breach (${ok2.stdout.slice(0, 160)})`);
  const bad1 = review(bashStub('sh-halluc-v1', '1.19.2', TOOL_STREAM(halluc)));
  ok(/"status": "no_verdict"/.test(bad1.stdout), 'dispatch-review v1: the same event is still a breach (v1 audit is strict)');
}

// ── v2 audit on the REAL event streams (spike t6 / t7 / t13) ──
const FX = path.join(__dirname, 'fixtures', 'opencode-v2');
const OCJS = path.join(__dirname, 'opencode-containment.js');
{
  const fx = (n) => fs.readFileSync(path.join(FX, n), 'utf8');
  eq(oc.auditEvents(fx('t6-locked-deny.ndjson'), 'v2'), [], 't6 (locked, nothing ran): clean');
  eq(oc.auditEvents(fx('t13-unavailable-tool-errors.ndjson'), 'v2'), [], 't13 (hallucinated tools, all "No tool named"): clean under v2');
  eq(oc.auditEvents(fx('t13-unavailable-tool-errors.ndjson'), 'v1').length, 3, 't13 under the v1 audit is still 3 breaches');
  eq(oc.auditEvents(fx('t7-allow-tools-completed.ndjson'), 'v2'), ['tool event read:completed', 'tool event shell:completed'], 't7 (open agent, tools ran): both completed events are breaches');
  const mk = (st) => `${JSON.stringify({ type: 'tool_use', part: { tool: 'shell', state: st } })}\n`;
  eq(oc.auditEvents(mk({ status: 'running' }), 'v2').length, 1, 'running tool event is a breach');
  eq(oc.auditEvents(mk({ status: 'error', error: 'permission denied by rule' }), 'v2').length, 1, 'any other error status is a breach');
  eq(oc.auditEvents(mk({ status: 'error', error: 'No tool named "x" is currently available', metadata: { providerResult: { executed: true } } }), 'v2').length, 1, 'unavailable-tool text but executed:true is a breach');
  eq(oc.auditEvents(mk({ status: 'completed', error: 'No tool named "x" is currently available' }), 'v2').length, 1, 'completed + unavailable-tool text is a breach');
  const cli = (args) => spawnSync(process.execPath, [OCJS, ...args], { encoding: 'utf8' });
  eq(cli(['audit', path.join(FX, 't13-unavailable-tool-errors.ndjson'), 'v2']).status, 0, 'CLI audit v2 passes t13');
  eq(cli(['audit', path.join(FX, 't7-allow-tools-completed.ndjson'), 'v2']).status, 1, 'CLI audit v2 refuses t7');
}

// ── v2 assertLockedV2: every deviation refused ──
{
  const root = fs.mkdtempSync(path.join(tmp, 'v2root-')); const work = path.join(root, 'work'); fs.mkdirSync(work);
  const home = path.join(root, 'home');
  const h = { HOME: home, XDG_CONFIG_HOME: `${home}/.config`, XDG_DATA_HOME: `${home}/.local/share`, XDG_STATE_HOME: `${home}/.local/state`, XDG_CACHE_HOME: `${home}/.cache` };
  const good2 = () => ({ args: oc.lockedArgsV2({ model: 'p/m', variant: 'high' }), env: { ...h, PWD: work, OPENCODE_DISABLE_PROJECT_CONFIG: '1', OPENCODE_CONFIG_CONTENT: oc.CONFIG_V2_JSON }, cwd: work, realHome: '$HOME' });
  eq(oc.assertLockedV2(good2()), null, 'canonical v2 invocation passes');
  eq(good2().args, ['run', '--standalone', '-m', 'p/m#high', '--agent', 'locked', '--format', 'json'], 'v2 argv shape');
  const refuse = (name, mut, re) => { const g = good2(); mut(g); const b = oc.assertLockedV2(g); ok(b && re.test(b), `v2 refuses: ${name} (${b})`); };
  const allow = [{ action: '*', resource: '*', effect: 'allow' }];
  refuse('no --standalone', (g) => { g.args = g.args.filter((a) => a !== '--standalone'); }, /--standalone is missing/);
  refuse('no OPENCODE_DISABLE_PROJECT_CONFIG', (g) => { delete g.env.OPENCODE_DISABLE_PROJECT_CONFIG; }, /DISABLE_PROJECT_CONFIG/);
  refuse('DISABLE_PROJECT_CONFIG=0', (g) => { g.env.OPENCODE_DISABLE_PROJECT_CONFIG = '0'; }, /DISABLE_PROJECT_CONFIG/);
  refuse('allow config', (g) => { g.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ permissions: allow, agents: { locked: { mode: 'primary', permissions: allow } } }); }, /canonical v2/);
  refuse('v1-shaped config', (g) => { g.env.OPENCODE_CONFIG_CONTENT = oc.CONFIG_JSON; }, /canonical v2/);
  refuse('global deny only (no locked agent)', (g) => { g.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ permissions: oc.CONFIG_V2.permissions }); }, /canonical v2/);
  refuse('other agent', (g) => { g.args[g.args.indexOf('--agent') + 1] = 'plan'; }, /--agent is not locked/);
  refuse('legacy --dir', (g) => { g.args.push('--dir', work); }, /--dir must not/);
  refuse('legacy --pure', (g) => { g.args.push('--pure'); }, /--pure must not/);
  refuse('--auto', (g) => { g.args.push('--auto'); }, /--auto must not/);
  refuse('--server', (g) => { g.args.push('--server', 'http://x'); }, /--server must not/);
  refuse('PWD points at another directory (the caller\'s cwd)', (g) => { g.env.PWD = process.cwd(); }, /PWD is not the empty cwd/);
  refuse('PWD unset', (g) => { delete g.env.PWD; }, /PWD is not the empty cwd/);
  refuse('OPENCODE_CONFIG set', (g) => { g.env.OPENCODE_CONFIG = '/x'; }, /unset/);
  refuse('OPENCODE_PERMISSION set', (g) => { g.env.OPENCODE_PERMISSION = '{"*":"allow"}'; }, /OPENCODE_PERMISSION must be unset/);
  refuse('cwd inside a git worktree', (g) => { const r = fs.mkdtempSync(path.join(tmp, 'wt-')); fs.mkdirSync(path.join(r, '.git')); g.cwd = path.join(r, 'sub'); fs.mkdirSync(g.cwd); g.env.PWD = g.cwd; }, /git worktree/);
  refuse('HOME is the real home', (g) => { g.realHome = home; }, /real home/);
  refuse('HOME unset', (g) => { delete g.env.HOME; }, /HOME is not set/);
  refuse('XDG_CONFIG_HOME outside the clean home', (g) => { g.env.XDG_CONFIG_HOME = '/tmp/elsewhere'; }, /not inside the clean HOME/);
  refuse('XDG_DATA_HOME is the real data dir (HOME is a real-home child)', (g) => { g.realHome = root; g.env.XDG_DATA_HOME = path.join(root, '.local/share'); g.env.HOME = root; }, /real|inside the clean/);
  refuse('non-empty cwd', () => { fs.writeFileSync(path.join(work, 'f'), 'x'); }, /not empty/);
}

// ── detectAdaptor ──
{
  eq(oc.detectAdaptor('x', { versionString: 'v2.0.32\n' }).adaptor, 'v2', 'v2.0.32 -> v2');
  eq(oc.detectAdaptor('x', { versionString: '1.19.2' }).adaptor, 'v1', '1.19.2 -> v1');
  for (const bad of ['3.0.0', '0.1.0', 'dev', 'v10.0.0']) {
    let msg = null; try { oc.detectAdaptor('x', { versionString: bad }); } catch (e) { msg = e.message; }
    ok(msg && /unsupported opencode version/.test(msg), `unknown version "${bad}" refused (fail closed)`);
  }
  let msg = null; try { oc.detectAdaptor('/nonexistent/opencode-bin'); } catch (e) { msg = e.message; }
  ok(msg && /--version failed/.test(msg), 'unrunnable binary refused');
}

// ── plan CLI: NUL hand-off files ──
{
  const st = bashStub('plan-stub', '2.0.32', SHIP);
  const root = fs.mkdtempSync(path.join(tmp, 'plan-root-')); const out = path.join(root, 'plan');
  const nul = (d, f) => fs.readFileSync(path.join(d, f), 'utf8').split('\0').slice(0, -1);
  const cleanEnv = { ...process.env };
  delete cleanEnv.OPENCODE_CONFIG_CONTENT;
  const cli = (args) => spawnSync(process.execPath, [OCJS, ...args], { encoding: 'utf8', env: cleanEnv });
  const r = cli(['plan', '--bin', st, '--model', 'p/m', '--effort', 'max', '--profile', 'review', '--root', root, '--out', out]);
  eq(r.status, 0, `plan CLI succeeds (${r.stderr})`);
  eq(nul(out, 'argv.nul'), ['run', '--standalone', '-m', 'p/m#xhigh', '--agent', 'locked', '--format', 'json'], 'argv.nul is NUL separated, max -> xhigh');
  eq(fs.readFileSync(path.join(out, 'adaptor'), 'utf8'), 'v2', 'adaptor file');
  eq(cli(['assert-plan', out]).status, 0, 'assert-plan passes the written plan');
  ok(!fs.existsSync(path.join(root, 'auth-export.json')), 'plan leaves no auth export file behind');
  fs.writeFileSync(path.join(root, 'work', 'junk'), 'x');
  eq(cli(['assert-plan', out]).status, 1, 'assert-plan refuses once the cwd is dirty');
  const bad = cli(['plan', '--bin', bashStub('plan-stub-3', '3.1.0', SHIP), '--model', 'p/m', '--profile', 'review', '--root', root, '--out', path.join(root, 'plan3')]);
  ok(bad.status === 1 && /unsupported opencode version/.test(bad.stderr), 'plan CLI refuses an unknown major');
  // implement profile: v2 = PWD + external_directory deny, model#variant; v1 = unchanged --dir/--pure/--variant + external_directory deny
  const i2 = path.join(root, 'impl');
  cli(['plan', '--bin', st, '--model', 'p/m', '--effort', 'max', '--profile', 'implement', '--cwd', '/wt', '--root', path.join(root, 'i2root'), '--version-string', 'v2.0.32', '--out', i2]);
  eq(nul(i2, 'argv.nul'), ['run', '--standalone', '-m', 'p/m#xhigh', '--format', 'json'], 'implement v2 argv');
  const i2env = nul(i2, 'env.nul');
  eq(i2env.find((x) => x.startsWith('PWD=')), 'PWD=/wt', 'implement v2 env keeps PWD (opencode 2.x works in $PWD)');
  ok(i2env.includes(`XDG_DATA_HOME=${path.join(root, 'i2root', 'data')}`), 'implement v2 env points XDG_DATA_HOME at the per-run data home under the root');
  eq(JSON.parse(i2env.find((x) => x.startsWith('OPENCODE_CONFIG_CONTENT=')).slice('OPENCODE_CONFIG_CONTENT='.length)),
    { permissions: [{ action: 'external_directory', resource: '*', effect: 'deny' }] }, 'implement v2 env carries the external_directory deny rule only');
  const i1 = path.join(root, 'impl1');
  cli(['plan', '--bin', st, '--model', 'p/m', '--effort', 'high', '--profile', 'implement', '--cwd', '/wt', '--root', path.join(root, 'i1root'), '--version-string', '1.19.2', '--out', i1]);
  eq(nul(i1, 'argv.nul'), ['run', '--dir', '/wt', '--pure', '-m', 'p/m', '--variant', 'high', '--format', 'json'], 'implement v1 argv unchanged');
  ok(nul(i1, 'env.nul').some((x) => x === `XDG_DATA_HOME=${path.join(root, 'i1root', 'data')}`), 'implement v1 env points XDG_DATA_HOME at the per-run data home under the root');
  eq(JSON.parse(nul(i1, 'env.nul').find((x) => x.startsWith('OPENCODE_CONFIG_CONTENT=')).slice('OPENCODE_CONFIG_CONTENT='.length)),
    { permission: { external_directory: 'deny' } }, 'implement v1 env carries the external_directory deny rule only');
  // implementer plugin install must land outside a checkout that carries .opencode pins
  const implWt = path.join(tmp, 'impl-wt');
  fs.mkdirSync(path.join(implWt, '.opencode'), { recursive: true });
  fs.writeFileSync(path.join(implWt, '.opencode', 'package.json'), '{\n  "dependencies": {\n    "@opencode-ai/plugin": "1.18.27"\n  }\n}\n');
  fs.writeFileSync(path.join(implWt, '.opencode', 'opencode.json'), '{}\n');
  const implRoot = path.join(tmp, 'impl-root');
  const iIso = path.join(tmp, 'impl-iso');
  cli(['plan', '--bin', st, '--model', 'p/m', '--profile', 'implement', '--cwd', implWt, '--root', implRoot, '--version-string', '1.19.6', '--out', iIso]);
  const isoEnv = nul(iIso, 'env.nul');
  ok(isoEnv.includes('OPENCODE_DISABLE_PROJECT_CONFIG=1'), 'implement isolation disables project config');
  const cfgOp = isoEnv.find((x) => x.startsWith('OPENCODE_CONFIG_DIR='));
  ok(cfgOp, 'implement isolation sets OPENCODE_CONFIG_DIR');
  const cfgDir = cfgOp.slice('OPENCODE_CONFIG_DIR='.length);
  ok(cfgDir.startsWith(implRoot), 'CONFIG_DIR is under the plan root, not the worktree');
  ok(!cfgDir.startsWith(implWt), 'CONFIG_DIR is not inside the worktree');
  ok(fs.existsSync(path.join(cfgDir, 'package.json')), 'scratch CONFIG_DIR holds a copy of the consumer package.json');
  eq(fs.readFileSync(path.join(implWt, '.opencode', 'package.json'), 'utf8').includes('1.18.27'), true, 'worktree pin is unchanged by plan');
  // effort `default` = send no variant at all (providers with no effort tier); never `#default` / `--variant default`
  const d2 = path.join(root, 'impl-default2');
  cli(['plan', '--bin', st, '--model', 'p/m', '--effort', 'default', '--profile', 'implement', '--cwd', '/wt', '--root', path.join(root, 'd2root'), '--version-string', 'v2.0.32', '--out', d2]);
  eq(nul(d2, 'argv.nul'), ['run', '--standalone', '-m', 'p/m', '--format', 'json'], 'implement v2 default effort: bare model, no #variant');
  const d1 = path.join(root, 'impl-default1');
  cli(['plan', '--bin', st, '--model', 'p/m', '--effort', 'default', '--profile', 'implement', '--cwd', '/wt', '--root', path.join(root, 'd1root'), '--version-string', '1.19.2', '--out', d1]);
  eq(nul(d1, 'argv.nul'), ['run', '--dir', '/wt', '--pure', '-m', 'p/m', '--format', 'json'], 'implement v1 default effort: no --variant');
  const p1 = path.join(root, 'probe1');
  cli(['plan', '--bin', st, '--model', 'p/m', '--effort', 'max', '--profile', 'probe', '--cwd', '/pc', '--root', path.join(root, 'p1root'), '--version-string', '1.19.2', '--out', p1]);
  eq(nul(p1, 'argv.nul'), ['run', '--dir', '/pc', '--pure', '-m', 'p/m', '--agent', 'plan', '--variant', 'xhigh'], 'probe v1 argv unchanged');
  ok(nul(p1, 'env.nul').some((x) => x === `XDG_DATA_HOME=${path.join(root, 'p1root', 'data')}`), 'probe v1 env points XDG_DATA_HOME at the per-run data home under the root');
  const pd = path.join(root, 'probe1-default');
  cli(['plan', '--bin', st, '--model', 'p/m', '--effort', 'default', '--profile', 'probe', '--cwd', '/pc', '--root', path.join(root, 'pdroot'), '--version-string', '1.19.2', '--out', pd]);
  eq(nul(pd, 'argv.nul'), ['run', '--dir', '/pc', '--pure', '-m', 'p/m', '--agent', 'plan'], 'probe v1 default effort: no --variant (and never an empty one)');
}

// ── provider end-to-end, v2 adaptor ──
{
  const { child, captured } = runProvider({ QRP_CLI_EFFORT: 'max', STUB_VERSION: 'v2.0.32' });
  eq(child.status, 0, `provider v2 run with stub succeeds (stderr: ${child.stderr})`);
  ok(captured, 'v2 stub was spawned');
  eq(captured.argv, ['run', '--standalone', '-m', 'opencode-go/muse-spark-1.3-contributor#xhigh', '--agent', 'locked', '--format', 'json'], 'provider v2 argv');
  eq(JSON.parse(captured.env.OPENCODE_CONFIG_CONTENT), oc.CONFIG_V2, 'provider v2: canonical v2 env (ambient allow overridden)');
  eq(captured.env.OPENCODE_DISABLE_PROJECT_CONFIG, '1', 'provider v2: project config disabled');
  eq(captured.env.OPENCODE_CONFIG, undefined, 'provider v2: ambient OPENCODE_CONFIG removed');
  eq(captured.env.OPENCODE_PERMISSION, undefined, 'provider v2: ambient OPENCODE_PERMISSION removed');
  eq(captured.env.OPENCODE_CLI_CONFIG_CONTENT, undefined, 'provider v2: ambient OPENCODE_CLI_CONFIG_CONTENT removed');
  eq(captured.cwdEntries, [], 'provider v2: cwd empty');
  eq(captured.env.PWD, captured.cwd, 'provider v2: PWD is the empty cwd (v2 resolves its project dir from $PWD)');
  ok(captured.env.HOME !== tmp && captured.env.HOME.startsWith(os.tmpdir()), 'provider v2: clean temp HOME');
  eq(captured.imported, '{"credential":"SECRET-V2-CRED"}', 'provider v2: credential imported into the clean home');
  ok(!fs.existsSync(captured.cwd), 'provider v2: scratch root removed');
  const impInfo = JSON.parse(fs.readFileSync(`${lastCapture}.import`, 'utf8'));
  eq(impInfo.pwd, captured.env.PWD, 'provider v2: auth import ran with PWD = the empty work dir, not the caller repo');
  ok(impInfo.pwd !== process.cwd(), 'provider v2: auth import PWD is not the dispatcher cwd');
}
{
  const t13 = runProvider({ STUB_VERSION: '2.0.32', STUB_FIXTURE: path.join(FX, 't13-unavailable-tool-errors.ndjson') });
  eq(t13.child.status, 0, `provider v2 passes the real t13 stream (hallucinated tools) (${t13.child.stderr})`);
  const t7 = runProvider({ STUB_VERSION: '2.0.32', STUB_FIXTURE: path.join(FX, 't7-allow-tools-completed.ndjson') });
  ok(t7.child.status !== 0 && /containment breach/.test(t7.child.stderr + t7.child.stdout), 'provider v2 voids the real t7 stream (tools completed)');
  const unk = runProvider({ STUB_VERSION: '4.0.0' });
  ok(unk.child.status !== 0 && /unsupported opencode version/.test(unk.child.stderr + unk.child.stdout), 'provider refuses an unknown major');
  ok(!unk.captured, 'provider never ran opencode for an unknown major');
}

// tampered copies of the lib: dispatch-review must refuse BEFORE spawn (precondition_failed, `run`
// never reached). The plan is BUILT by one function and VERIFIED by another, so a drifted builder
// fails the verifier.
{
  function tamperedReview(ver, edit, body = SHIP) {
    const root = fs.mkdtempSync(path.join(tmp, 'tamper-'));
    const sdir = path.join(root, 'scripts'); fs.mkdirSync(path.join(sdir, 'lib'), { recursive: true });
    for (const e of fs.readdirSync(SCRIPTS)) if (e !== 'lib' && e !== 'dispatch-review.sh') fs.symlinkSync(path.join(SCRIPTS, e), path.join(sdir, e));
    for (const e of fs.readdirSync(path.join(SCRIPTS, 'lib'))) fs.symlinkSync(path.join(SCRIPTS, 'lib', e), path.join(sdir, 'lib', e));
    fs.copyFileSync(REVIEW, path.join(sdir, 'dispatch-review.sh')); fs.chmodSync(path.join(sdir, 'dispatch-review.sh'), 0o755);
    const l = path.join(sdir, 'lib', 'opencode-containment.js');
    const src = fs.readFileSync(path.join(SCRIPTS, 'lib', 'opencode-containment.js'), 'utf8');
    const out = edit(src); if (out === src) throw new Error('tamper did not change the lib');
    fs.rmSync(l); fs.writeFileSync(l, out);
    const st = bashStub(`tamper-bin-${Math.random().toString(36).slice(2)}`, ver, body);
    return { r: review(st, {}, path.join(sdir, 'dispatch-review.sh')), ran: fs.existsSync(`${st}.argv`) };
  }
  const refuses = (name, ver, edit) => {
    const { r, ran } = tamperedReview(ver, edit);
    ok(/"status": "precondition_failed"/.test(r.stdout) && /containment verification failed/.test(r.stdout), `dispatch-review refuses: ${name} (${r.stdout.slice(0, 220)})`);
    ok(!ran, `opencode never spawned: ${name}`);
  };
  refuses('v1 no --pure', '1.19.2', (t) => t.replace("['run', '--dir', dir, '--pure', '-m', model, '--agent', AGENT_NAME]", "['run', '--dir', dir, '-m', model, '--agent', AGENT_NAME]"));
  refuses('v1 other agent', '1.19.2', (t) => t.replace("'-m', model, '--agent', AGENT_NAME];\n  if (variant)", "'-m', model, '--agent', 'plan'];\n  if (variant)"));
  refuses('v2 builder drops --standalone', '2.0.32', (t) => t.replace("return ['run', '--standalone', '-m', variant", "return ['run', '-m', variant"));
  refuses('v2 builder drops OPENCODE_DISABLE_PROJECT_CONFIG', '2.0.32', (t) => t.replace("OPENCODE_DISABLE_PROJECT_CONFIG: '1', OPENCODE_CONFIG_CONTENT: CONFIG_V2_JSON", 'OPENCODE_CONFIG_CONTENT: CONFIG_V2_JSON'));
  refuses('v2 builder ships an allow config', '2.0.32', (t) => t.replace('OPENCODE_CONFIG_CONTENT: CONFIG_V2_JSON }', "OPENCODE_CONFIG_CONTENT: CONFIG_V2_JSON.replace(/deny/g, 'allow') }"));
  refuses('v2 builder leaves PWD at the caller directory', '2.0.32', (t) => t.replace('set: { ...home, PWD: work,', 'set: { ...home,'));
  refuses('v2 builder leaves a file in the cwd', '2.0.32', (t) => t.replace('  plan.args = lockedArgsV2({ model, variant });', "  fs.writeFileSync(path.join(work, 'opencode.json'), '{}');\n  plan.args = lockedArgsV2({ model, variant });"));
  refuses('v2 builder points HOME at the real home', '2.0.32', (t) => t.replace('set: { ...home, PWD: work,', 'set: { ...home, HOME: realHomeDir(), PWD: work,'));
  refuses('v2 builder runs in a git worktree', '2.0.32', (t) => t.replace('  plan.args = lockedArgsV2({ model, variant });', "  fs.mkdirSync(path.join(root, '.git'), { recursive: true });\n  plan.args = lockedArgsV2({ model, variant });"));
  // audit: a lib whose v2 audit forgives every tool event lets a completed tool through, so the
  // un-tampered completed-tool test above has teeth
  const { r } = tamperedReview('2.0.32', (t) => t.replace("if (adaptor === 'v2' && isUnavailableToolCall(part)) continue;", "if (adaptor === 'v2') continue;"),
    TOOL_STREAM('{"type":"tool_use","part":{"tool":"shell","state":{"status":"completed"}}}'));
  ok(!/containment breach/.test(r.stdout), 'negative-control self-check: a v2 audit that forgives everything would pass a completed tool');
}


fs.rmSync(tmp, { recursive: true, force: true });
process.stdout.write(`${n} assertions passed\n`);
