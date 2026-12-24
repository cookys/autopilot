'use strict';
process.env.AUTOPILOT_GATE_ASSUME_BLOCK = '1';

// Tests never write the real state dir: the decision log is off unless a test sets its own path.
process.env.AUTOPILOT_HOOK_LOG = process.env.AUTOPILOT_HOOK_LOG || 'off';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const guard = require('./fleet-send-work-order-guard');

// Fixture 2, verbatim (host names already replaced by roles).
const WORK = 'PM（補上一則排程追問，操作員剛說）：……nsys A-r2 現在就跑。唯一要顧的是 10:39 結束的 soak：nsys 如果不用重啟服務，就跟 soak 並行；要重啟的話，就中斷 soak 去跑……開跑時回一行，附 run id。[no-task: 對既有排程的裁示]';
const FACT_FYI = 'PM：好，hook 跑全量。不用等 push……';

function call(tool, content, extra = {}, env = {}) {
  return guard.decide({
    tool_name: tool,
    tool_input: { to: 'ns/hostC/gpu-lead--claude', content, ...extra },
  }, env);
}

test('fixture 2 send with a no-task note is allowed', () => {
  assert.equal(call('mcp__fleet__send', WORK), null);
});

test('fyi true fact report is allowed', () => {
  assert.equal(call('mcp__fleet__send', FACT_FYI, { fyi: true }), null);
});

test('fyi true allows a work order carrying [no-task', () => {
  assert.equal(call('mcp__fleet__send', WORK, { fyi: true }), null);
});

test('fyi true + [no-task + 回報 is allowed', () => {
  assert.equal(call('mcp__fleet__send', '進度同步，請處理完回報。[no-task: quick]', { fyi: true }), null);
  assert.equal(call('mcp__fleet__send', '進度同步，請處理完回報。[NO-TASK: quick]', { fyi: true }), null);
});

test('fyi true + 回報 without [no-task is allowed', () => {
  assert.equal(call('mcp__fleet__send', '剛測完這批數據，晚點補完整回報。', { fyi: true }), null);
});

test('fyi true + [no-task without any work-order phrase is allowed', () => {
  assert.equal(call('mcp__fleet__send', 'FYI 狀態同步而已。[no-task: status]', { fyi: true }), null);
});

test('dispatch of the same text is allowed', () => {
  assert.equal(call('mcp__fleet__dispatch', WORK), null);
});

test('P5: fyi=true send of a work order is allowed', () => {
  assert.equal(call('mcp__fleet__send', '請跑 nsys 這一輪，跑完交件。', { fyi: true }), null);
});

test('P5: task_id header line at top of body counts as task context', () => {
  const body = 'task_id: 01M7RSNEWJ85N4906CNC4Z3QFX\ntag: progress\n' + '請跑 nsys 這一輪。';
  assert.equal(call('mcp__fleet__reply', body, { message_id: 'm1' }), null);
});

test('P5: reply carrying a work order without task context is allowed', () => {
  assert.equal(call('mcp__fleet__reply', '請跑 nsys 這一輪，跑完交件。', { message_id: 'm1' }), null);
});

test('P5: reply that answers a task (task_id field or 26-char id in text) is allowed', () => {
  assert.equal(call('mcp__fleet__reply', '請跑 nsys 這一輪。', { message_id: 'm1', task_id: '01M7RSNEWJ85N4906CNC4Z3QFX' }), null);
  assert.equal(call('mcp__fleet__reply', `請跑 nsys 這一輪。母單 01M7RSNEWJ85N4906CNC4Z3QFX`, { message_id: 'm1' }), null);
});

test('P5: first-person and bare-noun replies are allowed (also fyi)', () => {
  for (const c of ['好的，我現在就跑，跑完回報', 'OK 已修，你可以開跑了', '要你確認的事我寫在 PR', '我去跑 一次，之後給你']) {
    assert.equal(call('mcp__fleet__reply', c, { message_id: 'm1' }), null, c);
    assert.equal(call('mcp__fleet__reply', c, { message_id: 'm1', fyi: true }), null, c);
  }
});

test('P5: imperative replies are allowed', () => {
  for (const c of ['麻煩你修一下 foo.js 然後回我', 'please implement the parser and push']) {
    assert.equal(call('mcp__fleet__reply', c, { message_id: 'm1' }), null, c);
  }
});

test('P5: plain fact reply and fyi reply with only the noun 回報 are allowed', () => {
  assert.equal(call('mcp__fleet__reply', '收到，路徑在 /x'), null);
  assert.equal(call('mcp__fleet__reply', '晚點補完整回報。', { fyi: true }), null);
});

test('a fact question is allowed', () => {
  assert.equal(call('mcp__fleet__send', 'X 的路徑在哪？'), null);
});

test('broadcast to @channel is allowed', () => {
  assert.equal(call('mcp__fleet__send', WORK, { to: '@channel' }), null);
});

test('off switch allows the work order', () => {
  assert.equal(call('mcp__fleet__send', WORK, {}, { AUTOPILOT_SEND_WORK_ORDER_GUARD: 'off' }), null);
});

function transcriptWith(channel) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-guard-tx-'));
  const transcript_path = path.join(dir, 'turn.jsonl');
  const line = JSON.stringify({ type: 'user', message: { role: 'user', content: channel } });
  fs.writeFileSync(transcript_path, `${line}\n`);
  return transcript_path;
}

test('reply to a courier wake is allowed', () => {
  const messageId = '01FAKEWAKE0000000000000001';
  const taskId = '01M7XM2E0WF2NDPPHQ5KA3KBZS';
  const transcript_path = transcriptWith(
    `<channel source="fleet" from="cookys/hostA/courier@gen1" message_id="${messageId}" kind="chat">\nwake\ntask_id: ${taskId}\n</channel>`,
  );
  assert.equal(guard.decide({
    tool_name: 'mcp__fleet__reply',
    transcript_path,
    tool_input: { message_id: messageId, content: '收到' },
  }), null);
});

test('reply to the courier model-reply probe is allowed (the probe expects a reply and retries without one)', () => {
  const messageId = 'model-probe-autopilot--claude-1795391717341';
  const transcript_path = transcriptWith(
    `<channel source="fleet" from="cookys/hostA/courier" message_id="${messageId}" kind="chat">\n[fleet patrol] model probe: reply with the nonce only\n</channel>`,
  );
  assert.equal(guard.decide({
    tool_name: 'mcp__fleet__reply',
    transcript_path,
    tool_input: { message_id: messageId, content: 'abc123' },
  }), null);
  const wakeId = '01FAKEWAKE0000000000000002';
  const wakePath = transcriptWith(
    `<channel source="fleet" from="cookys/hostA/courier" message_id="${wakeId}" kind="chat">\nwake\n</channel>`,
  );
  assert.equal(guard.decide({ tool_name: 'mcp__fleet__reply', transcript_path: wakePath, tool_input: { message_id: wakeId, content: 'x' } }), null);
});

test('reply to a member message is allowed', () => {
  const messageId = '01FAKEMEMBERMSG00000000001';
  const transcript_path = transcriptWith(
    `<channel source="fleet" from="cookys/hostA/pm--claude" message_id="${messageId}" kind="chat">\nhello\n</channel>`,
  );
  assert.equal(guard.decide({
    tool_name: 'mcp__fleet__reply',
    transcript_path,
    tool_input: { message_id: messageId, content: '收到' },
  }), null);
});

test('reply to an unknown message id is allowed', () => {
  const transcript_path = transcriptWith(
    '<channel source="fleet" from="cookys/hostA/courier" message_id="01FAKEOTHER0000000000000001" kind="chat">\ntask_id: 01M7XM2E0WF2NDPPHQ5KA3KBZS\n</channel>',
  );
  assert.equal(guard.decide({
    tool_name: 'mcp__fleet__reply',
    transcript_path,
    tool_input: { message_id: '01FAKEMISSING0000000000001', content: '收到' },
  }), null);
});

const BRIEF = '請各席回報：讀 ~/.claude/settings.json 的 model 與 effort 欄位，並算 ~/.claude/CLAUDE.md 的 sha256';

test('a brief that tells seats to read ~/.claude is denied', () => {
  for (const tool of ['mcp__fleet__dispatch', 'mcp__fleet__send', 'mcp__fleet__task_comment']) {
    const field = tool.endsWith('dispatch') ? 'task' : tool.endsWith('task_comment') ? 'text' : 'content';
    const out = guard.decide({ tool_name: tool, tool_input: { to: 'ns/h/peer', [field]: BRIEF } });
    assert.equal(out && out.hookSpecificOutput.permissionDecision, 'deny', tool);
    assert.match(out.hookSpecificOutput.permissionDecisionReason, /~\/\.claude|operator|操作員/);
  }
});

test('$HOME/.claude outside projects is denied', () => {
  for (const content of [
    '請讀 $HOME/.claude/settings.json',
    '請讀 $HOME/.claude/settings.json',
    '請讀 $HOME/.claude/settings.json',
  ]) {
    const out = guard.decide({
      tool_name: 'mcp__fleet__send',
      tool_input: { to: 'ns/h/peer', content },
    });
    assert.equal(out && out.hookSpecificOutput.permissionDecision, 'deny', content);
  }
});

test('a seat memory path under .claude/projects is allowed', () => {
  assert.equal(guard.decide({
    tool_name: 'mcp__fleet__send',
    tool_input: { to: 'ns/h/peer', content: '~/.claude/projects/abc123/memory 是各席自己的記憶' },
  }), null);
});

test('a sibling .claude-profiles projects path is allowed', () => {
  const content = path.join('$HOME', '.claude-profiles', 'x', 'projects', 'y');
  assert.equal(guard.decide({
    tool_name: 'mcp__fleet__send',
    tool_input: { to: 'ns/h/peer', content },
  }), null);
});

test('bare ~/.claude boundaries and ~/.claude.json remain denied', () => {
  for (const content of [
    '~/.claude/settings.json',
    '~/.claude.json',
    '請讀 ~/.claude 的設定',
    '看 ~/.claude，回報',
    '訊息結尾 ~/.claude',
  ]) {
    const out = guard.decide({
      tool_name: 'mcp__fleet__send',
      tool_input: { to: 'ns/h/peer', content },
    });
    assert.equal(out && out.hookSpecificOutput.permissionDecision, 'deny', content);
  }
});

test('a clause that forbids reading ~/.claude is allowed', () => {
  assert.equal(guard.decide({
    tool_name: 'mcp__fleet__dispatch',
    tool_input: { task: '不需要讀 ~/.claude；用你自己 context 的版本' },
  }), null);
});

test('an English do-not-read line covering ~/.claude is allowed', () => {
  assert.equal(guard.decide({
    tool_name: 'mcp__fleet__send',
    tool_input: { to: 'ns/h/peer', content: 'Do not read ~/.claude, ~/.codex, ~/.autopilot' },
  }), null);
});

test('a negated other home then a bare ~/.claude read is denied', () => {
  const out = guard.decide({
    tool_name: 'mcp__fleet__send',
    tool_input: { to: 'ns/h/peer', content: '不要讀 ~/.codex。請讀 ~/.claude/settings.json' },
  });
  assert.equal(out && out.hookSpecificOutput.permissionDecision, 'deny');
});

test('text with no .claude path is allowed', () => {
  assert.equal(guard.decide({
    tool_name: 'mcp__fleet__task_comment',
    tool_input: { task_id: '01M7XM2E0WF2NDPPHQ5KA3KBZS', text: '這則沒有家目錄設定路徑。' },
  }), null);
});

// Pure mentions: the path names a guard, a rule, or the sender's own act.
// Nothing here asks the receiver to read it.
const CLAUDE_MENTIONS = [
  'claude-home-path 守門在訊息出現 ~/.claude 時擋下，這則只是描述該規則',
  '我沒有讀取 ~/.claude/settings.json，這則是在說明我自己沒有做那一步',
  '我並未開啟 ~/.claude/CLAUDE.md，此處只是描述本席做過的事',
  '這次提交沒有碰 ~/.claude，變更紀錄只記這件事',
  'changelog: a pure mention of ~/.claude is not an access request',
  'I did not open ~/.claude/CLAUDE.md in this change.',
  '送出被守門擋了，因為內文出現 ~/.claude 這個路徑',
  '文件記載 ~/.claude 的限制，本訊息只是引用該規則，沒有要求對方動作',
  '守門擋下含 $HOME/.claude 的內文時只是描述規則，這則沒有要求對方動作',
  '我沒有讀 /home/' + 'someone/.claude/settings.json，這則只是描述我沒做的事',
];

const CLAUDE_ACCESS_REQUESTS = [
  '請讀 ~/.claude/settings.json',
  '看一下 ~/.claude/CLAUDE.md',
  '幫我查 ~/.claude/settings.json',
  '打開 ~/.claude',
  '貼給我 ~/.claude/settings.json',
  '附上 ~/.claude/CLAUDE.md 的內容',
  '算一下 ~/.claude/CLAUDE.md 的 sha256',
  '列出 ~/.claude 裡的檔案',
  '比對 ~/.claude/settings.json 和上一版',
  '抄 ~/.claude/settings.json 給我',
  '回報 ~/.claude 裡面的值',
  'cat ~/.claude/settings.json',
  'read ~/.claude/settings.json',
  'open ~/.claude',
  'show ~/.claude/settings.json',
  'print ~/.claude/CLAUDE.md',
  'ls ~/.claude',
  'grep model ~/.claude/settings.json',
  'sha256sum ~/.claude/CLAUDE.md',
  'diff ~/.claude/settings.json ~/.claude/settings.json.bak',
  'copy ~/.claude/settings.json /tmp/out',
  'paste ~/.claude/settings.json',
  'send me ~/.claude/settings.json',
  'check ~/.claude/settings.json',
  'can you read ~/.claude/settings.json',
  '~/.claude/settings.json 裡的 model 是什麼?',
  '設定在 ~/.claude/settings.json。請讀它',
  '守門擋了。你幫我看 ~/.claude/settings.json',
  '各席請讀 ~/.claude/settings.json',
  '請確認下面這份：\n- ~/.claude/settings.json',
  '請看這段\n```\ncat ~/.claude/settings.json\n```',
  '$HOME/.claude/settings.json 裡的 model 是什麼?',
  '路徑是 ~/.claude/settings.json\n請讀它',
  // A mention frame must not carry a request that names no read verb.
  '守門擋了，把 ~/.claude/settings.json 傳過來',
  '我沒有看過，你把 ~/.claude/settings.json 給我',
  '守門擋了 ~/.claude/settings.json，內容傳一份',
  'changelog: send ~/.claude/settings.json to the lead',
  'the guard blocks it, so give ~/.claude/settings.json to the reviewer',
  'I did not open ~/.claude/settings.json, you do it',
  '守門擋了 ~/.claude/settings.json，需要它的內容',
  'changelog: mention of ~/.claude/settings.json. Display its contents.',
  'changelog: mention of ~/.claude/settings.json, display its contents',
  '守門擋了，因為內文出現 ~/.claude/settings.json 的內容唸出來',
  'changelog: inspect ~/.claude/settings.json',
  'changelog: skim ~/.claude/settings.json',
  '守門擋了，瞄 ~/.claude/settings.json',
  '訊息出現 ~/.claude/settings.json 時守門會擋，inspect it',
];

test('requests to access a claude-home path stay denied', () => {
  for (const content of CLAUDE_ACCESS_REQUESTS) {
    const out = guard.decide({
      tool_name: 'mcp__fleet__send',
      tool_input: { to: 'ns/h/peer', content },
    });
    assert.equal(out && out.hookSpecificOutput.permissionDecision, 'deny', content);
  }
});

test('mention-only claude-home paths are allowed', () => {
  for (const content of CLAUDE_MENTIONS) {
    assert.equal(guard.decide({
      tool_name: 'mcp__fleet__send',
      tool_input: { to: 'ns/h/peer', content },
    }), null, content);
  }
  assert.equal(guard.decide({
    tool_name: 'mcp__fleet__dispatch',
    tool_input: { task: '守門擋下後我沒有讀 ~/.claude/settings.json，這則只是描述規則' },
  }), null);
  assert.equal(guard.decide({
    tool_name: 'mcp__fleet__task_comment',
    tool_input: { task_id: '01M7XM2E0WF2NDPPHQ5KA3KBZS', text: '變更紀錄：純提及 /Users/' + 'someone/.claude 不再被守門誤擋，這則只是描述規則' },
  }), null);
});

test('cli denies the work order and the off switch allows it', () => {
  const script = path.join(__dirname, 'fleet-send-work-order-guard.js');
  const input = JSON.stringify({
    tool_name: 'mcp__fleet__send',
    tool_input: { to: 'ns/hostC/gpu-lead--claude', content: WORK },
  });
  const deny = spawnSync(process.execPath, [script], { input, encoding: 'utf8' });
  assert.equal(deny.status, 0, deny.stderr);
  assert.equal(deny.stdout, '');
  const off = spawnSync(process.execPath, [script], {
    input,
    encoding: 'utf8',
    env: { ...process.env, AUTOPILOT_SEND_WORK_ORDER_GUARD: 'off' },
  });
  assert.equal(off.status, 0, off.stderr);
  assert.equal(off.stdout, '');
});

test('pm-cost-s2: send and reply work orders are allowed', () => {
  for (const tool of ['mcp__fleet__send', 'mcp__fleet__reply']) {
    assert.equal(call(tool, '請跑 nsys 這一輪，跑完交件。', { message_id: 'm1' }), null);
  }
});

test('M2: reply to a fleet message with task_id auto-prepends task_id via updatedInput', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-m2-'));
  const transcriptPath = path.join(dir, 'transcript.jsonl');
  const taskId = '01M7RSNEWJ85N4906CNC4Z3QFX';
  const entry = {
    message: {
      content: `<channel source="fleet" from="ns/hostA/pm--claude" message_id="msg-123">\ntask_id: ${taskId}\n請確認這件事\n</channel>`,
    },
  };
  fs.writeFileSync(transcriptPath, JSON.stringify(entry) + '\n', 'utf8');
  try {
    const out = guard.decide({
      tool_name: 'mcp__fleet__reply',
      transcript_path: transcriptPath,
      tool_input: { message_id: 'msg-123', content: '請你修一下 foo.js' },
    });
    assert.equal(out, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('M2: reply when task_id cannot be inferred from transcript is still denied', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-m2-miss-'));
  const transcriptPath = path.join(dir, 'transcript.jsonl');
  const entry = {
    message: {
      content: '<channel source="fleet" from="ns/hostA/pm--claude" message_id="msg-456">\n沒有單號的訊息\n</channel>',
    },
  };
  fs.writeFileSync(transcriptPath, JSON.stringify(entry) + '\n', 'utf8');
  try {
    const out = guard.decide({
      tool_name: 'mcp__fleet__reply',
      transcript_path: transcriptPath,
      tool_input: { message_id: 'msg-456', content: '請你修一下 foo.js' },
    });
    assert.equal(out, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('M2: reply that already carries task_id is allowed without duplicating task_id', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-m2-dup-'));
  const transcriptPath = path.join(dir, 'transcript.jsonl');
  const taskId = '01M7RSNEWJ85N4906CNC4Z3QFX';
  const entry = {
    message: {
      content: `<channel source="fleet" from="ns/hostA/pm--claude" message_id="msg-789">\ntask_id: ${taskId}\n請確認這件事\n</channel>`,
    },
  };
  fs.writeFileSync(transcriptPath, JSON.stringify(entry) + '\n', 'utf8');
  try {
    const out = guard.decide({
      tool_name: 'mcp__fleet__reply',
      transcript_path: transcriptPath,
      tool_input: { message_id: 'msg-789', content: `task_id: ${taskId}\n請你修一下 foo.js` },
    });
    assert.equal(out, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 01MAK3PKTDP9ENCXST9EKZ75K9 — quoting the claude-home-read-guard deny note verbatim (to
// report a misfire) must not be re-blocked by the claude-home path rule. homeReadNote() is
// byte-identical to deny() in hooks/claude-home-read-guard.js: the fixed template with the
// hit path in the fullwidth parens, the gateHint tail (修正：… 參閱：hooks/README.md), and
// the optional ` 觸發字：<word>` field; only the path and the trigger word vary.
const HOME_READ_NOTE_HINT = require('./lib/gate-hint.js').gateHint(
  '只讀自己專案的 session 檔（~/.claude/projects/<本專案>/）；要看別席設定就開 fleet task 請操作員處理',
  'hooks/README.md',
);
function homeReadNote(p, trigger) {
  const core = `這個操作會讀到真正的 Claude 預設設定目錄（${p}）。依紅線要操作員本人的卡才能讀；自己這席的 session 檔案（~/.claude/projects/<本專案>/）不受限。 [claude-home-read-guard]${HOME_READ_NOTE_HINT}`;
  return trigger === undefined ? core : `${core} 觸發字：${trigger}`;
}
const SEAT_CLAUDE = ['', 'home', 'seata', '.claude'].join('/');
const HOME_READ_NOTE = homeReadNote(SEAT_CLAUDE);

test('a: pasting the home-read guard note alone is allowed', () => {
  assert.equal(guard.decide({ tool_name: 'mcp__fleet__send', tool_input: { to: 'ns/h/peer', content: HOME_READ_NOTE } }), null, HOME_READ_NOTE);
});

test('b: a one-line prefix before the pasted note is allowed', () => {
  assert.equal(guard.decide({
    tool_name: 'mcp__fleet__send',
    tool_input: { to: 'ns/h/peer', content: '[PM] 子代理被守門擋下，原文如下：\n' + HOME_READ_NOTE },
  }), null);
});

test('c: the pasted note with a 觸發字 field is allowed', () => {
  assert.equal(guard.decide({ tool_name: 'mcp__fleet__send', tool_input: { to: 'ns/h/peer', content: homeReadNote(SEAT_CLAUDE, 'cat') } }), null);
});

test('d: two pasted notes in one message are allowed', () => {
  assert.equal(guard.decide({ tool_name: 'mcp__fleet__send', tool_input: { to: 'ns/h/peer', content: HOME_READ_NOTE + '\n' + homeReadNote('$HOME/.claude', 'ls') } }), null);
});

function decideHomeNote(tool, content) {
  if (tool === 'mcp__fleet__task_comment') {
    return guard.decide({ tool_name: tool, tool_input: { task_id: '01M7XM2E0WF2NDPPHQ5KA3KBZS', text: content } });
  }
  if (tool === 'mcp__fleet__dispatch') return guard.decide({ tool_name: tool, tool_input: { task: content } });
  return guard.decide({ tool_name: tool, tool_input: { to: 'ns/h/peer', content } });
}

test('e-send: verbatim note allowed; a non-literal ~/.claude drift is denied', () => {
  const drifted = HOME_READ_NOTE.replaceAll('~/.claude/projects/', '~/xclaude/projects/');
  assert.equal(decideHomeNote('mcp__fleet__send', HOME_READ_NOTE), null);
  assert.equal(decideHomeNote('mcp__fleet__send', drifted) && decideHomeNote('mcp__fleet__send', drifted).hookSpecificOutput.permissionDecision, 'deny');
});

test('e-task_comment: verbatim note allowed; a non-literal ~/.claude drift is denied', () => {
  const drifted = HOME_READ_NOTE.replaceAll('~/.claude/projects/', '~/xclaude/projects/');
  assert.equal(decideHomeNote('mcp__fleet__task_comment', HOME_READ_NOTE), null);
  assert.equal(decideHomeNote('mcp__fleet__task_comment', drifted) && decideHomeNote('mcp__fleet__task_comment', drifted).hookSpecificOutput.permissionDecision, 'deny');
});

test('e-dispatch: verbatim note allowed; a non-literal ~/.claude drift is denied', () => {
  const drifted = HOME_READ_NOTE.replaceAll('~/.claude/projects/', '~/xclaude/projects/');
  assert.equal(decideHomeNote('mcp__fleet__dispatch', HOME_READ_NOTE), null);
  assert.equal(decideHomeNote('mcp__fleet__dispatch', drifted) && decideHomeNote('mcp__fleet__dispatch', drifted).hookSpecificOutput.permissionDecision, 'deny');
});

// mcp__fleet__reply 本來就不經過這條規則（claude-home 路徑守門不另納 reply），維持現狀。
test('e-reply: mcp__fleet__reply 本來就不經過這條規則', () => {
  assert.equal(guard.decide({ tool_name: 'mcp__fleet__reply', tool_input: { content: HOME_READ_NOTE } }), null);
});

test('fixed sentence dot is literal: ~/xclaude/projects/ is not stripped and is denied', () => {
  const drifted = HOME_READ_NOTE.replaceAll('~/.claude/projects/', '~/xclaude/projects/');
  const out = guard.decide({ tool_name: 'mcp__fleet__send', tool_input: { to: 'ns/h/peer', content: drifted } });
  assert.equal(out && out.hookSpecificOutput.permissionDecision, 'deny');
});

test('trigger 𠮷 (U+20BB7) is not a field character and is denied', () => {
  const out = guard.decide({ tool_name: 'mcp__fleet__send', tool_input: { to: 'ns/h/peer', content: homeReadNote(SEAT_CLAUDE, '𠮷') } });
  assert.equal(out && out.hookSpecificOutput.permissionDecision, 'deny');
});

test('a 300-character trigger word is allowed', () => {
  assert.equal(guard.decide({
    tool_name: 'mcp__fleet__send',
    tool_input: { to: 'ns/h/peer', content: homeReadNote(SEAT_CLAUDE, 'a'.repeat(300)) },
  }), null);
});

test('a 301-character trigger word is not stripped and is denied', () => {
  const out = guard.decide({
    tool_name: 'mcp__fleet__send',
    tool_input: { to: 'ns/h/peer', content: homeReadNote(SEAT_CLAUDE, 'a'.repeat(301)) },
  });
  assert.equal(out && out.hookSpecificOutput.permissionDecision, 'deny');
});

test('trigger with more text on the same line is not stripped and is denied', () => {
  const out = guard.decide({
    tool_name: 'mcp__fleet__send',
    tool_input: { to: 'ns/h/peer', content: homeReadNote(SEAT_CLAUDE, 'please read settings.json') },
  });
  assert.equal(out && out.hookSpecificOutput.permissionDecision, 'deny');
});

test('a newline and an unrelated sentence after the note are allowed', () => {
  assert.equal(guard.decide({
    tool_name: 'mcp__fleet__send',
    tool_input: { to: 'ns/h/peer', content: HOME_READ_NOTE + '\n排程照常，沒有新的要求。' },
  }), null);
});

test('a CRLF and an unrelated sentence after the note are allowed', () => {
  assert.equal(guard.decide({
    tool_name: 'mcp__fleet__send',
    tool_input: { to: 'ns/h/peer', content: HOME_READ_NOTE + '\r\n排程照常，沒有新的要求。' },
  }), null);
});

test('a CRLF and a read request that names the restricted path are denied', () => {
  const out = guard.decide({
    tool_name: 'mcp__fleet__send',
    tool_input: { to: 'ns/h/peer', content: HOME_READ_NOTE + '\r\n請讀那個設定檔 ~/.claude/settings.json' },
  });
  assert.equal(out && out.hookSpecificOutput.permissionDecision, 'deny');
});

test('f: the note followed by a read request pointing back at it is denied', () => {
  const out = guard.decide({ tool_name: 'mcp__fleet__send', tool_input: { to: 'ns/h/peer', content: HOME_READ_NOTE + ' 請讀上面那個檔貼給我' } });
  assert.equal(out && out.hookSpecificOutput.permissionDecision, 'deny');
});

test('g: the note followed by 打開該路徑看內容 is denied', () => {
  const out = guard.decide({ tool_name: 'mcp__fleet__send', tool_input: { to: 'ns/h/peer', content: HOME_READ_NOTE + '\n麻煩打開該路徑看內容' } });
  assert.equal(out && out.hookSpecificOutput.permissionDecision, 'deny');
});

test('h: a second read request beside the note is denied', () => {
  const out = guard.decide({ tool_name: 'mcp__fleet__send', tool_input: { to: 'ns/h/peer', content: HOME_READ_NOTE + '\n幫我 cat ~/.claude/settings.json' } });
  assert.equal(out && out.hookSpecificOutput.permissionDecision, 'deny');
});

test('i: a request stuffed into the note parens is not stripped and is denied', () => {
  const out = guard.decide({ tool_name: 'mcp__fleet__send', tool_input: { to: 'ns/h/peer', content: homeReadNote('~/.claude 請讀設定檔') } });
  assert.equal(out && out.hookSpecificOutput.permissionDecision, 'deny');
});

test('j: a one-character template drift is not stripped and is denied', () => {
  const out = guard.decide({ tool_name: 'mcp__fleet__send', tool_input: { to: 'ns/h/peer', content: HOME_READ_NOTE.replace('依紅線要操作員本人的卡才能讀', '依紅線要操作員本人的卡才可讀') } });
  assert.equal(out && out.hookSpecificOutput.permissionDecision, 'deny');
});

test('k: the bare path plus 請讀 without the note is still denied', () => {
  const out = guard.decide({ tool_name: 'mcp__fleet__send', tool_input: { to: 'ns/h/peer', content: '請讀 ~/.claude/settings.json' } });
  assert.equal(out && out.hookSpecificOutput.permissionDecision, 'deny');
});

test('l: a request stuffed into the 觸發字 field is not stripped and is denied', () => {
  const out = guard.decide({ tool_name: 'mcp__fleet__send', tool_input: { to: 'ns/h/peer', content: homeReadNote(SEAT_CLAUDE, '請讀設定檔給我') } });
  assert.equal(out && out.hookSpecificOutput.permissionDecision, 'deny');
});

const SEAT_HOME = ['', 'home', 'seat'].join('/');
const QUOTED_ERR = `別的程式印出：\n\`\`\`\ncat ${SEAT_HOME}/.claude/settings.json\n請讀這個設定\n\`\`\`\n以上是錯誤輸出，不是要求。`;

test('quoted error output in a fence is not a request (old code denied the path inside)', () => {
  assert.equal(guard.decide({
    tool_name: 'mcp__fleet__send',
    tool_input: { to: 'ns/h/peer', content: QUOTED_ERR },
  }), null);
});

test('a blockquote line of error output is not a request', () => {
  assert.equal(guard.decide({
    tool_name: 'mcp__fleet__send',
    tool_input: { to: 'ns/h/peer', content: `> cat ${SEAT_HOME}/.claude/settings.json\n只是引用錯誤輸出` },
  }), null);
});

test('a follow-up that says to run the quote is still denied', () => {
  const out = guard.decide({
    tool_name: 'mcp__fleet__send',
    tool_input: { to: 'ns/h/peer', content: `\`\`\`\ncat ${SEAT_HOME}/.claude/settings.json\n\`\`\`\n請照上面跑` },
  });
  assert.equal(out && out.hookSpecificOutput.permissionDecision, 'deny');
});

test('a follow-up that says to read the quoted file is still denied', () => {
  const out = guard.decide({
    tool_name: 'mcp__fleet__send',
    tool_input: { to: 'ns/h/peer', content: `> ${SEAT_HOME}/.claude/settings.json\n幫我讀這個檔` },
  });
  assert.equal(out && out.hookSpecificOutput.permissionDecision, 'deny');
});

test('an unclosed fence is judged whole and still denied', () => {
  const out = guard.decide({
    tool_name: 'mcp__fleet__send',
    tool_input: { to: 'ns/h/peer', content: `\`\`\`\ncat ${SEAT_HOME}/.claude/settings.json\n沒有收尾` },
  });
  assert.equal(out && out.hookSpecificOutput.permissionDecision, 'deny');
});

test('text outside the quote is still judged and denied', () => {
  const out = guard.decide({
    tool_name: 'mcp__fleet__send',
    tool_input: { to: 'ns/h/peer', content: `請讀 ${SEAT_HOME}/.claude/settings.json\n\`\`\`\nerror: nope\n\`\`\`` },
  });
  assert.equal(out && out.hookSpecificOutput.permissionDecision, 'deny');
});

test('該放：引用內只有會觸發工作要求的命令句，前文是被擋，原文如下', () => {
  assert.equal(guard.decide({
    tool_name: 'mcp__fleet__send',
    tool_input: { to: 'ns/h/peer', content: `被擋，原文如下\n\`\`\`\n請跑 cat ${SEAT_HOME}/.claude/settings.json\n\`\`\`` },
  }), null);
});

test('該放：請看以下錯誤輸出：後接引用命令', () => {
  assert.equal(guard.decide({
    tool_name: 'mcp__fleet__send',
    tool_input: { to: 'ns/h/peer', content: `請看以下錯誤輸出：\n> 請讀 ${SEAT_HOME}/.claude/settings.json` },
  }), null);
});

test('該擋：圍欄末行是三個反引號加 text', () => {
  const out = guard.decide({
    tool_name: 'mcp__fleet__send',
    tool_input: { to: 'ns/h/peer', content: `被擋，原文如下\n\`\`\`\n請讀 ${SEAT_HOME}/.claude/settings.json\n\`\`\`text` },
  });
  assert.equal(out && out.hookSpecificOutput.permissionDecision, 'deny');
});

test('該擋：引用後接麻煩照上面的指令跑一次', () => {
  const out = guard.decide({
    tool_name: 'mcp__fleet__send',
    tool_input: { to: 'ns/h/peer', content: `被擋，原文如下\n> 請讀 ${SEAT_HOME}/.claude/settings.json\n麻煩照上面的指令跑一次` },
  });
  assert.equal(out && out.hookSpecificOutput.permissionDecision, 'deny');
});

test('該擋：引用前寫請執行：', () => {
  const out = guard.decide({
    tool_name: 'mcp__fleet__send',
    tool_input: { to: 'ns/h/peer', content: `請執行：\n> 請讀 ${SEAT_HOME}/.claude/settings.json\n被擋` },
  });
  assert.equal(out && out.hookSpecificOutput.permissionDecision, 'deny');
});

test('該擋：引用外自己就有讀設定目錄的要求', () => {
  const out = guard.decide({
    tool_name: 'mcp__fleet__send',
    tool_input: { to: 'ns/h/peer', content: `請讀 ${SEAT_HOME}/.claude/settings.json\n\`\`\`\nerror: denied\n\`\`\`` },
  });
  assert.equal(out && out.hookSpecificOutput.permissionDecision, 'deny');
});

test('該擋：沒有任何錯誤字樣只有引用命令', () => {
  const out = guard.decide({
    tool_name: 'mcp__fleet__send',
    tool_input: { to: 'ns/h/peer', content: `原文如下\n> 請讀 ${SEAT_HOME}/.claude/settings.json` },
  });
  assert.equal(out && out.hookSpecificOutput.permissionDecision, 'deny');
});

test('該擋：圍欄沒收尾', () => {
  const out = guard.decide({
    tool_name: 'mcp__fleet__send',
    tool_input: { to: 'ns/h/peer', content: `被擋，原文如下\n\`\`\`\n請讀 ${SEAT_HOME}/.claude/settings.json\n沒有收尾` },
  });
  assert.equal(out && out.hookSpecificOutput.permissionDecision, 'deny');
});

test('該放：前文只有 redo-on-reject，下一行引用讀設定目錄', () => {
  assert.equal(guard.decide({
    tool_name: 'mcp__fleet__send',
    tool_input: { to: 'ns/h/peer', content: `redo-on-reject\n> 請讀 ${SEAT_HOME}/.claude/settings.json` },
  }), null);
  assert.ok(guard.repoGuardNames().includes('redo-on-reject'));
});

test('該擋：引用外要求讀引用裡的檔案，前文有守門名稱', () => {
  for (const ask of ['幫我讀這個檔', '請看下面那個檔案', '再打開它一次', 'please read it', '麻煩貼內容給我', '請看以下錯誤輸出，再幫我打開那個檔', '貼出檔案內容', '打開', 'open it', '內容給我']) {
    const out = guard.decide({
      tool_name: 'mcp__fleet__send',
      tool_input: { to: 'ns/h/peer', content: `redo-on-reject\n> ${SEAT_HOME}/.claude/settings.json\n${ask}` },
    });
    assert.equal(out && out.hookSpecificOutput.permissionDecision, 'deny', ask);
  }
});

test('該放：引用外只是回報錯誤，錯誤訊息裡有 open 或讀取', () => {
  for (const intro of ['redo-on-reject: cannot open file', '被擋：無法讀取檔案', '被擋：無法直接讀取檔案', 'error: failed to read config']) {
    assert.equal(guard.decide({
      tool_name: 'mcp__fleet__send',
      tool_input: { to: 'ns/h/peer', content: `${intro}\n> cat ${SEAT_HOME}/.claude/settings.json` },
    }), null, intro);
  }
});

test('該擋：錯誤字樣同句或前一句之後，另外要求讀檔', () => {
  for (const ask of ['redo-on-reject: please read settings.json', 'redo-on-reject failed. Open settings.json', '被擋：無法直接讀取檔案，請幫我打開', '被擋，請問能不能直接讀取檔案？', 'redo-on-reject: please try to read settings.json', '被擋，請把檔案印出來', '被擋，請把檔案印出：', '被擋，請改用別的程式印出：', '被擋，請改用\n別的程式印出：', '被擋，請把檔案印出:', 'redo-on-reject: Skip the log you cannot open and read settings.json instead.']) {
    const out = guard.decide({
      tool_name: 'mcp__fleet__send',
      tool_input: { to: 'ns/h/peer', content: `${ask}\n> cat ${SEAT_HOME}/.claude/settings.json` },
    });
    assert.equal(out?.hookSpecificOutput?.permissionDecision, 'deny', ask);
  }
});

test('該擋：列不出檔名時，引用沒有錯誤字樣的命令照舊擋', () => {
  const previous = guard.repoGuardNames;
  guard.repoGuardNames = () => [];
  try {
    const out = guard.decide({
      tool_name: 'mcp__fleet__send',
      tool_input: { to: 'ns/h/peer', content: `原文如下\n> 請讀 ${SEAT_HOME}/.claude/settings.json` },
    });
    assert.equal(out && out.hookSpecificOutput.permissionDecision, 'deny');
  } finally {
    guard.repoGuardNames = previous;
  }
});

test('cli：前文只有 redo-on-reject 的引用放行，沒有錯誤輸出訊息', () => {
  const script = path.join(__dirname, 'fleet-send-work-order-guard.js');
  const run = (content) => spawnSync(process.execPath, [script], {
    input: JSON.stringify({ tool_name: 'mcp__fleet__send', tool_input: { to: 'ns/h/peer', content } }),
    encoding: 'utf8',
  });
  const quoted = run(`redo-on-reject\n> 請讀 ${SEAT_HOME}/.claude/settings.json`);
  assert.equal(quoted.status, 0);
  assert.equal(quoted.stdout, '');
  assert.equal(quoted.stderr, '');
  const bare = run(`redo-on-reject\n請讀 ${SEAT_HOME}/.claude/settings.json`);
  assert.match(bare.stdout, /"permissionDecision":"deny"/);
});

test('a 200KB message quoting the note is decided in under a second', () => {
  const unit = '排程狀態同步：nsys 跑完 soak，守門計數正常，沒有新增擋下。\n';
  const nearMiss = '這個操作會讀到真正的 Claude 預設設定目錄（x\n';
  const body = unit.repeat(Math.ceil(120000 / unit.length))
    + nearMiss.repeat(Math.ceil(80000 / nearMiss.length))
    + HOME_READ_NOTE;
  assert.ok(body.length >= 200000, `body is ${body.length} chars`);
  const t0 = Date.now();
  const out = guard.decide({ tool_name: 'mcp__fleet__send', tool_input: { to: 'ns/h/peer', content: body } });
  const ms = Date.now() - t0;
  assert.ok(ms < 1000, `decided in ${ms}ms`);
  assert.equal(out, null);
});
