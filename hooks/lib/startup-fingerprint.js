'use strict';
/**
 * startup-fingerprint — record sha256/16 of the plugin files a session started with.
 * No judgment here. Paths under $HOME/.claude are skipped and never read.
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

function claudeHome(env = process.env) {
  return path.resolve(env.HOME || os.homedir(), '.claude');
}

function underClaude(filePath, root) {
  const abs = path.resolve(String(filePath));
  return abs === root || abs.startsWith(root + path.sep);
}

function sha16(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16);
}

function compute({ pluginRoot, extraFiles, env = process.env } = {}) {
  const root = claudeHome(env);
  const files = [
    path.join(pluginRoot, 'hooks', 'hooks.json'),
    path.join(pluginRoot, '.claude-plugin', 'plugin.json'),
    path.join(pluginRoot, '.mcp.json'),
    ...(Array.isArray(extraFiles) ? extraFiles : []),
  ];
  const out = {};
  for (const file of files) {
    if (typeof file !== 'string' || file === '') continue;
    if (underClaude(file, root)) continue;
    let target = file;
    try {
      target = fs.realpathSync(file);
    } catch {
      out[file] = 'absent';
      continue;
    }
    if (underClaude(target, root)) continue;
    try {
      out[file] = sha16(fs.readFileSync(target));
    } catch {
      out[file] = 'absent';
    }
  }
  return { at: new Date().toISOString(), files: out };
}

module.exports = { compute };
