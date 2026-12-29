#!/usr/bin/env node
'use strict';

process.env.AUTOPILOT_WRITE_OUTBOX = '0'; // these suites assert the synchronous send; the outbox path is fleet-write-outbox.test.js
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const HOOK_PATH = path.join(__dirname, 'subagent-fleet-task.js');
const TASK_ID = '01M7R609WK44HJP629E6C93Q9N';
const ENV_TASK_ID = '01M9DV1DPSK0MBYCGXGJ3HC87B';

function hookEnv(stub, extra = {}) {
  const env = { ...process.env, FLEET_BIN: stub, ...extra };
  if (!Object.prototype.hasOwnProperty.call(extra, 'AUTOPILOT_FLEET_TASK')) delete env.AUTOPILOT_FLEET_TASK;
  return env;
}

function withStub(exitCode = 0, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'subagent-fleet-task-test-'));
  const argvLog = path.join(dir, 'fleet-argv.log');
  const stub = path.join(dir, 'fleet');
  fs.writeFileSync(
    stub,
    `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${argvLog}"\nexit ${exitCode}\n`,
    { mode: 0o755 },
  );
  try {
    return fn({ dir, argvLog, stub });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const SHA = 'a'.repeat(40);

function writeAgentTranscript(subagentsDir, agentId, firstUserText, finalText = 'working') {
  fs.mkdirSync(subagentsDir, { recursive: true });
  const lines = [
    JSON.stringify({ type: 'user', message: { content: firstUserText } }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: finalText }] } }),
  ];
  fs.writeFileSync(path.join(subagentsDir, `agent-${agentId}.jsonl`), lines.join('\n') + '\n');
}

test('SubagentStop writes stopped progress line when first user message has Fleet-Task', () => {
  withStub(0, ({ dir, argvLog, stub }) => {
    const sid = 'sess-stop-1';
    const mainTp = path.join(dir, `${sid}.jsonl`);
    fs.writeFileSync(mainTp, '');
    writeAgentTranscript(path.join(dir, sid, 'subagents'), 'agent-xyz', `Engine: claude/sonnet\nRole: implementer\nFleet-Task: ${TASK_ID}\nDo work.`, SHA);

    const r = spawnSync('node', [HOOK_PATH], {
      input: JSON.stringify({
        hook_event_name: 'SubagentStop',
        session_id: sid,
        agent_id: 'agent-xyz',
        transcript_path: mainTp,
      }),
      env: { ...process.env, FLEET_BIN: stub },
      encoding: 'utf8',
    });
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
    const log = fs.readFileSync(argvLog, 'utf8');
    assert.equal(log.trim().split('\n').length, 1);
    // The writeback body goes through shortHex (scripts/lib/fleet-task.js): fleet refuses any body
    // carrying a 32+ hex run as a secret (long_hex_run), so the 40-hex sha reaches fleet truncated
    // to its first 16 chars. Truncation is pinned by scripts/lib/fleet-task.test.js; what this test
    // still guards is that the sha came from the transcript's last assistant line.
    assert.match(log, new RegExp(`^task update ${TASK_ID} \\[dispatch:implementer\\] agent-xyz stopped sha=${SHA.slice(0, 16)} log=\\S*agent-agent-xyz\\.jsonl$`, 'm'));
  });
});

test('PostToolUse(TaskStop) writes cancelled progress line for bound subagent and ignores non-subagent', () => {
  withStub(0, ({ dir, argvLog, stub }) => {
    const sid = 'sess-cancel-1';
    const mainTp = path.join(dir, `${sid}.jsonl`);
    fs.writeFileSync(mainTp, '');
    writeAgentTranscript(path.join(dir, sid, 'subagents'), 'sub-11', `Engine: claude/sonnet\nFleet-Task: ${TASK_ID}\n`);

    const r1 = spawnSync('node', [HOOK_PATH], {
      input: JSON.stringify({
        hook_event_name: 'PostToolUse',
        tool_name: 'TaskStop',
        session_id: sid,
        transcript_path: mainTp,
        tool_input: { task_id: 'sub-11' },
      }),
      env: { ...process.env, FLEET_BIN: stub },
      encoding: 'utf8',
    });
    assert.equal(r1.status, 0);
    assert.equal(r1.stdout, '');

    const r2 = spawnSync('node', [HOOK_PATH], {
      input: JSON.stringify({
        hook_event_name: 'PostToolUse',
        tool_name: 'TaskStop',
        session_id: sid,
        transcript_path: mainTp,
        tool_input: { task_id: 'bash-bg-99' },
      }),
      env: { ...process.env, FLEET_BIN: stub },
      encoding: 'utf8',
    });
    assert.equal(r2.status, 0);

    const lines = fs.readFileSync(argvLog, 'utf8').trim().split('\n').filter((l) => l.startsWith('task '));
    assert.equal(lines.length, 1);
    assert.match(lines[0], new RegExp(`^task update ${TASK_ID} \\[dispatch:subagent\\] sub-11 cancelled sha=- log=\\S+$`));
  });
});

test('SubagentStop without Fleet-Task writes nothing and fleet failure stays fail-open', () => {
  withStub(3, ({ dir, argvLog, stub }) => {
    const sid = 'sess-fail-1';
    const subTp = path.join(dir, 'subagents', 'agent-no-task.jsonl');
    writeAgentTranscript(path.join(dir, 'subagents'), 'no-task', 'Explore something without Fleet-Task');

    const r1 = spawnSync('node', [HOOK_PATH], {
      input: JSON.stringify({
        hook_event_name: 'SubagentStop',
        session_id: sid,
        agent_id: 'no-task',
        transcript_path: subTp,
      }),
      env: hookEnv(stub),
      encoding: 'utf8',
    });
    assert.equal(r1.status, 0);
    assert.equal(fs.existsSync(argvLog), false);

    writeAgentTranscript(path.join(dir, 'subagents'), 'with-task', `Fleet-Task: ${TASK_ID}\n`);
    const r2 = spawnSync('node', [HOOK_PATH], {
      input: JSON.stringify({
        hook_event_name: 'SubagentStop',
        session_id: sid,
        agent_id: 'with-task',
        transcript_path: path.join(dir, 'subagents', 'agent-with-task.jsonl'),
      }),
      env: { ...process.env, FLEET_BIN: stub },
      encoding: 'utf8',
    });
    assert.equal(r2.status, 0);
    assert.equal(r2.stdout, '');
  });
});

test('P5: PostToolUse(Agent) at launch writes nothing', () => {
  withStub(0, ({ dir, argvLog, stub }) => {
    const sid = 'sess-launch-1';
    const mainTp = path.join(dir, `${sid}.jsonl`);
    fs.writeFileSync(mainTp, '');
    writeAgentTranscript(path.join(dir, sid, 'subagents'), 'sub-l', `Fleet-Task: ${TASK_ID}\n`);
    const r = spawnSync('node', [HOOK_PATH], {
      input: JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'Agent', session_id: sid, transcript_path: mainTp,
        tool_input: { prompt: `Fleet-Task: ${TASK_ID}` }, tool_response: { agentId: 'sub-l' } }),
      env: { ...process.env, FLEET_BIN: stub }, encoding: 'utf8',
    });
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
    assert.equal(fs.existsSync(argvLog), false);
  });
});

test('P5: brief without Fleet-Task falls back to the session marker fleet_task_id', () => {
  withStub(0, ({ dir, argvLog, stub }) => {
    const sid = 'sess-marker-1';
    const markers = path.join(dir, 'markers');
    fs.mkdirSync(markers, { recursive: true });
    fs.writeFileSync(path.join(markers, `${sid}.json`), JSON.stringify({
      level: 'l3', expires_at: new Date(Date.now() + 3600e3).toISOString(), fleet_task_id: TASK_ID,
    }));
    const mainTp = path.join(dir, `${sid}.jsonl`);
    fs.writeFileSync(mainTp, '');
    writeAgentTranscript(path.join(dir, sid, 'subagents'), 'mk-1', 'Engine: sonnet\nRole: reviewer\nno task here');
    const r = spawnSync('node', [HOOK_PATH], {
      input: JSON.stringify({ hook_event_name: 'SubagentStop', session_id: sid, agent_id: 'mk-1', transcript_path: mainTp }),
      env: hookEnv(stub, { AUTOPILOT_SESSION_MODE_DIR: markers }), encoding: 'utf8',
    });
    assert.equal(r.status, 0);
    assert.match(fs.readFileSync(argvLog, 'utf8'), new RegExp(`^task update ${TASK_ID} \\[dispatch:reviewer\\] mk-1 stopped sha=- log=`, 'm'));
  });
});

test('brief without Fleet-Task inherits a valid AUTOPILOT_FLEET_TASK', () => {
  withStub(0, ({ dir, argvLog, stub }) => {
    const sid = 'sess-env-1';
    const mainTp = path.join(dir, `${sid}.jsonl`);
    fs.writeFileSync(mainTp, '');
    writeAgentTranscript(path.join(dir, sid, 'subagents'), 'env-1', 'Engine: sonnet\nRole: implementer\nno Fleet-Task line');
    const r = spawnSync('node', [HOOK_PATH], {
      input: JSON.stringify({ hook_event_name: 'SubagentStop', session_id: sid, agent_id: 'env-1', transcript_path: mainTp }),
      env: hookEnv(stub, { AUTOPILOT_FLEET_TASK: ENV_TASK_ID }),
      encoding: 'utf8',
    });
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
    assert.match(fs.readFileSync(argvLog, 'utf8'), new RegExp(`^task update ${ENV_TASK_ID} \\[dispatch:implementer\\] env-1 stopped sha=- log=`, 'm'));
  });
});

test('brief Fleet-Task wins when AUTOPILOT_FLEET_TASK is also set', () => {
  withStub(0, ({ dir, argvLog, stub }) => {
    const sid = 'sess-env-brief';
    const mainTp = path.join(dir, `${sid}.jsonl`);
    fs.writeFileSync(mainTp, '');
    writeAgentTranscript(path.join(dir, sid, 'subagents'), 'both-1', `Role: implementer\nFleet-Task: ${TASK_ID}\n`);
    const r = spawnSync('node', [HOOK_PATH], {
      input: JSON.stringify({ hook_event_name: 'SubagentStop', session_id: sid, agent_id: 'both-1', transcript_path: mainTp }),
      env: hookEnv(stub, { AUTOPILOT_FLEET_TASK: ENV_TASK_ID }),
      encoding: 'utf8',
    });
    assert.equal(r.status, 0);
    const log = fs.readFileSync(argvLog, 'utf8');
    assert.match(log, new RegExp(`^task update ${TASK_ID} \\[dispatch:implementer\\] both-1 stopped sha=- log=`, 'm'));
    assert.equal(log.includes(ENV_TASK_ID), false);
  });
});

test('invalid AUTOPILOT_FLEET_TASK and no brief line writes nothing', () => {
  withStub(0, ({ dir, argvLog, stub }) => {
    const sid = 'sess-env-bad';
    const mainTp = path.join(dir, `${sid}.jsonl`);
    fs.writeFileSync(mainTp, '');
    writeAgentTranscript(path.join(dir, sid, 'subagents'), 'bad-1', 'Role: implementer\nno Fleet-Task line');
    const r = spawnSync('node', [HOOK_PATH], {
      input: JSON.stringify({ hook_event_name: 'SubagentStop', session_id: sid, agent_id: 'bad-1', transcript_path: mainTp }),
      env: hookEnv(stub, { AUTOPILOT_FLEET_TASK: 'not-a-crockford-id' }),
      encoding: 'utf8',
    });
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
    assert.equal(fs.existsSync(argvLog), false);
  });
});

test('P5: fleet stub that sleeps past the timeout -> exit 0, stdout unchanged', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'subagent-fleet-task-sleep-'));
  try {
    const stub = path.join(dir, 'fleet');
    fs.writeFileSync(stub, '#!/usr/bin/env bash\nsleep 3\n', { mode: 0o755 });
    const sid = 'sess-sleep-1';
    const mainTp = path.join(dir, `${sid}.jsonl`);
    fs.writeFileSync(mainTp, '');
    writeAgentTranscript(path.join(dir, sid, 'subagents'), 'sl-1', `Fleet-Task: ${TASK_ID}\n`);
    const t0 = Date.now();
    const r = spawnSync('node', [HOOK_PATH], {
      input: JSON.stringify({ hook_event_name: 'SubagentStop', session_id: sid, agent_id: 'sl-1', transcript_path: mainTp }),
      env: { ...process.env, FLEET_BIN: stub, AUTOPILOT_FLEET_WRITEBACK_TIMEOUT_MS: '300' }, encoding: 'utf8',
    });
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
    assert.ok(Date.now() - t0 < 2500, 'hook returned at the timeout, not after the stub');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('lastShaOf reads only the tail: final assistant sha wins over a >1 MiB-older one', () => {
  withStub(0, ({ dir, argvLog, stub }) => {
    const sid = 'sess-tail-1';
    const mainTp = path.join(dir, `${sid}.jsonl`);
    fs.writeFileSync(mainTp, '');
    const subDir = path.join(dir, sid, 'subagents');
    fs.mkdirSync(subDir, { recursive: true });
    const headSha = 'b'.repeat(40);
    const lines = [
      JSON.stringify({ type: 'user', message: { content: `Engine: claude/sonnet\nRole: implementer\nFleet-Task: ${TASK_ID}\nDo work.` } }),
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: `early ${headSha}` }] } }),
    ];
    // Push the early assistant line more than 1 MiB behind the final one.
    while (Buffer.byteLength(lines.join('\n')) < 1024 * 1024 + 1024) {
      lines.push(JSON.stringify({ type: 'user', message: { content: 'filler filler filler filler' } }));
    }
    lines.push(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: `done ${SHA}` }] } }));
    fs.writeFileSync(path.join(subDir, 'agent-agent-tail.jsonl'), lines.join('\n') + '\n');
    const r = spawnSync('node', [HOOK_PATH], {
      input: JSON.stringify({
        hook_event_name: 'SubagentStop',
        session_id: sid,
        agent_id: 'agent-tail',
        transcript_path: mainTp,
      }),
      encoding: 'utf8',
      env: hookEnv(stub),
    });
    assert.equal(r.status, 0, r.stderr);
    const sent = fs.readFileSync(argvLog, 'utf8');
    assert.match(sent, new RegExp(`sha=${SHA.slice(0, 16)}(\\s|$)`), 'final sha, not the >1 MiB-older one');
    assert.doesNotMatch(sent, new RegExp(`sha=${headSha.slice(0, 16)}(\\s|$)`));
  });
});
