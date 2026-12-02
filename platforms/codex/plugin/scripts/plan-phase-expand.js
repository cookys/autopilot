#!/usr/bin/env node
'use strict';

/**
 * plan-phase-expand.js — expand a frozen plan (pinned blob) into autopilot.plan-phases/1
 * (schemas/plan-phases.schema.json): phases, typed edges, problems. Phase source: a ```phases
 * block, else a legacy markdown table with an 歸屬|Owner column. A phases:v1 table is refused
 * (scripts/plan-to-tasks.js owns it). Read-only: never calls fleet, writes nothing; the
 * directory and tasks inputs are snapshot files.
 *
 * Usage:
 *   node scripts/plan-phase-expand.js --repo <path> --plan <path>@<sha> --json
 *     [--directory <fleet directory json>] [--check-tasks <fleet tasks json>] [--plan-id <id>]
 *
 * Exit: 0 no problems, 1 problems reported, 2 usage / unreadable input / no phase source.
 * Node >= 20.10, built-ins only.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SIZES = ['XS', 'S', 'M', 'L', 'XL'];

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
    'usage: node scripts/plan-phase-expand.js --repo <path> --plan <path>@<sha> --json [--directory <fleet-directory.json>] [--check-tasks <fleet-tasks.json>] [--plan-id <id>]\n'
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

function extract(text) {
  const lines = String(text).split(/\r?\n/);
  let fence = 0;
  let inPhases = false;
  let cur = null;
  const phaseBlocks = [];
  let v1 = false;
  const unfenced = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (inPhases) {
      if (/^`{3,}[ \t]*$/.test(line)) {
        inPhases = false;
        phaseBlocks.push(cur);
        cur = null;
      } else {
        cur.lines.push({ n: i + 1, text: line });
      }
      continue;
    }
    if (fence) {
      if (new RegExp('^`{' + fence + ',}[ \\t]*$').test(line)) fence = 0;
      continue;
    }
    if (/^<!--\s*phases:v1\s*-->[ \t]*$/.test(line)) v1 = true;
    const opener = line.match(/^(`{3,})([^`]*)[ \t]*$/);
    if (opener) {
      const ticks = opener[1].length;
      const info = opener[2];
      if (ticks === 3 && info === 'phases') {
        inPhases = true;
        cur = { lines: [] };
        continue;
      }
      fence = ticks;
      continue;
    }
    unfenced.push(line);
  }
  return { phaseBlocks, v1, unfenced, unclosed: inPhases };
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

function resolveBlockOwner(raw, directory) {
  if (raw == null || (typeof raw === 'string' && raw.trim() === '')) {
    return { owner: null, owner_text: null, problem: 'owner_missing' };
  }
  if (typeof raw !== 'string') {
    return { owner: null, owner_text: null, problem: 'owner_unresolved' };
  }
  const text = raw.trim();
  const parts = text.split('/');
  if (parts.length !== 3 || parts.some((part) => part === '')) {
    return { owner: null, owner_text: text, problem: 'owner_unresolved' };
  }
  if (directory) {
    const members = Array.isArray(directory.members) ? directory.members : [];
    const known = members.some((member) => memberAddress(member) === text);
    if (!known) return { owner: null, owner_text: text, problem: 'owner_unresolved' };
  }
  return { owner: text, owner_text: text, problem: null };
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

function normalizeDep(dep) {
  if (!dep || typeof dep !== 'object' || Array.isArray(dep)) return null;
  if (typeof dep.output !== 'string' || dep.output.trim() === '') return null;
  const phase = typeof dep.phase === 'string' && dep.phase.trim() !== '' ? dep.phase.trim() : null;
  const task = typeof dep.task === 'string' && dep.task.trim() !== '' ? dep.task.trim() : null;
  if ((phase && task) || (!phase && !task)) return null;
  if (phase) return { phase, output: dep.output };
  return { task, output: dep.output };
}

function rotateCycle(body) {
  let min = 0;
  for (let i = 1; i < body.length; i++) {
    if (body[i] < body[min]) min = i;
  }
  return body.slice(min).concat(body.slice(0, min));
}

function findCycles(phaseIds, edges) {
  const adj = new Map();
  for (const id of phaseIds) adj.set(id, []);
  for (const edge of edges) {
    if (edge.to_phase && adj.has(edge.from) && adj.has(edge.to_phase)) {
      adj.get(edge.from).push(edge.to_phase);
    }
  }
  const color = new Map();
  const stack = [];
  const seen = new Set();
  const found = [];
  function dfs(node) {
    color.set(node, 1);
    stack.push(node);
    for (const next of adj.get(node)) {
      if (color.get(next) === 1) {
        const start = stack.indexOf(next);
        const body = stack.slice(start);
        const rot = rotateCycle(body);
        const key = rot.join('\0');
        if (!seen.has(key)) {
          seen.add(key);
          found.push(rot);
        }
      } else if (color.get(next) !== 2) {
        dfs(next);
      }
    }
    stack.pop();
    color.set(node, 2);
  }
  for (const id of phaseIds) {
    if (!color.has(id)) dfs(id);
  }
  return found;
}

function nonEmpty(value) {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function parsePhaseBlock(block, directory, taskIds) {
  const phases = [];
  const problems = [];
  const edges = [];
  const raws = [];
  let any = false;
  for (const line of block.lines) {
    if (line.text.trim() === '') continue;
    any = true;
    let obj;
    try {
      obj = JSON.parse(line.text);
    } catch (err) {
      problems.push({
        code: 'phase_block_invalid',
        step: 'line:' + line.n,
        explanation: 'invalid JSON: ' + err.message
      });
      continue;
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      problems.push({
        code: 'phase_block_invalid',
        step: 'line:' + line.n,
        explanation: 'phase line is not an object'
      });
      continue;
    }
    raws.push({ n: line.n, obj });
  }
  if (!any) {
    problems.push({
      code: 'phase_block_invalid',
      step: null,
      explanation: 'empty phases block'
    });
    return { phases, problems, edges };
  }
  const seen = new Set();
  const items = [];
  for (const raw of raws) {
    const id = raw.obj.id;
    if (typeof id !== 'string' || id.trim() === '') {
      problems.push({
        code: 'phase_block_invalid',
        step: 'line:' + raw.n,
        explanation: 'missing id'
      });
      continue;
    }
    if (seen.has(id)) {
      problems.push({
        code: 'phase_block_invalid',
        step: id,
        explanation: 'duplicate id ' + id
      });
      continue;
    }
    seen.add(id);
    items.push(raw);
  }
  const ids = new Set(items.map((item) => item.obj.id));
  for (const item of items) {
    const obj = item.obj;
    const id = obj.id;
    const title = typeof obj.title === 'string' ? obj.title.trim() : '';
    if (title === '') {
      problems.push({
        code: 'phase_block_invalid',
        step: id,
        explanation: 'empty title'
      });
    }
    let size = null;
    if (typeof obj.size !== 'string' || !SIZES.includes(obj.size)) {
      problems.push({
        code: 'size_invalid',
        step: id,
        explanation: 'size must be XS, S, M, L, or XL'
      });
    } else {
      size = obj.size;
    }
    const own = resolveBlockOwner(Object.prototype.hasOwnProperty.call(obj, 'owner') ? obj.owner : null, directory);
    if (own.problem === 'owner_missing') {
      problems.push({ code: 'owner_missing', step: id, explanation: 'owner missing' });
    } else if (own.problem === 'owner_unresolved') {
      problems.push({
        code: 'owner_unresolved',
        step: id,
        explanation: 'owner unresolved: ' + (own.owner_text == null ? '' : own.owner_text)
      });
    }
    if (!Array.isArray(obj.deps)) {
      problems.push({
        code: 'phase_block_invalid',
        step: id,
        explanation: 'deps is not an array'
      });
    } else {
      for (const dep of obj.deps) {
        const norm = normalizeDep(dep);
        if (!norm) {
          problems.push({
            code: 'dep_untyped',
            step: id,
            explanation: 'dependency must be an object with exactly one of phase or task and a non-empty output'
          });
          continue;
        }
        if (norm.phase) {
          if (!ids.has(norm.phase)) {
            problems.push({
              code: 'dep_unknown_phase',
              step: id,
              explanation: 'unknown phase ' + norm.phase
            });
          }
          edges.push({
            from: id,
            type: 'data',
            step: 'result',
            output: norm.output,
            to_phase: norm.phase,
            to_task: null
          });
        } else {
          if (taskIds && !taskIds.has(norm.task)) {
            problems.push({
              code: 'dep_task_unknown',
              step: id,
              explanation: 'unknown task ' + norm.task
            });
          }
          edges.push({
            from: id,
            type: 'data',
            step: 'result',
            output: norm.output,
            to_phase: null,
            to_task: norm.task
          });
        }
      }
    }
    let conditional = null;
    if (obj.conditional != null && obj.conditional !== '') {
      if (typeof obj.conditional !== 'string' || !ids.has(obj.conditional)) {
        problems.push({
          code: 'dep_unknown_phase',
          step: id,
          explanation: 'conditional phase unknown: ' + String(obj.conditional)
        });
        conditional = typeof obj.conditional === 'string' ? obj.conditional : null;
      } else {
        conditional = obj.conditional;
      }
    }
    const task = nonEmpty(obj.task);
    const taskOpens = nonEmpty(obj.task_opens);
    if (task == null && taskOpens == null) {
      problems.push({
        code: 'task_opens_missing',
        step: id,
        explanation: 'task is null and task_opens is missing'
      });
    }
    const cap = nonEmpty(obj.cap_deadline);
    if (cap == null) {
      problems.push({
        code: 'cap_deadline_missing',
        step: id,
        explanation: 'cap_deadline missing'
      });
    }
    const used = nonEmpty(obj.used_by);
    if (used == null) {
      problems.push({
        code: 'used_by_missing',
        step: id,
        explanation: 'used_by missing'
      });
    }
    phases.push({
      id,
      title,
      size,
      owner: own.owner,
      owner_text: own.owner_text,
      task,
      task_opens: taskOpens,
      cap_deadline: cap,
      target: nonEmpty(obj.target),
      used_by: used,
      conditional
    });
  }
  for (const cycle of findCycles(phases.map((phase) => phase.id), edges)) {
    problems.push({
      code: 'dependency_cycle',
      step: cycle[0],
      explanation: cycle.join(' -> ') + ' -> ' + cycle[0]
    });
  }
  return { phases, problems, edges };
}

function parseLegacy(lines, directory) {
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim().startsWith('|')) continue;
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

function checkTasks(phases, tasks, planId, notes, problems) {
  for (const phase of phases) {
    if (!phase.owner) continue;
    const matching = [];
    for (const task of tasks) {
      if (!task || typeof task !== 'object') continue;
      const schedule = task.schedule;
      if (!schedule || typeof schedule !== 'object') continue;
      if (schedule.plan_ref !== planId || schedule.step !== phase.id) continue;
      if (!assigneeMatches(task, phase.owner)) continue;
      matching.push(task);
    }
    if (matching.some((task) => !isCancelled(task.state))) continue;
    if (phase.conditional) {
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
      explanation: 'no task for ' + phase.owner + ' on plan ' + planId + ' step ' + phase.id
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

function taskIdSet(tasks) {
  const ids = new Set();
  for (const task of tasks) {
    if (task && typeof task.task_id === 'string') ids.add(task.task_id);
  }
  return ids;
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
  const extracted = extract(text);
  if (extracted.unclosed) {
    process.stderr.write('unclosed phases block\n');
    process.exitCode = 2;
    return;
  }
  if (extracted.phaseBlocks.length > 1) {
    process.stderr.write('multiple phases blocks\n');
    process.exitCode = 2;
    return;
  }
  if (extracted.phaseBlocks.length === 0 && extracted.v1) {
    process.stderr.write('phases:v1 table: use scripts/plan-to-tasks.js --coverage\n');
    process.exitCode = 2;
    return;
  }
  const planId = args.planId || planIdFromText(text, args.planPath);
  const notes = [];
  let source;
  let phases;
  let problems;
  let edges;
  if (extracted.phaseBlocks.length === 1) {
    source = 'phases_block';
    const parsed = parsePhaseBlock(extracted.phaseBlocks[0], directory, tasks ? taskIdSet(tasks) : null);
    phases = parsed.phases;
    problems = parsed.problems;
    edges = parsed.edges;
  } else {
    const legacy = parseLegacy(extracted.unfenced, directory);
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
  if (tasks) checkTasks(phases, tasks, planId, notes, problems);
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
