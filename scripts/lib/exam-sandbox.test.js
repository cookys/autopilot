#!/usr/bin/env node
'use strict';
// Unit rules for scripts/lib/exam-sandbox.js: eligibility/refusal, the round-4
// mount whitelist, staged runtimes, the per-file /etc, and the host proxy's
// anthropic service (real key only host-side).
const assert = require('assert');
const { spawnSync } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const sandbox = require('./exam-sandbox');

let n = 0;
const ok = (v, m) => { n += 1; assert.ok(v, m); };
const eq = (a, b, m) => { n += 1; assert.deepStrictEqual(a, b, m); };
const throws = (fn, m) => { n += 1; assert.throws(fn, null, m); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'exsbx-'));
  try {
    // Eligibility: only the proxy-capable engines enter the sealed sandbox.
    for (const kind of ['codex', 'grok', 'cursor', 'agy', 'kimi', 'pi', 'qoderclicn', 'claude-native']) {
      const e = sandbox.cliEligibility(kind, { env: {} });
      eq(e.eligible, false, `${kind} is refused`);
      ok(e.message.includes(sandbox.REFUSAL_MESSAGE), `${kind} names the isolation refusal`);
    }
    const claudeLogin = sandbox.cliEligibility('claude', { env: {} });
    eq(claudeLogin.eligible, false, 'login-only claude is refused');
    ok(claudeLogin.message.includes(sandbox.REFUSAL_MESSAGE), 'claude refusal names the message');
    // Anthropic kind without an explicit key source NEVER reads OpenCode's
    // login file, even when one is present in the home.
    fs.mkdirSync(path.join(tempRoot, '.local', 'share', 'opencode'), { recursive: true });
    fs.writeFileSync(path.join(tempRoot, '.local', 'share', 'opencode', 'auth.json'),
      '{"opencode-go":{"key":"opencode-secret"}}');
    const claudeNoSource = sandbox.cliEligibility('claude', { env: { HOME: tempRoot } });
    eq(claudeNoSource.eligible, false, 'claude without a key source is refused, not routed to the opencode login');
    const claudeHttp = sandbox.cliEligibility('claude', {
      env: { QRP_BASE_URL: 'https://example.invalid/anthropic', QRP_AUTH_TOKEN: 'secret-token' },
    });
    eq(claudeHttp.eligible, true, 'claude with an HTTP upstream is eligible');
    eq(claudeHttp.service, 'anthropic', 'claude uses the anthropic proxy service');
    const oc = sandbox.cliEligibility('opencode', { env: { HOME: tempRoot } });
    eq(oc.eligible, true, 'opencode is eligible');
    eq(oc.service, 'opencode', 'opencode uses the opencode proxy service');
    const ocNonGo = sandbox.cliEligibility('opencode', { env: { HOME: tempRoot }, model: 'other/vendor' });
    eq(ocNonGo.eligible, false, 'opencode refuses a non-opencode-go model before spawn');
    ok(ocNonGo.message.includes(sandbox.REFUSAL_MESSAGE), 'opencode model refusal names the isolation rule');
    eq(sandbox.cliEligibility('opencode', { env: { HOME: tempRoot }, model: 'opencode-go/ok' }).eligible, true,
      'opencode accepts an opencode-go model');
    eq(sandbox.opencodeModelSupported('opencode-go/x'), true, 'opencode-go predicate accepts its prefix');
    eq(sandbox.opencodeModelSupported('opencode/x'), false, 'opencode-go predicate rejects another provider');

    // Credential pairing (round 4): half a pair is an error; the exam-explicit
    // pair wins; tokenless needs an explicit declaration; nothing is stitched.
    const halfPair = sandbox.claudeUpstream({ QRP_BASE_URL: 'https://example.invalid' });
    ok(halfPair && /QRP_AUTH_TOKEN/.test(halfPair.error), 'URL without its paired key is an error naming the key');
    const halfKey = sandbox.claudeUpstream({ QRP_AUTH_TOKEN: 'orphan-key' });
    ok(halfKey && /QRP_BASE_URL/.test(halfKey.error), 'key without its paired URL is an error naming the URL');
    const stitched = sandbox.claudeUpstream({
      QRP_BASE_URL: 'https://example.invalid',
      ANTHROPIC_AUTH_TOKEN: 'ambient-cloud-key',
    });
    ok(stitched && /QRP_AUTH_TOKEN/.test(stitched.error), 'ambient cloud key is not stitched into the exam pair');
    const explicitPair = sandbox.claudeUpstream({
      QRP_BASE_URL: 'https://example.invalid', QRP_AUTH_TOKEN: 'exam-key',
      ANTHROPIC_BASE_URL: 'https://ambient.invalid', ANTHROPIC_AUTH_TOKEN_PLACEHOLDER: '',
    });
    eq(explicitPair, { url: 'https://example.invalid', token: 'exam-key', noAuth: false }, 'explicit exam pair wins verbatim');
    const tokenless = sandbox.claudeUpstream({ QRP_BASE_URL: 'https://example.invalid', QRP_TOKENLESS: '1' });
    eq(tokenless.noAuth, true, 'QRP_TOKENLESS=1 is the explicit tokenless declaration');
    const ambientPair = sandbox.claudeUpstream({ ANTHROPIC_BASE_URL: 'https://ambient.invalid', ANTHROPIC_AUTH_TOKEN: 'k' });
    eq(ambientPair, { url: 'https://ambient.invalid', token: 'k', noAuth: false }, 'ambient pair is used as ONE pair');
    const ambientHalf = sandbox.claudeUpstream({ ANTHROPIC_BASE_URL: 'https://ambient.invalid' });
    ok(ambientHalf && /credential/.test(ambientHalf.error), 'ambient URL without its key is refused');

    const namedMissing = sandbox.cliEligibility('claude', {
      env: {
        QRP_ENDPOINT: 'qwen_local',
        AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL: 'https://example.invalid',
        QRP_BASE_URL: 'https://example.invalid',
        QRP_AUTH_TOKEN: 'other-cloud-key',
        ANTHROPIC_AUTH_TOKEN: 'other-cloud-key',
      },
    });
    eq(namedMissing.eligible, false, 'named endpoint without its own key is refused');
    ok(/AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN/.test(namedMissing.message),
      'named endpoint refusal names its own key variable');
    const namedOwn = sandbox.cliEligibility('claude', {
      env: {
        QRP_ENDPOINT: 'qwen_local',
        AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL: 'https://example.invalid',
        AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN: 'own-endpoint-key',
        QRP_AUTH_TOKEN: 'other-cloud-key',
      },
    });
    eq(namedOwn.eligible, true, 'named endpoint with its own key is eligible');
    eq(namedOwn.upstream.token, 'own-endpoint-key', 'named endpoint uses only its own key');
    const namedNoUrl = sandbox.cliEligibility('claude', {
      env: {
        QRP_ENDPOINT: 'qwen_local',
        QRP_BASE_URL: 'https://example.invalid',
        AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN: 'own-endpoint-key',
      },
    });
    eq(namedNoUrl.eligible, false, 'named endpoint URL is not stitched from another source');
    const namedNoToken = sandbox.cliEligibility('claude', {
      env: {
        QRP_ENDPOINT: 'glm_local',
        AUTOPILOT_ENDPOINT_GLM_LOCAL_URL: 'http://127.0.0.1:9',
        QRP_AUTH_TOKEN: 'other-cloud-key',
      },
    });
    eq(namedNoToken.eligible, true, 'explicit no_token endpoint may omit a key');
    eq(namedNoToken.upstream.noAuth, true, 'no_token endpoint is tokenless');
    eq(namedNoToken.upstream.token, '', 'no_token endpoint ignores other ambient cloud keys');
    const rawMissing = sandbox.cliEligibility('claude', {
      env: { QRP_BASE_URL: 'https://example.invalid', ANTHROPIC_API_KEY: 'other-cloud-key' },
    });
    eq(rawMissing.eligible, false, 'raw upstream without a key stops instead of no-auth fallback');

    // Sealed bwrap arguments: no whole-host root bind, network unshared, workdir writable.
    const engineReal = sandbox.resolveExecutable('node');
    const engineArgs = ['run', '--dir', '/work', '--pure', '-m', 'opencode-go/x', '--format', 'json'];
    const stageDir = path.join(tempRoot, 'staged');
    const etcDir = sandbox.prepareEtcDir(path.join(tempRoot, 'etc')).dir;
    const examRoots = [tempRoot];
    const nodeRuntime = sandbox.nodeRuntimeMounts({ env: process.env, stageDir, examRoots });
    const stagedEngine = sandbox.stageRuntimeFile({ src: engineReal, stageDir: path.join(stageDir, 'engine'), name: 'opencode' });
    const stagedBridge = sandbox.stageRuntimeFile({
      src: path.join(__dirname, 'exam-key-proxy.js'), stageDir: path.join(stageDir, 'bridge'), name: 'exam-key-proxy.js',
    });
    const argv = sandbox.buildSealedBwrapArgs({
      bwrapPath: '/usr/bin/bwrap',
      nodeRuntime,
      engineSrc: stagedEngine,
      engineName: 'opencode',
      bridgeSrc: stagedBridge,
      etcDir,
      examRoots,
      homeDir: path.join(tempRoot, 'home'),
      workDir: path.join(tempRoot, 'work'),
      socketDir: path.join(tempRoot, 'sock'),
      env: { PATH: '/usr/bin:/bin', HOME: '/sandbox/home' },
      cwd: path.join(tempRoot, 'work'),
      enginePath: '/opt/exam-bin/opencode',
      engineArgs,
    });
    ok(argv.includes('--unshare-net'), 'sealed sandbox unshares the network');
    ok(!argv.some((a, i) => a === '--ro-bind' && argv[i + 1] === '/' && argv[i + 2] === '/'),
      'sealed sandbox does not bind the whole host root');
    ok(!argv.includes('/usr/local') && !argv.some((a) => a === '/usr' || a.startsWith('/usr/,')),
      'sealed sandbox mounts neither /usr wholesale nor /usr/local');
    ok(argv.some((a, i) => a === '--ro-bind' && argv[i + 1] === etcDir && argv[i + 2] === '/etc'),
      '/etc is the prepared per-file copy');
    // Legacy roots follow the host: a symlinked host recreates the link, a
    // real-dir host binds the root read-only. Never absent from the argv.
    for (const name of sandbox.LEGACY_ROOT_NAMES) {
      const host = path.join(path.sep, name);
      let st;
      try { st = fs.lstatSync(host); } catch { continue; }
      const followed = st.isSymbolicLink()
        ? argv.some((a, i) => a === '--symlink' && argv[i + 2] === host)
        : argv.some((a, i) => a === '--ro-bind-try' && argv[i + 1] === host && argv[i + 2] === host);
      ok(followed, `${host} follows the host (${st.isSymbolicLink() ? 'symlink' : 'read-only bind'})`);
    }
    const bindAt = argv.indexOf('--bind');
    ok(bindAt >= 0, 'workdir is bound writable');
    ok(argv.lastIndexOf(path.join(tempRoot, 'work')) > 0, 'workdir appears in the bind set');
    ok(argv.includes('/opt/bridge/exam-key-proxy.js'), 'proxy bridge is mounted');
    ok(engineArgs.every((a) => argv.includes(a)), 'engine argv is preserved');
    const clearenvAt = argv.indexOf('--clearenv');
    ok(clearenvAt !== -1, 'environment is cleared');
    ok(!argv.join('\n').includes(sandbox.REFUSAL_MESSAGE), 'no refusal text in a valid argv');

    // Deny-all opencode config stays intact plus only the loopback proxy provider.
    const cfg = JSON.parse(sandbox.buildOpencodeConfig({ permission: { '*': 'deny' } }, 'fake-key'));
    eq(cfg.permission['*'], 'deny', 'deny-all permission preserved');
    eq(cfg.provider['opencode-go'].options.apiKey, 'fake-key', 'config carries the fake key');
    ok(cfg.provider['opencode-go'].options.baseURL.endsWith('/v1'), 'config points at the local bridge');

    // Round 4 whitelist: sources outside the allowed system roots and this
    // exam's own dirs are refused — home, /usr/local, other exams, the repo —
    // and there is no executable exception any more.
    {
      const examRoot = fs.mkdtempSync(path.join(tempRoot, 'exam-'));
      // A host-HOME-shaped dir OUTSIDE this exam's own dirs: the allowlist must
      // refuse it (and anything executable inside it — no executable exception).
      const fakeHome = path.join(tempRoot, 'host-home');
      const fakeBin = path.join(fakeHome, '.local', 'bin');
      fs.mkdirSync(fakeBin, { recursive: true });
      const fakeNode = path.join(fakeBin, 'node');
      fs.writeFileSync(fakeNode, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      const opts = { examRoots: [examRoot] };
      const otherExam = path.join(tempRoot, 'other-exam');
      fs.mkdirSync(otherExam, { recursive: true });
      const examFile = path.join(examRoot, 'probe-bin');
      fs.writeFileSync(examFile, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      eq(sandbox.assertMountSourceAllowed(examFile, opts), fs.realpathSync(examFile),
        'a source inside this exam’s own dirs resolves and passes');
      ok(sandbox.assertMountSourceAllowed('/usr/bin/env', opts).startsWith('/usr/'),
        'a source under an allowed system root passes (resolved real path)');
      for (const [label, badSrc] of [
        ['home dir', fakeHome],
        ['executable under home', fakeNode],
        ['/usr/local', '/usr/local'],
        ['/opt', '/opt'],
        ['/etc wholesale', '/etc'],
        ['other exam dir', otherExam],
        ['exam proxy state', path.join(tempRoot, 'proxy-state')],
        ['whole root', '/'],
      ]) {
        throws(() => sandbox.assertMountSourceAllowed(badSrc, opts), `${label} is refused as a mount source`);
      }
      // The staged copy of the same executable IS allowed: staging, not an
      // executable exception, is what carries an engine inside.
      const stagedCopy = sandbox.stageRuntimeFile({ src: fakeNode, stageDir: path.join(examRoot, 'staged'), name: 'node' });
      eq(sandbox.assertMountSourceAllowed(stagedCopy, opts), fs.realpathSync(stagedCopy),
        'the staged copy under the exam dir passes the allowlist');

      // The product's OWN base mount set passes its own allowlist — the
      // invariant dispatch-hetero.sh's fail-closed double check relies on.
      // Legacy roots (/bin,/sbin,/lib,/lib64) are real dirs on some hosts and
      // symlinks on others; a real-dir host binds the exact root read-only, so
      // the exact root is an allowed source. A lookalike dir named bin
      // anywhere else is still refused (negative control for that loosening).
      const baseMounts = sandbox.baseMountArgs();
      const bindSources = [];
      for (let i = 0; i < baseMounts.length - 1; i++) {
        if (['--ro-bind', '--ro-bind-try'].includes(baseMounts[i])) {
          bindSources.push(baseMounts[i + 1]);
        }
      }
      ok(bindSources.length > 0, 'base mount set emits read-only binds');
      for (const src of bindSources) {
        eq(sandbox.assertMountSourceAllowed(src, opts), fs.realpathSync(src),
          `base mount source ${src} passes the allowlist`);
      }
      for (const name of sandbox.LEGACY_ROOT_NAMES) {
        const host = path.join(path.sep, name);
        if (!fs.existsSync(host)) continue;
        eq(sandbox.assertMountSourceAllowed(host, opts), fs.realpathSync(host),
          `legacy root ${host} is an allowed mount source (host shape follows baseMountArgs)`);
      }
      const lookalikeBin = path.join(tempRoot, 'bin');
      fs.mkdirSync(lookalikeBin, { recursive: true });
      throws(() => sandbox.assertMountSourceAllowed(lookalikeBin, opts),
        'a lookalike bin dir outside the system roots is still refused');
    }

    // stage-tree CLI: the documented --src is authoritative; --bin stays
    // compatible as a fallback.
    {
      const treeRoot = path.join(tempRoot, 'cli-tree');
      fs.mkdirSync(path.join(treeRoot, 'bin'), { recursive: true });
      fs.writeFileSync(path.join(treeRoot, 'bin', 'engine'), 'engine-bytes', { mode: 0o755 });
      const viaSrc = spawnSync(process.execPath, [path.join(__dirname, 'exam-sandbox.js'), 'stage-tree',
        '--src', treeRoot, '--stage-dir', path.join(tempRoot, 'cli-stage-src'), '--name', 'tree'], { encoding: 'utf8' });
      eq(viaSrc.status, 0, `stage-tree --src succeeds (${viaSrc.stderr})`);
      ok(fs.existsSync(path.join(viaSrc.stdout.trim(), 'bin', 'engine')), 'stage-tree --src copies the tree');
      const viaBin = spawnSync(process.execPath, [path.join(__dirname, 'exam-sandbox.js'), 'stage-tree',
        '--bin', treeRoot, '--stage-dir', path.join(tempRoot, 'cli-stage-bin'), '--name', 'tree'], { encoding: 'utf8' });
      eq(viaBin.status, 0, `stage-tree --bin still works (${viaBin.stderr})`);
      ok(fs.existsSync(path.join(viaBin.stdout.trim(), 'bin', 'engine')), 'stage-tree --bin copies the tree');
    }

    // Library staging: shared libraries need no execute permission and land
    // read-only; the engine path still requires an executable source.
    {
      const libSrc = path.join(tempRoot, 'libfoo.so');
      fs.writeFileSync(libSrc, 'lib-bytes', { mode: 0o644 });
      throws(() => sandbox.stageRuntimeFile({ src: libSrc, stageDir: path.join(tempRoot, 'stage-lib-a'), name: 'libfoo.so' }),
        'a non-executable source is refused for an engine');
      const stagedLib = sandbox.stageRuntimeFile({ src: libSrc, stageDir: path.join(tempRoot, 'stage-lib-b'), name: 'libfoo.so', library: true });
      ok(fs.existsSync(stagedLib), 'a shared library stages without execute permission');
      eq(fs.statSync(stagedLib).mode & 0o777, 0o444, 'a staged library is read-only');
      eq(fs.readFileSync(stagedLib, 'utf8'), 'lib-bytes', 'staged library content is preserved');
      eq(sandbox.isSystemCovered('/lib/foo.so', ['/usr/lib', '/lib']), true, 'a real-dir /lib root covers its libraries');
      eq(sandbox.isSystemCovered('/lib64/foo.so', ['/usr/lib64', '/lib64']), true, 'a real-dir /lib64 root covers its libraries');
      eq(sandbox.isSystemCovered('/lib/foo.so', ['/usr/lib']), false, 'without a /lib root its libraries are not covered');
      eq(sandbox.isSystemCovered('/usr/lib/foo.so', ['/usr/lib']), true, 'an allowed system root covers its libraries');
      for (const root of sandbox.legacyRealDirRoots()) {
        ok(!fs.lstatSync(root).isSymbolicLink() && fs.lstatSync(root).isDirectory(), `legacy root ${root} is a real directory`);
      }
      if (!fs.lstatSync('/lib').isSymbolicLink() && fs.lstatSync('/lib').isDirectory()) {
        ok(sandbox.legacyRealDirRoots().includes('/lib'), 'a real-dir /lib is reported as a legacy root');
      }
    }

    // Staging safeguards: login-like names stop the copy; trees keep symlinks
    // unresolved (nothing outside the tree is followed).
    {
      const treeRoot = path.join(tempRoot, 'install-tree');
      const binDir = path.join(treeRoot, 'bin');
      fs.mkdirSync(binDir, { recursive: true });
      fs.writeFileSync(path.join(binDir, 'engine'), 'engine-bytes', { mode: 0o755 });
      fs.writeFileSync(path.join(treeRoot, 'auth.json'), '{"key":"must-not-copy"}', { mode: 0o600 });
      throws(() => sandbox.stageRuntimeTree({ src: treeRoot, stageDir: path.join(tempRoot, 'stage-a'), name: 'tree' }),
        'an install tree containing auth.json is refused');
      fs.unlinkSync(path.join(treeRoot, 'auth.json'));
      const outside = path.join(tempRoot, 'outside-secret');
      fs.writeFileSync(outside, 'secret-bytes');
      fs.symlinkSync(outside, path.join(treeRoot, 'linked-secret'));
      const stagedTree = sandbox.stageRuntimeTree({ src: treeRoot, stageDir: path.join(tempRoot, 'stage-b'), name: 'tree' });
      ok(fs.existsSync(path.join(stagedTree, 'bin', 'engine')), 'tree contents are staged');
      ok(fs.lstatSync(path.join(stagedTree, 'linked-secret')).isSymbolicLink(),
        'a symlink pointing outside the tree is kept as a link, not followed');
      throws(() => sandbox.stageRuntimeFile({ src: outside, stageDir: path.join(tempRoot, 'stage-c'), name: 'credentials' }),
        'a login-like staged name is refused');
      // Login-filename refusal must fire on its own, not because the file is
      // non-executable: an EXECUTABLE file named credentials is still refused
      // with the login-file reason.
      const loginExec = path.join(tempRoot, 'login-exec', 'credentials');
      fs.mkdirSync(path.dirname(loginExec), { recursive: true });
      fs.writeFileSync(loginExec, 'login-bytes', { mode: 0o755 });
      assert.throws(() => sandbox.stageRuntimeFile({ src: loginExec, stageDir: path.join(tempRoot, 'stage-d'), name: 'credentials' }),
        /looks like a login file/, 'an executable file named credentials is refused for its login filename');
      const execControl = path.join(tempRoot, 'exec-control', 'engine');
      fs.mkdirSync(path.dirname(execControl), { recursive: true });
      fs.writeFileSync(execControl, 'engine-bytes', { mode: 0o755 });
      eq(sandbox.stageRuntimeFile({ src: execControl, stageDir: path.join(tempRoot, 'stage-e'), name: 'engine' }),
        path.join(tempRoot, 'stage-e', 'engine'), 'an executable file with a plain name still stages');
    }

    // The prepared /etc: generated passwd/group, empty resolv.conf, host
    // entries copied — and nothing else (no shadow, no wholesale copy).
    {
      const etc = sandbox.prepareEtcDir(path.join(tempRoot, 'etc-check')).dir;
      const passwd = fs.readFileSync(path.join(etc, 'passwd'), 'utf8');
      ok(/root:x:0:0/.test(passwd), 'generated passwd has root');
      ok(!passwd.includes(':x:0:0:root:/root'), 'generated passwd is not the host’s');
      eq(fs.readFileSync(path.join(etc, 'resolv.conf'), 'utf8'), '', 'resolv.conf is empty');
      ok(fs.existsSync(path.join(etc, 'nsswitch.conf')), 'nsswitch.conf is copied from the host');
      ok(!fs.existsSync(path.join(etc, 'shadow')), 'shadow is not copied');
      ok(!fs.existsSync(path.join(etc, 'sudoers')), 'sudoers is not copied');
    }

    // prepareEtcDir walks entries item by item: a dangling link and a link
    // whose target leaves /etc and the allowed system roots are skipped, an
    // in-allowlist link is RECREATED as a symlink to its resolved target
    // (never a content copy — gcc through /etc/alternatives/cc needs the
    // link), and one bad entry never stops the rest (fake host roots, never
    // the real /etc).
    {
      const realRoot = fs.realpathSync(tempRoot);
      const fakeEtc = path.join(realRoot, 'fake-etc');
      const fakeSys = path.join(realRoot, 'fake-sys');
      const outside = path.join(realRoot, 'outside-secret');
      fs.mkdirSync(fakeEtc, { recursive: true });
      fs.mkdirSync(fakeSys, { recursive: true });
      fs.writeFileSync(outside, 'must-not-enter');
      fs.writeFileSync(path.join(fakeEtc, 'hosts'),
        '10.23.45.67 internal-host.example\n127.0.0.1 localhost\n');
      fs.symlinkSync(path.join(realRoot, 'gone'), path.join(fakeEtc, 'localtime'));
      fs.symlinkSync(outside, path.join(fakeEtc, 'nsswitch.conf'));
      fs.symlinkSync(path.join(fakeSys, 'zone'), path.join(fakeEtc, 'ld.so.cache'));
      fs.writeFileSync(path.join(fakeSys, 'zone'), 'zone-bytes');
      const built = sandbox.prepareEtcDir(path.join(realRoot, 'etc-fake'), {
        etcRoot: fakeEtc,
        allowedRoots: [fakeEtc, fakeSys],
      });
      ok(fs.existsSync(path.join(built.dir, 'hosts')), 'generated hosts exists');
      eq(fs.readFileSync(path.join(built.dir, 'hosts'), 'utf8'),
        '127.0.0.1 localhost\n::1 localhost\n',
        'generated hosts is only the two localhost lines, never the host file');
      ok(!fs.readFileSync(path.join(built.dir, 'hosts'), 'utf8').includes('internal-host.example'),
        'generated hosts drops the host file\'s other lines');
      ok(!fs.readFileSync(path.join(built.dir, 'hosts'), 'utf8').includes('10.23.45.67'),
        'generated hosts carries no internal address from the host file');
      ok(!built.copied.includes('hosts'), 'hosts is generated, not listed among host copies');
      ok(!fs.existsSync(path.join(built.dir, 'localtime')), 'dangling link is skipped');
      ok(!fs.existsSync(path.join(built.dir, 'nsswitch.conf')), 'link to outside the allowlist is skipped');
      ok(fs.lstatSync(path.join(built.dir, 'ld.so.cache')).isSymbolicLink(),
        'link inside an allowed root is recreated as a symlink, not a content copy');
      eq(fs.readlinkSync(path.join(built.dir, 'ld.so.cache')), path.join(fakeSys, 'zone'),
        'the recreated link points at the resolved in-allowlist target');
      eq(fs.readFileSync(path.join(built.dir, 'ld.so.cache'), 'utf8'), 'zone-bytes', 'the recreated link resolves to the target content');
      ok(built.copied.includes('ld.so.cache'), 'copied lists the kept entries');
      ok(!built.copied.includes('localtime') && !built.copied.includes('nsswitch.conf'), 'copied omits skipped entries');
      ok(fs.existsSync(path.join(built.dir, 'passwd')), 'generated passwd survives bad links');
    }

    // prepareEtcDir: real-path check on EVERY item (a symlinked parent hides
    // the real target), plus ancestor-cycle guards. A link to `.` or `..`
    // inside ssl/certs, two dirs pointing at each other, and ssl itself
    // pointing outside the allowlist (with a certs dir on the far side) must
    // all be skipped without recursing forever or dragging same-level items
    // across the allowlist.
    {
      const realRoot = fs.realpathSync(tempRoot);
      const fakeEtc2 = path.join(realRoot, 'fake-etc2');
      const outsideDir = path.join(realRoot, 'outside-dir');
      fs.mkdirSync(path.join(fakeEtc2, 'ssl', 'certs'), { recursive: true });
      fs.mkdirSync(path.join(outsideDir, 'certs'), { recursive: true });
      fs.writeFileSync(path.join(fakeEtc2, 'ssl', 'certs', 'good.crt'), 'good-cert');
      fs.writeFileSync(path.join(fakeEtc2, 'ssl', 'certs', 'sibling.crt'), 'sibling-cert');
      fs.symlinkSync('.', path.join(fakeEtc2, 'ssl', 'certs', 'self-link'));
      fs.symlinkSync('..', path.join(fakeEtc2, 'ssl', 'certs', 'parent-link'));
      fs.writeFileSync(path.join(outsideDir, 'certs', 'outside.crt'), 'outside-cert');
      const built2 = sandbox.prepareEtcDir(path.join(realRoot, 'etc-fake2'), {
        etcRoot: fakeEtc2,
        allowedRoots: [fakeEtc2],
      });
      ok(fs.existsSync(path.join(built2.dir, 'ssl', 'certs', 'good.crt')), 'cert inside ssl/certs is copied');
      ok(!fs.existsSync(path.join(built2.dir, 'ssl', 'certs', 'self-link')), 'link to . inside ssl/certs is skipped');
      ok(!fs.existsSync(path.join(built2.dir, 'ssl', 'certs', 'parent-link')), 'link to .. inside ssl/certs is skipped');
      ok(!fs.existsSync(path.join(built2.dir, 'ssl', 'certs', 'self-link', 'good.crt')), 'self link does not re-copy siblings');
      ok(!fs.existsSync(path.join(built2.dir, 'ssl', 'certs', 'parent-link', 'certs')), 'parent link does not re-copy the parent tree');
      ok(!fs.existsSync(path.join(built2.dir, 'outside.crt')), 'outside file never enters through ssl/certs');

      const pairEtc = path.join(realRoot, 'fake-etc-pair');
      fs.mkdirSync(path.join(pairEtc, 'ld.so.conf.d'), { recursive: true });
      fs.mkdirSync(path.join(pairEtc, 'alternatives'), { recursive: true });
      fs.writeFileSync(path.join(pairEtc, 'ld.so.conf.d', 'conf'), 'conf-bytes');
      fs.symlinkSync(path.join(pairEtc, 'alternatives'), path.join(pairEtc, 'ld.so.conf.d', 'to-alt'));
      fs.symlinkSync(path.join(pairEtc, 'ld.so.conf.d'), path.join(pairEtc, 'alternatives', 'to-conf'));
      const builtPair = sandbox.prepareEtcDir(path.join(realRoot, 'etc-fake-pair'), {
        etcRoot: pairEtc,
        allowedRoots: [pairEtc],
      });
      ok(fs.existsSync(path.join(builtPair.dir, 'ld.so.conf.d', 'conf')), 'mutual-link pair keeps the real file');
      ok(fs.lstatSync(path.join(builtPair.dir, 'ld.so.conf.d', 'to-alt')).isSymbolicLink(),
        'mutual link into an allowed dir is recreated as a link');
      ok(fs.lstatSync(path.join(builtPair.dir, 'alternatives', 'to-conf')).isSymbolicLink(),
        'the reverse mutual link is recreated as a link too');
      ok(fs.existsSync(path.join(builtPair.dir, 'ld.so.conf.d', 'to-alt', 'to-conf', 'conf')),
        'mutually pointing dirs are links, never re-walked as trees');

      const sslEtc = path.join(realRoot, 'fake-etc-ssl-out');
      fs.mkdirSync(sslEtc, { recursive: true });
      fs.symlinkSync(outsideDir, path.join(sslEtc, 'ssl'));
      const builtSsl = sandbox.prepareEtcDir(path.join(realRoot, 'etc-fake-ssl-out'), {
        etcRoot: sslEtc,
        allowedRoots: [sslEtc],
      });
      ok(!fs.existsSync(path.join(builtSsl.dir, 'ssl', 'certs', 'outside.crt')), 'ssl symlink to outside the allowlist carries nothing in');
      ok(!fs.existsSync(path.join(builtSsl.dir, 'ssl')), 'ssl symlink to outside the allowlist is not copied');
      ok(!builtSsl.copied.includes('ssl/certs'), 'copied omits the out-of-allowlist ssl tree');
    }

    // A copied host entry that carries an internal address must stop the exam
    // (fake host etc, never the real one): ld.so.conf.d and alternatives are
    // copied host trees, so an internal address in either aborts prepareEtcDir
    // and the error names only the file, never the address.
    {
      const realRoot = fs.realpathSync(tempRoot);
      const scanEtc = path.join(realRoot, 'fake-etc-scan');
      fs.mkdirSync(path.join(scanEtc, 'ld.so.conf.d'), { recursive: true });
      fs.writeFileSync(path.join(scanEtc, 'ld.so.conf.d', 'internal.conf'),
        '/opt/lib\n# proxy 192.168.10.20\n');
      fs.writeFileSync(path.join(scanEtc, 'nsswitch.conf'), 'hosts: files dns\n');
      let scanErr = null;
      try {
        sandbox.prepareEtcDir(path.join(realRoot, 'etc-scan'), {
          etcRoot: scanEtc, allowedRoots: [scanEtc],
        });
      } catch (e) { scanErr = e; }
      ok(scanErr instanceof Error, 'internal address in a copied entry stops prepareEtcDir');
      ok(scanErr && scanErr.message.includes('internal.conf'), 'scan error names the offending file');
      ok(scanErr && !scanErr.message.includes('192.168.10.20'),
        'scan error never leaks the internal address');
      ok(scanErr && !scanErr.message.includes('/opt/lib'),
        'scan error never leaks the file content');

      const altEtc = path.join(realRoot, 'fake-etc-scan-alt');
      fs.mkdirSync(path.join(altEtc, 'alternatives'), { recursive: true });
      fs.writeFileSync(path.join(altEtc, 'alternatives', 'linker'), '172.16.4.9\n');
      let altErr = null;
      try {
        sandbox.prepareEtcDir(path.join(realRoot, 'etc-scan-alt'), {
          etcRoot: altEtc, allowedRoots: [altEtc],
        });
      } catch (e) { altErr = e; }
      ok(altErr instanceof Error, '172.16 address in alternatives stops prepareEtcDir');
      ok(altErr && altErr.message.includes('linker'), 'alternatives scan error names the file');
      ok(altErr && !altErr.message.includes('172.16.4.9'), 'alternatives scan error leaks no address');

      const cgNatEtc = path.join(realRoot, 'fake-etc-scan-cgnat');
      fs.mkdirSync(path.join(cgNatEtc, 'ld.so.conf.d'), { recursive: true });
      fs.writeFileSync(path.join(cgNatEtc, 'ld.so.conf.d', 'cgnat.conf'), '100.127.0.1\n');
      let cgErr = null;
      try {
        sandbox.prepareEtcDir(path.join(realRoot, 'etc-scan-cgnat'), {
          etcRoot: cgNatEtc, allowedRoots: [cgNatEtc],
        });
      } catch (e) { cgErr = e; }
      ok(cgErr instanceof Error, '100.64-100.127 address stops prepareEtcDir');
      ok(cgErr && cgErr.message.includes('cgnat.conf'), 'cgnat scan error names the file');
      ok(cgErr && !cgErr.message.includes('100.127.0.1'), 'cgnat scan error leaks no address');

      // A clean fake host etc (no internal address) still prepares fine, and
      // public / loopback addresses do not trip the scan.
      const cleanEtc = path.join(realRoot, 'fake-etc-clean');
      fs.mkdirSync(path.join(cleanEtc, 'ld.so.conf.d'), { recursive: true });
      fs.writeFileSync(path.join(cleanEtc, 'ld.so.conf.d', 'ok.conf'),
        '/usr/lib\n# 8.8.8.8 and 127.0.0.1 are fine\n');
      const builtClean = sandbox.prepareEtcDir(path.join(realRoot, 'etc-clean'), {
        etcRoot: cleanEtc, allowedRoots: [cleanEtc],
      });
      ok(fs.existsSync(path.join(builtClean.dir, 'ld.so.conf.d', 'ok.conf')),
        'clean copied entry passes the internal-address scan');

      // A prepared /etc file that cannot be read must stop the exam too —
      // an unreadable file is a blind spot, not a pass. Inject the read
      // failure (never rely on file permissions) so the error names only
      // the file, never its content or an address.
      let unreadErr = null;
      try {
        sandbox.prepareEtcDir(path.join(realRoot, 'etc-unreadable'), {
          etcRoot: cleanEtc, allowedRoots: [cleanEtc],
          readFileSync: (p) => {
            if (String(p).endsWith('ok.conf')) {
              const err = new Error('injected read failure');
              err.code = 'EACCES';
              throw err;
            }
            return fs.readFileSync(p);
          },
        });
      } catch (e) { unreadErr = e; }
      ok(unreadErr instanceof Error, 'unreadable prepared /etc file stops prepareEtcDir');
      ok(unreadErr && unreadErr.message.includes('ok.conf'), 'unreadable-file error names the file');
      ok(unreadErr && !unreadErr.message.includes('8.8.8.8'),
        'unreadable-file error leaks no address');
      ok(unreadErr && !unreadErr.message.includes('/usr/lib'),
        'unreadable-file error leaks no file content');

      // The same fail-closed rule at the scan entry itself: injected read
      // failure on one existing prepared file throws naming only that file,
      // regardless of walk order (only ok.conf is made unreadable).
      let directErr = null;
      try {
        sandbox.assertNoInternalAddresses(builtClean.dir, {
          readFileSync: (p) => {
            if (String(p).endsWith('ok.conf')) throw new Error('injected');
            return fs.readFileSync(p);
          },
        });
      } catch (e) { directErr = e; }
      ok(directErr instanceof Error, 'assertNoInternalAddresses throws on injected read failure');
      ok(directErr && directErr.message.includes('ok.conf'),
        'direct scan error names the unreadable file');
      ok(directErr && !directErr.message.includes('8.8.8.8'),
        'direct scan error leaks no address or content');
    }

    // Mount list: neither /usr/local nor the whole host /etc is ever bound
    // (the sandbox sees only the prepared per-file /etc copy).
    {
      const mounts = sandbox.baseMountArgs({ etcDir: path.join(tempRoot, 'etc-mountcheck') });
      ok(!mounts.includes('/usr/local'), 'mount list has no /usr/local entry');
      ok(!mounts.some((a, i) => a === '--ro-bind' && mounts[i + 1] === '/etc' && mounts[i + 2] === '/etc'),
        'mount list never binds the whole host /etc');
      ok(!mounts.some((a, i) => a === '--ro-bind' && mounts[i + 1] === '/usr' && mounts[i + 2] === '/usr'),
        'mount list never binds /usr wholesale');
    }

    // Host proxy anthropic service: strips the fake key, injects the real bearer host-side.
    const seen = [];
    const upstream = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        seen.push({ headers: req.headers, url: req.url, body: Buffer.concat(chunks).toString() });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true}');
      });
    });
    await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
    const real = 'fake-marker-anthropic-test';
    const root = fs.mkdtempSync(path.join(tempRoot, 'px-'));
    const proxy = sandbox.startHostProxy({
      rootDir: root,
      service: 'anthropic',
      upstream: `http://127.0.0.1:${upstream.address().port}`,
      key: real,
      env: {},
    });
    const call = (key) => new Promise((resolve) => {
      const req = http.request({
        socketPath: proxy.socketPath,
        method: 'POST',
        path: '/v1/messages',
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
      });
      req.on('error', (e) => resolve({ status: 0, error: e.message }));
      req.end('{"model":"m"}');
    });
    const good = await call(proxy.fakeKey);
    eq(good.status, 200, 'proxy accepts the fake key');
    eq(seen.length, 1, 'one upstream request');
    eq(seen[0].headers.authorization, `Bearer ${real}`, 'upstream received the real bearer');
    ok(!JSON.stringify(seen[0]).includes(proxy.fakeKey), 'fake key is not forwarded upstream');
    const bad = await call('wrong-key');
    eq(bad.status, 401, 'proxy rejects a wrong fake key');
    eq(seen.length, 1, 'wrong key never reaches upstream');
    proxy.stop();

    // No-auth tokenless upstream: fake key is required locally, no authorization upstream.
    const root2 = fs.mkdtempSync(path.join(tempRoot, 'px2-'));
    const proxy2 = sandbox.startHostProxy({
      rootDir: root2,
      service: 'anthropic',
      upstream: `http://127.0.0.1:${upstream.address().port}`,
      key: '',
      noAuth: true,
      env: {},
    });
    const noauth = await new Promise((resolve) => {
      const req = http.request({
        socketPath: proxy2.socketPath,
        method: 'POST',
        path: '/v1/messages',
        headers: { authorization: `Bearer ${proxy2.fakeKey}` },
      }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
      req.on('error', () => resolve(0));
      req.end('{}');
    });
    eq(noauth, 200, 'no-auth proxy accepts the sandbox fake key');
    const last = seen[seen.length - 1];
    eq(last.headers.authorization, undefined, 'no-auth upstream gets no bearer');
    proxy2.stop();
    upstream.close();
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
  process.stdout.write(`PASS exam-sandbox ${n}\n`);
}

main().catch((error) => {
  process.stderr.write(`${error.stack || error}\n`);
  process.exit(1);
});
