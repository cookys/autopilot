'use strict';
// lint-no-full-ps.test.js — negative control + contract pins for scripts/lint-no-full-ps.sh.
// Deliberately-broken fixtures must be RED before the repo scan is GREEN (evidence-discipline §58).
// Must-fix psfix2 pins: absolute-path ps forms (/usr/bin/ps -e) are caught, and the
// allow-full-ps exemption is honored ONLY from a same-line # or // comment with a
// reason — a marker inside argv/quotes never exempts.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const repo = path.join(__dirname, '..');
const lint = path.join(repo, 'scripts', 'lint-no-full-ps.sh');
const run = (root) => spawnSync('bash', [lint, root], { encoding: 'utf8' });

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lnfps-'));
fs.mkdirSync(path.join(root, 'scripts'));
fs.mkdirSync(path.join(root, 'hooks'));
const w = (rel, text) => fs.writeFileSync(path.join(root, rel), text);

// --- negative control: every banned form is red -------------------------------
// Each fixture line carries an allow-full-ps marker in a REAL comment so THIS
// file stays green in the repo scan: the strings are data planted in a temp
// root, never executed.
w('scripts/bad.sh', [
  '#!/usr/bin/env bash',
  'ps -e -o pid=,pgid=,state=', // allow-full-ps: negative-control fixture, never executed
  'ps -eo pid,ppid,stat,comm', // allow-full-ps: negative-control fixture, never executed
  'ps aux | grep foo', // allow-full-ps: negative-control fixture, never executed
  'ps -A -o pid=', // allow-full-ps: negative-control fixture, never executed
  'ps --all -o pid=', // allow-full-ps: negative-control fixture, never executed
  'ps -eO pid= -p 1', // allow-full-ps: negative-control fixture, never executed
].join('\n') + '\n');
let r = run(root);
assert.strictEqual(r.status, 1, 'whole-table ps must be red');
for (const n of [2, 3, 4, 5, 6, 7]) {
  assert.match(r.stdout, new RegExp(`scripts/bad\\.sh:${n}:`), `line ${n} must be reported`);
}

// --- must-fix psfix2: absolute-path forms are caught --------------------------
// The old leading class excluded `/`, so /usr/bin/ps -e and /bin/ps -eo never
// hit. Each must now be reported. Every fixture line carries an allow-full-ps
// marker in a trailing comment so THIS file stays green in the repo scan; the
// test below strips those comments to plant the deliberately-red fixture.
const STRIP_MARKERS = (src) => src.replace(/[ \t]*\/\/ allow-full-ps:[^\n]*\n/g, '\n').replace(/\n{2,}/g, '\n');
w('scripts/abs.ps.sh', [
  '#!/usr/bin/env bash',
  '/usr/bin/ps -e -o pid=,pgid=,state=', // allow-full-ps: fixture source, stripped before planting
  '/bin/ps -eo pid,ppid', // allow-full-ps: fixture source, stripped before planting
  './ps aux', // allow-full-ps: fixture source, stripped before planting
  'ps -o pgid= -p "$$"',
].join('\n') + '\n');
fs.writeFileSync(path.join(root, 'scripts', 'abs.ps.sh'), STRIP_MARKERS(fs.readFileSync(path.join(root, 'scripts', 'abs.ps.sh'), 'utf8')));
r = run(root);
assert.strictEqual(r.status, 1, 'path-prefixed whole-table ps must be red');
assert.match(r.stdout, /scripts\/abs\.ps\.sh:2:/, '/usr/bin/ps -e must be reported'); // allow-full-ps: assertion fixture text, never a ps call
assert.match(r.stdout, /scripts\/abs\.ps\.sh:3:/, '/bin/ps -eo must be reported'); // allow-full-ps: assertion fixture text, never a ps call
assert.match(r.stdout, /scripts\/abs\.ps\.sh:4:/, './ps aux must be reported'); // allow-full-ps: assertion fixture text, never a ps call
assert.ok(!/scripts\/abs\.ps\.sh:5:/.test(r.stdout), 'single-pid ps -o pgid= -p must NOT be reported');

// --- must-fix psfix2: the exemption works only with a reason, in a comment ----
w('scripts/ok.sh', [
  '#!/usr/bin/env bash',
  'ps -eo args  # allow-full-ps: one-off diagnostic with a reason',
  "x = 'ps aux'  // allow-full-ps: js string data",
  '# allow-full-ps: previous-line comment exemption with a reason',
  'ps -eo args  # allow-full-ps: exempted by the previous-line comment above',
].join('\n') + '\n');
r = run(root);
assert.strictEqual(r.status, 1, 'bad.sh still red');
assert.ok(!/scripts\/ok\.sh/.test(r.stdout), 'comment-exempt lines must be exempt');

// A marker WITHOUT a reason does not exempt; a marker inside argv/quotes does
// not exempt (the old gate honored any same-line substring, argv included).
// Lines 2 and 3 carry trailing markers in THEIR comments so this fixture file
// stays green in the repo scan; the fixture content itself is marker-free.
w('scripts/argv-exempt.sh', [
  '#!/usr/bin/env bash',
  'ps -eo args  # allow-full-ps:', // allow-full-ps: fixture line — empty reason planted deliberately, must stay reported
  'echo "ps aux allow-full-ps: marker inside a string is not a comment"', // allow-full-ps: fixture line — planted marker-in-string, must stay reported
  "x = 'ps -eo args allow-full-ps: bare marker in a string, no comment opener'", // allow-full-ps: fixture line — planted bare marker, must stay reported
].join('\n') + '\n');
r = run(root);
assert.strictEqual(r.status, 1, 'marker-without-reason and in-string markers must not exempt');
assert.match(r.stdout, /scripts\/argv-exempt\.sh:2:/, 'empty reason must not exempt');
assert.match(r.stdout, /scripts\/argv-exempt\.sh:3:/, 'marker inside a quoted string must not exempt');
assert.match(r.stdout, /scripts\/argv-exempt\.sh:4:/, 'bare marker inside a string, no comment opener, must not exempt');

// --- pure comments never trip; single-pid forms never trip ---------------------
fs.rmSync(path.join(root, 'scripts', 'bad.sh'));
fs.rmSync(path.join(root, 'scripts', 'abs.ps.sh'));
fs.rmSync(path.join(root, 'scripts', 'ok.sh'));
fs.rmSync(path.join(root, 'scripts', 'argv-exempt.sh'));
w('scripts/comments.sh', [
  '#!/usr/bin/env bash',
  '# the old whole-table ps -e ran seconds per call', // allow-full-ps: comment-fixture, never executed
  '  # ps aux was here', // allow-full-ps: comment-fixture, never executed
  '// ps -eo args in a JS comment', // allow-full-ps: comment-fixture, never executed
  'ps -o pgid= -p "$$"',
  'ps -o pid= --ppid "$rp"',
  'ps -o sid= -p "$rp"',
].join('\n') + '\n');
w('hooks/ok.js', "const s = 'ps -o stat= -p ' + pid;\n");
r = run(root);
assert.strictEqual(r.status, 0, `clean fixtures must be green, got:\n${r.stdout}${r.stderr}`);

// --- the repo itself is green after the fix ------------------------------------
r = spawnSync('bash', [lint], { encoding: 'utf8' });
assert.strictEqual(r.status, 0, `repo scan must be green:\n${r.stdout}${r.stderr}`);

fs.rmSync(root, { recursive: true, force: true });
process.stdout.write('lint-no-full-ps.test.js: PASS\n');