#!/usr/bin/env node
'use strict';
// qualify-journal.js — per-sitting append-only replay journal for consult/discuss
// qualification resume (plan 2026-12-23 "考試續跑最小版").
//
// Contract:
//   - One sitting writes ONE file of its own, created exclusively ('wx'), file
//     mode 600, journal dir mode 700. It never touches another sitting's file.
//   - Line 1: the header (format version, role, run_nonce, issued_at, config
//     fingerprint, creating process identity, resumed_from). Then one line per
//     case: { type:'case', index (continuous from 0), envelope_sha256,
//     result (the whole executePanelCase object), recorded_at }. Each line is
//     fsynced before the next case starts, so a SIGKILLed sitting keeps every
//     completed case. The final line is { type:'done' } and is written only
//     when the sitting ran to its verdict.
//   - openForResume(file, expectedFingerprint) validates and returns the
//     header plus the recorded lines; every rejection is one Chinese sentence
//     naming the reason. Rejections never modify the file.
//   - The replay decision itself lives in shouldReplayRecord — the single
//     seam the resume tests mutate for the negative control (replay a recorded
//     fault vs. fraudulently retake it).
//   - Journal and error messages never carry endpoint text: the caller passes
//     only hashes in the fingerprint.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const FORMAT_VERSION = 1;
const RESUME_MAX_AGE_MS = 72 * 60 * 60 * 1000;

function sha256Hex(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

// /proc/<pid>/stat field 22 (starttime in clock ticks): pid reuse-proof liveness.
// A reaped-but-unwaited child (zombie, state Z) still has a /proc entry with
// its original start ticks — it is dead for our purposes, so the state comes
// back alongside the ticks.
function readProcessStat(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    // comm (field 2) may contain spaces and parentheses — parse after its ')'.
    const afterComm = stat.slice(stat.lastIndexOf(')') + 2);
    const fields = afterComm.split(' ');
    return { state: fields[0], start_ticks: fields[19] || null }; // fields 3 and 22
  } catch {
    return null;
  }
}

function readStartTicks(pid) {
  const stat = readProcessStat(pid);
  return stat ? stat.start_ticks : null;
}

function processIdentity() {
  return {
    hostname: os.hostname(),
    pid: process.pid,
    start_ticks: readStartTicks(process.pid),
  };
}

// True only when the recorded process is plausibly still running HERE: same
// machine, live pid, same start ticks. A different host is unobservable and
// treated as not running.
function isOriginalProcessRunning(identity) {
  if (!identity || typeof identity !== 'object') return false;
  if (identity.hostname !== os.hostname()) return false;
  const pid = identity.pid;
  if (!Number.isInteger(pid) || pid <= 0) return false;
  const haveProc = fs.existsSync('/proc/self/stat');
  if (haveProc) {
    const stat = readProcessStat(pid);
    if (!stat) return false; // /proc exists, pid does not
    if (stat.state === 'Z' || stat.state === 'X') return false; // zombie: already exited
    return identity.start_ticks != null
      ? identity.start_ticks === stat.start_ticks
      : true;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function journalName(role, when) {
  const compact = new Date(when).toISOString().replace(/[-:]/gu, '').replace(/\..*$/u, 'Z');
  const rand = crypto.randomBytes(4).toString('hex'); // 8 hex chars
  return `qualify-${role}-${compact}-${rand}.jsonl`;
}

function createJournal({ dir, role, header, partial = false }) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, journalName(role, Date.now()));
  const fd = fs.openSync(partial ? `${file}.partial` : file, 'wx', 0o600);
  let closed = false;
  const writeLine = (obj) => {
    // writeFileSync writes the whole line or throws: a bare writeSync may
    // partially write and return, and a half-written LAST copied line would
    // publish a journal that silently dropped the record (e.g. the
    // disqualification) on resume.
    fs.writeFileSync(fd, `${JSON.stringify(obj)}\n`);
    fs.fsyncSync(fd);
  };
  writeLine({
    type: 'header',
    format_version: FORMAT_VERSION,
    role,
    ...header,
    process: processIdentity(),
  });
  return {
    path: file,
    publish() { fs.renameSync(`${file}.partial`, file); },
    // Append one already-serialized case line verbatim (resume replay).
    appendRawLine(raw) {
      fs.writeFileSync(fd, `${raw}\n`);
      fs.fsyncSync(fd);
    },
    appendRecord({ index, envelope_sha256, result, recorded_at }) {
      writeLine({ type: 'case', index, envelope_sha256, result, recorded_at });
    },
    writeDone({ recorded_at } = {}) {
      writeLine({ type: 'done', recorded_at: recorded_at || new Date().toISOString() });
    },
    close() {
      if (closed) return;
      closed = true;
      fs.closeSync(fd);
    },
  };
}

// The replay-vs-retake decision for one pending recorded case. Production
// always replays; the resume test's negative control patches this to retake
// faulted cases and must turn the equivalence test red.
function shouldReplayRecord(record) {
  return Boolean(record && record.result && typeof record.result === 'object');
}

// Acquire a validated journal by exactly one rename: two concurrent resumes
// race on the same source path, the loser's rename fails (ENOENT) and it
// rejects without touching anything.
function acquireRenamed(file) {
  const target = `${file}.resumed`;
  fs.renameSync(file, target);
  return target;
}

function parseFingerprintDifferences(expected, observed) {
  const names = new Set();
  for (const key of Object.keys(expected || {})) {
    if ((observed || {})[key] !== expected[key]) names.add(key);
  }
  for (const key of Object.keys(observed || {})) {
    if (!(expected || {})[key]) names.add(key);
  }
  return [...names].sort();
}

function openForResume(file, expectedFingerprint) {
  if (/\.(?:resumed|partial)$/u.test(file)) throw new Error('續跑失敗：這份錄音已經被接續過，請改用同目錄最新的 .jsonl');
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch {
    throw new Error(`續跑失敗：錄音檔不存在或無法讀取（${file}）`);
  }
  if (stat.isSymbolicLink()) throw new Error('續跑失敗：錄音檔是符號連結，拒絕續跑');
  if (!stat.isFile()) throw new Error('續跑失敗：錄音檔路徑不是普通檔案');
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
    throw new Error('續跑失敗：錄音檔不是本人的檔');
  }
  const text = fs.readFileSync(file, 'utf8');
  const lines = text.split('\n');
  // The final split element is either the '' left by the trailing newline or
  // an incomplete tail line (no trailing newline) — the one line that may be
  // dropped. A blank line ANYWHERE ELSE stays and fails the parse below.
  lines.pop();
  const complete = lines;
  let header;
  try {
    header = JSON.parse(complete[0]);
  } catch {
    throw new Error('續跑失敗：錄音檔沒有可解析的檔頭');
  }
  if (header.format_version !== FORMAT_VERSION) {
    throw new Error('續跑失敗：錄音檔格式版本不同');
  }
  const fingerprintDiff = parseFingerprintDifferences(expectedFingerprint, header.fingerprint);
  if (fingerprintDiff.length > 0) {
    throw new Error(`續跑失敗：設定指紋不同（${fingerprintDiff.join('、')}）`);
  }
  const records = [];
  let done = false;
  for (let i = 1; i < complete.length; i += 1) {
    let line;
    try {
      line = JSON.parse(complete[i]);
    } catch {
      throw new Error('續跑失敗：錄音檔中間有壞行');
    }
    if (line.type === 'done') {
      if (i !== complete.length - 1) throw new Error('續跑失敗：錄音檔中間有壞行（done 不是最後一行）');
      done = true;
      break;
    }
    if (line.type !== 'case' || line.index !== records.length
      || typeof line.envelope_sha256 !== 'string'
      || !line.result || typeof line.result !== 'object') {
      throw new Error('續跑失敗：錄音檔序號不連續或有壞行');
    }
    records.push({ ...line, raw: complete[i] });
  }
  if (done) throw new Error('續跑失敗：這場已經考完');
  if (isOriginalProcessRunning(header.process)) {
    throw new Error('續跑失敗：原本那場還在跑');
  }
  const lastTime = records.length > 0
    ? records[records.length - 1].recorded_at
    : header.issued_at;
  const lastMs = Date.parse(lastTime);
  if (!Number.isFinite(lastMs) || Date.now() - lastMs > RESUME_MAX_AGE_MS) {
    throw new Error('續跑失敗：最後一筆記錄已超過 72 小時');
  }
  return { header, records, done };
}

module.exports = {
  FORMAT_VERSION,
  RESUME_MAX_AGE_MS,
  acquireRenamed,
  createJournal,
  isOriginalProcessRunning,
  openForResume,
  processIdentity,
  sha256Hex,
  shouldReplayRecord,
};
