#!/usr/bin/env node
/**
 * config-protection — PreToolUse/Write|Edit [OPT-IN]
 * Blocks modifications to linter/formatter config files.
 * Enforces fixing source code rather than weakening rules.
 */

'use strict';
require('./_shared/hook-log.js').armStats('config-protection', module);

const fs = require('fs');
const path = require('path');
const { isEnabled } = require('./_shared/opt-in');

if (!isEnabled('config-protection')) process.exit(0);

const { gateHint } = require('./lib/gate-hint.js');

const PROTECTED_BASENAMES = new Set([
  '.eslintrc', '.eslintrc.js', '.eslintrc.cjs', '.eslintrc.json', '.eslintrc.yaml', '.eslintrc.yml',
  'eslint.config.js', 'eslint.config.mjs', 'eslint.config.ts',
  '.prettierrc', '.prettierrc.js', '.prettierrc.json', '.prettierrc.yaml', '.prettierrc.yml',
  'prettier.config.js', 'prettier.config.mjs',
  'biome.json', 'biome.jsonc',
  '.ruff.toml', 'ruff.toml',
  '.stylelintrc', '.stylelintrc.json', '.stylelintrc.yaml',
]);

try {
  // Read fd 0 directly — opening the '/dev/stdin' PATH throws ENXIO on PreToolUse
  // (see hooks/README.md); fall back to the path for events where it works.
  let raw;
  try { raw = fs.readFileSync(0, 'utf8'); }
  catch { raw = fs.readFileSync('/dev/stdin', 'utf8'); }
  const input = JSON.parse(raw);
  const toolInput = input.tool_input || {};
  const filePath = toolInput.file_path;

  if (!filePath) process.exit(0);

  const basename = path.basename(filePath);
  if (PROTECTED_BASENAMES.has(basename)) {
    process.stderr.write(
      `BLOCKED: '${basename}' is a protected config file. Fix the source code instead of weakening rules.\n` +
      gateHint('改修產品代碼；規則確需調整時走正式流程請操作員核准', 'hooks/README.md') + '\n'
    );
    process.exit(2);
  }

  process.exit(0);
} catch (e) {
  process.stderr.write(`config-protection error: ${e.message}\n`);
  process.exit(0);
}
