'use strict';
// fake-fleet-task.js: the task row of the REAL fleet, as every offload test's fake fleet needs it.
// One directory = one task: state.txt, progress.txt, comments.jsonl (one comment per line, raw text).
// Rules taken from the fleet courier (core/src/tasks.rs, courierd task_wiring.rs):
//   update   progress is ONE string that every later report replaces, cut to 500 UTF-16 units
//   comment  appended for good; over 4,000 bytes = comment_too_long, blank = comment_missing
//   close    state result_reported, and the note REPLACES the progress (plus the courier's stage stamp)
//   accept   only from result_reported, else not_result_reported; ends the task done
// A write on a finished task is refused task_terminal.
const fs = require('fs');
const path = require('path');

const NL = '\u2028'; // a newline inside one comment, kept off the line-per-comment file

function read(dir, f) { try { return fs.readFileSync(path.join(dir, f), 'utf8'); } catch { return ''; } }
function write(dir, f, s) { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, f), s); }

function row(dir) {
  return {
    state: read(dir, 'state.txt').trim() || 'running',
    progress: read(dir, 'progress.txt').replace(/\n$/, ''),
    comments: read(dir, 'comments.jsonl').split('\n').filter(Boolean).map((t) => ({ text: t.split(NL).join('\n') })),
  };
}

// taskWrite(dir, ['update'|'comment'|'close'|'accept', id, ...rest]) -> { rc, err }
function taskWrite(dir, args) {
  const [verb, , ...rest] = args;
  const { state } = row(dir);
  const no = (err) => ({ rc: 1, err: `refused: ${err}\n` });
  const ok = { rc: 0, err: '' };
  const note = rest[0] === '--note' ? String(rest[1] || '') : '';
  if (verb === 'comment') {
    const text = String(rest[0] || '');
    if (Buffer.byteLength(text) > 4000) return no('comment_too_long');
    if (!text.trim()) return no('comment_missing');
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'comments.jsonl'), text.split('\n').join(NL) + '\n');
    return ok;
  }
  if (verb === 'accept') {
    if (state === 'done') return no('already_accepted');
    if (state !== 'result_reported') return no('not_result_reported');
    write(dir, 'state.txt', 'done');
    return ok;
  }
  if (verb === 'update' || verb === 'close') {
    if (['done', 'failed', 'cancelled'].includes(state)) return no('task_terminal');
    if (verb === 'close' && state === 'result_reported') return no('already_reported');
    const text = verb === 'close' ? note : rest.join(' ');
    if (text.trim()) write(dir, 'progress.txt', text.slice(0, 500) + '\n' + (verb === 'close' ? '[stage:review/auto]\n' : ''));
    if (verb === 'close') write(dir, 'state.txt', 'result_reported');
    return ok;
  }
  return { rc: 2, err: `error: unknown command "task ${verb}"\n` };
}

module.exports = { row, taskWrite };

// CLI for shell fakes:  fake-fleet-task.js <dir> <verb> <id> [args...]
if (require.main === module) {
  const r = taskWrite(process.argv[2], process.argv.slice(3));
  process.stderr.write(r.err);
  process.exit(r.rc);
}
