#!/usr/bin/env node
/**
 * no-op-rerun-guard — PreToolUse Bash, PostToolUse Bash, PreToolUse fleet send/reply, Stop.
 *
 * Calls scripts/lib/no-op-rerun.js decideNoOpRerun. (a) and (b) block only when
 * no_op_rerun.mode / AUTOPILOT_NO_OP_RERUN_MODE is block (default warn). (c) warns.
 * State files: $XDG_RUNTIME_DIR or /dev/shm, autopilot-noop-rerun/<sha256>.json.
 * AUTOPILOT_NO_OP_RERUN_MODE=off disables the guard.
 *
 * Transcript reads are incremental: cursor-<sha256(path)>.json in the same state dir
 * keeps byte offset, user-turn count and first task id; any mismatch rescans from 0.
 * Not detected: an in-place edit that keeps inode, line boundary and both hashed 4 KiB
 * windows (transcripts are append-only). HEAD is read from files; doubt spawns git.
 */
'use strict';

require('./_shared/hook-log.js').armStats('no-op-rerun-guard', module);

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { record, callFields } = require('./_shared/hook-log.js');
const {
  decideNoOpRerun, resolveMode, stateDir, REASON,
} = require('../scripts/lib/no-op-rerun.js');

const CHUNK_SIZE = 4 * 1024 * 1024;
const FIRST_BACK_CHUNK = 64 * 1024;
const HASH_SIZE = 4096;
const CURSOR_VERSION = 1;
const TASK_ID = /\b(01[0-9A-Z]{24})\b/;
const USER_BYTES = Buffer.from('"user"');
const ESCAPE_BYTES = Buffer.from('\\u');
// The file-based HEAD path accepts only the plain sha1 layout; anything else is git's call.
const SHA = /^[0-9a-f]{40}$/;
const NULL_SHA = '0'.repeat(40);
const SAFE_EXTENSIONS = new Set(['worktreeconfig', 'partialclone', 'preciousobjects', 'noop']);

function readStdin() {
  try { return fs.readFileSync(0, 'utf8'); } catch { return ''; }
}

// Contents of a regular file, null when it does not exist. A symlink (git may read
// it as a symbolic ref) or any other file type throws, which means "ask git".
function readPlain(file) {
  let st;
  try { st = fs.lstatSync(file); } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  if (!st.isFile()) throw new Error('not a plain file');
  return fs.readFileSync(file, 'utf8');
}

function isPlainDir(dir) {
  return fs.lstatSync(dir).isDirectory();
}

// Repository format 0 (or 1 with ref-neutral extensions); reftable, sha256 and
// anything unrecognised go to git.
function plainRepoFormat(config) {
  let section = '';
  for (const raw of config.split('\n')) {
    let line = raw.trim();
    const header = /^\[\s*([A-Za-z0-9.-]+)(?:\s+"(?:[^"\\]|\\.)*")?\s*\](.*)$/.exec(line);
    if (header) {
      section = header[1].toLowerCase();
      line = header[2].trim();
    } else if (line.startsWith('[')) {
      return false;
    }
    if (!line || line[0] === '#' || line[0] === ';') continue;
    const key = line.split('=')[0].trim().toLowerCase();
    if (section === 'extensions' && !SAFE_EXTENSIONS.has(key)) return false;
    if (section === 'core' && key === 'repositoryformatversion' && !/=\s*[01]$/.test(line)) return false;
  }
  return true;
}

function safeRefName(ref) {
  if (!/^refs\/[A-Za-z0-9._\/-]+$/.test(ref) || ref.includes('..') || ref.endsWith('.')) return false;
  if (/^refs\/(?:bisect|worktree|rewritten)(?:\/|$)/.test(ref)) return false;
  return ref.split('/').every((part) => part && !part.startsWith('.') && !part.endsWith('.lock'));
}

// sha of a loose or packed ref, or '' when git has to decide.
function refSha(commonDir, ref) {
  const parts = ref.split('/');
  let dir = commonDir;
  let missing = false;
  for (const part of parts.slice(0, -1)) {
    dir = path.join(dir, part);
    try {
      if (!isPlainDir(dir)) return '';
    } catch (err) {
      if (err.code !== 'ENOENT') return '';
      missing = true;
      break;
    }
  }
  if (!missing) {
    const loose = readPlain(path.join(commonDir, ref));
    if (loose !== null) {
      const sha = loose.replace(/\n$/, '');
      return SHA.test(sha) ? sha : '';
    }
  }
  const packed = readPlain(path.join(commonDir, 'packed-refs'));
  if (packed === null || !packed.endsWith('\n')) return '';
  let found = '';
  let matches = 0;
  // Validate every line: git rejects the whole file on a bad one.
  for (const line of packed.slice(0, -1).split('\n')) {
    if (/^#/.test(line) || /^\^[0-9a-f]{40}$/.test(line)) continue;
    const item = /^([0-9a-f]{40}) (refs\/[^\s]+)$/.exec(line);
    if (!item) return '';
    if (item[2] === ref) {
      found = item[1];
      matches += 1;
    }
  }
  return matches === 1 ? found : '';
}

// HEAD of the repository containing cwd, read from files; '' whenever in doubt.
function headFromFiles(cwd) {
  if (['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_CEILING_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_OBJECT_DIRECTORY']
    .some((name) => Object.prototype.hasOwnProperty.call(process.env, name))) return '';

  const uid = process.getuid();
  let dir = fs.realpathSync(cwd);
  // Inside a git dir, git's own discovery rules differ from the walk below.
  if (dir.split(path.sep).includes('.git')) return '';
  const startDev = fs.statSync(dir).dev;
  let gitEntry;
  for (;;) {
    const st = fs.statSync(dir);
    // git stops discovery at a filesystem boundary by default.
    if (!st.isDirectory() || st.uid !== uid || st.dev !== startDev) return '';
    const candidate = path.join(dir, '.git');
    try {
      fs.lstatSync(candidate);
      gitEntry = candidate;
      break;
    } catch (err) {
      if (err.code !== 'ENOENT') return '';
    }
    // A HEAD file without .git may be a bare repository that git would pick first.
    if (fs.existsSync(path.join(dir, 'HEAD'))) return '';
    const parent = path.dirname(dir);
    if (parent === dir) return '';
    dir = parent;
  }

  const entryStat = fs.lstatSync(gitEntry);
  if (entryStat.uid !== uid) return '';
  let gitDir;
  if (entryStat.isDirectory()) {
    gitDir = gitEntry;
  } else if (entryStat.isFile()) {
    const match = /^gitdir: ([^\r\n]+)\n?$/.exec(fs.readFileSync(gitEntry, 'utf8'));
    if (!match) return '';
    gitDir = path.resolve(dir, match[1]);
  } else {
    return '';
  }

  const gitStat = fs.lstatSync(gitDir);
  if (!gitStat.isDirectory() || gitStat.uid !== uid) return '';
  let commonDir = gitDir;
  const common = readPlain(path.join(gitDir, 'commondir'));
  if (common !== null) {
    const match = /^([^\r\n]+)\n?$/.exec(common);
    if (!match) return '';
    commonDir = path.resolve(gitDir, match[1]);
  }
  // git's own repository test needs HEAD, objects/ and refs/; without them it
  // walks further up, so an incomplete directory must not answer here.
  const commonStat = fs.lstatSync(commonDir);
  if (!commonStat.isDirectory() || commonStat.uid !== uid) return '';
  if (!fs.statSync(path.join(commonDir, 'objects')).isDirectory() || !isPlainDir(path.join(commonDir, 'refs'))) return '';
  const config = readPlain(path.join(commonDir, 'config'));
  if (config === null || !plainRepoFormat(config)) return '';
  if (fs.existsSync(path.join(commonDir, 'reftable'))) return '';

  const raw = readPlain(path.join(gitDir, 'HEAD'));
  if (raw === null) return '';
  const head = raw.replace(/\n$/, '');
  let sha = head;
  if (!SHA.test(head)) {
    const match = /^ref: (.+)$/.exec(head);
    if (!match || !safeRefName(match[1])) return '';
    sha = refSha(commonDir, match[1]);
  }
  return sha === NULL_SHA ? '' : sha;
}

function gitHead(cwd) {
  try {
    const sha = headFromFiles(cwd);
    if (sha) return sha;
  } catch { /* Anything we cannot read confidently goes to git. */ }
  const { spawnSync } = require('child_process');
  const r = spawnSync('git', ['-C', cwd, 'rev-parse', 'HEAD'], { encoding: 'utf8', timeout: 5000 });
  if (r.status !== 0) return '';
  return (r.stdout || '').trim();
}

function exitCodeOf(input) {
  const tr = input.tool_response;
  if (tr && typeof tr === 'object') {
    if (typeof tr.exit_code === 'number') return tr.exit_code;
    if (typeof tr.exitCode === 'number') return tr.exitCode;
    if (tr.is_error) return 1;
  }
  return null;
}

function messageBody(input) {
  const ti = input.tool_input || {};
  return String(ti.message || ti.text || ti.body || ti.content || input.message || '');
}

function onlyToolResult(content) {
  if (!Array.isArray(content) || content.length === 0) return false;
  return content.every((part) => part && part.type === 'tool_result');
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((part) => (part && part.type === 'text' && typeof part.text === 'string' ? part.text : '')).filter(Boolean).join('\n');
}

function entryRole(entry) {
  return entry && (entry.type || (entry.message && entry.message.role));
}

function openTranscript(input) {
  const tp = input.transcript_path;
  if (typeof tp !== 'string' || tp === '') return null;
  const st = fs.lstatSync(tp);
  if (!st.isFile() || st.isSymbolicLink()) return null;
  const fd = fs.openSync(tp, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.dev !== st.dev || opened.ino !== st.ino) {
      fs.closeSync(fd);
      return null;
    }
    return { fd, st: opened };
  } catch (err) {
    fs.closeSync(fd);
    throw err;
  }
}

function readAt(fd, length, position) {
  const buffer = Buffer.allocUnsafe(length);
  let done = 0;
  while (done < length) {
    const n = fs.readSync(fd, buffer, done, length - done, position + done);
    if (!n) throw new Error('short transcript read');
    done += n;
  }
  return buffer;
}

function hashAt(fd, start, length) {
  return crypto.createHash('sha256').update(readAt(fd, length, start)).digest('hex');
}

function privateStateDir() {
  const dir = stateDir(process.env);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    let st = fs.lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== process.getuid()) return null;
    if ((st.mode & 0o777) !== 0o700) {
      fs.chmodSync(dir, 0o700);
      st = fs.lstatSync(dir);
      if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== process.getuid() ||
          (st.mode & 0o777) !== 0o700) return null;
    }
    return dir;
  } catch {
    return null;
  }
}

function cursorPath(dir, transcriptPath) {
  const hash = crypto.createHash('sha256').update(transcriptPath).digest('hex');
  return path.join(dir, `cursor-${hash}.json`);
}

function readCursor(file, fd, st, sessionId) {
  try {
    const lst = fs.lstatSync(file);
    if (!lst.isFile() || lst.isSymbolicLink()) return null;
    const cursorFd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    let cursor;
    try {
      const opened = fs.fstatSync(cursorFd);
      if (!opened.isFile() || opened.dev !== lst.dev || opened.ino !== lst.ino) return null;
      cursor = JSON.parse(fs.readFileSync(cursorFd, 'utf8'));
    } finally {
      fs.closeSync(cursorFd);
    }
    if (!cursor || typeof cursor !== 'object' || cursor.version !== CURSOR_VERSION ||
        !Number.isSafeInteger(cursor.dev) || cursor.dev < 0 || cursor.dev !== st.dev ||
        !Number.isSafeInteger(cursor.ino) || cursor.ino < 0 || cursor.ino !== st.ino ||
        typeof cursor.session_id !== 'string' || cursor.session_id !== sessionId ||
        !Number.isSafeInteger(cursor.offset) || cursor.offset < 0 || cursor.offset > st.size ||
        !Number.isSafeInteger(cursor.count) || cursor.count < 0 ||
        typeof cursor.taskId !== 'string' || (cursor.taskId !== '' && !/^01[0-9A-Z]{24}$/.test(cursor.taskId)) ||
        typeof cursor.headHash !== 'string' || !/^[0-9a-f]{64}$/.test(cursor.headHash) ||
        typeof cursor.tailHash !== 'string' || !/^[0-9a-f]{64}$/.test(cursor.tailHash)) return null;
    if (cursor.offset && readAt(fd, 1, cursor.offset - 1)[0] !== 0x0a) return null;
    const length = Math.min(HASH_SIZE, cursor.offset);
    if (cursor.headHash !== hashAt(fd, 0, length) ||
        cursor.tailHash !== hashAt(fd, cursor.offset - length, length)) return null;
    return cursor;
  } catch {
    return null;
  }
}

function writeCursor(file, cursor) {
  let tmp;
  let fd;
  try {
    tmp = `${file}.${process.pid}.${crypto.randomBytes(12).toString('hex')}.tmp`;
    fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
    fs.writeFileSync(fd, JSON.stringify(cursor));
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, file);
    tmp = undefined;
  } catch { /* A cursor is only an optimization. */ } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
    if (tmp) {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    }
  }
}

let memoInput;
let memoScan;

function scanTranscript(input) {
  if (memoInput === input && memoScan) return memoScan;
  const empty = { count: 0, taskId: '' };
  let transcript;
  try {
    transcript = openTranscript(input);
    if (!transcript) {
      memoInput = input;
      memoScan = empty;
      return empty;
    }
    const { fd, st } = transcript;
    const sessionId = String(input.session_id || '');
    const dir = privateStateDir();
    const file = dir ? cursorPath(dir, input.transcript_path) : null;
    const cursor = file ? readCursor(file, fd, st, sessionId) : null;
    let offset = cursor ? cursor.offset : 0;
    let count = cursor ? cursor.count : 0;
    let taskId = cursor ? cursor.taskId : '';
    let committedOffset = offset;
    let committedCount = count;
    let committedTaskId = taskId;
    let parts = [];
    let partsLength = 0;

    function consume(line) {
      if (!taskId) {
        const match = line.toString('utf8').match(TASK_ID);
        if (match) taskId = match[1];
      }
      if (line.indexOf(USER_BYTES) === -1 && line.indexOf(ESCAPE_BYTES) === -1) return;
      try {
        const entry = JSON.parse(line.toString('utf8'));
        if (entryRole(entry) === 'user' &&
            !onlyToolResult(entry && entry.message && entry.message.content)) count += 1;
      } catch { /* Skip blank and unparseable lines. */ }
    }

    while (offset < st.size) {
      const chunk = readAt(fd, Math.min(CHUNK_SIZE, st.size - offset), offset);
      let start = 0;
      for (;;) {
        const end = chunk.indexOf(0x0a, start);
        if (end === -1) break;
        const segment = chunk.subarray(start, end);
        let line = segment;
        if (partsLength) {
          parts.push(segment);
          line = Buffer.concat(parts, partsLength + segment.length);
        }
        consume(line);
        parts = [];
        partsLength = 0;
        committedOffset = offset + end + 1;
        committedCount = count;
        committedTaskId = taskId;
        start = end + 1;
      }
      if (start < chunk.length) {
        const segment = chunk.subarray(start);
        parts.push(segment);
        partsLength += segment.length;
      }
      offset += chunk.length;
    }
    if (partsLength) consume(parts.length === 1 ? parts[0] : Buffer.concat(parts, partsLength));

    if (file) {
      try {
        const length = Math.min(HASH_SIZE, committedOffset);
        writeCursor(file, {
          version: CURSOR_VERSION,
          dev: st.dev,
          ino: st.ino,
          session_id: sessionId,
          offset: committedOffset,
          count: committedCount,
          taskId: committedTaskId,
          headHash: hashAt(fd, 0, length),
          tailHash: hashAt(fd, committedOffset - length, length),
        });
      } catch { /* A cursor is only an optimization. */ }
    }
    memoInput = input;
    memoScan = { count, taskId };
    return memoScan;
  } catch {
    memoInput = input;
    memoScan = empty;
    return empty;
  } finally {
    if (transcript) {
      try { fs.closeSync(transcript.fd); } catch { /* ignore */ }
    }
  }
}

function lastAssistantText(input) {
  let transcript;
  try {
    transcript = openTranscript(input);
    if (!transcript) return '';
    const { fd, st } = transcript;
    let position = st.size;
    let parts = [];
    let partsLength = 0;

    function inspect(line) {
      try {
        const entry = JSON.parse(line.toString('utf8'));
        const role = entryRole(entry);
        const content = entry && entry.message && entry.message.content;
        if (role === 'user') return onlyToolResult(content) ? null : '';
        if (role === 'assistant') {
          const text = textOf(content);
          if (text.trim()) return text;
        }
      } catch { /* Skip blank and unparseable lines. */ }
      return null;
    }

    let window = FIRST_BACK_CHUNK;
    while (position > 0) {
      const start = Math.max(0, position - window);
      window = Math.min(CHUNK_SIZE, window * 2);
      const chunk = readAt(fd, position - start, start);
      let end = chunk.length;
      while (end > 0) {
        // end > 0 matters: lastIndexOf with offset -1 would search from the end again.
        const i = chunk.lastIndexOf(0x0a, end - 1);
        if (i === -1) break;
        const segment = chunk.subarray(i + 1, end);
        const line = partsLength
          ? Buffer.concat([segment, ...parts], segment.length + partsLength)
          : segment;
        const result = inspect(line);
        if (result !== null) return result;
        parts = [];
        partsLength = 0;
        end = i;
      }
      if (end) {
        const segment = chunk.subarray(0, end);
        parts.unshift(segment);
        partsLength += segment.length;
      }
      position = start;
    }
    if (partsLength) {
      const result = inspect(parts.length === 1 ? parts[0] : Buffer.concat(parts, partsLength));
      if (result !== null) return result;
    }
    return '';
  } catch {
    return '';
  } finally {
    if (transcript) {
      try { fs.closeSync(transcript.fd); } catch { /* ignore */ }
    }
  }
}

function stopBody(input) {
  if (typeof input.last_assistant_message === 'string' && input.last_assistant_message.trim()) {
    return input.last_assistant_message;
  }
  const fromTranscript = lastAssistantText(input);
  if (fromTranscript) return fromTranscript;
  return messageBody(input);
}

function taskIdOf(input, body) {
  if (input.task_id) return String(input.task_id);
  const ti = input.tool_input || {};
  if (ti.task_id || ti.task) return String(ti.task_id || ti.task);
  const m = String(body || '').match(TASK_ID);
  if (m) return m[1];
  return scanTranscript(input).taskId;
}

function turnOf(input) {
  const sid = String(input.session_id || '');
  if (input.turn_id) return `${sid}#${input.turn_id}`;
  const turns = scanTranscript(input).count;
  if (turns > 0) return `${sid}#${turns}`;
  return '';
}

function logRow(input, decided) {
  record({
    hook: 'no-op-rerun-guard',
    rule: decided.rule,
    decision: decided.decision,
    intercepted: decided.decision === 'block',
    ...callFields(input),
    key: decided.key,
    head: decided.head,
    reason: decided.reason,
  });
}

function main() {
  const mode = resolveMode(process.env);
  if (mode === 'off') process.exit(0);
  let input;
  try {
    const raw = readStdin();
    if (!raw.trim()) process.exit(0);
    input = JSON.parse(raw);
  } catch { process.exit(0); }

  const event = input.hook_event_name || '';
  const tool = input.tool_name || '';
  const cwd = input.cwd || process.cwd();
  let worktree = cwd;
  try {
    const st = fs.lstatSync(cwd);
    if (!st.isSymbolicLink()) worktree = fs.realpathSync(cwd);
  } catch { /* keep cwd */ }
  const head = gitHead(worktree);
  const dir = stateDir(process.env);
  const command = String((input.tool_input && input.tool_input.command) || '');
  const toolUseId = String(input.tool_use_id || input.toolUseId || `cwd:${worktree}\0${command}`);
  // Same rule as the library's own lookup (reuse the hook head for the start
  // directory), without its `git rev-parse` spawn for other directories.
  const headFor = (d) => (head && path.resolve(d) === path.resolve(worktree) ? head : gitHead(d));

  if (event === 'PostToolUse' && tool === 'Bash') {
    const code = exitCodeOf(input);
    if (code === null) process.exit(0);
    decideNoOpRerun({
      phase: 'record', worktreeReal: worktree, head, headFor, command, exitCode: code, stateDir: dir, mode, toolUseId,
    });
    process.exit(0);
  }

  let decided = null;
  if (event === 'PreToolUse' && tool === 'Bash') {
    decided = decideNoOpRerun({
      phase: 'check', worktreeReal: worktree, head, headFor, command, stateDir: dir, mode, toolUseId,
    });
  } else if (event === 'Stop' || tool === 'mcp__fleet__send' || tool === 'mcp__fleet__reply') {
    const body = event === 'Stop' ? stopBody(input) : messageBody(input);
    const taskId = taskIdOf(input, body);
    const turnId = turnOf(input);
    decided = decideNoOpRerun({
      phase: 'message', worktreeReal: worktree, head, body, taskId, turnId, stateDir: dir, mode,
    });
  }
  if (!decided || decided.decision === 'allow' || !decided.rule) process.exit(0);
  logRow(input, decided);
  if (decided.decision === 'block') {
    process.stderr.write(`BLOCKED: ${REASON}\n`);
    process.exit(2);
  }
  const line = `WARN: ${REASON} (${decided.rule})`;
  process.stderr.write(`${line}\n`);
  if (event === 'PreToolUse') {
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: line },
    }));
  }
  process.exit(0);
}

if (require.main === module) main();
