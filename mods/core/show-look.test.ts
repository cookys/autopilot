// mods/core/show-look.test.ts — worktree commondir `../..` must resolve to the repo name.
// Run: bash mods/core/run-tests.sh
import { test, expect } from 'claude-code/testing'
import { commonDirOfGitdir, gitdirOfGitFile } from './git-path.ts'
import { projectNameOf } from './show-look.ts'

test('worktree: commondir ../.. makes projectNameOf return the repo name', () => {
  const gitdir = gitdirOfGitFile('gitdir: /repo/.git/worktrees/wt\n', '/work/wt')
  expect(gitdir).toBe('/repo/.git/worktrees/wt')
  const common = commonDirOfGitdir(gitdir as string, '../..\n')
  expect(common).toBe('/repo/.git')
  expect(projectNameOf(common, '/work/wt')).toBe('repo')
})

test('negative control: an un-normalised commondir ../.. is not the repo name', () => {
  const raw = '/repo/.git/worktrees/wt' + '/' + '../..'
  expect(raw.endsWith('/.git')).toBe(false)
  expect(projectNameOf(raw, '/work/wt')).toBe('wt')
})
