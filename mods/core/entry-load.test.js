// mods/core/entry-load.test.js — P3 load-list: worker entry must load zero UI modules.
// Negative control: putting live (or roundtable) back on mods/register.ts turns the UI=0 assertion red.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const MODS = path.join(__dirname, '..');

function uiModulesFromSource(src) {
  const ui = [];
  if (/from\s+['"]\.\/live\//.test(src) || /\bregisterLive\b/.test(src) || /\bresetLiveStart\b/.test(src)) ui.push('live');
  if (/from\s+['"]\.\/roundtable\//.test(src) || /\bregisterRoundtable\b/.test(src)) ui.push('roundtable');
  return ui;
}

function loadedListFromSource(src) {
  const m = src.match(/export const LOADED_UI_MODULES(?:\s*:\s*[^=]+)?\s*=\s*(\[[^\]]*\])/);
  if (!m) return null;
  return JSON.parse(m[1].replace(/'/g, '"'));
}

test('worker entry register.ts: UI module load count is 0 (load list)', () => {
  const src = fs.readFileSync(path.join(MODS, 'register.ts'), 'utf8');
  const ui = uiModulesFromSource(src);
  assert.deepStrictEqual(ui, [], 'worker entry loaded UI modules: ' + ui.join(','));
  const listed = loadedListFromSource(src);
  assert.ok(listed !== null, 'register.ts must export LOADED_UI_MODULES');
  assert.deepStrictEqual(listed, []);
  assert.strictEqual(listed.length, 0);
});

test('PM entry register-pm.ts: load list includes live', () => {
  const p = path.join(MODS, 'register-pm.ts');
  assert.ok(fs.existsSync(p), 'mods/register-pm.ts must exist');
  const src = fs.readFileSync(p, 'utf8');
  const ui = uiModulesFromSource(src);
  assert.ok(ui.includes('live'), 'PM entry must load live, got: ' + ui.join(','));
  const listed = loadedListFromSource(src);
  assert.ok(listed !== null, 'register-pm.ts must export LOADED_UI_MODULES');
  assert.ok(listed.includes('live'));
});

test('repo hooks.json still points at register.ts', () => {
  const hooks = JSON.parse(fs.readFileSync(path.join(MODS, '..', 'hooks', 'hooks.json'), 'utf8'));
  assert.deepStrictEqual(hooks.modules, ['../mods/register.ts']);
});
