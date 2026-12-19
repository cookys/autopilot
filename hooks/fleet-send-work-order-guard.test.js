'use strict';
process.env.AUTOPILOT_GATE_ASSUME_BLOCK = '1';

// Tests never write the real state dir: the decision log is off unless a test sets its own path.
process.env.AUTOPILOT_HOOK_LOG = process.env.AUTOPILOT_HOOK_LOG || 'off';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { decide } = require('./fleet-send-work-order-guard');

test('(d) dispatch plan gate: regular Plan, legacy .md@sha deny, plan loop, plan-exempt, and negative cases', () => {
  const prevOptIn = process.env.AUTOPILOT_HOOK_PM_DISPATCH_PLAN_GUARD;
  process.env.AUTOPILOT_HOOK_PM_DISPATCH_PLAN_GUARD = '1';
  const pmRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wog-pm-'));
  fs.mkdirSync(path.join(pmRoot, '.git'), { recursive: true });
  fs.writeFileSync(path.join(pmRoot, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  fs.mkdirSync(path.join(pmRoot, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(pmRoot, '.claude', 'console.json'), JSON.stringify({ schema: 'autopilot.console/1', mode: 'program' }));
  try {
    const mk = (task) => ({ tool_name: 'mcp__fleet__dispatch', cwd: pmRoot, tool_input: { to: 'dev/courier/worker', task } });

    // Regular Plan: allowed, no warning
    assert.equal(decide(mk('Size: M\nPlan: x/y.md@abcdef1')), null);

    // Missing plan on Size M: denied
    const noPlan = decide(mk('Size: M\n沒有 plan 標記'));
    assert.equal(noPlan.hookSpecificOutput.permissionDecision, 'deny');

    // Legacy .md@sha without Plan: header: denied (retired)
    const legacy = decide(mk('Size: M\n見 knowledge/plans/2026-11-25-fleet-routing-mechanization.md@64d739bf5a34'));
    assert.equal(legacy.hookSpecificOutput.hookEventName, 'PreToolUse');
    assert.equal(legacy.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(legacy.hookSpecificOutput.permissionDecisionReason, /已退役/);
    assert.match(legacy.hookSpecificOutput.permissionDecisionReason, /Plan: <路徑>@<sha>/);

    // Legacy .md@ with <7 hex chars: denied
    const shortSha = decide(mk('Size: M\n見 a.md@abc123'));
    assert.equal(shortSha.hookSpecificOutput.permissionDecision, 'deny');

    // plan-first, plan loop, plan-loop: allowed
    assert.equal(decide(mk('Size: L\nPlan: plan-first')), null);
    assert.equal(decide(mk('Size: L\n跑 plan loop')), null);
    assert.equal(decide(mk('Size: L\n跑 plan-loop')), null);

    // bare 'plan' or 'planloop': denied
    assert.equal(decide(mk('Size: L\n只有 plan 一個字')).hookSpecificOutput.permissionDecision, 'deny');
    assert.equal(decide(mk('Size: L\nplanloop')).hookSpecificOutput.permissionDecision, 'deny');

    // [plan-exempt: reason]: allowed; empty reason: denied
    assert.equal(decide(mk('Size: M\n[plan-exempt: 純文件錯字修正]')), null);
    assert.equal(decide(mk('Size: M\n[plan-exempt: ]')).hookSpecificOutput.permissionDecision, 'deny');
    assert.equal(decide(mk('Size: M\n[plan-exempt:]')).hookSpecificOutput.permissionDecision, 'deny');
  } finally {
    if (prevOptIn === undefined) delete process.env.AUTOPILOT_HOOK_PM_DISPATCH_PLAN_GUARD;
    else process.env.AUTOPILOT_HOOK_PM_DISPATCH_PLAN_GUARD = prevOptIn;
    fs.rmSync(pmRoot, { recursive: true, force: true });
  }
});

test('(e) dispatch structured size vs task Size: mismatch, fallback, invalid, and missing', () => {
  const prevOptIn = process.env.AUTOPILOT_HOOK_PM_DISPATCH_PLAN_GUARD;
  process.env.AUTOPILOT_HOOK_PM_DISPATCH_PLAN_GUARD = '1';
  const pmRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wog-pm-size-'));
  fs.mkdirSync(path.join(pmRoot, '.git'), { recursive: true });
  fs.writeFileSync(path.join(pmRoot, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  fs.mkdirSync(path.join(pmRoot, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(pmRoot, '.claude', 'console.json'), JSON.stringify({ schema: 'autopilot.console/1', mode: 'program' }));
  try {
    const mk = (task, size) => ({
      tool_name: 'mcp__fleet__dispatch',
      cwd: pmRoot,
      tool_input: size === undefined ? { to: 'dev/courier/worker', task } : { to: 'dev/courier/worker', size, task },
    });

    // 正例：結構化 size=M、內文 Size: M、有 Plan，放行
    assert.equal(decide(mk('Size: M\nPlan: x/y.md@abcdef1', 'M')), null);

    // 反例（核心）：結構化 size=S、內文 Size: L + Plan，被拒，理由含兩個值
    const mismatchSL = decide(mk('Size: L\nPlan: x/y.md@abcdef1', 'S'));
    assert.equal(mismatchSL.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(mismatchSL.hookSpecificOutput.permissionDecisionReason, /size=S/);
    assert.match(mismatchSL.hookSpecificOutput.permissionDecisionReason, /Size:\s*L/);

    // 反例（反向）：結構化 size=L、內文 Size: S，被拒
    const mismatchLS = decide(mk('Size: S\n小任務', 'L'));
    assert.equal(mismatchLS.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(mismatchLS.hookSpecificOutput.permissionDecisionReason, /size=L/);
    assert.match(mismatchLS.hookSpecificOutput.permissionDecisionReason, /Size:\s*S/);

    // 結構化 size=M、內文沒寫 Size、沒有 plan：被拒（缺 plan）
    const mNoPlan = decide(mk('沒有寫 Size 也沒有 plan', 'M'));
    assert.equal(mNoPlan.hookSpecificOutput.permissionDecision, 'deny');

    // 結構化 size=S、內文沒寫 Size：放行
    assert.equal(decide(mk('沒有寫 Size 的小任務', 'S')), null);

    // 結構化 size=XXL 與結構化 size=m（小寫）：被拒
    assert.equal(decide(mk('Size: M\nPlan: x/y.md@abcdef1', 'XXL')).hookSpecificOutput.permissionDecision, 'deny');
    assert.equal(decide(mk('Size: M\nPlan: x/y.md@abcdef1', 'm')).hookSpecificOutput.permissionDecision, 'deny');

    // 兩者都沒有：被拒（原行為）
    assert.equal(decide(mk('沒有寫 Size')).hookSpecificOutput.permissionDecision, 'deny');
  } finally {
    if (prevOptIn === undefined) delete process.env.AUTOPILOT_HOOK_PM_DISPATCH_PLAN_GUARD;
    else process.env.AUTOPILOT_HOOK_PM_DISPATCH_PLAN_GUARD = prevOptIn;
    fs.rmSync(pmRoot, { recursive: true, force: true });
  }
});

// Deleted rules regression: a work-order send/reply and a courier-wake reply now pass (2026-12-19 deletion).
test('work-order send and reply no longer deny (deleted rules)', () => {
  assert.equal(decide({ tool_name: 'mcp__fleet__send', tool_input: { to: 'ns/h/peer', content: '請跑完這輪測試並回報結果' } }), null);
  assert.equal(decide({ tool_name: 'mcp__fleet__reply', tool_input: { message_id: 'm1', content: '請跑 nsys 這一輪，跑完交件。' } }), null);
});

const BRIEF = '請各席回報：讀 ~/.claude/settings.json 的 model 與 effort 欄位，並算 ~/.claude/CLAUDE.md 的 sha256';

test('a brief that tells seats to read ~/.claude is denied', () => {
  for (const tool of ['mcp__fleet__dispatch', 'mcp__fleet__send', 'mcp__fleet__task_comment']) {
    const field = tool.endsWith('dispatch') ? 'task' : tool.endsWith('task_comment') ? 'text' : 'content';
    const out = decide({ tool_name: tool, tool_input: { to: 'ns/h/peer', [field]: BRIEF } });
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
    const out = decide({
      tool_name: 'mcp__fleet__send',
      tool_input: { to: 'ns/h/peer', content },
    });
    assert.equal(out && out.hookSpecificOutput.permissionDecision, 'deny', content);
  }
});

test('a seat memory path under .claude/projects is allowed', () => {
  assert.equal(decide({
    tool_name: 'mcp__fleet__send',
    tool_input: { to: 'ns/h/peer', content: '~/.claude/projects/abc123/memory 是各席自己的記憶' },
  }), null);
});

test('a sibling .claude-profiles projects path is allowed', () => {
  const content = path.join('$HOME', '.claude-profiles', 'x', 'projects', 'y');
  assert.equal(decide({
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
    const out = decide({
      tool_name: 'mcp__fleet__send',
      tool_input: { to: 'ns/h/peer', content },
    });
    assert.equal(out && out.hookSpecificOutput.permissionDecision, 'deny', content);
  }
});

test('a clause that forbids reading ~/.claude is allowed', () => {
  assert.equal(decide({
    tool_name: 'mcp__fleet__dispatch',
    tool_input: { task: '不需要讀 ~/.claude；用你自己 context 的版本' },
  }), null);
});

test('an English do-not-read line covering ~/.claude is allowed', () => {
  assert.equal(decide({
    tool_name: 'mcp__fleet__send',
    tool_input: { to: 'ns/h/peer', content: 'Do not read ~/.claude, ~/.codex, ~/.autopilot' },
  }), null);
});

test('a negated other home then a bare ~/.claude read is denied', () => {
  const out = decide({
    tool_name: 'mcp__fleet__send',
    tool_input: { to: 'ns/h/peer', content: '不要讀 ~/.codex。請讀 ~/.claude/settings.json' },
  });
  assert.equal(out && out.hookSpecificOutput.permissionDecision, 'deny');
});

test('text with no .claude path is allowed', () => {
  assert.equal(decide({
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
    const out = decide({
      tool_name: 'mcp__fleet__send',
      tool_input: { to: 'ns/h/peer', content },
    });
    assert.equal(out && out.hookSpecificOutput.permissionDecision, 'deny', content);
  }
});

test('mention-only claude-home paths are allowed', () => {
  for (const content of CLAUDE_MENTIONS) {
    assert.equal(decide({
      tool_name: 'mcp__fleet__send',
      tool_input: { to: 'ns/h/peer', content },
    }), null, content);
  }
  assert.equal(decide({
    tool_name: 'mcp__fleet__dispatch',
    tool_input: { task: '守門擋下後我沒有讀 ~/.claude/settings.json，這則只是描述規則' },
  }), null);
  assert.equal(decide({
    tool_name: 'mcp__fleet__task_comment',
    tool_input: { task_id: '01M7XM2E0WF2NDPPHQ5KA3KBZS', text: '變更紀錄：純提及 /Users/' + 'someone/.claude 不再被守門誤擋，這則只是描述規則' },
  }), null);
});