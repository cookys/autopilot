'use strict';

const fs = require('node:fs');

const DEFAULT_MAX_BYTES = 4 * 1024 * 1024;

// Read a suffix of a JSONL transcript. When the read starts mid-file, drop the
// first line only if the byte before the window is not a newline (that line is
// incomplete). `until(text)` false on a truncated window doubles the window and
// reads again, up to the whole file, so a decision that needs the last user
// entry does not change because the first window cut it off.
function resolveMaxBytes(maxBytes) {
  if (maxBytes !== undefined && maxBytes !== null) return maxBytes;
  const fromEnv = Number(process.env.AUTOPILOT_TRANSCRIPT_TAIL_BYTES);
  if (Number.isInteger(fromEnv) && fromEnv > 0) return fromEnv;
  return DEFAULT_MAX_BYTES;
}

function readTranscriptTail(filePath, maxBytes, until) {
  const limit = resolveMaxBytes(maxBytes);
  const fd = fs.openSync(filePath, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    let cap = Math.min(size, limit);
    let out = readSuffix(fd, size, cap);
    if (typeof until === 'function') {
      while (out.truncated && !until(out.text)) {
        if (cap >= size) break;
        const next = Math.min(size, cap * 2);
        if (next === cap) break;
        cap = next;
        out = readSuffix(fd, size, cap);
      }
    }
    return out;
  } finally {
    fs.closeSync(fd);
  }
}

function readSuffix(fd, size, len) {
  if (len <= 0) return { text: '', bytesRead: 0, size, truncated: false };
  const start = size - len;
  const buf = Buffer.allocUnsafe(len);
  const n = fs.readSync(fd, buf, 0, len, start);
  let text = buf.subarray(0, n).toString('utf8');
  const truncated = start > 0;
  if (truncated && n > 0 && !boundaryAtLineStart(fd, start)) {
    const nl = text.indexOf('\n');
    text = nl >= 0 ? text.slice(nl + 1) : '';
  }
  return { text, bytesRead: n, size, truncated };
}

function boundaryAtLineStart(fd, start) {
  const prev = Buffer.alloc(1);
  const n = fs.readSync(fd, prev, 0, 1, start - 1);
  return n === 1 && prev[0] === 0x0a;
}

module.exports = { readTranscriptTail, DEFAULT_MAX_BYTES };
