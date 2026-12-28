'use strict';

// Output-truncation scan of a disposable Claude CLI transcript.
// collect(configDir, sessionId) => { output_truncated, output_truncation_count }.
// output_truncated is true iff any distinct assistant message ended with
// stop_reason "max_tokens" (streaming duplicates of one message id count once),
// false when the transcript was read and none did, and null when the transcript
// could not be read (no file / illegal session id / unreadable projects dir).
// The count is the number of distinct truncated messages, null with null.
// CLI: node scripts/lib/transcript-truncation.js --config-dir <dir> --session <id>
//   stdout: the JSON object on one line.

const fs = require('fs');
const path = require('path');

const SESSION_RE = /^[A-Za-z0-9._-]{1,80}$/;

function collect(configDir, sessionId) {
  const unreadable = { output_truncated: null, output_truncation_count: null };
  if (typeof sessionId !== 'string' || !SESSION_RE.test(sessionId)) return unreadable;
  if (typeof configDir !== 'string' || !configDir) return unreadable;
  let projects;
  try {
    projects = fs.readdirSync(path.join(configDir, 'projects'));
  } catch {
    return unreadable;
  }
  projects.sort();
  const truncatedIds = new Set();
  let found = false;
  for (const proj of projects) {
    if (proj === '.' || proj === '..') continue;
    let txt;
    try {
      txt = fs.readFileSync(path.join(configDir, 'projects', proj, `${sessionId}.jsonl`), 'utf8');
    } catch {
      continue;
    }
    found = true;
    for (const line of txt.split('\n')) {
      if (!line) continue;
      let o;
      try { o = JSON.parse(line); } catch { continue; }
      if (!o || o.type !== 'assistant' || !o.message || typeof o.message !== 'object') continue;
      if (o.message.stop_reason !== 'max_tokens') continue;
      const id = typeof o.message.id === 'string' && o.message.id ? o.message.id : null;
      if (id) truncatedIds.add(id);
      else truncatedIds.add(`<row:${truncatedIds.size}>`);
    }
  }
  if (!found) return unreadable;
  return { output_truncated: truncatedIds.size > 0, output_truncation_count: truncatedIds.size };
}

function cli(argv) {
  let configDir = '';
  let session = '';
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--config-dir') configDir = argv[++i] || '';
    else if (argv[i] === '--session') session = argv[++i] || '';
  }
  process.stdout.write(`${JSON.stringify(collect(configDir, session))}\n`);
}

if (require.main === module) {
  try { cli(process.argv.slice(2)); } catch { process.stdout.write('{"output_truncated":null,"output_truncation_count":null}\n'); }
  process.exit(0);
}

module.exports = { collect };
