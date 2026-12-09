#!/usr/bin/env node
'use strict';
/**
 * rolling-input-record — UserPromptSubmit hook (default-on, silent).
 * Appends the human's prompt to the seat's rolling file (hooks/lib/rolling-input.js). Prints nothing, logs nothing.
 * Fail-open: any error exits 0.
 */
const fs = require('fs');

try {
  const payload = JSON.parse(fs.readFileSync(0, 'utf8'));
  if (payload && !payload.agent_id) {
    const text = typeof payload.prompt === 'string' ? payload.prompt : '';
    const R = require('./lib/rolling-input.js');
    const sid = payload.session_id || process.env.CLAUDE_CODE_SESSION_ID || '';
    const cfg = R.readConfig();
    R.append(R.rollingFile(R.seatKey(sid)), text, cfg.keep);
  }
} catch { /* fail-open, no log */ }
process.exit(0);
