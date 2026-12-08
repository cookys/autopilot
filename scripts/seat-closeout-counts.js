#!/usr/bin/env node
// Count closeout tool calls in session JSONL files. Fleet 01M9BBWQRG (item 5: L5 entry columns, PM 01M9BCTKF0).
// Usage: seat-closeout-counts.js --dir DIR [--days N] [--now ISO] [--seat LABEL] [--header]
// Privacy: output counts only, alongside the supplied seat label and optional column header.
'use strict';

const { parseArgs } = require('node:util');
const { createReadStream } = require('node:fs');
const { readdir } = require('node:fs/promises');
const { join } = require('node:path');
const { createInterface } = require('node:readline');

const skills = new Set(['dev-flow', 'finish-flow', 'quality-pipeline', 'hetero-review', 'handoff']);
const commands = {
  dispatch_hetero: /dispatch-hetero/,
  dispatch_author: /dispatch-author/,
  wt_merge: /\bwt-merge\b/,
  git_merge: segments => segments.some(gitSubcommandIsMerge),
  worktree_add: /git\b[^\n]*\bworktree\s+add\b/,
  worktree_remove: /git\b[^\n]*\bworktree\s+remove\b/,
  residue_sweep: /repo-residue-sweep/,
  scratch_closeout: /scratch-closeout/,
  finish_hygiene: /finish-hygiene-check/,
  reap_dispatch: /reap-dispatch-(branches|worktrees)/,
  engine_implement_review: /\bengine\s+implement-review\b/,
  session_mode_level: segments => segments.some(seg => /(^|\/)session-mode\.js$/.test(seg[seg.indexOf('set') - 1] || '')
    && seg.indexOf('set') > 0 && seg.some(tok => tok === '--level' || tok.startsWith('--level='))),
};

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/;
const isoTime = value => (typeof value === 'string' && ISO.test(value)
  ? Date.parse(value.replace(/([+-]\d{2})(\d{2})$/, '$1:$2')) : NaN);

// One shell command split into simple-command segments of whitespace tokens (no quoting model; counts only).
// Known limits (PM ruling 01M9BDB6KV, review capped): no quoting model, so a separator inside quotes splits a
// segment; quotes are stripped from tokens; a variable or array expansion among git's options (git "${a[@]}" merge)
// stops the subcommand scan, so that merge is not counted.
const segmentsOf = command => command.replace(/\\\r?\n/g, ' ').split(/[|;&\n]+|\$\(|`|\(/)
  .map(seg => seg.trim().split(/\s+/).map(tok => tok.replace(/^['"]+|['"]+$/g, '')).filter(Boolean));
const GIT_ARG_OPTS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env']);

// The git subcommand of one segment is merge: options before it (-C <dir>, -c <k=v>, --flags) are skipped.
function gitSubcommandIsMerge(seg) {
  for (let i = 0; i < seg.length; i++) {
    if (!/(^|\/)git$/.test(seg[i])) continue;
    let j = i + 1;
    while (j < seg.length && seg[j].startsWith('-')) j += GIT_ARG_OPTS.has(seg[j]) ? 2 : 1;
    if (seg[j] === 'merge') return true;
  }
  return false;
}

function countTools(obj, counts) {
  if (obj.type !== 'assistant' || !Array.isArray(obj.message?.content)) return;
  for (const call of obj.message.content) {
    if (call?.type !== 'tool_use') continue;
    if (call.name === 'Skill' && typeof call.input?.skill === 'string') {
      const skill = call.input.skill.replace(/^[^:]+:/, '');
      counts[skills.has(skill) ? skill : 'skill_other']++;
    } else if (call.name === 'Agent' || call.name === 'Task') {
      counts.subagents++;
    } else if (call.name === 'Bash' && typeof call.input?.command === 'string') {
      const segments = segmentsOf(call.input.command);
      for (const [column, rule] of Object.entries(commands)) {
        if (typeof rule === 'function' ? rule(segments) : rule.test(call.input.command.replace(/\\\r?\n/g, ' '))) counts[column]++;
      }
    }
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    dir: { type: 'string' }, days: { type: 'string', default: '7' },
    now: { type: 'string' }, seat: { type: 'string', default: '' }, header: { type: 'boolean' },
  } });
  const days = Number(values.days);
  const end = values.now === undefined ? Date.now() : isoTime(values.now);
  if (!values.dir || !values.days.trim() || !Number.isFinite(days) || days < 0 ||
      !Number.isFinite(end) || /[\r\n\t]/.test(values.seat)) {
    process.exitCode = 2;
    return;
  }
  const start = end - days * 86400000;
  const columns = ['sessions', ...skills, 'skill_other', 'subagents', ...Object.keys(commands), 'lines_bad'];
  const counts = Object.fromEntries(columns.map(key => [key, 0]));
  for (const file of await readdir(values.dir, { withFileTypes: true })) {
    if (!file.isFile() || !file.name.endsWith('.jsonl')) continue;
    const input = createReadStream(join(values.dir, file.name), { encoding: 'utf8' });
    const lines = createInterface({ input, crlfDelay: Infinity });
    let active = false;
    for await (const line of lines) {
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        counts.lines_bad++;
        continue;
      }
      const time = isoTime(obj?.timestamp);
      if (time >= start && time <= end) {
        active = true;
        countTools(obj, counts);
      }
    }
    if (active) counts.sessions++;
  }
  if (values.header) console.log(['seat', 'days', ...columns].join('\t'));
  console.log([values.seat, days, ...Object.values(counts)].join('\t'));
}

main().catch(() => { process.exitCode = 2; });
