#!/usr/bin/env node
'use strict';

/**
 * plan-phase-expand.js — expand a frozen plan (pinned blob) into autopilot.plan-phases/1
 * (schemas/plan-phases.schema.json): phases, typed edges, problems. Phase source: a
 * <!-- phases:v1 --> table outside any code fence (validity: scripts/check-plan-phases.js
 * lintPlanPhases), else a legacy markdown table with an 歸屬|Owner column. A ```phases
 * fence is ordinary markdown, not a phase source. Read-only: never calls fleet, writes
 * nothing; the directory and tasks inputs are snapshot files.
 *
 * Usage:
 *   node scripts/plan-phase-expand.js --repo <path> --plan <path>@<sha> --json
 *     [--directory <fleet directory json>] [--check-tasks <fleet tasks json>] [--plan-id <id>]
 *
 * Exit: 0 no problems, 1 problems reported, 2 usage / unreadable input / no phase source /
 * invalid phases:v1 table (lint errors on stderr, no stdout).
 * Node >= 20.10, built-ins only, plus ./check-plan-phases.js.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { lintPlanPhases } = require('./check-plan-phases.js');

function gitEnv() {
  const env = Object.assign({}, process.env);
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  return env;
}

function parseArgs(argv) {
  const out = {
    json: false,
    directory: null,
    checkTasks: null,
    planId: null,
    repo: null,
    plan: null
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') out.json = true;
    else if (a === '--repo') out.repo = argv[++i];
    else if (a === '--plan') out.plan = argv[++i];
    else if (a === '--directory') out.directory = argv[++i];
    else if (a === '--check-tasks') out.checkTasks = argv[++i];
    else if (a === '--plan-id') out.planId = argv[++i];
    else return null;
  }
  if (!out.repo || !out.plan || out.planId === undefined) return null;
  const at = out.plan.lastIndexOf('@');
  if (at <= 0 || at === out.plan.length - 1) return null;
  out.planPath = out.plan.slice(0, at);
  out.sha = out.plan.slice(at + 1);
  if (!out.planPath || !out.sha) return null;
  return out;
}

function usage() {
  process.stderr.write(
    'usage: node scripts/plan-phase-expand.js --repo <path> --plan <path>@<sha> --json [--directory <fleet-directory.json>] [--check-tasks <fleet-tasks.json>] [--plan-id <id>]\n' +
    'phase source: <!-- phases:v1 --> table, else a legacy Owner column table\n'
  );
}

function readJsonFile(file, label) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    return { error: 'cannot read ' + label + ': ' + err.message };
  }
  try {
    return { value: JSON.parse(text) };
  } catch (err) {
    return { error: 'cannot parse ' + label + ': ' + err.message };
  }
}

function stripMarks(value) {
  return String(value == null ? '' : value).replace(/\*\*/g, '').replace(/`/g, '').trim();
}

function splitRow(line) {
  let s = String(line).trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  const cells = [];
  let cur = '';
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '\\' && s[i + 1] === '|') {
      cur += '|';
      i++;
      continue;
    }
    if (s[i] === '|') {
      cells.push(cur.trim());
      cur = '';
      continue;
    }
    cur += s[i];
  }
  cells.push(cur.trim());
  return cells;
}

function isSeparatorRow(cells) {
  if (!cells.length) return false;
  return cells.every((cell) => /^:?-+:?$/.test(cell.replace(/\s/g, '')));
}

function unfencedLines(text) {
  const lines = String(text).split(/\r?\n/);
  let fence = null; // { ch, len } of the open fence
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (fence) {
      // CommonMark: the closer uses the same character, at least as long as the opener, up to 3 leading spaces.
      const closer = line.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
      if (closer && closer[1][0] === fence.ch && closer[1].length >= fence.len) fence = null;
      continue;
    }
    const opener = line.match(/^ {0,3}(`{3,})[^`]*$/) || line.match(/^ {0,3}(~{3,}).*$/);
    if (opener) {
      fence = { ch: opener[1][0], len: opener[1].length };
      continue;
    }
    out.push(line);
  }
  return out;
}

function isV1Start(line) {
  return /^<!--\s*phases:v1\s*-->[ \t]*$/.test(line);
}

function outsideV1(lines) {
  const out = [];
  let skipping = false;
  for (const line of lines) {
    if (!skipping && isV1Start(line)) {
      skipping = true;
      continue;
    }
    if (skipping) {
      if (/<!--\s*\/phases\s*-->/.test(line)) skipping = false;
      continue;
    }
    out.push(line);
  }
  return out;
}

function parseV1Row(line) {
  const trimmed = line.trim();
  const inner = trimmed.slice(1, -1);
  return inner.split('|').map((c) => c.trim());
}

function parseV1Phases(lines) {
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (isV1Start(lines[i])) {
      start = i;
      break;
    }
  }
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/<!--\s*\/phases\s*-->/.test(lines[i])) {
      end = i;
      break;
    }
  }
  const body = [];
  for (let i = start + 1; i < end; i++) {
    const trimmed = lines[i].trim();
    if (trimmed.length > 0) body.push(trimmed);
  }
  const phases = [];
  const edges = [];
  for (let i = 2; i < body.length; i++) {
    const cells = parseV1Row(body[i]);
    const id = cells[0];
    const size = cells[1];
    const dependsOn = cells[2];
    const title = cells[5];
    if (dependsOn !== '-') {
      const deps = dependsOn.split(',').map((d) => d.trim()).filter(Boolean);
      for (const dep of deps) {
        edges.push({
          from: id,
          type: 'data',
          step: 'result',
          output: 'result',
          to_phase: dep,
          to_task: null
        });
      }
    }
    phases.push({
      id,
      title,
      size,
      owner: null,
      owner_text: null,
      task: null,
      task_opens: null,
      cap_deadline: null,
      target: null,
      used_by: null,
      conditional: null
    });
  }
  return { phases, edges };
}

function memberAddress(member) {
  if (!member || typeof member !== 'object') return null;
  const ns = member.namespace;
  const courier = member.courier;
  const name = member.member;
  if (typeof ns !== 'string' || typeof courier !== 'string' || typeof name !== 'string') return null;
  if (!ns || !courier || !name) return null;
  return ns + '/' + courier + '/' + name;
}

function resolveLegacyOwner(text, directory) {
  const owner_text = text === '' ? null : text;
  if (text === '' || text === '-') {
    return { owner: null, owner_text, problem: 'owner_missing' };
  }
  if (!directory) return { owner: null, owner_text, problem: 'owner_unresolved' };
  const members = Array.isArray(directory.members) ? directory.members : [];
  const low = text.toLowerCase();
  const seen = new Set();
  const addrs = [];
  for (const member of members) {
    if (!member || typeof member.member !== 'string' || member.member.includes('#')) continue;
    const addr = memberAddress(member);
    if (!addr) continue;
    let ok = false;
    if (text.includes('/')) {
      const addrLow = addr.toLowerCase();
      ok = addrLow === low || addrLow.endsWith('/' + low);
    } else {
      const memLow = member.member.toLowerCase();
      ok = memLow === low || memLow.startsWith(low + '--');
    }
    if (ok && !seen.has(addr)) {
      seen.add(addr);
      addrs.push(addr);
    }
  }
  if (addrs.length === 1) return { owner: addrs[0], owner_text, problem: null };
  return { owner: null, owner_text, problem: 'owner_unresolved' };
}

function parseLegacy(lines, directory) {
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim().startsWith('|')) continue;
    // A legacy table starts a pipe block (header row, then a separator row); a body cell mentioning "owner" is not a header.
    if (i > 0 && lines[i - 1].trim().startsWith('|')) continue;
    if (i + 1 >= lines.length || !isSeparatorRow(splitRow(lines[i + 1]))) continue;
    const header = splitRow(line);
    const ownerIdx = header.findIndex((cell) => /歸屬|Owner/i.test(stripMarks(cell)));
    if (ownerIdx < 0) continue;
    let idIdx = header.findIndex((cell) => /^(phase|id|階段|期)/i.test(stripMarks(cell)));
    if (idIdx < 0) idIdx = 0;
    const titleIdx = header.findIndex((cell) => /title|ships|內容|標題|工作|交付/i.test(stripMarks(cell)));
    const rows = [];
    for (let j = i + 1; j < lines.length; j++) {
      if (!lines[j].trim().startsWith('|')) break;
      const cells = splitRow(lines[j]);
      if (isSeparatorRow(cells)) continue;
      rows.push(cells);
    }
    const phases = [];
    const problems = [];
    const seen = new Set();
    for (const cells of rows) {
      const id = stripMarks(cells[idIdx] || '');
      if (!id) continue;
      if (seen.has(id)) {
        problems.push({
          code: 'phase_block_invalid',
          step: id,
          explanation: 'duplicate id ' + id
        });
        continue;
      }
      seen.add(id);
      let title = titleIdx >= 0 ? String(cells[titleIdx] == null ? '' : cells[titleIdx]).trim() : id;
      if (!title) title = id;
      const ownerCell = stripMarks(cells[ownerIdx] || '');
      const own = resolveLegacyOwner(ownerCell, directory);
      if (own.problem === 'owner_missing') {
        problems.push({ code: 'owner_missing', step: id, explanation: 'owner missing' });
      } else if (own.problem === 'owner_unresolved') {
        problems.push({
          code: 'owner_unresolved',
          step: id,
          explanation: 'owner unresolved: ' + (own.owner_text == null ? '' : own.owner_text)
        });
      }
      phases.push({
        id,
        title,
        size: null,
        owner: own.owner,
        owner_text: own.owner_text,
        task: null,
        task_opens: null,
        cap_deadline: null,
        target: null,
        used_by: null,
        conditional: null
      });
    }
    return { phases, problems };
  }
  return null;
}

function legacyOwnerMap(lines, directory) {
  const legacy = parseLegacy(lines, directory);
  const map = new Map();
  if (!legacy) return map;
  for (const phase of legacy.phases) {
    const problem = legacy.problems.find((item) =>
      item.step === phase.id && (item.code === 'owner_missing' || item.code === 'owner_unresolved')
    ) || null;
    map.set(phase.id, {
      owner: phase.owner,
      owner_text: phase.owner_text,
      problem
    });
  }
  return map;
}

function isCancelled(state) {
  return state === 'cancelled' || state === 'canceled';
}

function assigneeMatches(task, owner) {
  if (task.assignee_addr != null) return task.assignee_addr === owner;
  if (typeof task.assignee !== 'string' || task.assignee === '') return false;
  return owner.endsWith('/' + task.assignee);
}

function hasToken(note, id) {
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp('(?:^|[^A-Za-z0-9_])' + escaped + '(?:$|[^A-Za-z0-9_])');
  return re.test(note);
}

function checkTasks(phases, tasks, planId, notes, problems, source) {
  for (const phase of phases) {
    const v1 = source === 'phases_table';
    if (v1) {
      if (!phase.owner && phase.owner_text != null) continue;
    } else if (!phase.owner) {
      continue;
    }
    const matchAny = v1 && !phase.owner;
    const matching = [];
    for (const task of tasks) {
      if (!task || typeof task !== 'object') continue;
      const schedule = task.schedule;
      if (!schedule || typeof schedule !== 'object') continue;
      if (schedule.plan_ref !== planId || schedule.step !== phase.id) continue;
      if (!matchAny && !assigneeMatches(task, phase.owner)) continue;
      matching.push(task);
    }
    if (matching.some((task) => !isCancelled(task.state))) continue;
    if (!matchAny && phase.conditional) {
      const cancelled = matching.filter((task) => isCancelled(task.state));
      if (cancelled.length) {
        const named = cancelled.some((task) => hasToken(task.cancel_note == null ? '' : String(task.cancel_note), phase.conditional));
        if (named) {
          notes.push({
            code: 'conditional_skipped',
            step: phase.id,
            detail: 'controlling phase ' + phase.conditional + ' named in cancel_note'
          });
        } else {
          problems.push({
            code: 'conditional_verdict_missing',
            step: phase.id,
            explanation: 'cancelled task for ' + phase.owner + ' on plan ' + planId + ' step ' + phase.id + ' does not name controlling phase ' + phase.conditional
          });
        }
        continue;
      }
    }
    problems.push({
      code: 'phase_task_missing',
      step: phase.id,
      explanation: matchAny
        ? 'no task on plan ' + planId + ' step ' + phase.id
        : 'no task for ' + phase.owner + ' on plan ' + planId + ' step ' + phase.id
    });
  }
}

function planIdFromText(text, planPath) {
  const match = String(text).match(/Logical plan id:\s*`([^`]+)`/);
  if (match) return match[1];
  let base = path.basename(planPath);
  if (base.endsWith('.md')) base = base.slice(0, -3);
  return base.replace(/^\d{4}-\d{2}-\d{2}-/, '');
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args) {
    usage();
    process.exitCode = 2;
    return;
  }
  let directory = null;
  if (args.directory) {
    const loaded = readJsonFile(args.directory, 'directory');
    if (loaded.error) {
      process.stderr.write(loaded.error + '\n');
      process.exitCode = 2;
      return;
    }
    if (!loaded.value || typeof loaded.value !== 'object' || !Array.isArray(loaded.value.members)) {
      process.stderr.write('cannot read directory: expected {members:[]}\n');
      process.exitCode = 2;
      return;
    }
    directory = loaded.value;
  }
  let tasks = null;
  if (args.checkTasks) {
    const loaded = readJsonFile(args.checkTasks, 'tasks');
    if (loaded.error) {
      process.stderr.write(loaded.error + '\n');
      process.exitCode = 2;
      return;
    }
    if (Array.isArray(loaded.value)) tasks = loaded.value;
    else if (loaded.value && typeof loaded.value === 'object' && Array.isArray(loaded.value.tasks)) tasks = loaded.value.tasks;
    else {
      process.stderr.write('cannot read tasks: expected an array or {tasks:[]}\n');
      process.exitCode = 2;
      return;
    }
  }
  const git = spawnSync('git', ['-C', args.repo, 'cat-file', 'blob', args.sha + ':' + args.planPath], {
    env: gitEnv()
  });
  if (git.error || git.status !== 0) {
    const detail = git.stderr ? git.stderr.toString('utf8').trim() : (git.error ? git.error.message : 'git failed');
    process.stderr.write('cannot read plan: ' + detail + '\n');
    process.exitCode = 2;
    return;
  }
  const bytes = git.stdout;
  const text = bytes.toString('utf8');
  const lines = unfencedLines(text);
  const planId = args.planId || planIdFromText(text, args.planPath);
  const notes = [];
  let source;
  let phases;
  let problems;
  let edges;
  if (lines.some((line) => isV1Start(line))) {
    const errors = lintPlanPhases(lines.join('\n'));
    if (errors.length > 0) {
      for (const e of errors) process.stderr.write(e + '\n');
      process.exitCode = 2;
      return;
    }
    const parsed = parseV1Phases(lines);
    const owners = legacyOwnerMap(outsideV1(lines), directory);
    problems = [];
    for (const phase of parsed.phases) {
      const hit = owners.get(phase.id);
      if (!hit) continue;
      phase.owner = hit.owner;
      phase.owner_text = hit.owner_text;
      if (hit.problem) {
        problems.push({
          code: hit.problem.code,
          step: phase.id,
          explanation: hit.problem.explanation
        });
      }
    }
    source = 'phases_table';
    phases = parsed.phases;
    edges = parsed.edges;
  } else {
    const legacy = parseLegacy(lines, directory);
    if (!legacy) {
      process.stderr.write('no phase source\n');
      process.exitCode = 2;
      return;
    }
    source = 'legacy_table';
    phases = legacy.phases;
    problems = legacy.problems;
    edges = [];
    notes.push({
      code: 'legacy_table_parsed',
      step: null,
      detail: 'parsed legacy ownership table'
    });
  }
  if (tasks) checkTasks(phases, tasks, planId, notes, problems, source);
  const doc = {
    schema: 'autopilot.plan-phases/1',
    plan: {
      id: planId,
      path: args.planPath,
      sha: args.sha,
      sha256: crypto.createHash('sha256').update(bytes).digest('hex')
    },
    source,
    notes,
    phases,
    edges,
    problems
  };
  process.stdout.write(JSON.stringify(doc) + '\n');
  process.exitCode = problems.length ? 1 : 0;
}

main();
