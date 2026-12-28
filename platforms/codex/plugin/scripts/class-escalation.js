#!/usr/bin/env node
'use strict';
/**
 * class-escalation.js — CLI over scripts/lib/class-escalation.js (plan 2026-12-07-class-escalation).
 *
 *   classify    [--task <id> | --json <file|->] [--size S] [--small --lanes 1 --arch false --fix-size S]
 *       prints {class, escalated, size, route, ...}; the dev-flow classifier for hub tickets (escalated => size L).
 *   baseline-check [--task <id> | --json <file|->]    exit 5 when an escalated ticket has no Measured baseline.
 *   code-loop-check --engines a,b,c                    exit 5 unless one engine is non-Google (escalated trio code loop).
 *   round-check --round N                              exit 5 when N is over the two-round cap per trio stage.
 *   close-check [--task <id> | --json <file|->]        exit 5 when a close has no class.
 * Exit: 0 ok, 2 usage, 3 hub read failure, 5 gate refused.
 */
const fs = require('fs');
const { spawnSync } = require('child_process');
const lib = require('./lib/class-escalation');
const fleetTask = require('./lib/fleet-task');

function parseArgs(argv) {
  const a = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const t = argv[i];
    if (t.startsWith('--')) {
      const k = t.slice(2);
      const nxt = argv[i + 1];
      if (nxt === undefined || nxt.startsWith('--')) a[k] = true; else { a[k] = nxt; i += 1; }
    } else a._.push(t);
  }
  return a;
}

function loadTask(a) {
  if (a.json) {
    const raw = a.json === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(String(a.json), 'utf8');
    return JSON.parse(raw);
  }
  if (a.task) {
    const r = spawnSync(fleetTask.bin(), ['task', 'show', String(a.task), '--json'], { encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'] });
    if (r.error || r.status !== 0) {
      const e = new Error(`fleet task show failed: ${r.error ? r.error.message : (r.stderr || '').trim().split('\n')[0]}`);
      e.hub = true;
      throw e;
    }
    return JSON.parse(r.stdout);
  }
  const e = new Error('need --task <id> or --json <file|->');
  e.usage = true;
  throw e;
}

function out(o, code) {
  process.stdout.write(`${JSON.stringify(o)}\n`);
  process.exit(code);
}

function main(argv) {
  const [cmd] = argv;
  const a = parseArgs(argv.slice(1));
  try {
    if (cmd === 'round-check') {
      const g = lib.roundGate(a.round);
      return out(g, g.ok ? 0 : 5);
    }
    if (cmd === 'code-loop-check') {
      const engines = String(a.engines || '').split(',').map((x) => x.trim()).filter(Boolean);
      const ok = lib.codeLoopFamiliesOk(engines);
      return out(ok ? { ok: true, engines } : { ok: false, code: 'NO_NON_GOOGLE_SEAT', reason: 'escalated trio code loop needs at least one non-Google seat', engines }, ok ? 0 : 5);
    }
    if (!['classify', 'baseline-check', 'close-check'].includes(cmd)) {
      process.stderr.write('usage: class-escalation.js classify|baseline-check|close-check|code-loop-check|round-check\n');
      return process.exit(2);
    }
    const task = loadTask(a);
    const esc = lib.readEscalation(task);
    if (cmd === 'baseline-check') {
      const g = lib.baselineGate(esc);
      return out(Object.assign({ class: esc.class }, g), g.ok ? 0 : 5);
    }
    if (cmd === 'close-check') {
      const g = lib.closeClassGate(task);
      return out(g, g.ok ? 0 : 5);
    }
    const small = a.small ? lib.isSmallClass({ lanes: a.lanes, architectureChange: a.arch === 'true', fixSize: a['fix-size'] }) : false;
    const titleSize = /\b(XS|S_compile|S|M|L|XL)\b/.exec(String(task.title || ''));
    const size = a.size || (titleSize ? titleSize[1] : null);
    const p = lib.policyFor(esc, { size, small });
    return out(Object.assign({ class: esc.class, source: esc.source, reason: esc.reason, measured_ok: esc.measured_ok }, p), 0);
  } catch (e) {
    process.stderr.write(`class-escalation: ${e.message}\n`);
    return process.exit(e.hub ? 3 : 2);
  }
}

if (require.main === module) main(process.argv.slice(2));
module.exports = { main };
