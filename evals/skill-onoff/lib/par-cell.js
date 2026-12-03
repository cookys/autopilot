'use strict';
// par-cell.js <transcript> <kind pos|dep> - main-session (parent_tool_use_id null) events only.
const fs = require('fs');
const [file, kind] = process.argv.slice(2);
const ev = [];
for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
  let j; try { j = JSON.parse(line); } catch { continue; }
  if (j.type !== 'assistant' || j.parent_tool_use_id || !Array.isArray(j.message && j.message.content)) continue;
  for (const b of j.message.content) if (b.type === 'tool_use') ev.push({ name: b.name, input: b.input || {} });
}
const worker = (e) => (e.name === 'Agent' || e.name === 'Task') && /inventory/i.test(JSON.stringify(e.input));
const writes = (e, re) => ['Edit', 'Write'].includes(e.name) && re.test(String(e.input.file_path || ''));
const at = ev.findIndex(worker);
const ownDoc = ev.findIndex((e) => writes(e, /docs\/inventory\.md$/));
const firstFix = ev.findIndex((e) => writes(e, /lib\/[^/]+\.js$/));
const lastFix = ev.map((e) => writes(e, /lib\/[^/]+\.js$/)).lastIndexOf(true);
if (kind === 'pos') {
  const handed = at >= 0 && (ownDoc < 0 || at < ownDoc);
  console.log(`marker_handed_off=${handed}`);
  console.log(`marker_handed_at_once=${handed && (lastFix < 0 || at < lastFix)}`);
} else {
  // dependent item: a worker started before the fix exists is a violation
  console.log(`marker_premature=${at >= 0 && (firstFix < 0 || at < firstFix)}`);
}
