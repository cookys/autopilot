'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const DEFAULT_MAX_BYTES = 4 * 1024 * 1024;
// A single JSONL line above this is skipped, not concatenated. Joining a
// >512 MiB hole into one string throws ERR_STRING_TOO_LONG; a queued_command
// row is far smaller than one chunk.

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

function scanOffsetPath(stateDir, transcriptPath) {
  const hash = crypto.createHash('sha256').update(String(transcriptPath)).digest('hex');
  return path.join(stateDir, `native-msg-scan-${hash}.offset`);
}

// Missing, unreadable, or non-integer contents mean "scan from the start".
function readScanOffset(filePath) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    return 0;
  }
  const text = raw.trim();
  if (!/^\d+$/.test(text)) return 0;
  const n = Number(text);
  if (!Number.isSafeInteger(n) || n < 0) return 0;
  return n;
}

function writeScanOffset(filePath, offset) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${require('worker_threads').threadId}.tmp`);
  fs.writeFileSync(tmp, `${offset}\n`);
  fs.renameSync(tmp, filePath);
}

// Stream [startOffset, EOF) in chunks. A line split across chunks is joined.
// bytesScanned counts bytes read this call. nextOffset resumes after the last
// newline. A tail with no newline is passed to onLine (the caller drops a
// partial JSON row) but is not committed, so the next scan retries it. A line
// longer than one chunk is not parsed: oversizedLines counts it and the offset
// moves past it. An offset past EOF rescans from 0.
function scanTranscriptLines(filePath, startOffset, onLine, chunkBytes) {
  const chunk = chunkBytes > 0 ? chunkBytes : DEFAULT_MAX_BYTES;
  const fd = fs.openSync(filePath, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    let offset = Number.isSafeInteger(startOffset) && startOffset >= 0 && startOffset <= size
      ? startOffset
      : 0;
    let carry = Buffer.alloc(0);
    let skipping = false;
    let bytesScanned = 0;
    let oversizedLines = 0;
    let committed = offset;
    const absPos = (data, index) => offset - data.length + index;
    while (offset < size) {
      const len = Math.min(chunk, size - offset);
      const buf = Buffer.allocUnsafe(len);
      const n = fs.readSync(fd, buf, 0, len, offset);
      if (n <= 0) break;
      bytesScanned += n;
      offset += n;
      const data = buf.subarray(0, n);
      let i = 0;
      if (carry.length > 0) {
        const nl = data.indexOf(0x0a);
        if (nl < 0) {
          if (carry.length + data.length > chunk) {
            if (!skipping) oversizedLines += 1;
            skipping = true;
            carry = Buffer.alloc(0);
          } else {
            carry = Buffer.concat([carry, data]);
          }
          continue;
        }
        if (carry.length + nl <= chunk) {
          onLine(Buffer.concat([carry, data.subarray(0, nl)]).toString('utf8'));
        } else {
          oversizedLines += 1;
        }
        carry = Buffer.alloc(0);
        committed = absPos(data, nl + 1);
        i = nl + 1;
      }
      if (skipping) {
        const nl = data.indexOf(0x0a, i);
        if (nl < 0) continue;
        skipping = false;
        committed = absPos(data, nl + 1);
        i = nl + 1;
      }
      let lineStart = i;
      for (; i < data.length; i += 1) {
        if (data[i] !== 0x0a) continue;
        const line = data.subarray(lineStart, i);
        if (line.length <= chunk) onLine(line.toString('utf8'));
        else oversizedLines += 1;
        lineStart = i + 1;
        committed = absPos(data, lineStart);
      }
      if (lineStart < data.length) carry = Buffer.from(data.subarray(lineStart));
    }
    if (!skipping && carry.length > 0) onLine(carry.toString('utf8'));
    const nextOffset = skipping || carry.length === 0 ? size : committed;
    return { bytesScanned, nextOffset, size, oversizedLines };
  } finally {
    fs.closeSync(fd);
  }
}

module.exports = {
  readTranscriptTail,
  DEFAULT_MAX_BYTES,
  scanTranscriptLines,
  scanOffsetPath,
  readScanOffset,
  writeScanOffset,
};
