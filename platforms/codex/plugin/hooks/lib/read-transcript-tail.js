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
//
// opts (optional object; without it the behaviour is exactly the old one):
//   needle — Buffer or string. A line whose bytes do not contain it is never
//     decoded to a string and onLine is not called for it (byte-level
//     prefilter; oversized counting is unaffected).
//   stopAt — ms timestamp (performance.timeOrigin-based). After every chunk
//     read, once it has passed the scan stops by the first rule that holds:
//       (a) a line closed this call (committed moved past the call's start):
//           stop, nextOffset = committed. The trailing partial has no newline
//           so it is incomplete JSON the caller drops; it is not delivered and
//           is re-read next call.
//       (b) still skipping an oversized line: stop, nextOffset = the byte just
//           read. That line was already counted oversized when the skip began;
//           the remainder is not complete JSON (the caller drops it) and a
//           later call resumes mid-line, so the same line may be counted
//           oversized again — intentionally tolerated.
//       (c) neither: the first line is still short and not oversized, so read
//           one more chunk — it must then close (a) or go oversized (b), so the
//           scan always stops (and always advances, since every read consumes
//           bytes).
//     These rules apply only while there is more to read: a call that reaches
//     EOF is complete (not an early stop) and uses the old no-options rule for
//     nextOffset, returning stopped: false.
function scanTranscriptLines(filePath, startOffset, onLine, chunkBytes, opts) {
  const chunk = chunkBytes > 0 ? chunkBytes : DEFAULT_MAX_BYTES;
  const stopAt = opts && Number.isFinite(opts.stopAt) ? opts.stopAt : null;
  const needle = opts && opts.needle != null
    ? (Buffer.isBuffer(opts.needle) ? opts.needle : Buffer.from(opts.needle, 'utf8'))
    : null;
  const fd = fs.openSync(filePath, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const callStart = Number.isSafeInteger(startOffset) && startOffset >= 0 && startOffset <= size
      ? startOffset
      : 0;
    let offset = callStart;
    let carry = Buffer.alloc(0);
    let skipping = false;
    let bytesScanned = 0;
    let oversizedLines = 0;
    let committed = callStart;
    let stopped = false;
    let nextOffset = callStart;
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
      // 1) Close out any carry left by the previous chunk.
      if (carry.length > 0) {
        const nl = data.indexOf(0x0a);
        if (nl < 0) {
          if (carry.length + data.length > chunk) {
            if (!skipping) { oversizedLines += 1; skipping = true; }
            carry = Buffer.alloc(0);
            i = data.length;
          } else {
            // No newline in this chunk and the line still fits: keep the bytes
            // accumulated so far (a line spanning chunks must not lose its
            // earlier chunks) and mark the whole chunk consumed so step 3 does
            // not clobber the carry with only this chunk.
            carry = Buffer.concat([carry, data]);
            i = data.length;
          }
        } else {
          if (carry.length + nl <= chunk) {
            const full = Buffer.concat([carry, data.subarray(0, nl)]);
            if (!needle || full.includes(needle)) onLine(full.toString('utf8'));
          } else {
            oversizedLines += 1;
          }
          carry = Buffer.alloc(0);
          committed = absPos(data, nl + 1);
          i = nl + 1;
        }
      }
      // 2) End an oversized skip once its newline arrives.
      if (skipping) {
        const nl = data.indexOf(0x0a, i);
        if (nl >= 0) {
          skipping = false;
          committed = absPos(data, nl + 1);
          i = nl + 1;
        }
      }
      // 3) Deliver complete lines in this chunk; keep the trailing partial.
      if (!skipping) {
        let lineStart = i;
        for (;;) {
          const nl = data.indexOf(0x0a, lineStart);
          if (nl < 0) break;
          const line = data.subarray(lineStart, nl);
          if (line.length > chunk) oversizedLines += 1;
          else if (!needle || line.includes(needle)) onLine(line.toString('utf8'));
          lineStart = nl + 1;
          committed = absPos(data, lineStart);
        }
        if (lineStart < data.length) {
          const tail = Buffer.from(data.subarray(lineStart));
          carry = carry.length > 0 ? Buffer.concat([carry, tail]) : tail;
        }
      }
      // 4) Budget check, once per chunk read; acts only when the deadline passed
      //    and the scan has not reached EOF (a call that reads to the end is
      //    complete, not an early stop: it falls through to the EOF rule below).
      if (stopAt !== null && !stopped && offset < size && Date.now() >= stopAt) {
        if (committed > callStart) {
          // (a) a line closed this call: resume right after it; the trailing
          // partial is not delivered (see the stopAt note above).
          stopped = true;
          nextOffset = committed;
          break;
        }
        if (skipping) {
          // (b) budget ran out inside an oversized line (counted when it began);
          // resume mid-line.
          stopped = true;
          nextOffset = offset;
          break;
        }
        // (c) first line still short: read one more chunk; it then closes (a) or
        // goes oversized (b), so the scan always stops and advances.
      }
    }
    // Reached EOF without the budget stopping the scan: old no-options rule.
    if (!stopped) {
      if (!skipping && carry.length > 0) {
        if (!needle || carry.includes(needle)) onLine(carry.toString('utf8'));
      }
      nextOffset = (skipping || carry.length === 0) ? size : committed;
    }
    return { bytesScanned, nextOffset, size, oversizedLines, stopped };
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
