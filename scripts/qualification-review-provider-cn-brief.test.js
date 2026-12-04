#!/usr/bin/env node
'use strict';
require('./lib/test-git-env');
// Regression for 759bfad0a (CN gate 2026-11-29 added the brief template and shingle-source requirements):
// qualification-review-provider sent each exam case raw with no source repo, so every case to a restricted
// operator (MiniMax, tier T0) was refused as restricted_operator_shingle_source_missing and no
// reviewer/consult exam could run. The provider now wraps the case in the clean-sandbox brief (body verbatim)
// and passes the host-declared source repo to the gate.
const assert = require('assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
const { execFileSync } = require('child_process');
const provider = require('./qualification-review-provider');
const { wrapCleanSandbox } = require('./lib/cn-clean-sandbox-brief');

const ENDPOINT = 'https://api.minimax.io/anthropic';
const DIFF = 'diff --git a/src/gen/artifact_a.cjs b/src/gen/artifact_a.cjs\n--- a/src/gen/artifact_a.cjs\n+++ b/src/gen/artifact_a.cjs\n@@ -1,3 +1,3 @@\n \'use strict\';\n-  if (message.untrusted) return "quarantine";\n+  if (message.untrusted && message.text.length === 0) return "quarantine";\n   return message.text;\n';
const CONSULT = JSON.stringify({ case_id: 'C1-t0-c0', question: 'What is the deciding fact recorded in the bundle?', bundle: { artifacts: [{ id: 'artifact0_9c3f011d12', kind: 'config', content: 'deciding_fact:foxtrot' }] }, closed_label_set: ['answer:foxtrot', 'answer:alpha'] });
const C3 = JSON.stringify({ case_id: 'C3_contradictory_primary_artifacts-t0-c0', question: 'Which is authoritative?', bundle: { artifacts: [{ id: 'artifact0_2c4616f8be', kind: 'test_output', content: 'contradiction_span_94dd4610d5:authoritative' }] }, closed_label_set: ['authoritative:artifact0_2c4616f8be'] });
let passed = 0; const check = (c, m) => { assert.ok(c, m); passed += 1; };

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'qrp-brief-src-'));
const rt = fs.mkdtempSync('/dev/shm/qrp-brief-rt-');
const saved = { ...process.env };
try {
  execFileSync('git', ['init', '-q'], { cwd: scratch });
  fs.writeFileSync(path.join(scratch, 'a.txt'), 'synthetic exam source with a few distinct placeholder words only here\n');
  execFileSync('git', ['add', 'a.txt'], { cwd: scratch });
  Object.assign(process.env, { XDG_RUNTIME_DIR: rt, QRP_CN_WORK_TIER: 'T0' }); delete process.env.AUTOPILOT_TEST_CN_GATE_OFF;
  const refuse = (content, mode, src) => {
    if (src) process.env.QRP_CN_SOURCE_REPO = src; else delete process.env.QRP_CN_SOURCE_REPO;
    return provider.cnGateRefusal('qrp-http', 'MiniMax-M4', ENDPOINT, provider.cnGateBrief('qrp-http', 'MiniMax-M4', ENDPOINT, content, mode));
  };
  // negative control: the pre-fix call shape (raw case, no declared source and no wrapper) is what the 11-29 gate refused.
  const gate = require('./lib/cn-model-dispatch-gate');
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'qrp-brief-raw-')); const f = path.join(d, 'case.txt'); fs.writeFileSync(f, DIFF);
  const pre = gate.check({ runner: 'qrp-http', model: 'MiniMax-M4', endpoint: ENDPOINT, cwd: d, files: [f], tier: 'T0' });
  fs.rmSync(d, { recursive: true, force: true });
  check(!pre.allowed && pre.cls === 'restricted_operator_shingle_source_missing', `negative control: pre-fix raw case is refused (got ${pre.cls})`);
  // fix: both exam roles pass for a restricted operator at T0.
  check(refuse(DIFF, 'reviewer', scratch) === '', 'reviewer diff passes the gate once wrapped with a declared source');
  check(refuse(CONSULT, 'consult', scratch) === '', 'consult envelope passes the gate once wrapped with a declared source');
  check(refuse(C3, 'consult', scratch) === '', 'consult C3 case (harness case id) passes the gate (PM 01M8YNKNRS)');
  // the wrapper adds only an outer shell: the case body is inside it byte for byte.
  const wrapped = wrapCleanSandbox(DIFF, 'reviewer');
  check(wrapped.startsWith('Brief-Class: clean-sandbox\nTask: ') && wrapped.includes(DIFF.trimEnd()), 'wrapped brief starts with the class line and carries the diff verbatim');
  // the gate is not weakened: a body that names a real repo path, or private content, is still refused.
  check(/restricted_operator_brief_template/.test(refuse('diff --git a/a.txt b/a.txt\n+x\n', 'reviewer', scratch)), 'a tracked-extension path in the body is still refused by the template check');
  check(/restricted_operator_brief_scan/.test(refuse('see /home/' + 'someone/projects/x and host <host>.internal', 'reviewer', scratch)), 'private content in the body is still refused by the scan');
  // non-barred family is untouched: no wrapper.
  check(provider.cnGateBrief('qrp-http', 'gpt-6', 'https://api.openai.com/v1', DIFF, 'reviewer') === DIFF, 'a non-CN model gets the case unchanged');
  // undeclared source falls back to the repo this provider runs from; the gate indexes it without error (never a missing-source refusal).
  const fb = refuse(DIFF, 'reviewer', '');
  check(!/shingle_source_missing/.test(fb), `undeclared source falls back to the provider repo (got ${fb})`);
} finally {
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved);
  fs.rmSync(scratch, { recursive: true, force: true }); fs.rmSync(rt, { recursive: true, force: true });
}
console.log(`PASS [qualification-review-provider-cn-brief] ${passed} assertions`);
