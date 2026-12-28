#!/usr/bin/env node
'use strict';
// review-fulltext.js <diff-file> <sha|''> — prints each changed file in full at the reviewed commit; exit 1 with a 沒讀到 line when one is unreadable or the total exceeds AUTOPILOT_REVIEW_FULLTEXT_CAP.
const fs = require('fs');
const { spawnSync } = require('child_process');
const [diffFile, sha] = process.argv.slice(2);
const diff = fs.readFileSync(diffFile, 'utf8');
const capText = process.env.AUTOPILOT_REVIEW_FULLTEXT_CAP || '600000';
const cap = Number(capText);
if (!/^\d+$/.test(capText) || !Number.isSafeInteger(cap)) {
  process.stderr.write('沒讀到: 全文上限無效 — 改派能自己開檔的審查者（--runner codex）\n');
  process.exit(1);
}
let total = 0;
const sections = diff.split(/(?=^diff --git )/m);
const hasIndex = /^index [0-9a-f]+\.\.[0-9a-f]+/m.test(diff);
if (!sha && !hasIndex) process.exit(0);
function pathValue(value) {
  if (!value.startsWith('"')) return value.split('\t')[0];
  const raw = value.slice(1, value.lastIndexOf('"'));
  const bytes = [];
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === '\\') {
      const m = raw.slice(i + 1).match(/^[0-7]{1,3}/);
      if (m) { bytes.push(parseInt(m[0], 8)); i += m[0].length; continue; }
      const escapes = { n: 10, r: 13, t: 9, '"': 34, '\\': 92 };
      bytes.push(escapes[raw[++i]] ?? raw.charCodeAt(i));
    } else {
      const code = raw.codePointAt(i);
      bytes.push(...Buffer.from(String.fromCodePoint(code)));
      if (code > 0xffff) i++;
    }
  }
  return Buffer.from(bytes).toString('utf8');
}
function fail(message) {
  process.stderr.write(`沒讀到: ${message} — 改派能自己開檔的審查者（--runner codex）\n`);
  process.exit(1);
}
for (const section of sections) {
  if (!section.startsWith('diff --git ')) continue;
  const target = section.match(/^\+\+\+ (.+)$/m);
  const binary = /^Binary files .* differ$|^GIT binary patch$/m.test(section);
  const index = section.match(/^index [0-9a-f]+\.\.([0-9a-f]+)/m);
  if (index && /^0+$/.test(index[1])) continue;
  let path = target && pathValue(target[1]);
  if (!path && binary) {
    const header = section.split('\n')[0].match(/^diff --git .* ("b\/.*"|b\/.*)$/);
    path = header && pathValue(header[1]);
  }
  if (path === '/dev/null') continue;
  if (!path || !path.startsWith('b/')) { if (binary) fail('二進位檔路徑'); else continue; }
  path = path.slice(2);
  if (!sha && !index) fail(path);
  const git = spawnSync('git', sha ? ['show', `${sha}:${path}`] : ['cat-file', 'blob', index[1]], { maxBuffer: 64 * 1024 * 1024 });
  if (git.status !== 0 || git.error) fail(path);
  if (!binary && !git.stdout.includes(0)) {
    total += git.stdout.length;
    if (total > cap) fail(`全文 ${total} 位元組超過上限 ${cap} 位元組（超過 ${total - cap}）`);
  }
  process.stdout.write(`\n--- ${path} ---\n`);
  if (binary || git.stdout.includes(0)) process.stdout.write('二進位檔，未附\n');
  else { process.stdout.write(git.stdout); process.stdout.write('\n'); }
}
