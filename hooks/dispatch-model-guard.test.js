'use strict';
// Regression for hooks/lib/brief-header-template.js sessionStartBriefHeaderLine():
// one field per line, an intentional Engine line, Cost and Model-Reason in place,
// and the filled header passes hooks/subagent-budget.js and hooks/dispatch-model-guard.js.
// Negative control: reverting the template to one " | " line makes this suite red.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { mkTestTmp } = require('../scripts/lib/test-tmp');
const {
  sessionStartBriefHeaderLine,
  costLineFor,
} = require('./lib/brief-header-template.js');

const ROOT = path.resolve(__dirname, '..');
const GUARD = path.join(__dirname, 'dispatch-model-guard.js');
const BUDGET = path.join(__dirname, 'subagent-budget.js');
const FIELD_RE = /^(Engine|Role|Lane|Size|Used-by|Cost|Model-Reason|Stages):/;

function templateFieldLines() {
  return sessionStartBriefHeaderLine()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => FIELD_RE.test(line));
}

function fillHeader(model) {
  return templateFieldLines()
    .map((line) => line
      .replaceAll('<model>', model)
      .replaceAll('<why>', 'design hardest judgment only')
      .replaceAll('<role>', 'probe')
      .replaceAll('<slug>', 'alpha')
      .replaceAll('<reason>', 'gate check'))
    .map((line) => {
      if (line.startsWith('Size:') && line.includes('|')) return 'Size: S';
      if (line.startsWith('Used-by:') && line.includes('|')) return 'Used-by: e2e';
      return line;
    })
    .join('\n') + '\nDo the work.';
}

function hookEnv(home) {
  const xdg = path.join(home, 'xdg');
  fs.mkdirSync(xdg, { recursive: true, mode: 0o700 });
  return {
    PATH: process.env.PATH || '',
    HOME: home,
    XDG_RUNTIME_DIR: xdg,
    XDG_STATE_HOME: path.join(home, 'state'),
    AUTOPILOT_STATE_DIR: path.join(home, 'state', 'autopilot'),
    AUTOPILOT_PACE_FILE: path.join(home, 'no-pace.json'),
    AUTOPILOT_DISPATCH_ROLE: 'probe-model-guard-test',
    AUTOPILOT_SUBAGENT_BUDGET_MODE: 'remind',
    AUTOPILOT_MECHANICAL_REROUTE: 'off',
    AUTOPILOT_TICKET_BUDGET: '0',
    AUTOPILOT_GATE_ASSUME_BLOCK: '1',
    CLAUDE_PLUGIN_ROOT: ROOT,
  };
}

function denied(res) {
  return String(res.stdout || '')
    .split('\n')
    .filter((line) => line.trim())
    .some((line) => {
      try {
        const obj = JSON.parse(line);
        return obj?.hookSpecificOutput?.permissionDecision === 'deny' || obj?.permissionDecision === 'deny';
      } catch {
        return /"permissionDecision"\s*:\s*"deny"/.test(line);
      }
    });
}

test('template: every header field is on its own line', () => {
  const template = sessionStartBriefHeaderLine();
  const lines = template.split(/\r?\n/);
  const labels = ['Engine', 'Role', 'Lane', 'Size', 'Used-by', 'Cost', 'Model-Reason'];
  const at = {};
  for (const label of labels) {
    const hits = [];
    lines.forEach((line, i) => {
      if (line.startsWith(`${label}:`)) hits.push(i);
    });
    assert.equal(hits.length, 1, `${label}: must occupy exactly one line of:\n${template}`);
    at[label] = hits[0];
  }
  assert.equal(new Set(Object.values(at)).size, labels.length, `fields share a line:\n${template}`);
  assert.ok(!/\|\s*(Engine|Role|Lane|Size|Used-by|Cost|Model-Reason):/.test(template), 'fields must not be pipe-joined');
});

test('template: Engine is intentional and Cost/Model-Reason sit inside the guard windows', () => {
  const fields = templateFieldLines();
  const engine = fields.find((line) => line.startsWith('Engine:'));
  assert.ok(engine, `Engine: line missing from:\n${sessionStartBriefHeaderLine()}`);
  assert.match(engine, /^Engine:\s*<model>\s+\(intentional:\s*<why>\)$/i,
    `Engine line must be the intentional form, got: ${engine}`);

  const cost = costLineFor('fable');
  const costAt = fields.indexOf(cost);
  assert.ok(costAt >= 0, `Cost line missing: expected ${JSON.stringify(cost)} in ${JSON.stringify(fields)}`);
  assert.ok(costAt <= 5, `Cost line is field ${costAt + 1}, outside the first 6 lines`);
  assert.equal(fields.filter((line) => line.startsWith('Cost:')).length, 1, 'exactly one Cost line');

  const reasonAt = fields.findIndex((line) => /^Model-Reason:\s*\S/.test(line));
  assert.ok(reasonAt >= 0, `Model-Reason line missing from ${JSON.stringify(fields)}`);
  assert.ok(reasonAt <= 7, `Model-Reason line is field ${reasonAt + 1}, outside the first 8 lines`);
  assert.equal(fields.filter((line) => line.startsWith('Model-Reason:')).length, 1, 'exactly one Model-Reason line');
});

test('filled template header passes dispatch-model-guard and subagent-budget without deny or rewrite', () => {
  for (const model of ['fable', 'sonnet']) {
    const home = mkTestTmp('dmg-brief-header-');
    const env = hookEnv(home);
    try {
      const payload = {
        tool_name: 'Agent',
        hook_event_name: 'PreToolUse',
        cwd: home,
        tool_input: {
          model,
          subagent_type: 'general-purpose',
          prompt: fillHeader(model),
        },
      };
      for (const [name, hookPath] of [['dispatch-model-guard', GUARD], ['subagent-budget', BUDGET]]) {
        const res = spawnSync(process.execPath, [hookPath], {
          input: JSON.stringify(payload),
          encoding: 'utf8',
          cwd: home,
          env,
          timeout: 15000,
        });
        assert.equal(res.status, 0, `${name} (${model}) exit ${res.status}: ${res.stderr}`);
        assert.equal(denied(res), false, `${name} (${model}) denied: ${res.stdout}\n${res.stderr}`);
        assert.equal(/"updatedInput"/.test(res.stdout), false, `${name} (${model}) rewrote the dispatch: ${res.stdout}`);
      }
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  }
});


