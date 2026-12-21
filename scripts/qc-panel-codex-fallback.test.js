'use strict';

require('./lib/test-git-env');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  DEFAULT_CODEX_QUOTA_SUBSTITUTES,
  parseSubstituteSpec,
  loadCodexQuotaSubstitutes,
  classifyCodexQuotaFailure,
  classifySeatGapFailure,
  selectCodexQuotaSubstitute,
  listCodexQuotaSubstitutes,
  formatCodexQuotaNotice,
  buildSubstitutionRecord,
  readRegistryDefaultSubstitutes,
} = require('./lib/qc-panel-codex-fallback');
const { audit } = require('./lib/config-audit');

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qc-codex-fb-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('DEFAULT_CODEX_QUOTA_SUBSTITUTES orders grok-4.7/high@grok first and gpt-6.1-terra/high@codex second', () => {
  assert.deepEqual(DEFAULT_CODEX_QUOTA_SUBSTITUTES, [
    'grok-4.7/high@grok',
    'gpt-6.1-terra/high@codex',
  ]);
  const parsed = DEFAULT_CODEX_QUOTA_SUBSTITUTES.map(parseSubstituteSpec);
  assert.deepEqual(parsed, [
    { engine: 'grok-4.7', runner: 'grok', effort: 'high', family: 'xai' },
    { engine: 'gpt-6.1-terra', runner: 'codex', effort: 'high', family: 'openai' },
  ]);
});

test('lib default substitutes equal config-keys.json qc_panel.codex_quota_substitutes default', () => {
  const registry = JSON.parse(fs.readFileSync(path.join(__dirname, 'lib/config-keys.json'), 'utf8'));
  const row = registry.entries.find((e) => e && e.name === 'qc_panel.codex_quota_substitutes');
  assert.deepEqual(DEFAULT_CODEX_QUOTA_SUBSTITUTES, row.default);
  assert.deepEqual(readRegistryDefaultSubstitutes(), row.default);
});

test('parseSubstituteSpec defaults effort to high when omitted and parses optional endpoint', () => {
  assert.deepEqual(parseSubstituteSpec('grok-4.7@grok'), {
    engine: 'grok-4.7',
    runner: 'grok',
    effort: 'high',
    family: 'xai',
  });
  assert.deepEqual(parseSubstituteSpec('GLM-5.3/high@cc-shim:glm'), {
    engine: 'GLM-5.3',
    runner: 'cc-shim',
    effort: 'high',
    endpoint: 'glm',
    family: 'zhipu',
  });
  assert.equal(parseSubstituteSpec(''), null);
  assert.equal(parseSubstituteSpec('missing-runner@'), null);
});

test('classifyCodexQuotaFailure reuses engine-capability-state classifier for 429 and usage-limit only on codex', () => {
  assert.deepEqual(
    classifyCodexQuotaFailure({
      runner: 'codex',
      texts: ["You've hit your usage limit. Upgrade to Pro or try again later."],
    }),
    { matched: true, reason: 'quota_exhausted' },
  );

  assert.deepEqual(
    classifyCodexQuotaFailure({
      runner: 'codex',
      texts: ['HTTP 429 Too Many Requests: rate limit reached for gpt-5.6-sol'],
    }),
    { matched: true, reason: 'rate_limited' },
  );

  // Raw log fallback when stdout error is generic
  withTempDir((dir) => {
    const rawLog = path.join(dir, 'codex-raw.log');
    fs.writeFileSync(rawLog, '--- codex stderr (chrome, not parsed) ---\nERROR: exceeded your current quota, please check your plan and billing details\n');
    assert.deepEqual(
      classifyCodexQuotaFailure({
        runner: 'codex',
        texts: ['dispatch-review exited with status 1'],
        rawLogPath: rawLog,
      }),
      { matched: true, reason: 'quota_exhausted' },
    );
  });

  // Raw log: only the section after the codex stderr marker counts, never model stdout.
  withTempDir((dir) => {
    const marker = '\n--- codex stderr (chrome, not parsed) ---\n';
    const proseLog = path.join(dir, 'codex-prose.log');
    fs.writeFileSync(proseLog, `the HTTP 429 handler is wrong${marker}Error: stream closed\n`);
    assert.equal(
      classifyCodexQuotaFailure({
        runner: 'codex',
        texts: ['Error: stream closed'],
        rawLogPath: proseLog,
      }),
      null,
    );
    const noMarkerLog = path.join(dir, 'codex-nomarker.log');
    fs.writeFileSync(noMarkerLog, 'the HTTP 429 handler is wrong; usage limit prose\n');
    assert.equal(
      classifyCodexQuotaFailure({
        runner: 'codex',
        texts: ['Error: stream closed'],
        rawLogPath: noMarkerLog,
      }),
      null,
    );
    const quotaLog = path.join(dir, 'codex-quota.log');
    fs.writeFileSync(quotaLog, `some stdout${marker}ERROR: HTTP 429 Too Many Requests\n`);
    assert.deepEqual(
      classifyCodexQuotaFailure({
        runner: 'codex',
        texts: ['Error: stream closed'],
        rawLogPath: quotaLog,
      }),
      { matched: true, reason: 'rate_limited' },
    );
  });

  // Non-quota failures on codex return null (preserve today's behaviour)
  assert.equal(
    classifyCodexQuotaFailure({
      runner: 'codex',
      texts: ['seat_idle_timeout: reviewer produced no output for 120s'],
    }),
    null,
  );
  assert.equal(
    classifyCodexQuotaFailure({
      runner: 'codex',
      texts: ['401 Unauthorized: invalid API key'],
    }),
    null,
  );

  // Quota text on a non-codex runner returns null (codex-seat rule only)
  assert.equal(
    classifyCodexQuotaFailure({
      runner: 'opencode',
      texts: ['HTTP 429 Too Many Requests'],
    }),
    null,
  );
});

test('selectCodexQuotaSubstitute picks grok-4.7@grok first when families are compatible', () => {
  const failedSeat = { id: 's0', engine: 'gpt-5.6-sol', runner: 'codex', effort: 'max', family: 'openai' };
  const panelSeats = [
    failedSeat,
    { id: 's1', engine: 'claude-fable-5-1', runner: 'claude-native', effort: 'high', family: 'anthropic' },
  ];
  const sub = selectCodexQuotaSubstitute({
    failedSeat,
    failedIndex: 0,
    panelSeats,
    implementerEngine: 'claude-sonnet-5',
  });
  assert.deepEqual(sub, {
    engine: 'grok-4.7',
    runner: 'grok',
    effort: 'high',
    family: 'xai',
  });
});

test('selectCodexQuotaSubstitute skips substitute matching implementer family and picks second substitute', () => {
  const failedSeat = { id: 's0', engine: 'gpt-5.6-sol', runner: 'codex', effort: 'max', family: 'openai' };
  const panelSeats = [
    failedSeat,
    { id: 's1', engine: 'claude-fable-5-1', runner: 'claude-native', effort: 'high', family: 'anthropic' },
  ];
  const sub = selectCodexQuotaSubstitute({
    failedSeat,
    failedIndex: 0,
    panelSeats,
    implementerEngine: 'grok-4.7',
  });
  assert.deepEqual(sub, {
    engine: 'gpt-6.1-terra',
    runner: 'codex',
    effort: 'high',
    family: 'openai',
  });
});

test('selectCodexQuotaSubstitute skips substitute whose family is already in a 2-seat panel requiring distinct families', () => {
  const failedSeat = { id: 's0', engine: 'gpt-5.6-sol', runner: 'codex', effort: 'max', family: 'openai' };
  const panelSeats = [
    failedSeat,
    { id: 's1', engine: 'grok-4.6', runner: 'grok', effort: 'high', family: 'xai' },
  ];
  const sub = selectCodexQuotaSubstitute({
    failedSeat,
    failedIndex: 0,
    panelSeats,
    implementerEngine: 'claude-sonnet-5',
    crossFamilyRequired: true,
    requiredReviewFamilies: 2,
  });
  assert.deepEqual(sub, {
    engine: 'gpt-6.1-terra',
    runner: 'codex',
    effort: 'high',
    family: 'openai',
  });
});

test('selectCodexQuotaSubstitute skips exact duplicate seat tuple already present in a 3-seat panel', () => {
  const failedSeat = { id: 's0', engine: 'gpt-5.6-sol', runner: 'codex', effort: 'max', family: 'openai' };
  const panelSeats = [
    failedSeat,
    { id: 's1', engine: 'grok-4.7', runner: 'grok', effort: 'high', family: 'xai' },
    { id: 's2', engine: 'claude-fable-5-1', runner: 'claude-native', effort: 'high', family: 'anthropic' },
  ];
  const sub = selectCodexQuotaSubstitute({
    failedSeat,
    failedIndex: 0,
    panelSeats,
    implementerEngine: 'claude-sonnet-5',
    crossFamilyRequired: true,
    requiredReviewFamilies: 2,
  });
  assert.deepEqual(sub, {
    engine: 'gpt-6.1-terra',
    runner: 'codex',
    effort: 'high',
    family: 'openai',
  });
});

test('loadCodexQuotaSubstitutes reads qc_panel.codex_quota_substitutes and config-audit accepts it', () => {
  withTempDir((dir) => {
    const cfgPath = path.join(dir, 'config.json');
    const cfgObj = {
      qc_panel: {
        codex_quota_substitutes: [
          'gemini-4-carbon-high/high@agy',
          'grok-4.7@grok',
        ],
      },
    };
    fs.writeFileSync(cfgPath, JSON.stringify(cfgObj, null, 2));
    const loaded = loadCodexQuotaSubstitutes({ configFile: cfgPath });
    assert.deepEqual(loaded, [
      { engine: 'gemini-4-carbon-high', runner: 'agy', effort: 'high', family: 'google' },
      { engine: 'grok-4.7', runner: 'grok', effort: 'high', family: 'xai' },
    ]);

    const result = audit({ configFile: cfgPath, projectDir: dir });
    const bad = result.findings.filter((f) => f.key.startsWith('qc_panel') && ['unknown_key', 'bad_type', 'bad_value'].includes(f.rule));
    assert.deepEqual(bad, []);
  });
});

test('formatCodexQuotaNotice and buildSubstitutionRecord emit verbatim Traditional Chinese and machine-readable fields', () => {
  const originalSeat = { id: 's0', engine: 'gpt-5.6-sol', runner: 'codex', effort: 'max' };
  const substitute = { engine: 'grok-4.7', runner: 'grok', effort: 'high', family: 'xai' };
  assert.equal(
    formatCodexQuotaNotice(substitute),
    'codex 額度用完，由 grok-4.7@grok 代打',
  );
  const record = buildSubstitutionRecord({
    originalSeat,
    substitute,
    reason: 'quota_exhausted',
  });
  assert.deepEqual(record, {
    original_seat: {
      id: 's0',
      engine: 'gpt-5.6-sol',
      runner: 'codex',
      effort: 'max',
    },
    substitute: {
      engine: 'grok-4.7',
      runner: 'grok',
      effort: 'high',
      family: 'xai',
    },
    reason: 'quota_exhausted',
    notice: 'codex 額度用完，由 grok-4.7@grok 代打',
  });
});

test('selectCodexQuotaSubstitute refuses a substitute whose family is already seated unless allowSameFamily is true', () => {
  const panelSeats = [
    { id: 's0', engine: 'gpt-5.6-sol', runner: 'codex', effort: 'max' },
    { id: 's1', engine: 'grok-4.7', runner: 'grok', effort: 'high' },
  ];

  // With only grok-4.8/high@grok offered (same xai family as s1, distinct tuple),
  // it must be refused when allowSameFamily is false/omitted.
  const refused = selectCodexQuotaSubstitute({
    failedSeat: panelSeats[0],
    failedIndex: 0,
    panelSeats,
    implementerEngine: 'claude-sonnet-4-6',
    crossFamilyRequired: false,
    substitutes: ['grok-4.8/high@grok'],
  });
  assert.equal(refused, null);

  // With allowSameFamily: true, the already-seated xai family substitute is allowed.
  const allowed = selectCodexQuotaSubstitute({
    failedSeat: panelSeats[0],
    failedIndex: 0,
    panelSeats,
    implementerEngine: 'claude-sonnet-4-6',
    crossFamilyRequired: false,
    substitutes: ['grok-4.8/high@grok'],
    allowSameFamily: true,
  });
  assert.deepEqual(allowed, {
    engine: 'grok-4.8',
    runner: 'grok',
    effort: 'high',
    family: 'xai',
  });
});

test('classifySeatGapFailure matches agy no_verdict, 401, empty output, and refuses CN-gate text', () => {
  assert.deepEqual(
    classifySeatGapFailure({
      runner: 'agy',
      texts: ['HTTP 401 Unauthorized: invalid API key'],
    }),
    { matched: true, reason: 'auth_failed' },
  );
  assert.deepEqual(
    classifySeatGapFailure({
      runner: 'agy',
      texts: [''],
    }),
    { matched: true, reason: 'no_verdict' },
  );
  assert.deepEqual(
    classifySeatGapFailure({
      runner: 'codex',
      texts: ['seat_idle_timeout: reviewer produced no output for 120s'],
    }),
    { matched: true, reason: 'no_verdict' },
  );
  assert.equal(
    classifySeatGapFailure({
      runner: 'kimi',
      texts: ['cn_model_dispatch_barred moonshot restricted_operator_not_public_source (01M7E2A1, d-1dfcf757)'],
    }),
    null,
  );
});

test('listCodexQuotaSubstitutes returns the ordered eligible cascade', () => {
  const failedSeat = { id: 's0', engine: 'gpt-6-astra', runner: 'codex', effort: 'max', family: 'openai' };
  const panelSeats = [
    failedSeat,
    { id: 's1', engine: 'claude-fable-5-1', runner: 'claude-native', effort: 'high', family: 'anthropic' },
  ];
  const list = listCodexQuotaSubstitutes({
    failedSeat,
    failedIndex: 0,
    panelSeats,
    implementerEngine: 'claude-sonnet-5',
  });
  assert.deepEqual(list, [
    { engine: 'grok-4.7', runner: 'grok', effort: 'high', family: 'xai' },
    { engine: 'gpt-6.1-terra', runner: 'codex', effort: 'high', family: 'openai' },
  ]);
});
