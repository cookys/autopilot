#!/usr/bin/env node
'use strict';
/**
 * subagent-start-chain — the SubagentStart chain (one host invocation instead of three).
 *
 * Formerly three separate registrations in hooks.json, in this order:
 *   awaiting-owner (no timeout), subagent-refill (timeout 5), lease-progress-emit (timeout 10).
 * All three are fail-open observers on SubagentStart: none denies, none exits non-zero, and none
 * writes stdout for this event (awaiting-owner only stamps the agent, subagent-refill only
 * records child-start, lease-progress-emit only sends an `accepted` event). The chain keeps that
 * contract: each member runs in this process under capture() (post-tool-chain-lib), so a throw or
 * a timeout (the member's former registration timeout) in one member cannot skip the others, and
 * pure additionalContext objects are merged in registration order into one output, as before.
 * The chain always exits 0.
 */
const fs = require('fs');
const path = require('path');
const { capture, readStdin, writeAll } = require('./post-tool-chain-lib.js');
const { parsePureContext } = require('./_shared/hook-output.js');
const procRowMod = require('./_shared/proc-row.js');
const procRow = procRowMod.arm('subagent-start-chain');

const MEMBERS = [
  { stem: 'awaiting-owner' },
  { stem: 'subagent-refill', capMs: 5000 },
  { stem: 'lease-progress-emit', capMs: 10000 },
];

function runSubagentStart(stdin, load, memberStems) {
  const loader = load || ((stem) => require(path.join(__dirname, `${stem}.js`)));
  const text = typeof stdin === 'string' ? stdin : '';
  const byStem = new Map(MEMBERS.map((m) => [m.stem, m]));
  const selected = Array.isArray(memberStems) && memberStems.length
    ? memberStems.filter((s) => byStem.has(s)).map((s) => byStem.get(s))
    : MEMBERS;
  const out = [];
  const err = [];
  const held = [];
  for (const m of selected) {
    const r = capture(() => {
      const mod = loader(m.stem);
      if (!mod || typeof mod.runHook !== 'function') throw new Error(`${m.stem} exports no runHook`);
      return mod.runHook(text);
    }, m.capMs ? { capMs: m.capMs } : undefined);
    if (!r.threw) procRowMod.member(m.stem);
    const ctx = r.out.length ? parsePureContext(r.out) : null;
    if (ctx) held.push({ out: r.out, ...ctx });
    else if (r.out.length) out.push(r.out);
    if (r.err.length) err.push(r.err);
  }
  if (held.length === 1) out.push(held[0].out);
  else if (held.length > 1) {
    const events = [...new Set(held.map((h) => h.event))];
    if (events.length === 1) {
      out.push(Buffer.from(`${JSON.stringify({ hookSpecificOutput: { hookEventName: events[0], additionalContext: held.map((h) => h.text).join('\n') } })}\n`));
    } else for (const h of held) out.push(h.out);
  }
  return { code: 0, out: Buffer.concat(out), err: Buffer.concat(err) };
}

module.exports = { runSubagentStart, MEMBERS };

if (require.main === module) {
  const { out, err } = runSubagentStart(readStdin(), undefined, process.argv.slice(2));
  if (out.length) writeAll(1, out);
  if (err.length) writeAll(2, err);
  process.exit(0);
}
