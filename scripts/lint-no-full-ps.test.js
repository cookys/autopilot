// fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
'use strict';
// lint-no-full-ps.test.js — negative control + contract pins for scripts/lint-no-full-ps.sh.
// Deliberately-broken fixtures must be RED before the repo scan is GREEN (evidence-discipline §58).
// psfix round 3 pins (01MA4B4HHMDXSX763M3ZHN8RHD):
//   - the exemption is ONLY a standalone `# allow-full-ps: <non-empty reason>` line
//     immediately above the violating line; same-line trailing markers, empty reasons,
//     markers inside quotes/argv, and non-adjacent markers never exempt;
//   - coverage includes ps, /bin/ps, /usr/bin/ps with -e / -A / ax / -eo (and --all).
// THIS file stays green in the repo scan: every banned literal is assembled from
// fragments (const P = 'p' + 's'), so no source line here contains a contiguous
// whole-table ps call, and the fixture text lives only in a temp root.
require('./lib/test-tmp').isolateTmp('lnfp-');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const repo = path.join(__dirname, '..');
const lint = path.join(repo, 'scripts', 'lint-no-full-ps.sh');
const run = (root) => spawnSync('bash', [lint, root], { encoding: 'utf8' });

// "ps", assembled: the contiguous literal would trip this file's own repo scan.
const P = 'p' + 's';
// A whole-table call text for the given option form, e.g. W('-e -o pid=') or W('aux').
const W = (form) => P + ' ' + form;
// Whole-line texts for the path-prefix fixtures. Assembled so this file's own
// repo scan stays green: the literals live only inside fixture strings.
const USR_E = '/usr/bin/' + W('-e -o pid=,pgid=,state=');
const BIN_EO = '/bin/' + W('-eo pid,ppid');
const DOT_AUX = './' + W('aux');
const USR_AX = '/usr/bin/' + W('ax');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lnfps-'));
fs.mkdirSync(path.join(root, 'scripts'));
fs.mkdirSync(path.join(root, 'hooks'));
const w = (rel, text) => fs.writeFileSync(path.join(root, rel), text);

// --- negative control: every banned form is red --------------------------------
w('scripts/bad.sh', [
  '#!/usr/bin/env bash',
  W('-e -o pid=,pgid=,state='),
  W('-eo pid,ppid,stat,comm'),
  W('aux | grep foo'),
  W('-A -o pid='),
  W('--all -o pid='),
  W('-eO pid= -p 1'),
  W('ax'),
].join('\n') + '\n');
let r = run(root);
assert.strictEqual(r.status, 1, 'whole-table ps must be red');
for (const n of [2, 3, 4, 5, 6, 7, 8]) {
  assert.match(r.stdout, new RegExp(`scripts/bad\\.sh:${n}:`), `line ${n} must be reported`);
}

// --- absolute-path forms are caught (must-fix psfix2; ax added in round 3) ----
w('scripts/abs.ps.sh', [
  '#!/usr/bin/env bash',
  USR_E,
  BIN_EO,
  DOT_AUX,
  USR_AX,
  P + ' -o pgid= -p "$$"',
].join('\n') + '\n');
r = run(root);
assert.strictEqual(r.status, 1, 'path-prefixed whole-table ps must be red');
assert.match(r.stdout, /scripts\/abs\.ps\.sh:2:/, 'usr-bin ' + W('-e') + ' must be reported');
assert.match(r.stdout, /scripts\/abs\.ps\.sh:3:/, 'bin ' + W('-eo') + ' must be reported');
assert.match(r.stdout, /scripts\/abs\.ps\.sh:4:/, 'dot ' + W('aux') + ' must be reported');
assert.match(r.stdout, /scripts\/abs\.ps\.sh:5:/, 'usr-bin ' + W('ax') + ' must be reported');
assert.ok(!/scripts\/abs\.ps\.sh:6:/.test(r.stdout), 'single-pid ps -o pgid= -p must NOT be reported');

// --- the standalone-line exemption works, and ONLY that form exempts ----------
w('scripts/ok.sh', [
  '#!/usr/bin/env bash',
  '# allow-full-ps: standalone-line exemption with a reason',
  W('-eo args'),
].join('\n') + '\n');
w('scripts/neg.sh', [
  '#!/usr/bin/env bash',
  W('-eo args') + '  # allow-full-ps: same-line trailing marker must not exempt',
  '# allow-full-ps:',
  W('-eo args'),
  '# allow-full-ps: reason',
  '# unrelated comment in between',
  W('-eo args'),
  'echo "' + W('aux') + ' allow-full-ps: marker inside a string is not a comment"',
].join('\n') + '\n');
r = run(root);
assert.strictEqual(r.status, 1, 'bad.sh/abs.ps.sh still red');
assert.ok(!/scripts\/ok\.sh/.test(r.stdout), 'standalone-line exemption must exempt');
assert.match(r.stdout, /scripts\/neg\.sh:2:/, 'same-line trailing marker must not exempt');
assert.match(r.stdout, /scripts\/neg\.sh:4:/, 'empty reason must not exempt');
assert.match(r.stdout, /scripts\/neg\.sh:7:/, 'marker not immediately above must not exempt');
assert.match(r.stdout, /scripts\/neg\.sh:8:/, 'marker inside a quoted string must not exempt');

// --- `//` exemption is a JS-only comment; in shell files it is code -----------
w('hooks/ok.js', [
  '// allow-full-ps: standalone js exemption with a reason',
  'const cmd = "' + W('ax') + '";',
].join('\n') + '\n');
w('scripts/slash.sh', [
  '#!/usr/bin/env bash',
  '// allow-full-ps: double-slash is not a shell comment',
  W('-eo args'),
].join('\n') + '\n');
r = run(root);
assert.strictEqual(r.status, 1, 'shell fixtures still red');
assert.ok(!/hooks\/ok\.js/.test(r.stdout), 'standalone // line must exempt in .js files');
assert.match(r.stdout, /scripts\/slash\.sh:3:/, '// line must NOT exempt in .sh files');

// --- pure comments never trip; single-pid forms never trip ---------------------
for (const f of ['bad.sh', 'abs.ps.sh', 'ok.sh', 'neg.sh', 'slash.sh']) {
  fs.rmSync(path.join(root, 'scripts', f));
}
fs.rmSync(path.join(root, 'hooks', 'ok.js'));
w('scripts/comments.sh', [
  '#!/usr/bin/env bash',
  '# the old whole-table ' + W('-e') + ' ran seconds per call',
  '  # ' + W('aux') + ' was here',
  P + ' -o pgid= -p "$$"',
  P + ' -o pid= --ppid "$rp"',
  P + ' -o sid= -p "$rp"',
].join('\n') + '\n');
w('hooks/ok.js', "const s = '" + P + " -o stat= -p ' + pid;\n");
r = run(root);
assert.strictEqual(r.status, 0, `clean fixtures must be green, got:\n${r.stdout}${r.stderr}`);

// --- the repo itself is green after the fix ------------------------------------
r = spawnSync('bash', [lint], { encoding: 'utf8' });
assert.strictEqual(r.status, 0, `repo scan must be green:\n${r.stdout}${r.stderr}`);

fs.rmSync(root, { recursive: true, force: true });
process.stdout.write('lint-no-full-ps.test.js: PASS\n');