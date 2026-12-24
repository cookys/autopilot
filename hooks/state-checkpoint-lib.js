/**
 * state-checkpoint-lib — pure helpers extracted from state-checkpoint.js for
 * unit testability. No fs/os/process IO. The wrapper (state-checkpoint.js)
 * keeps all process/fs side-effects.
 *
 * Stability contract: these signatures are exercised by hooks/state-checkpoint.test.js
 * (L1 unit tests) and indirectly via hooks/tests/state-checkpoint-*.test.sh
 * (L2 integration tests). Behavior changes here require updating both layers.
 */

'use strict';

const { StringDecoder } = require('string_decoder');

// === Constants (overridable via env in the wrapper; defaults are the contract here) ===
const PER_TURN_BUDGET = 1500;            // bytes, applies to OLDER turns; newest turn exempt
const THINKING_BLOCK_CAP = 500;          // bytes per thinking block
const MAX_LINE_BYTES = 5 * 1024 * 1024;  // 5 MB; oversize-line skip guard
const FAILURE_COUNTER_STALE_MS = 7 * 24 * 60 * 60 * 1000;  // 7 days

// Pure selector for the failure-counter scan. Given the list of
// `.failure_count_*` files (each {name, mtimeMs}), decide which one is the
// current counter and which are stale orphans the wrapper should unlink.
//
// Returns { current: name|null, stale: [names] }.
// - current = freshest file whose age <= staleMs (null if none qualify)
// - stale   = every file older than staleMs (orphans worth cleaning up)
function selectFailureCounter(files, nowMs, staleMs = FAILURE_COUNTER_STALE_MS) {
  const fresh = [];
  const stale = [];
  for (const f of files) {
    if (nowMs - f.mtimeMs > staleMs) stale.push(f.name);
    else fresh.push(f);
  }
  fresh.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return { current: fresh.length ? fresh[0].name : null, stale };
}

// === Helpers ===

function emitFailure(reason, lastStep, extraDetail = '', stderr = null) {
  // Note: the wrapper hooks/state-checkpoint.js calls this with process.stderr
  // so the diag surfaces in the active session. Library form accepts an
  // optional stderr-like object for unit-test isolation.
  const message = `## Transcript Tail: FAILED
- Reason: ${reason}
- Last successful step: ${lastStep}
${extraDetail ? '- Detail: ' + extraDetail + '\n' : ''}- This means compact will only have machine state + Claude-append (the original failure mode)
`;
  if (stderr && typeof stderr.write === 'function') {
    stderr.write(`[state-checkpoint] ${reason} at "${lastStep}"\n`);
  }
  return message;
}

function truncateUtf8Safe(str, maxBytes) {
  const buf = Buffer.from(str, 'utf8');
  if (buf.length <= maxBytes) return { text: str, truncated: false, originalBytes: buf.length };
  // UTF-8 codepoint boundary detection: continuation bytes have high bits 10xxxxxx (0x80-0xBF).
  // Step back from maxBytes until we hit a non-continuation byte (start of a codepoint).
  // This preserves legitimate U+FFFD chars (replacement-char detection is unreliable for that).
  let cut = maxBytes;
  while (cut > 0 && (buf[cut] & 0xC0) === 0x80) cut--;
  return { text: buf.subarray(0, cut).toString('utf8'), truncated: true, originalBytes: buf.length };
}

function renderContentBlocks(blocks) {
  // blocks: array of content blocks from message.content
  // Renders blocks to text. Per-turn budget enforcement happens in
  // buildTranscriptTail AFTER this, so newest-turn can be exempted there.
  const parts = [];
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue;
    const t = block.type;
    if (t === 'text') {
      parts.push(block.text || '');
    } else if (t === 'thinking') {
      const thinking = block.thinking || block.text || '';
      const { text, truncated } = truncateUtf8Safe(thinking, THINKING_BLOCK_CAP);
      parts.push(`<thinking>${text}${truncated ? '[...thinking truncated]' : ''}</thinking>`);
    } else if (t === 'tool_use') {
      const name = block.name || '<unknown>';
      parts.push(`[tool_use: ${name}(...)]`);
    } else if (t === 'tool_result') {
      let bodySize = 0;
      try {
        if (typeof block.content === 'string') bodySize = block.content.length;
        else if (Array.isArray(block.content)) bodySize = JSON.stringify(block.content).length;
      } catch { /* ignore */ }
      parts.push(`[tool_result: ${bodySize}B]`);
    } else if (t === 'image') {
      parts.push('[image]');
    } else {
      parts.push(`[${t || 'unknown-block'}]`);
    }
  }
  return parts.join('\n');
}

function extractTurn(record) {
  // Returns { role, text, timestamp } with RAW rendered text (no per-turn cap).
  // Per-turn cap is applied in buildTranscriptTail so newest turn can be exempted.
  const role = record.type; // "user" | "assistant"
  const msg = record.message;
  if (!msg) return null;
  let content = msg.content;
  if (typeof content === 'string') {
    return { role, text: content, timestamp: record.timestamp || '' };
  }
  if (Array.isArray(content)) {
    return { role, text: renderContentBlocks(content), timestamp: record.timestamp || '' };
  }
  // Unknown shape — render as JSON stub
  try {
    return { role, text: `[non-standard content: ${JSON.stringify(content).slice(0, 200)}]`, timestamp: record.timestamp || '' };
  } catch {
    return { role, text: '[non-standard content]', timestamp: record.timestamp || '' };
  }
}

// Both in-memory callers and the file reader feed this byte-oriented line scanner.
function createTranscriptScanner({ tailN, inboundOnly = false } = {}) {
  const stats = { totalRecords: 0, filteredOut: 0, oversizeSkipped: 0, errors: 0 };
  const turns = [];
  let totalTurns = 0;
  const pending = new Map();
  let parts = [], length = 0, oversized = false, nonblank = false, previousCR = false;
  let whitespaceDecoder = new StringDecoder('utf8');
  function finishLine() {
    if (!nonblank && whitespaceDecoder.end().trim()) nonblank = true;
    if (oversized) { if (nonblank) stats.oversizeSkipped++; }
    else if (length) {
      const line = Buffer.concat(parts, length).toString('utf8');
      if (line.trim()) {
        if (Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES) stats.oversizeSkipped++;
        else {
          stats.totalRecords++;
          let rec;
          try { rec = JSON.parse(line); } catch { stats.errors++; }
          if (rec !== undefined) {
            processInboundRecord(rec, pending);
            if (!inboundOnly && rec.type !== 'user' && rec.type !== 'assistant') stats.filteredOut++;
            else if (!inboundOnly) {
              const turn = extractTurn(rec);
              if (turn) {
                totalTurns++;
                if (tailN === undefined) turns.push(turn);
                else if (dropToolNoise([turn]).length) {
                  turns.push(turn);
                  if (turns.length > tailN) turns.shift();
                }
              }
            }
          }
        }
      }
    }
    parts = []; length = 0; oversized = false; nonblank = false;
    whitespaceDecoder = new StringDecoder('utf8');
  }
  function add(part) {
    if (!part.length) return;
    if (!nonblank && whitespaceDecoder.write(part).trim()) nonblank = true;
    length += part.length;
    if (length > MAX_LINE_BYTES) { oversized = true; parts = []; }
    else if (!oversized) parts.push(Buffer.from(part));
  }
  return {
    write(chunk) {
      let start = 0;
      for (let i = 0; i < chunk.length; i++) {
        const b = chunk[i];
        if (previousCR) { previousCR = false; if (b === 10) { start = i + 1; continue; } }
        if (b === 10 || b === 13) {
          add(chunk.subarray(start, i)); finishLine(); start = i + 1;
          previousCR = b === 13;
        }
      }
      add(chunk.subarray(start));
    },
    finish() {
      finishLine();
      return { turns, ...stats, totalTurns, inbound: finishInbound(pending) };
    },
  };
}

function parseTranscriptText(raw) {
  const scanner = createTranscriptScanner();
  scanner.write(Buffer.from(raw, 'utf8'));
  const { turns, totalRecords, filteredOut, oversizeSkipped, errors } = scanner.finish();
  return { turns, totalRecords, filteredOut, oversizeSkipped, errors };
}

function buildTranscriptTail(turns, { tailN, byteCap } = {}) {
  // tailN / byteCap injected from the wrapper (which honors env overrides).
  // Defaults here match the wrapper's defaults so unit tests don't need to pass them.
  const TAIL_N = tailN || 20;
  const BYTE_CAP = byteCap || 8192;

  const tail = turns.slice(-TAIL_N);
  if (tail.length === 0) return { body: '', metadata: { kept: 0, droppedToCap: 0, bytesUsed: 0 } };

  // Iterate newest-first, accumulating bytes until cap; newest turn exempt from per-turn cap
  const reversedSelected = [];
  let bytesUsed = 0;
  let droppedToCap = 0;

  for (let i = tail.length - 1; i >= 0; i--) {
    const turn = tail[i];
    const isNewest = i === tail.length - 1;
    let rendered = turn.text;
    if (!isNewest && Buffer.byteLength(rendered, 'utf8') > PER_TURN_BUDGET) {
      const { text, truncated, originalBytes } = truncateUtf8Safe(rendered, PER_TURN_BUDGET);
      rendered = text + (truncated ? `\n[...turn truncated, original size: ${originalBytes}B]` : '');
    }
    const header = `### ${turn.role} [${turn.timestamp}]\n`;
    const segment = header + rendered + '\n\n';
    const segBytes = Buffer.byteLength(segment, 'utf8');

    if (isNewest) {
      reversedSelected.push(segment);
      bytesUsed += segBytes;
    } else if (bytesUsed + segBytes <= BYTE_CAP) {
      reversedSelected.push(segment);
      bytesUsed += segBytes;
    } else {
      const remaining = BYTE_CAP - bytesUsed;
      if (remaining > 200) {
        const { text, truncated } = truncateUtf8Safe(segment, remaining - 50);
        reversedSelected.push(text + (truncated ? '\n[...segment truncated to fit cap]\n\n' : '\n'));
        bytesUsed = BYTE_CAP;
      } else {
        droppedToCap = i + 1;
        break;
      }
    }
  }

  const body = reversedSelected.reverse().join('');
  const result = droppedToCap > 0
    ? `[...older ${droppedToCap} turns truncated to fit ${BYTE_CAP}-byte cap]\n\n` + body
    : body;
  return { body: result, metadata: { kept: reversedSelected.length, droppedToCap, bytesUsed } };
}

// Drop tool bookkeeping from turns before the tail is cut: the 2026-10-13 restore was mostly
// `[tool_use: Bash(...)]` lines. A turn that is only placeholders disappears; a mixed turn keeps its text.
// An empty-thinking-only assistant item also disappears: a `<thinking></thinking>` wrapper with no
// text carries nothing and must never be emitted (the 2400 B injection fix).
const TOOL_NOISE = /^\[(?:tool_use|tool_result|image)[^\]]*\]$/;
const EMPTY_THINKING = /^<thinking>\s*(?:\[\.\.\.thinking truncated\])?<\/thinking>$/;
function dropToolNoise(turns) {
  const out = [];
  for (const t of turns) {
    const kept = String(t.text || '').split('\n').filter((l) => !TOOL_NOISE.test(l.trim()) && !EMPTY_THINKING.test(l.trim())).join('\n').trim();
    if (kept) out.push({ ...t, text: kept });
  }
  return out;
}

// Per-session checkpoint file name. One global compaction-state.md let a
// concurrent session (or a later startup) inject another session's state.
// null when the id cannot be used safely as a file name: the caller then
// writes nothing, because a file no reader can match is only residue.
function compactionStateName(sessionId) {
  if (typeof sessionId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) return null;
  return `compaction-state-${sessionId}.md`;
}

// === Unanswered inbound fleet messages ===
// A fleet message reaches the session as a user turn whose text holds
//   <channel source="fleet" from="ns/courier/member@uuid" message_id="01M..." kind="chat|dispatch" ...>body</channel>
// It counts as answered once a LATER tool call names its message_id: a fleet reply or task_result (message_id) or a
// send (reply_to). Pure: takes the transcript text, returns the unanswered ones oldest first. Body text is data.
const ANSWER_TOOL = /^mcp__(?:[\w-]+__)?fleet__(reply|task_result|send)$/;
const CHANNEL_OPEN = /<channel\s+([^>]*)>/g;
const INBOUND_FIRST_LINE_MAX = 200; // bytes; 12+ entries fit INBOUND_BUDGET 4096

function escapeInboundText(s) {
  return String(s == null ? '' : s).replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function channelAttrs(attrText) {
  const attrs = {};
  const re = /([A-Za-z_][\w-]*)="([^"]*)"/g;
  let m;
  while ((m = re.exec(attrText))) attrs[m[1]] = m[2];
  return attrs;
}

function processInboundRecord(rec, pending) {
    const content = rec && rec.message && rec.message.content;
    if (rec && rec.type === 'user') {
      const texts = typeof content === 'string' ? [content]
        : Array.isArray(content) ? content.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text) : [];
      for (const text of texts) {
        // A block runs from its opening tag to the next opening tag (or the end of the turn); a body that itself
        // contains </channel> must not end it early, so only the final closing tag is stripped.
        const opens = [...text.matchAll(CHANNEL_OPEN)];
        opens.forEach((m, k) => {
          const a = channelAttrs(m[1]);
          if (a.source !== 'fleet' || !a.message_id) return;
          const end = k + 1 < opens.length ? opens[k + 1].index : text.length;
          const inner = text.slice(m.index + m[0].length, end).replace(/\s*<\/channel>\s*$/, '');
          const first = (inner.split('\n').map((l) => l.trim()).find((l) => l) || '');
          const cut = truncateUtf8Safe(first, INBOUND_FIRST_LINE_MAX);
          pending.delete(a.message_id);
          pending.set(a.message_id, {
            message_id: a.message_id, from: (a.from || '').replace(/@[^@/]*$/, ''), kind: a.kind || '', disposition: a.disposition || '',
            reply_to: a.reply_to || '', first_line: `${cut.text}${cut.truncated ? '…' : ''}`,
          });
        });
      }
    } else if (rec && rec.type === 'assistant' && Array.isArray(content)) {
      for (const b of content) {
        if (!b || b.type !== 'tool_use' || typeof b.name !== 'string' || !b.input) continue;
        const t = ANSWER_TOOL.exec(b.name);
        if (!t) continue;
        const id = t[1] === 'send' ? b.input.reply_to : b.input.message_id;
        if (typeof id === 'string') pending.delete(id);
      }
    }
}

function finishInbound(pending) {
  return [...pending.values()];
}

function extractUnansweredChannels(raw) {
  const scanner = createTranscriptScanner({ inboundOnly: true });
  scanner.write(Buffer.from(String(raw || ''), 'utf8'));
  return scanner.finish().inbound;
}

module.exports = {
  extractUnansweredChannels,
  createTranscriptScanner,
  escapeInboundText,
  // Constants
  PER_TURN_BUDGET,
  THINKING_BLOCK_CAP,
  MAX_LINE_BYTES,
  FAILURE_COUNTER_STALE_MS,
  // Pure helpers
  emitFailure,
  truncateUtf8Safe,
  renderContentBlocks,
  extractTurn,
  parseTranscriptText,
  buildTranscriptTail,
  dropToolNoise,
  selectFailureCounter,
  compactionStateName,
};
