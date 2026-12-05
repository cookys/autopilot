'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const script = path.join(__dirname, 'check-no-new-node-hotpath.js');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nnh-'));
fs.mkdirSync(path.join(root, 'hooks'));
fs.mkdirSync(path.join(root, 'scripts'));
fs.writeFileSync(path.join(root, 'hooks', 'a.js'), '');
const wire = (f) => fs.writeFileSync(path.join(root, 'hooks', 'hooks.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: `node \${CLAUDE_PLUGIN_ROOT}/hooks/${f}` }] }] } }));
wire('a.js');
const run = (...a) => spawnSync('node', [script, '--root', root, ...a], { encoding: 'utf8' });
assert.strictEqual(run('--write-baseline').status, 0);
assert.strictEqual(run().status, 0, 'green on baseline');
// negative control: a fake new node hook must be red
fs.writeFileSync(path.join(root, 'hooks', 'fake-new.js'), '');
wire('fake-new.js');
let r = run();
assert.strictEqual(r.status, 1);
assert.match(r.stderr, /fake-new\.js/);
// shrink-only: a stale baseline entry is red
fs.rmSync(path.join(root, 'hooks', 'fake-new.js'));
wire('a.js');
fs.writeFileSync(path.join(root, 'hooks', 'a.js'), '');
const b = path.join(root, 'scripts', 'hotpath-node-baseline.json');
const j = JSON.parse(fs.readFileSync(b, 'utf8')); j.files.push('hooks/gone.js'); fs.writeFileSync(b, JSON.stringify(j));
r = run();
assert.strictEqual(r.status, 1);
assert.match(r.stderr, /gone\.js/);
// second node invocation in one command is seen
fs.writeFileSync(path.join(root, 'hooks', 'second.js'), '');
fs.writeFileSync(path.join(root, 'hooks', 'hooks.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'node ${CLAUDE_PLUGIN_ROOT}/hooks/a.js && node --no-warnings ${CLAUDE_PLUGIN_ROOT}/scripts/brand-new.js' }] }] } }));
fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
fs.writeFileSync(path.join(root, 'scripts', 'brand-new.js'), '');
fs.writeFileSync(b, JSON.stringify({ files: ['hooks/a.js'] }));
r = run();
assert.strictEqual(r.status, 1);
assert.match(r.stderr, /brand-new\.js/);
// unrecognised node form is red, not silently ignored
fs.writeFileSync(path.join(root, 'hooks', 'hooks.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'node /abs/elsewhere.js' }] }] } }));
r = run();
assert.strictEqual(r.status, 1);
assert.match(r.stderr, /unsupported node command form/);
// mixed supported + unsupported invocation in one command is red
fs.writeFileSync(path.join(root, 'hooks', 'hooks.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'node ${CLAUDE_PLUGIN_ROOT}/hooks/a.js && node /abs/elsewhere.js' }] }] } }));
fs.writeFileSync(path.join(root, 'hooks', 'a.js'), '');
fs.writeFileSync(b, JSON.stringify({ files: ['hooks/a.js'] }));
r = run();
assert.strictEqual(r.status, 1);
assert.match(r.stderr, /unsupported node command form/);
// node only as an argument is not an invocation
fs.rmSync(path.join(root, 'hooks', 'second.js'), { force: true });
fs.writeFileSync(path.join(root, 'hooks', 'hooks.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'printf node' }] }] } }));
fs.writeFileSync(b, JSON.stringify({ files: ['hooks/a.js'] }));
assert.strictEqual(run().status, 0);
// deleting a baselined hook that is still wired is red
wire('a.js');
fs.rmSync(path.join(root, 'hooks', 'a.js'));
fs.writeFileSync(b, JSON.stringify({ files: ['hooks/a.js'] }));
r = run();
assert.strictEqual(r.status, 1);
assert.match(r.stderr, /missing on disk: hooks\/a\.js/);
fs.rmSync(root, { recursive: true, force: true });
console.log('ok check-no-new-node-hotpath');
