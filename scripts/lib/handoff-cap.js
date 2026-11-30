'use strict';
// The one cap for an append-only handoff file: the newest sections are at the END, so keep the title lines and the
// newest `## ` sections that fit; older ones are dropped with a marker. Shared by hooks/lib/pm-resume.js (character
// budget) and scripts/lib/compaction-handoff.js (byte budget, via capHandoffBytes).

// A single newest section larger than the budget keeps its tail.
function capHandoff(text, max) {
  if (text.length <= max) return text;
  const parts = text.split(/^(?=## )/m);
  const head = parts[0].startsWith('## ') ? '' : parts.shift();
  const marker = (n) => `\n[...舊段略 ${n} 段]\n`;
  const budget = max - head.length - marker(parts.length).length;
  const kept = [];
  let used = 0;
  for (let i = parts.length - 1; i >= 0; i--) {
    if (used + parts[i].length > budget) break;
    kept.unshift(parts[i]);
    used += parts[i].length;
  }
  if (!kept.length && parts.length) kept.push(parts[parts.length - 1].slice(-Math.max(budget, 0)));
  const dropped = parts.length - kept.length;
  return head + (dropped ? marker(dropped) : '') + kept.join('');
}

// Same cut, but the budget is UTF-8 bytes (CJK text is 3 bytes per character). A text with no `## ` section at all
// (so nothing for capHandoff to drop) keeps its tail bytes.
function capHandoffBytes(text, maxBytes) {
  if (Buffer.byteLength(text) <= maxBytes) return text;
  let max = Math.max(0, maxBytes);
  let out = capHandoff(text, max);
  for (let i = 0; i < 8 && Buffer.byteLength(out) > maxBytes && max > 0; i++) {
    max = Math.floor(max * (maxBytes / Buffer.byteLength(out)) * 0.95);
    out = capHandoff(text, max);
  }
  if (Buffer.byteLength(out) > maxBytes) {
    const b = Buffer.from(text, 'utf8');
    out = b.subarray(Math.max(0, b.length - maxBytes)).toString('utf8').replace(/^\uFFFD+/, '');
    while (Buffer.byteLength(out) > maxBytes) out = out.slice(1);
  }
  return out;
}

module.exports = { capHandoff, capHandoffBytes };
