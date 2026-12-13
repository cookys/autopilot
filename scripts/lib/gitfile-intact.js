'use strict';

const fs = require('node:fs');
const path = require('node:path');

function gitfileIntact(wtPath, expectedGitdir) {
  try {
    const file = path.join(wtPath, '.git');
    if (!fs.lstatSync(file).isFile()) return false;
    const match = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(fs.readFileSync(file, 'utf8'));
    if (!match) return false;
    const target = path.resolve(wtPath, match[1]);
    const backlink = fs.readFileSync(path.join(expectedGitdir, 'gitdir'), 'utf8').trim();
    return fs.realpathSync(target) === fs.realpathSync(expectedGitdir)
      && fs.realpathSync(path.resolve(expectedGitdir, backlink)) === fs.realpathSync(file);
  } catch { return false; }
}

function expectedGitdir(common, wtPath) {
  try {
    const root = path.join(common, 'worktrees');
    const file = fs.realpathSync(path.join(wtPath, '.git'));
    for (const name of fs.readdirSync(root)) {
      const dir = path.join(root, name);
      try {
        const backlink = fs.readFileSync(path.join(dir, 'gitdir'), 'utf8').trim();
        if (fs.realpathSync(path.resolve(dir, backlink)) === file) return dir;
      } catch { /* unrelated or broken registration */ }
    }
  } catch { /* absent registration */ }
  return null;
}

module.exports = { gitfileIntact, expectedGitdir };
