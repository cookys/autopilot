'use strict';
// Tests for scripts/lib/chain-command.js and the hook-harness-matrix caller (BL-0241, g1 class A).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { parseChainCommand, unwrapHookCommand } = require('./chain-command.js');

const REPO = path.resolve(__dirname, '..', '..');

test('plain, quoted and escaped script paths parse to the same ordered members', () => {
  const want = { members: ['intent-capture', 'audit-log', 'log-error'] };
  assert.deepEqual(parseChainCommand('node ${CLAUDE_PLUGIN_ROOT}/hooks/post-tool-chain.js intent-capture audit-log log-error'), want);
  assert.deepEqual(parseChainCommand('node "/tmp/my dir/post-tool-chain.js" intent-capture audit-log log-error'), want);
  assert.deepEqual(parseChainCommand("node '/tmp/post-tool-chain.js' intent-capture 'audit-log' log-error"), want);
  assert.deepEqual(parseChainCommand('node /tmp/my\\ dir/post-tool-chain.js intent-capture audit-log log-error'), want);
  assert.deepEqual(parseChainCommand('node --no-warnings /x/post-tool-chain.js intent-capture audit-log log-error'), want);
});

test('other commands return null (the chain is recognised by the executed script, not by a substring)', () => {
  assert.equal(parseChainCommand('node ${CLAUDE_PLUGIN_ROOT}/hooks/reload-watch.js'), null);
  assert.equal(parseChainCommand('node /x/opt-in-multiplexer.js PostToolUse'), null);
  assert.equal(parseChainCommand('node /x/audit-log.js post-tool-chain.js'), null);
  assert.equal(parseChainCommand(''), null);
});

test('negative: a chain command that cannot be read with certainty throws, never defaults', () => {
  assert.throws(() => parseChainCommand('node "/tmp/post-tool-chain.js intent-capture'), /cannot be parsed/);
  assert.throws(() => parseChainCommand('node /x/post-tool-chain.js'), /names no members/);
  assert.throws(() => parseChainCommand('node /x/post-tool-chain.js intent-capture; echo x'), /shell syntax/);
  assert.throws(() => parseChainCommand('node /x/post-tool-chain.js intent-capture | cat'), /shell syntax/);
  assert.throws(() => parseChainCommand('node /x/post-tool-chain.js ../evil'), /not a hook stem/);
});

function sandbox(command) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'chain-cmd-'));
  fs.mkdirSync(path.join(d, 'hooks'));
  fs.mkdirSync(path.join(d, 'platforms/codex/hooks'), { recursive: true });
  const wiring = { hooks: { PostToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command }, { type: 'command', command: 'node /x/hooks/reload-watch.js' }] }] } };
  fs.writeFileSync(path.join(d, 'hooks/hooks.json'), JSON.stringify(wiring));
  fs.writeFileSync(path.join(d, 'platforms/codex/hooks/hooks.json'), JSON.stringify({ hooks: {} }));
  return d;
}

test('hook-harness-matrix: a quoted chain path credits only the named members (the old regex fell back to all five)', () => {
  const d = sandbox('node "/tmp/post-tool-chain.js" intent-capture');
  const r = spawnSync('node', [path.join(REPO, 'scripts/hook-harness-matrix.js'), '--repo', d], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /\| `intent-capture` \| PostToolUse/);
  assert.match(r.stdout, /\| `reload-watch` \| PostToolUse/); // registered directly in the sandbox
  assert.doesNotMatch(r.stdout, /`audit-log`/); // not named, so not credited
  assert.doesNotMatch(r.stdout, /`failure-escalation`/);
});

test('hook-harness-matrix: an unparseable chain command exits non-zero instead of defaulting', () => {
  const d = sandbox('node "/tmp/post-tool-chain.js intent-capture');
  const r = spawnSync('node', [path.join(REPO, 'scripts/hook-harness-matrix.js'), '--repo', d], { encoding: 'utf8' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /cannot be parsed/);
});

test('M0: a stop-aggregator registration parses to its ordered members and is tagged chain: stop-aggregator', () => {
  assert.deepEqual(
    parseChainCommand('node ${CLAUDE_PLUGIN_ROOT}/hooks/stop-aggregator.js native-msg-record pm-intake-b'),
    { members: ['native-msg-record', 'pm-intake-b'], chain: 'stop-aggregator' },
  );
  // negative control: it is recognised by the executed script, not by a substring; an unreadable or empty registration throws
  assert.equal(parseChainCommand('node /x/audit-log.js stop-aggregator.js'), null);
  assert.throws(() => parseChainCommand('node /x/stop-aggregator.js'), /names no members/);
  assert.throws(() => parseChainCommand('node /x/stop-aggregator.js a; b'), /shell syntax/);
});

test('unwraps fleet hook commands', () => {
  assert.equal(unwrapHookCommand('sh ${CLAUDE_PLUGIN_ROOT}/hooks/fleet-hook-run.sh guard'), 'node ${CLAUDE_PLUGIN_ROOT}/hooks/guard.js');
  assert.equal(unwrapHookCommand('sh "/opt/plugin/hooks/fleet-hook-run.sh" guard-1 a "b c"'), 'node "/opt/plugin/hooks/guard-1.js" a "b c"');
  assert.equal(unwrapHookCommand('sh hooks/fleet-hook-run.sh foo_bar'), 'node hooks/foo_bar.js');
  assert.equal(unwrapHookCommand('echo sh x/hooks/fleet-hook-run.sh foo'), 'echo sh x/hooks/fleet-hook-run.sh foo');
  assert.equal(unwrapHookCommand('sh hooks/fleet-hook-run.sh invalid.name'), 'sh hooks/fleet-hook-run.sh invalid.name');
  assert.equal(unwrapHookCommand(null), '');
});

test('hookcut A3: unwraps the direct fleet-hookq registrations to their node fallback', () => {
  // the exact registered shapes from hooks/hooks.json
  assert.equal(
    unwrapHookCommand('q="${FLEET_HOOKQ_BIN:-$HOME/.local/share/fleet/current/bin/fleet-hookq}"; "$q" post-tool-chain --pre opt-in-multiplexer lease-progress-emit'),
    'node ${CLAUDE_PLUGIN_ROOT}/hooks/post-tool-chain.js --pre opt-in-multiplexer lease-progress-emit',
  );
  assert.equal(
    unwrapHookCommand('q="${FLEET_HOOKQ_BIN:-$HOME/.local/share/fleet/current/bin/fleet-hookq}"; "$q" bash-test-timeout-guard'),
    'node ${CLAUDE_PLUGIN_ROOT}/hooks/bash-test-timeout-guard.js',
  );
  assert.equal(
    unwrapHookCommand('q="${FLEET_HOOKQ_BIN:-$HOME/.local/share/fleet/current/bin/fleet-hookq}"; "$q" no-op-rerun-guard'),
    'node ${CLAUDE_PLUGIN_ROOT}/hooks/no-op-rerun-guard.js',
  );
  // negative controls: a different binary is not the fleet client, and a malformed shape is left alone
  assert.equal(unwrapHookCommand('q="/x/other-bin"; "$q" guard extra'), 'q="/x/other-bin"; "$q" guard extra');
  assert.equal(unwrapHookCommand('q="${FLEET_HOOKQ_BIN:-$HOME/.local/share/fleet/current/bin/fleet-hookq}"; "$q" invalid.name'), 'q="${FLEET_HOOKQ_BIN:-$HOME/.local/share/fleet/current/bin/fleet-hookq}"; "$q" invalid.name');
  assert.equal(unwrapHookCommand('echo q="$HOME/x"; "$q" guard'), 'echo q="$HOME/x"; "$q" guard');
});

test('unwraps the pure-sh prefilters in front of their .js hooks', () => {
  assert.equal(unwrapHookCommand('sh ${CLAUDE_PLUGIN_ROOT}/hooks/dirty-protected-paths.sh'), 'node ${CLAUDE_PLUGIN_ROOT}/hooks/dirty-protected-paths.js');
  assert.equal(unwrapHookCommand('sh "/opt/plugin/hooks/dirty-protected-paths.sh"'), 'node "/opt/plugin/hooks/dirty-protected-paths.js"');
  assert.equal(unwrapHookCommand('sh hooks/dirty-protected-paths.sh'), 'node hooks/dirty-protected-paths.js');
  assert.equal(unwrapHookCommand('sh ${CLAUDE_PLUGIN_ROOT}/hooks/stop-aggregator-prefilter.sh native-msg-record pm-intake-b'), 'node ${CLAUDE_PLUGIN_ROOT}/hooks/stop-aggregator.js native-msg-record pm-intake-b');
  // negative controls: an unrelated .sh is not a prefilter unwrap, and the prefilter name alone in a non-sh
  // command is not a prefilter unwrap either
  assert.equal(unwrapHookCommand('sh ${CLAUDE_PLUGIN_ROOT}/hooks/other-gate.sh'), 'sh ${CLAUDE_PLUGIN_ROOT}/hooks/other-gate.sh');
  assert.equal(unwrapHookCommand('bash hooks/dirty-protected-paths.sh'), 'bash hooks/dirty-protected-paths.sh');
});

test('--parallel is a mode flag, not a member', () => {
  assert.deepEqual(parseChainCommand('node /x/post-tool-chain.js --parallel intent-capture reload-watch'), { members: ['intent-capture', 'reload-watch'], parallel: true });
  assert.throws(() => parseChainCommand('node /x/post-tool-chain.js --parallel'), /names no members/);
});
