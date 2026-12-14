'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

const scripts = ['scripts/dispatch-hetero.sh', 'platforms/codex/plugin/scripts/dispatch-hetero.sh'];
function check(script, setup, findBody) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nested-git-test-'));
  try {
    const wt = path.join(dir, 'wt');
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(wt); fs.mkdirSync(bin);
    fs.mkdirSync(path.join(dir, "gitdir"));
    fs.writeFileSync(path.join(wt, ".git"), `gitdir: ${path.join(dir, "gitdir")}\n`);
    setup(wt);
    fs.writeFileSync(path.join(bin, 'find'), `#!/bin/bash\n${findBody}\n`, { mode: 0o755 });
    const source = fs.readFileSync(path.join(__dirname, '..', script), 'utf8');
    const resolve = source.match(/wt_gitfile_resolve\(\) \{[\s\S]*?\nNODE\n\}/)?.[0] || '';
    const fn = source.match(/wt_gitfile_check\(\) \{[\s\S]*?\n\}/)[0];
    const run = cp.spawnSync('bash', ['-c', `set -euo pipefail\n${resolve}\n${fn}\nWT="$1"\nWT_GITFILE_ERROR=""\nWT_GITFILE_EXPECTED="$(dirname "$WT")/gitdir"\nif wt_gitfile_check; then printf 'ok'; else printf '%s' "$WT_GITFILE_ERROR"; fi`, 'bash', wt], {
      encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    });
    assert.equal(run.status, 0, run.stderr);
    return run.stdout;
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

for (const script of scripts) {
  test(`${script}: BSD-compatible find and failed traversal reject`, () => {
    const bsdFind = 'for arg in "$@"; do [ "$arg" != -quit ] || exit 1; done\nexec /usr/bin/find "$@"';
    assert.match(check(script, wt => { fs.mkdirSync(path.join(wt, 'nested', '.git'), { recursive: true }); }, bsdFind), /nested_git/);
    assert.match(check(script, () => {}, 'exit 42'), /nested_git/);
    assert.equal(check(script, () => {}, bsdFind), 'ok');
  });
  test(`${script}: case-insensitive nested git directory and gitfile reject`, () => {
    for (const directory of [true, false]) {
      assert.match(check(script, wt => {
        fs.mkdirSync(path.join(wt, 'nested'));
        const entry = path.join(wt, 'nested', '.GIT');
        if (directory) fs.mkdirSync(entry); else fs.writeFileSync(entry, 'gitdir: /untrusted\n');
      }, 'exec /usr/bin/find "$@"'), /nested_git/);
    }
  });
}

test('repointed root gitfile is rejected', () => {
  assert.match(check(scripts[0], wt => {
    fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${path.join(wt, 'evil')}\n`);
  }, 'exec /usr/bin/find "$@"'), /gitfile_repointed/);
});
