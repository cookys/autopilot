// mods/core/show-look.ts — records a `給你看` look after the viewer shows a file or diff.
// Lives in core so the viewer never imports the pane (pane split P2). `$` is used only inside this imported function.

import type { EngineInterface } from 'claude-code'
import type { LookTarget } from './look-target'
import { commonDirOfGitdir, gitdirOfGitFile } from './git-path.ts'

export type ShowLookRequest =
  | { kind: 'path'; path: string; start: number | null; end: number | null; tail?: boolean }
  | { kind: 'diff'; args: string[] }

const DECISION_SCRIPT = 'scripts/open-decision.js'
const MAX_GIT_WALK = 16

async function readText($: EngineInterface, p: string): Promise<string | null> {
  try {
    const t = await $.fs.read(p)
    return typeof t === 'string' ? t : null
  } catch (_e) {
    return null
  }
}

async function commonDirAt($: EngineInterface, start: string): Promise<string | null> {
  let dir = start
  for (let i = 0; i < MAX_GIT_WALK && dir !== ''; i++) {
    if (await readText($, dir + '/.git/HEAD') !== null) return dir + '/.git'
    const gitText = await readText($, dir + '/.git')
    if (gitText !== null) {
      const gitdir = gitdirOfGitFile(gitText, dir)
      if (gitdir === null) return null
      return commonDirOfGitdir(gitdir, await readText($, gitdir + '/commondir'))
    }
    const cut = dir.lastIndexOf('/')
    if (cut <= 0) break
    dir = dir.slice(0, cut)
  }
  return null
}

export function projectNameOf(common: string | null, cwd: string): string {
  if (common !== null) {
    const dir = common.replace(/\/+$/, '')
    if (dir.endsWith('/.git')) {
      const name = dir.slice(0, -'/.git'.length).split('/').pop()
      if (name) return name
    }
  }
  const cwdBase = cwd.replace(/\/+$/, '').split('/').pop() ?? ''
  return cwdBase !== '' ? cwdBase : 'repo'
}

function showItemLabel(req: ShowLookRequest, lane: string): { text: string; lookTarget: LookTarget; attach: string[] } {
  if (req.kind === 'path') {
    const trimmed = req.path.replace(/\/+$/, '')
    const base = trimmed.slice(trimmed.lastIndexOf('/') + 1) || req.path
    return {
      text: '給你看：' + base + '（' + lane + '）',
      lookTarget: { kind: 'path', path: req.path, start: req.start, end: req.end, ...(req.tail === true ? { tail: true } : {}) },
      attach: [req.path],
    }
  }
  const dash = req.args.indexOf('--')
  const tailArgs = dash >= 0 ? req.args.slice(dash + 1) : []
  const firstTail = tailArgs.length === 1 ? tailArgs[0].replace(/\/+$/, '') : ''
  const name = firstTail !== ''
    ? (firstTail.slice(firstTail.lastIndexOf('/') + 1) || tailArgs[0])
    : req.args.length > 0 ? 'diff ' + req.args.join(' ') : 'diff'
  return {
    text: '給你看：' + name + '（' + lane + '）',
    lookTarget: { kind: 'diff', args: [...req.args] },
    attach: [],
  }
}

async function rootRunIdOf($: EngineInterface): Promise<string | null> {
  const home = await $.env.get('HOME').catch(() => undefined)
  if (typeof home !== 'string' || home.trim() === '') return null
  const sid = await $.session.id().catch(() => '')
  if (sid === '' || /[^A-Za-z0-9._-]/.test(sid)) return null
  const text = await readText($, home.replace(/\/+$/, '') + '/.autopilot/session-mode/' + sid + '.json')
  if (text === null) return null
  try {
    const parsed = JSON.parse(text) as { root_run_id?: unknown }
    return typeof parsed.root_run_id === 'string' && /^[A-Za-z0-9._-]+$/.test(parsed.root_run_id) ? parsed.root_run_id : null
  } catch (_e) {
    return null
  }
}

export async function recordShowLook($: EngineInterface, req: ShowLookRequest): Promise<void> {
  if (!(await $.fs.exists($.plugin.root + '/' + DECISION_SCRIPT).catch(() => false))) return
  const cwd = await $.session.cwd()
  const common = await commonDirAt($, cwd)
  const lane = projectNameOf(common, cwd)
  const item = showItemLabel(req, lane)
  const rootRunId = await rootRunIdOf($)
  const args = [
    'open', '--cwd', cwd, '--kind', 'look',
    '--question', item.text,
    '--source', lane,
    '--look-target', JSON.stringify(item.lookTarget),
    ...item.attach.flatMap(a => ['--attach', a]),
    ...(rootRunId === null ? [] : ['--root-run-id', rootRunId]),
  ]
  const argv = ['node', $.plugin.root + '/' + DECISION_SCRIPT, ...args]
  await $.process.run(argv, { timeoutMs: 120_000 })
}
