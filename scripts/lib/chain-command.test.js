'use strict';
// Tests for scripts/lib/chain-command.js and the hook-harness-matrix caller (BL-0241, g1 class A).
require('./test-tmp').isolateTmp('cc-');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { parseChainCommand, unwrapHookCommand } = require('./chain-command.js');

const REPO = path.resolve(__dirname, '..', '..');

test('plain, quoted and escaped script paths parse to the same ordered members', () => {
  const want = { members: ['intent-capture', 'reload-watch', 'audit-log'] };
  assert.deepEqual(parseChainCommand('node ${CLAUDE_PLUGIN_ROOT}/hooks/post-tool-chain.js intent-capture reload-watch audit-log'), want);
  assert.deepEqual(parseChainCommand('node "/tmp/my dir/post-tool-chain.js" intent-capture reload-watch audit-log'), want);
  assert.deepEqual(parseChainCommand("node '/tmp/post-tool-chain.js' intent-capture 'reload-watch' audit-log"), want);
  assert.deepEqual(parseChainCommand('node /tmp/my\\ dir/post-tool-chain.js intent-capture reload-watch audit-log'), want);
  assert.deepEqual(parseChainCommand('node --no-warnings /x/post-tool-chain.js intent-capture reload-watch audit-log'), want);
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

test('unwraps direct fleet-hookq registrations that keep the wrapper as fallback', () => {
  const direct = (name, tail = '') => `q="\${FLEET_HOOKQ_BIN:-$HOME/.local/share/fleet/current/bin/fleet-hookq}"; if [ "\${AUTOPILOT_HOOKQ:-1}" = 0 ] || [ "\${FLEET_HOOK_OFF:-}" = 1 ] || [ ! -x "$q" ]; then exec sh \${CLAUDE_PLUGIN_ROOT}/hooks/fleet-hook-run.sh ${name}; fi; p=$(timeout -k 0.2 0.5 "$q" --capabilities </dev/null 2>/dev/null); s=$?; if [ "$s" -ne 0 ]; then export AUTOPILOT_HOOKQ=0; export FLEET_HOOK_RUN_BUDGET_MS=1900; exec sh \${CLAUDE_PLUGIN_ROOT}/hooks/fleet-hook-run.sh ${name}; fi; [ "$p" = wrapper-duties/1 ] || { export AUTOPILOT_HOOKQ=0; exec sh \${CLAUDE_PLUGIN_ROOT}/hooks/fleet-hook-run.sh ${name}; }; i=$(cat; printf .); i=\${i%.}; printf %s "$i" | timeout -k 0.2 1.8 "$q" ${name}${tail}; r=$?; case $r in 0|2) exit $r;; esac; export AUTOPILOT_HOOKQ=0; export FLEET_HOOK_RUN_BUDGET_MS=1900; printf %s "$i" | sh \${CLAUDE_PLUGIN_ROOT}/hooks/fleet-hook-run.sh ${name}`;
  assert.equal(unwrapHookCommand(direct('reload-watch')), 'node ${CLAUDE_PLUGIN_ROOT}/hooks/reload-watch.js');
  assert.equal(unwrapHookCommand(direct('guard', ' extra')), 'node ${CLAUDE_PLUGIN_ROOT}/hooks/guard.js extra');
  assert.equal(unwrapHookCommand('echo q="${FLEET_HOOKQ_BIN:-$HOME/x/fleet-hookq}"; "$q" guard'), 'echo q="${FLEET_HOOKQ_BIN:-$HOME/x/fleet-hookq}"; "$q" guard');
  // negative control: a capability-mismatch fallback via $sh is not the literal sh wrapper; it must not unwrap
  const dollarSh = direct('guard').replace(
    '[ "$p" = wrapper-duties/1 ] || { export AUTOPILOT_HOOKQ=0; exec sh',
    '[ "$p" = wrapper-duties/1 ] || { export AUTOPILOT_HOOKQ=0; exec $sh',
  );
  assert.notEqual(dollarSh, direct('guard'), 'capability-path mutation must change the command');
  assert.equal(unwrapHookCommand(dollarSh), dollarSh, 'negative control: capability fallback via $sh must not unwrap');
  // negative control: a computed prefix via $(...) is not the literal sh wrapper; it must not unwrap
  const computedSh = direct('guard').replace(
    '[ "$p" = wrapper-duties/1 ] || { export AUTOPILOT_HOOKQ=0; exec sh',
    '[ "$p" = wrapper-duties/1 ] || { export AUTOPILOT_HOOKQ=0; exec $(printf ba)sh',
  );
  assert.notEqual(computedSh, direct('guard'), 'computed-prefix mutation must change the command');
  assert.equal(unwrapHookCommand(computedSh), computedSh, 'negative control: capability fallback via $(printf ba)sh must not unwrap');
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

test('strips the inline missing-file let-through guard and unwraps to the bare sh form (01MAKP7V4X40WFAHKSXPHECZT1)', () => {
  // The guard shape is pinned in hooks/hooks.json (the one source): read the real Stop /
  // SubagentStop guard commands from there, never retype them here.
  const hooks = JSON.parse(fs.readFileSync(path.join(REPO, 'hooks', 'hooks.json'), 'utf8')).hooks;
  const guarded = {};
  for (const event of ['Stop', 'SubagentStop']) {
    guarded[event] = [];
    for (const group of hooks[event] || [])
      for (const h of group.hooks || []) if (/^f=/.test(h.command || '')) guarded[event].push(h.command);
  }
  const stem = (c) => c.match(/^f=([^\s;]+)\.sh/)[1].split('/').pop();
  assert.deepEqual(guarded.Stop.map(stem), ['opt-in-multiplexer-stop', 'dirty-protected-paths', 'unmerged-ship-advisory', 'stop-aggregator-prefilter']);
  assert.deepEqual(guarded.SubagentStop.map(stem), ['per-turn-gate-subagent']);
  const byStem = {};
  for (const event of ['Stop', 'SubagentStop']) for (const c of guarded[event]) byStem[stem(c)] = c;
  // each guard unwraps to exactly the node command the bare sh form would have given
  assert.equal(unwrapHookCommand(byStem['opt-in-multiplexer-stop']), 'node ${CLAUDE_PLUGIN_ROOT}/hooks/opt-in-multiplexer.js');
  assert.equal(unwrapHookCommand(byStem['dirty-protected-paths']), 'node ${CLAUDE_PLUGIN_ROOT}/hooks/dirty-protected-paths.js');
  assert.equal(unwrapHookCommand(byStem['unmerged-ship-advisory']), 'node ${CLAUDE_PLUGIN_ROOT}/hooks/unmerged-ship-advisory.js');
  assert.equal(unwrapHookCommand(byStem['stop-aggregator-prefilter']), 'node ${CLAUDE_PLUGIN_ROOT}/hooks/stop-aggregator.js native-msg-record redo-on-reject askpm-remind context-land-gate per-turn-gate');
  assert.equal(unwrapHookCommand(byStem['per-turn-gate-subagent']), 'node ${CLAUDE_PLUGIN_ROOT}/hooks/per-turn-gate.js');
  // and the unwrapped aggregator guard still parses as the chain (its members stay credited)
  assert.deepEqual(
    parseChainCommand(unwrapHookCommand(byStem['stop-aggregator-prefilter'])),
    { members: ['native-msg-record', 'redo-on-reject', 'askpm-remind', 'context-land-gate', 'per-turn-gate'], chain: 'stop-aggregator' },
  );
  // negative control: a mutated guard (the exec target no longer the literal "$f") is not the
  // pinned shape and must NOT be stripped — it is returned as written
  const mutated = byStem['dirty-protected-paths'].replace('; exec sh "$f"', '; exec sh $f');
  assert.notEqual(mutated, byStem['dirty-protected-paths'], 'mutation must change the command');
  assert.equal(unwrapHookCommand(mutated), mutated, 'a mutated guard must not unwrap');
});

test('--parallel is a mode flag, not a member', () => {
  assert.deepEqual(parseChainCommand('node /x/post-tool-chain.js --parallel intent-capture reload-watch'), { members: ['intent-capture', 'reload-watch'], parallel: true });
  assert.throws(() => parseChainCommand('node /x/post-tool-chain.js --parallel'), /names no members/);
});
