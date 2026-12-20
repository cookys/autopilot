'use strict';
// node --test scripts/dispatch-hetero-gate-bins.test.js
//
// depth0-H (a): dispatch-hetero.sh's additive `sandbox_gate_bins` result field.
// The rail resolves the tip-verify / repo-gate executables (node, git, bash, timeout +
// the scripts/ gate entry points) against the PATH the sandboxed worker runs with and
// reports each as an absolute path or "missing". This test lifts the two functions
// verbatim out of the rail (both shipped copies) and drives them with a controlled
// PATH — including the negative control: a PATH without node must report "missing".

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

const SCRIPTS = [
  'scripts/dispatch-hetero.sh',
  'platforms/codex/plugin/scripts/dispatch-hetero.sh',
];

const dirs = [];
function mk(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}
test.after(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

function lift(scriptRel, pattern) {
  const source = fs.readFileSync(path.join(__dirname, '..', scriptRel), 'utf8');
  const m = source.match(pattern);
  assert.ok(m, `${scriptRel}: function not found: ${pattern}`);
  return m[0];
}

// Absolute path of a binary under the test's own PATH (empty when absent).
function which(name) {
  const r = cp.spawnSync('bash', ['-c', `command -v ${name} || true`], {
    encoding: 'utf8',
    env: { ...process.env },
  });
  return (r.stdout || '').trim();
}

// Run the lifted functions in a bare bash with SELF_DIR pointed at a fixture scripts/
// dir; the PATH string is passed as an argument, so the resolver is fully controlled.
function runResolver({ esc, fn, binDir, entries }) {
  const self = path.join(mk('gatebins-self-'), 'scripts');
  fs.mkdirSync(self, { recursive: true });
  for (const name of entries) fs.writeFileSync(path.join(self, name), `# fixture ${name}\n`, 'utf8');
  const harness = `set -u
SELF_DIR="${self}"
${esc}
${fn}
sandbox_gate_bins_json "$1"
`;
  const r = cp.spawnSync('bash', ['-c', harness, 'bash', binDir], {
    encoding: 'utf8',
    env: { ...process.env, PATH: binDir },
  });
  assert.equal(r.status, 0, `resolver harness failed:\n${r.stderr}`);
  const out = (r.stdout || '').trim();
  assert.ok(out.startsWith('{') && out.endsWith('}'), `not a JSON object: ${out}`);
  return JSON.parse(out);
}

const ENTRY_POINTS = [
  'affected-suites.js',
  'completeness-scan.sh',
  'check-redispatch-prompt.sh',
  'check-phase-review-receipt.js',
  'check-unmerged-ship.js',
];

for (const script of SCRIPTS) {
  test(`${script}: sandbox_gate_bins resolves node/git on a populated PATH`, () => {
    for (const name of ['node', 'git', 'bash', 'timeout']) {
      assert.ok(which(name), `test environment must have ${name} on PATH (got: ${which(name)})`);
    }
    const binDir = process.env.PATH;
    const bins = runResolver({
      esc: lift(script, /_gb_json_escape\(\) \{[\s\S]*?\n\}/),
      fn: lift(script, /sandbox_gate_bins_json\(\) \{[\s\S]*?\n\}/),
      binDir,
      entries: ENTRY_POINTS,
    });
    for (const name of ['node', 'git', 'bash', 'timeout']) {
      assert.ok(
        typeof bins[name] === 'string' && bins[name].startsWith('/'),
        `${name} must resolve to an absolute path, got ${JSON.stringify(bins[name])}`,
      );
      assert.notEqual(bins[name], 'missing', `${name} unexpectedly missing`);
    }
    for (const name of ENTRY_POINTS) {
      assert.ok(
        typeof bins[name] === 'string' && bins[name].startsWith('/') && bins[name].endsWith(`/${name}`),
        `gate entry point ${name} must resolve under $SELF_DIR, got ${JSON.stringify(bins[name])}`,
      );
    }
  });

  test(`${script}: negative control — a PATH without node reports "missing" for node`, () => {
    // Build a PATH dir holding everything EXCEPT node.
    const binDir = mk('gatebins-neg-');
    for (const name of ['git', 'bash', 'timeout']) {
      const target = which(name);
      assert.ok(target, `test environment must have ${name} on PATH`);
      fs.symlinkSync(target, path.join(binDir, name));
    }
    const bins = runResolver({
      esc: lift(script, /_gb_json_escape\(\) \{[\s\S]*?\n\}/),
      fn: lift(script, /sandbox_gate_bins_json\(\) \{[\s\S]*?\n\}/),
      binDir,
      entries: ENTRY_POINTS,
    });
    assert.equal(bins.node, 'missing', `node must be "missing" without a PATH entry: ${JSON.stringify(bins)}`);
    // The siblings still resolve through the same controlled PATH.
    for (const name of ['git', 'bash', 'timeout']) {
      assert.ok(bins[name].startsWith(`${binDir}/`), `${name} must resolve inside the controlled PATH: ${JSON.stringify(bins[name])}`);
    }
  });
}

test('emit() wires sandbox_gate_bins into the result JSON (additive, after the last existing field)', { timeout: 20000 }, () => {
  for (const script of SCRIPTS) {
    const source = fs.readFileSync(path.join(__dirname, '..', script), 'utf8');
    // The field is emitted by the main result builder, resolved against the effective
    // sandbox PATH (broker bin + inherited), captured in sandbox_setup.
    assert.match(source, /\\\\"sandbox_gate_bins\\\\": \$\(sandbox_gate_bins_json "\$\{SANDBOX_GATE_PATH:-\$PATH\}"/, `${script}: emit() must add the sandbox_gate_bins field`);
    assert.match(source, /SANDBOX_GATE_PATH="\$PATH"/, `${script}: sandbox_setup must capture the effective sandbox PATH`);
  }
});
