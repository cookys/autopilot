const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const os = require('node:os');
const source = fs.readFileSync(path.join(__dirname, 'dispatch-hetero.sh'), 'utf8');
const functions = source.slice(source.indexOf('capture_structured_provider_error() {'), source.indexOf('\ncompute_artifacts() {'));
const passive = source.slice(source.indexOf('passive_capture() {'), source.indexOf('\n# True when classify-error')); 
function classify(envelope, capture = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'endpoint-class-'));
  try {
    fs.writeFileSync(path.join(dir, 'envelope'), JSON.stringify(envelope));
    fs.writeFileSync(path.join(dir, 'log'), '');
    const result = spawnSync('bash', ['-c', `${functions}\n${passive}\nSELF_DIR="$2"\nAGENT_EXIT=1 IS_CCSHIM=1 IS_OPENCODE=0 ENDPOINT=local CLASSIFIED_ERROR= LOG="$1/log" CCSHIM_ENVELOPE="$1/envelope"\ncapture_structured_provider_error\n_prefer_structured_classified_error\n${capture ? 'passive_capture failure' : ':'}\nprintf '%s' "$CLASSIFIED_ERROR"`, 'test', dir, __dirname], { encoding: 'utf8', timeout: 10000 });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
const envelope = (result, status) => ({ type: 'result', is_error: true, terminal_reason: 'api_error', api_error_status: status, result });
test('404 model error is model_unsupported', () => assert.equal(classify(envelope("There's an issue with the selected model. It may not exist or you may not have access to it.", 404)), 'model_unsupported'));
test('connection refused remains endpoint_unreachable', () => assert.equal(classify(envelope('API Error: connect ECONNREFUSED', undefined)), 'endpoint_unreachable'));
test('unknown API error is not endpoint_unreachable', () => assert.notEqual(classify(envelope('API Error: unexpected response', undefined)), 'endpoint_unreachable'));

test('generic route 404 retains its classification', () => assert.equal(classify(envelope('404 Not Found', 404)), ''));
test('passive capture preserves model-specific 404', () => assert.equal(classify(envelope("There's an issue with the selected model. It may not exist or you may not have access to it.", 404), true), 'model_unsupported'));
