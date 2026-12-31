'use strict';
// Fixture-only tests for grok-usage-observe.js: fake grok scripts in a temp dir, no real grok/network.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseUsage, observeGrokUsage } = require('./grok-usage-observe');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-usage-observe-test-'));
const fakeGrok = path.join(tmp, 'fake-grok');

const SHELL_ROUTE_ERR = "Error: `grok usage` can't show your plan's usage here yet. Run /usage inside grok instead.";

// Shape observed in the 1.0.92 billing log (`billing: fetched credits config`).
const REAL_PAYLOAD = {
  config: {
    creditUsagePercent: 1.0,
    currentPeriod: {
      type: 'USAGE_PERIOD_TYPE_WEEKLY',
      start: '2026-12-31T03:42:18.768071+00:00',
      end: '2027-01-07T03:42:18.768071+00:00',
    },
    onDemandCap: { val: 0 },
    onDemandUsed: { val: 0 },
    prepaidBalance: { val: 0 },
    isUnifiedBillingUser: true,
    billingPeriodStart: '2026-12-31T03:42:18.768071+00:00',
    billingPeriodEnd: '2027-01-07T03:42:18.768071+00:00',
    historyLen: 0,
  },
  onDemandEnabled: null,
  subscriptionTier: 'SuperGrok Heavy',
};

const EXPECTED_REAL = {
  used_pct: 1,
  reset_at: '2027-01-07T03:42:18.768Z',
  period_start: '2026-12-31T03:42:18.768Z',
  tier: 'SuperGrok Heavy',
};

const FAKE_SCRIPT = [
  '#!/bin/sh',
  'if [ "$1" != "usage" ] || [ "$2" != "--json" ]; then',
  '  printf "unexpected args: %s %s\\n" "$1" "$2" >&2',
  '  exit 64',
  'fi',
  'case "$FAKE_MODE" in',
  '  ok) printf "%s" "$FAKE_JSON" ;;',
  '  err) printf "%s\\n" "$FAKE_ERR" >&2; exit "${FAKE_RC:-1}" ;;',
  '  team) printf "%s\\n" "Usage limits are managed by your team." ;;',
  '  bad-json) printf "%s\\n" "not json" ;;',
  '  timeout) exec sleep 5 ;;',
  '  *) exit 2 ;;',
  'esac',
].join('\n') + '\n';

fs.writeFileSync(fakeGrok, FAKE_SCRIPT);
fs.chmodSync(fakeGrok, 0o755);

test.after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function envFor(mode, extra = {}) {
  return {
    ...process.env,
    AUTOPILOT_GROK_USAGE_BIN: fakeGrok,
    FAKE_MODE: mode,
    FAKE_JSON: JSON.stringify(REAL_PAYLOAD),
    FAKE_ERR: SHELL_ROUTE_ERR,
    ...extra,
  };
}

test('parseUsage parses the observed daemon billing payload', () => {
  assert.deepEqual(parseUsage(JSON.stringify(REAL_PAYLOAD)), EXPECTED_REAL);
  assert.deepEqual(parseUsage(REAL_PAYLOAD), EXPECTED_REAL);
});

test('parseUsage tolerates snake_case wrapper, nested envelope, and billingPeriodEnd fallback', () => {
  const nested = {
    data: {
      config: {
        credit_usage_percent: '12.5',
        current_period: {
          type: 'weekly',
          start: '2026-12-01T00:00:00Z',
          end: '2026-12-08T00:00:00Z',
        },
      },
      subscription_tier: 'SuperGrok',
    },
  };
  assert.deepEqual(parseUsage(JSON.stringify(nested)), {
    used_pct: 12.5,
    reset_at: '2026-12-08T00:00:00.000Z',
    period_start: '2026-12-01T00:00:00.000Z',
    tier: 'SuperGrok',
  });

  const fallback = {
    config: {
      creditUsagePercent: 100,
      billingPeriodStart: '2026-12-01T00:00:00Z',
      billingPeriodEnd: '2026-12-08T00:00:00Z',
    },
    subscription_tier: null,
  };
  assert.deepEqual(parseUsage(fallback), {
    used_pct: 100,
    reset_at: '2026-12-08T00:00:00.000Z',
    period_start: '2026-12-01T00:00:00.000Z',
    tier: null,
  });
});

test('parseUsage returns null for non-weekly periods and unparseable input', () => {
  assert.equal(parseUsage({
    config: {
      creditUsagePercent: 50,
      currentPeriod: { type: 'USAGE_PERIOD_TYPE_MONTHLY', end: '2027-01-07T00:00:00Z' },
    },
  }), null, 'monthly period is not weekly usage');
  assert.equal(parseUsage({
    config: { creditUsagePercent: 50 },
  }), null, 'missing reset time');
  assert.equal(parseUsage({
    config: { currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY', end: '2027-01-07T00:00:00Z' } },
  }), null, 'missing usage percent');
  assert.equal(parseUsage({
    config: { creditUsagePercent: -1, currentPeriod: { end: '2027-01-07T00:00:00Z' } },
  }), null, 'negative usage');
  assert.equal(parseUsage(SHELL_ROUTE_ERR), null);
  assert.equal(parseUsage(''), null);
  assert.equal(parseUsage('not json'), null);
  assert.equal(parseUsage(null), null);
  assert.equal(parseUsage([1, 2, 3]), null);
});

test('observeGrokUsage runs only `grok usage --json`, parses the payload, and writes nothing', () => {
  const before = fs.readdirSync(tmp).sort();
  const result = observeGrokUsage({ env: envFor('ok') });
  assert.deepEqual(result, EXPECTED_REAL);
  assert.deepEqual(fs.readdirSync(tmp).sort(), before, 'observer must not create files');
});

test('observeGrokUsage returns null on shell-route error, team text, and invalid JSON', () => {
  assert.equal(observeGrokUsage({ env: envFor('err') }), null);
  assert.equal(observeGrokUsage({ env: envFor('team') }), null);
  assert.equal(observeGrokUsage({ env: envFor('bad-json') }), null);
});

test('observeGrokUsage returns null on missing binary and timeout', () => {
  assert.equal(observeGrokUsage({ env: envFor('ok'), bin: path.join(tmp, 'no-such-grok') }), null);
  const started = Date.now();
  assert.equal(observeGrokUsage({ env: envFor('timeout'), timeoutMs: 100 }), null);
  assert.ok(Date.now() - started < 3000, 'timeout must cap the read-only call');
});
