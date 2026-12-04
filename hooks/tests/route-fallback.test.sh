#!/usr/bin/env bash
# route-fallback.js: local down falls through to sonnet with Route-Fallback; local up stays local.
. "$(dirname "$0")/lib.sh"
export REPO_ROOT

node <<'JS'
const assert = require('assert');
const { pick, CHAINS, parseHarnessQuota, harnessAvailable } = require(process.env.REPO_ROOT + '/scripts/lib/route-fallback.js');

const down = { glm: false, local: false, sonnet: true, astra: true, neon: true };
const up = { glm: true, local: true, sonnet: true, astra: true, neon: true };
const fell = pick(CHAINS.implementation, (engine) => down[engine]);
assert.notStrictEqual(fell.engine, 'glm', 'negative: local down must not keep glm');
assert.strictEqual(fell.engine, 'sonnet');
assert.match(fell.line, /^Route-Fallback: glm unavailable; using sonnet$/);

const stayed = pick(CHAINS.implementation, (engine) => up[engine]);
assert.strictEqual(stayed.engine, 'glm');
assert.strictEqual(stayed.line, null);

const boom = pick(CHAINS.research, () => { throw new Error('probe down'); });
assert.strictEqual(boom.engine, null);
assert.ok(boom.error);

const text = [
  'MEMBER  x',
  'HARNESS  ALIAS  POOL  COURIER  5H  7D RESET  AGE/STATUS',
  'agy agy-example gemini example-host/seat 15% 40% 1h 10s',
  'codex codex-example - example-host/seat - 90% 6d 10s STALE',
  'agyclaude agyclaude-example claude_gpt example-host/seat 10% 5% - 10s',
  '',
].join('\n');
const rows = parseHarnessQuota(text);
assert.strictEqual(harnessAvailable(rows, 'agy'), true);
assert.strictEqual(harnessAvailable(rows, 'codex'), false);
assert.strictEqual(harnessAvailable(rows, 'claude'), true);
console.log('route-fallback unit ok');
JS

finalize_test
