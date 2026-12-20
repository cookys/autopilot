'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { preOpenOverreach } = require('./lib/card-overreach.js');

const TIER_REFUSAL = 'tier 1（可回復，lane 自己處理）';
const env = { AUTOPILOT_CARD_PREGATE: '1' };

function gate(ex, notAuthorized) {
  return preOpenOverreach({ kind: 'decide', 'not-authorized': notAuthorized }, ex, env);
}

test('public-release + scope external + tier 1 is not a tier refusal', () => {
  const r = gate({
    category: 'public-release', scope: 'external', tier: '1',
    'hangar-path': 'lane 可自己發', signals: 'publish',
  }, 'irreversible');
  const message = r ? r.message : '';
  assert.ok(!message.includes(TIER_REFUSAL), message);
});

test('money + scope fleet-internal + tier 1 is not a tier refusal', () => {
  const r = gate({
    category: 'money', scope: 'fleet-internal', tier: '1',
    'hangar-path': 'lane 可自己付', signals: 'spend',
  }, 'irreversible');
  assert.ok(r, 'later fleet-internal rules may still refuse');
  assert.equal(r.code, 7);
  assert.ok(!r.message.includes(TIER_REFUSAL), r.message);
});

test('unbackable-loss + fleet-internal + tier 1 with a hangar path is still a tier refusal', () => {
  const r = gate({
    category: 'unbackable-loss', scope: 'fleet-internal', tier: '1',
    'hangar-path': 'lane 可自己刪', signals: 'destroy',
  }, 'irreversible');
  assert.ok(r);
  assert.equal(r.code, 7);
  assert.ok(r.message.includes(TIER_REFUSAL), r.message);
  assert.ok(r.message.includes('這樣寫就會過'), r.message);
});

test('goal without goal-change + fleet-internal + tier 1 is still refused', () => {
  const r = gate({
    category: 'goal', scope: 'fleet-internal', tier: '1',
    'hangar-path': 'read-only compare', signals: 'read',
  }, 'irreversible');
  assert.ok(r);
  assert.equal(r.code, 7);
  assert.ok(r.message.includes(TIER_REFUSAL), r.message);
});

test('fleet-internal --token existing is refused even when --hangar-path is omitted', () => {
  const r = gate({
    category: 'identity', scope: 'fleet-internal', tier: '2',
    token: 'existing', reversible: 'yes', signals: 'own-login',
  }, 'irreversible');
  assert.ok(r, 'omitting --hangar-path must not bypass the existing-token guard');
  assert.equal(r.code, 7);
  assert.ok(r.message.includes('既有 token'), r.message);
});

test('supplied blank --tier or --scope is refused; omission still passes', () => {
  const blankTier = gate({ category: 'goal', tier: ' ', scope: 'external' }, 'goal-change');
  assert.ok(blankTier);
  assert.equal(blankTier.code, 7);
  assert.ok(blankTier.message.includes('欄位無效'), blankTier.message);
  const blankScope = gate({
    category: 'identity', tier: '2', scope: ' ', token: 'existing',
    reversible: 'yes', signals: 'own-login',
  }, 'irreversible');
  assert.ok(blankScope, 'blank --scope must not skip scope validation or the existing-token path');
  assert.equal(blankScope.code, 7);
  assert.ok(blankScope.message.includes('欄位無效'), blankScope.message);
  const omitted = gate({ category: 'goal' }, 'goal-change');
  assert.equal(omitted, null);
});

test('supplied invalid --tier or --scope is refused; omission still passes', () => {
  const badTier = gate({ category: 'goal', tier: '9', scope: 'external' }, 'goal-change');
  assert.ok(badTier);
  assert.equal(badTier.code, 7);
  assert.ok(badTier.message.includes('欄位無效'), badTier.message);
  const badScope = gate({
    category: 'identity', tier: '2', scope: 'fleet_internal', token: 'existing',
    reversible: 'yes', signals: 'own-login', 'hangar-path': 'copy existing token',
  }, 'irreversible');
  assert.ok(badScope);
  assert.equal(badScope.code, 7);
  assert.ok(badScope.message.includes('欄位無效'), badScope.message);
  const omitted = gate({ category: 'goal' }, 'goal-change');
  assert.equal(omitted, null);
});

test('negative control: blank --scope treated as omitted lets --scope " " + --token existing through', () => {
  const srcPath = require('path').join(__dirname, 'lib', 'card-overreach.js');
  const src = require('fs').readFileSync(srcPath, 'utf8');
  const find = "if (ex.scope !== undefined && !['fleet-internal', 'external'].includes(ex.scope)) {";
  assert.ok(src.includes(find), 'mutation anchor missing');
  const mutated = src.replace(find, "if (ex.scope !== undefined && String(ex.scope).trim() !== '' && !['fleet-internal', 'external'].includes(ex.scope)) {");
  const f = require('path').join(__dirname, 'lib', `.od-blank-scope-mut-${process.pid}.js`);
  require('fs').writeFileSync(f, mutated);
  try {
    delete require.cache[require.resolve(f)];
    const { preOpenOverreach } = require(f);
    const r = preOpenOverreach({ kind: 'decide', 'not-authorized': 'irreversible' }, {
      category: 'identity', tier: '2', scope: ' ', token: 'existing',
      reversible: 'yes', signals: 'own-login',
    }, env);
    assert.equal(r, null, 'the broken check must allow blank --scope, so the refusal above would go red');
  } finally {
    require('fs').rmSync(f, { force: true });
  }
});

test('negative control: invalid --tier treated as omitted lets --tier 9 through', () => {
  const srcPath = require('path').join(__dirname, 'lib', 'card-overreach.js');
  const src = require('fs').readFileSync(srcPath, 'utf8');
  const find = "if (!['0', '1', '2'].includes(String(ex.tier))) badGate.push(`--tier 0|1|2（收到 \"${ex.tier}\"）`);";
  assert.ok(src.includes(find), 'mutation anchor missing');
  const mutated = src.replace(find, '');
  const f = require('path').join(__dirname, 'lib', `.od-tier-mut-${process.pid}.js`);
  require('fs').writeFileSync(f, mutated);
  try {
    delete require.cache[require.resolve(f)];
    const { preOpenOverreach } = require(f);
    const r = preOpenOverreach({ kind: 'decide', 'not-authorized': 'goal-change' }, {
      category: 'goal', tier: '9', scope: 'external',
    }, env);
    assert.equal(r, null, 'the broken check must allow --tier 9, so the refusal above would go red');
  } finally {
    require('fs').rmSync(f, { force: true });
  }
});

test('negative control: requiring hangar-path on the existing-token refusal lets the omitted-path card through', () => {
  const srcPath = require('path').join(__dirname, 'lib', 'card-overreach.js');
  const src = require('fs').readFileSync(srcPath, 'utf8');
  const find = "if (ex.scope === 'fleet-internal' && ex.token === 'existing')";
  assert.ok(src.includes(find), 'mutation anchor missing');
  const mutated = src.replace(find, "if (hangarGiven && ex.scope === 'fleet-internal' && ex.token === 'existing')");
  const f = require('path').join(__dirname, 'lib', `.od-token-mut-${process.pid}.js`);
  require('fs').writeFileSync(f, mutated);
  try {
    delete require.cache[require.resolve(f)];
    const { preOpenOverreach } = require(f);
    const r = preOpenOverreach({ kind: 'decide', 'not-authorized': 'irreversible' }, {
      category: 'identity', scope: 'fleet-internal', tier: '2',
      token: 'existing', reversible: 'yes', signals: 'own-login',
    }, env);
    assert.equal(r, null, 'the broken guard must allow the omitted-path card, so the regression above would go red');
  } finally {
    require('fs').rmSync(f, { force: true });
  }
});
