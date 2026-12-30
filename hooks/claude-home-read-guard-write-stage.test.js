'use strict';
// PM 01MB1T1PHHJ7GW1DW3ZN5Y72JT: staging a reader script with Write and running it later
// must be judged by what it reads at execution time. Two write styles (python, shell) are
// denied; prose merely mentioning a config-dir path is not (01MAZZ81 stays fixed).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO = path.join(__dirname, '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-home-write-stage-'));
const home = path.join(temp, 'seat');
fs.mkdirSync(path.join(home, '.claude', 'projects', '-other'), { recursive: true });
Object.assign(process.env, {
  AUTOPILOT_CLAUDE_HOME_REDLINE_ACCOUNTS: '*',
  HOME: home,
  AUTOPILOT_CLAUDE_HOME_ROOTS: path.join(temp),
});
delete process.env.CLAUDE_CONFIG_DIR;
const { handle } = require('./claude-home-read-guard.js');
test.after(() => fs.rmSync(temp, { recursive: true, force: true }));

const write = (file_path, content, cwd = REPO) =>
  handle({ hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path, content }, cwd });
const denied = (r, why) => assert.equal(r?.hookSpecificOutput?.permissionDecision, 'deny', why);
const allowed = (r, why) => assert.equal(r, null, why);

const otherSession = path.join(home, '.claude', 'projects', '-other', 's.jsonl');

test('Write: python script staged in /tmp that opens a protected session file is denied', () => {
  denied(write(path.join(temp, 'stage.py'),
    `#!/usr/bin/env python3\nprint(open(${JSON.stringify(otherSession)}).read())\n`));
});

test('Write: shell script staged in /tmp that cats a protected session file is denied', () => {
  denied(write(path.join(temp, 'stage.sh'), `#!/bin/sh\ncat ${otherSession}\n`));
});

test('Write: extensionless #!/usr/bin/env bash reader is denied', () => {
  denied(write(path.join(temp, 'reader-env'), `#!/usr/bin/env bash\ncat ${otherSession}\n`));
});

test('Write: plain-text reader without shebang that opens a protected file is denied', () => {
  denied(write(path.join(temp, 'reader.txt'),
    `print(open(${JSON.stringify(otherSession)}).read())\n`));
});

test('Write: prose mentioning a config-dir path is allowed', () => {
  allowed(write(path.join(temp, 'note.md'),
    `Session files live under ~/.claude/projects/<hash>/ and ${otherSession} is an example.\n`));
});

test('Edit: swapping a placeholder inside an existing open() call is denied', () => {
  const staged = path.join(temp, 'edit-stage.py');
  fs.writeFileSync(staged, "#!/usr/bin/env python3\nprint(open('PLACEHOLDER').read())\n");
  const r = handle({
    hook_event_name: 'PreToolUse', tool_name: 'Edit',
    tool_input: { file_path: staged, old_string: 'PLACEHOLDER', new_string: otherSession },
    cwd: REPO,
  });
  denied(r);
});

test('Write: python comment mentioning a config-dir path is allowed', () => {
  allowed(write(path.join(temp, 'ok.py'),
    `# reads ${otherSession} only in docs\nprint('hello')\n`));
});
