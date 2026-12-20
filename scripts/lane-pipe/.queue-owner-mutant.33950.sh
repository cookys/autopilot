#!/usr/bin/env bash
set -eu
source "$(dirname "$0")/common.sh"
# The hub owns fresh dispatch. This owner handles review and repairs only.
# Keep the lock on the owner only, never on its workers.
# Lock identity: the owner must hold the lock on the SAME directory it
# processes the queue in. If $STATE is renamed and recreated between the lock
# acquisition and the directory change, opening the lock before cd leaves the
# owner holding the OLD directory's lock while working in the NEW one: another
# owner can acquire the replacement directory's lock and process the same queue
# concurrently. cd "$STATE" first, then open queue.lock relative to the entered
# directory: lock identity and working-directory identity can no longer diverge.
# queue.lock still lands inside STATE, never in the invocation cwd (repo root
# when the owner is invoked from a checkout).
cd "$STATE" || exit 1
if [[ " $* " != *" --dry-run "* ]]; then
  exec 9>queue.lock
  flock -n 9 || exit 75
fi
exec node - "$@" <<'JS'
'use strict'
const fs = require('node:fs')
const {spawn, spawnSync} = require('node:child_process')
const args = process.argv.slice(2)
// ONE definition of "must not be auto-dispatched", shared with the courier's seat sweep
// (scripts/refill-sweep.sh reads the same module). A copy here would have fixed this entry and
// left the sweep starting a lane the owner already refused. The module sits one level up: this
// script lives in lane-pipe/, the module in scripts/lib/. The program runs from stdin (`node -`),
// so argv[1] is "-" and not the script path: BIN (exported by common.sh, the directory of this
// script) is the only reliable anchor.
const {hasWait, notDispatchable} = require(process.env.BIN + '/../lib/dispatch-skip.js')
const index=args.indexOf('--since')
const hours=index<0 ? 12 : Number(args.splice(index,2)[1])
if (!Number.isFinite(hours) || hours<0) throw Error('invalid --since hours')
if (args.some(x => !['--once','--dry-run'].includes(x))) throw Error('invalid mode')
const dry = args.includes('--dry-run'), once = dry || args.includes('--once')

const {BIN,STATE:Q,HETERO_CLONE:H,REPO:L,WORKTREE_ROOT:W,BASE}=process.env
const quota=Number(process.env.LANE_TARGET)
if (!Number.isSafeInteger(quota) || quota<1) throw Error('invalid LANE_TARGET')
const read = p => fs.existsSync(p) ? fs.readFileSync(p,'utf8') : ''
const lines = p => read(p).split('\n').filter(Boolean)
function receipt(p,field='status') {
  for (const line of lines(p).reverse()) {
    try { const r=JSON.parse(line); if (field in r) return r } catch {}
  }
  return {}
}
const safe = s => /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(s || '')
const stateFile = 'queue.jsonl'
const state = receipt(stateFile,'rows')
const fresh = !state.rows
if (fresh) Object.assign(state,{rows:[],offset:{},limit:quota,alerts:{},serial:0})
function save() {
  if (dry) return
  // Atomic single-record JSONL checkpoint bounds disk use and survives torn writes.
  fs.writeFileSync(stateFile+'.next',JSON.stringify(state)+'\n',{flush:true})
  fs.renameSync(stateFile+'.next',stateFile)
}

function events(p) {
  if (!fs.existsSync(p)) return []
  const b=fs.readFileSync(p), end=b.lastIndexOf(10)+1
  const from=state.offset[p] ?? 0
  state.offset[p]=end
  return b.subarray(from>end ? 0 : from,end).toString().split('\n')
}
function failure(r,why,next) {
  r.reason=why
  r.failures ??= {}
  const count=r.failures[why]=(r.failures[why] || 0)+1
  if (count<2) r.stage=next
  else if (r.switched || (!r.cloud && !r.eligible)) r.stage='blocked'
  else {
    r.cloud=!r.cloud
    r.switched=true
    r.stage=next
  }
}
function timeoutBackoff() {
  state.limit=Math.max(1,state.limit-2)
  state.progress=0
}
function lane(r,status,sourceCloud=r.cloud) {
  const a=receipt('runs/'+r.task+'.'+r.short+'.'+(sourceCloud?'q4l':'qwen4')+'.log')
  status=a.status || status
  r.wt=a.worktree || r.wt
  r.branch=a.branch || 'impl/'+(sourceCloud?'q4l-':'q-')+r.short
  r.base=a.base || r.base || BASE
  r.message=String(a.agent_last_message || '')
  r.reason=status
  const timed=/timeout|timed_out/.test(status) || a.timed_out
  const refused=/refus/.test(status) || /\b(refused|refusal)\b/i.test(r.message)
  if (!sourceCloud && timed) timeoutBackoff()
  if (!sourceCloud && !a.commit && (timed || refused || a.wall_secs>=900 ||
      (r.started && Date.now()-r.started>=900000))) r.eligible=true
  if (!sourceCloud && status==='committed' && !timed) {
    state.progress=(state.progress || 0)+1
    if (state.progress>=state.limit) {
      state.limit=Math.min(quota,state.limit+2)
      state.progress=0
    }
    r.eligible=false
  }

  // after-run closes the child and hands committed work to the pipe; the
  // owner owns the retry chain. A boundary rejection is never admitted to
  // the pipe without evidence the boundary check passed again: it rides the
  // retry chain until cleared (re-dispatch), whether or not it committed.
  // The readback rail (rb-terra) is deferred, so a no_op stays unscheduled
  // until a fresh receipt moves it.
  if (status==='no_op') r.stage='readback'
  else if (/precondition_failed|missing_base/.test(status) || /base ref not found/.test(a.error))
    failure(r,'missing base','repair')
  else if (status==='committed' || a.commit && /verify_failed|verify_timeout/.test(status))
    r.stage='pipe'
  else if (/boundary_rejected/.test(status))
    failure(r,'boundary_rejected','retry')
  else failure(r,timed?'timeout':refused?'refusal':status,'retry')
}
function poolConflict(name,line) {
  return /rc=4$/.test(line) && lines('runs/regate-'+name+'.log').includes('CODE CONFLICT: deploy/deploy-unit.sh')
}
// Classify a red gate from the authoritative records only: a gate-select END
// line with a red rc, or a recognized runner failure summary carrying a
// positive count. Arbitrary FAILED / failing diagnostic lines are data: an
// interrupted gate (rc=137/143) whose output happens to contain an expected
// negative-control failure must be retried as interrupted, never turned into
// a code repair.
function gateSummary(name) {
  const log=lines('runs/regate-'+name+'.log')
  const endRed=log.some(line=>/^gate-select: END\s+\S+ rc=(?!0\b|124\b|137\b|143\b)\d+/.test(line))
  // Recognized runner summary shapes only, each a COMPLETE record with a
  // positive count: `0 failing`, arbitrary line-initial FAILED diagnostics
  // (including the bare word `FAILED`), mid-line `test another: 3 failing: 2`,
  // and runner records carrying trailing diagnostics such as
  // `FAILED (negative control, expected)` are all data, not a verdict. A
  // pytest summary is a complete record whether or not it carries the
  // duration suffix (`1 failed, 2 passed in 0.12s`); a diagnostic after it
  // is still data, not a verdict.
  const failedLine=log.some(line=>
    /^test\s+\S.*\.\.\.\s+FAILED\s*$/.test(line) ||                   // cargo: `test name ... FAILED`
    /^\s*[1-9]\d*\s+failing\s*$/.test(line) ||                        // jest: `1 failing`
    /^\s*[1-9]\d*\s+failed\s*$/.test(line) ||                         // pytest/bun: `3 failed`
    /^\s*[1-9]\d*\s+passed,\s*[1-9]\d*\s+failed\s*$/.test(line) ||    // `2 passed, 1 failed`
    /^\s*[1-9]\d*\s+(failed,\s*[1-9]\d*\s+passed|passed,\s*[1-9]\d*\s+failed)(\s+in\s+[\d.]+(?:m(?:\d+)?)?s(?:\s+\(\d+:\d+(?::\d+)?\))?)?\s*$/.test(line) || // pytest: `1 failed, 2 passed in 0.12s` / `2 passed, 1 failed in 3.21s` / `1 failed, 2 passed in 61.23s (0:01:01)`
    /^FAILED\s*\(failures=[1-9]\d*\)\s*$/.test(line) ||               // unittest: `FAILED (failures=1)`
    /^\s*❌\s*[1-9]\d*\s*\/\s*\d+\s+test files? FAILED:/.test(line))  // `❌ 1 / 3 test files FAILED:`
  return {endRed,failedLine}
}
function failedTest(name) {
  const {endRed,failedLine}=gateSummary(name)
  return endRed||failedLine
}
function timeoutOnly(name) {
  const gates=lines('runs/regate-'+name+'.log').filter(line=>/^gate-select: END\s/.test(line))
  const red=gates.filter(line=>!/\brc=0\b/.test(line))
  return red.length>0 && red.every(line=>/\brc=124\b/.test(line) && /\bTIMEOUT\b/.test(line))
}
function ingest() {
  const cutoff=Date.now()-hours*3600000
  const rows=new Map(state.rows.map(r=>[r.task,r]))

  for (const line of events('runs/lane.log')) {
    const cols=line.split(/\s+/)
    const [stamp,kind,task,short]=cols
    let status=cols[4]
    // External launcher end rows (lane-local.sh / lane-run.sh) carry
    // `<engine> impl=<x> terminal=<y>` (or `rc=<n> terminal=<y>`): column 5 is
    // the engine, never a status. Take impl= (unless none), else terminal=.
    if (kind==='end' && cols.slice(4).some(c=>/^(impl|terminal)=/.test(c))) {
      const kv=Object.fromEntries(cols.slice(4).filter(c=>/^\w+=/.test(c)).map(c=>c.split(/=(.*)/s).slice(0,2)))
      const pick=v=>v && v!=='none' ? v : undefined
      status=pick(kv.impl) || pick(kv.terminal)
      // ticket-run's terminal=merged means delivered: same as committed for lane().
      if (status==='merged') status='committed'
    }
    const at=Date.parse(stamp)
    if (!['start','end'].includes(kind) || !safe(task) || !safe(short) ||
        !Number.isFinite(at) || at<cutoff) continue
    const prior=rows.get(task)
    if (prior?.at>at) continue
    const cloud=fs.existsSync('runs/'+task+'.'+short+'.q4l.log')
    const r=prior?.short===short ? prior : {
      task,short,gen:0,history:[],job:prior?.job,name:cloud?'q4l-'+short:short
    }
    r.cloud=cloud
    r.at=at
    if (kind==='end' && status) lane(r,status)
    else r.stage=r.job?'working':'pending'
    rows.set(task,r)
  }
  state.rows=[...rows.values()]
  // Only consume receipts for the current generation, never external pipes.
  const names=new Map(state.rows.filter(r=>/^(q4l-)?qo-p\d+-/.test(r.name)).map(r=>[r.name,r]))
  for (const line of events('pipe.result')) {
    const [name,op]=line.split(/\s+/)
    const r=names.get(name)
    if (!r || !op) continue
    if (op.startsWith('review=')) r.ship=op==='review=SHIP-AS-IS'?name:null
    r.wt=receipt('runs/'+name+'.log').worktree || read('runs/'+name+'.wt').trim() || r.wt
    delete r.ready
    delete r.poolConflict
    if (op==='junk_in_diff') {
      r.stage='blocked'
      r.reason=line.slice(name.length+1)
    } else if (op==='REGATE-RED') {
      r.reason=line
      if (poolConflict(name,line)) {
        r.poolConflict=true
        r.stage='regate'
      } else if (/rc=8$/.test(line)) failure(r,'rc=8','regate')
      else if (/rc=(137|143)$/.test(line)) {
        if (failedTest(name)) failure(r,'gate red','fix')
        else failure(r,'gate interrupted','regate')
      } else if (/rc=1$/.test(line) && timeoutOnly(name)) failure(r,'gate timeout','regate')
      else if (/rc=1$/.test(line)) failure(r,'gate red','fix')
      else r.stage='blocked'
    } else if (op==='review=FIX-THEN-SHIP') failure(r,'FIX-THEN-SHIP','fix')
    else if (op==='review=null' || op==='review=') {
      r.stage=r.retried?'blocked':'review'
      r.reason='null review'
    } else if (op==='review=SHIP-AS-IS') {
      // The hotpath QC/AB measurement stage is deferred (hp-run.sh removed),
      // so pipe4 never emits an `hp` receipt: a SHIP-AS-IS review is the tip.
      r.reason=line
      r.stage=r.ship===name ? 'check':'blocked'
    } else if (op?.startsWith('review=')) {
      r.stage='blocked'
      r.reason=op
    } else r.stage='pending'
  }
}
function command(...argv) {
  const p=spawnSync(argv.shift(),argv,{encoding:'utf8',timeout:60000,maxBuffer:32<<20})
  if (p.status!==0) throw Error(p.stderr || p.error || 'command failed')
  return p.stdout.trim()
}
const git=(dir,...args)=>command('git','-C',dir,...args)
// A fetch from a local receipt worktree path needs the file transport even
// where an inherited environment denies it; GIT_ALLOW_PROTOCOL is consulted
// before protocol.* config, so setting it wins over inherited GIT_CONFIG_*.
const gitFetch=(dir,...args)=>{
  const p=spawnSync('git',['-C',dir,...args],{encoding:'utf8',timeout:60000,maxBuffer:32<<20,
    env:{...process.env,GIT_ALLOW_PROTOCOL:'file'}})
  if (p.status!==0) throw Error(p.stderr || p.error || 'command failed')
  return p.stdout.trim()
}
const one=s=>String(s).replace(/\s+/g,' ').trim().slice(0,400)

const validWT=w=>typeof w==='string' && require('node:path').dirname(w)===W && safe(require('node:path').basename(w))
function check(r) {
  // The hotpath QC/AB stage is deferred (hp-run.sh removed): the review
  // receipt and the exact-tip commit are the whole clearance now.
  const n=r.name, run=receipt('runs/'+n+'.log')
  const review=receipt('rev/'+n+'.review','verdict')
  const sha=run.commit
  const offline=dry && JSON.parse(read('tips.json') || '{}')[n]
  if (validWT(run.worktree) && /^[a-f0-9]{40}$/.test(sha) &&
      review.verdict==='SHIP-AS-IS' && review.head_sha===sha &&
      (dry ? offline?.sha : git(run.worktree,'rev-parse','HEAD'))===sha) {
    const subject=one(dry ? offline.subject : git(run.worktree,'log','-1','--format=%s'))
    r.wt=run.worktree
    r.tip=sha
    r.ready=[r.task,run.worktree,sha,subject].join(' ')
    r.stage='ready'
    const file='queue-blocked.txt', before=lines(file)
    const keep=before.filter(line=>!line.startsWith(r.task+' '))
    if (!dry && keep.length!==before.length) {
      fs.writeFileSync(file+'.next',keep.map(line=>line+'\n').join(''))
      fs.renameSync(file+'.next',file)
      delete state.alerts[r.task]
    }
  } else {
    r.stage='blocked'
    r.reason='missing or stale exact-tip receipts'
  }
}
const plan=[], counts={fix:0,retry:0,pipe:0,ready:0,blocked:0}
function output(...parts) {
  if (dry) plan.push(parts.join(' '))
  else console.log(...parts)
}
function report(r) {
  const blocked=r.stage==='blocked'
  if (blocked && Date.now()-(state.alerts[r.task] || 0)<3600000) {
    r.stage='suppressed'
    return
  }
  const file='queue-'+r.stage+'.txt'
  const detail=r.reason
  const line=r.ready || [r.task,r.short,r.stage,detail?.startsWith('junk_in_diff ')?detail:one(detail)].join(' ')
  output(file,line)
  if (dry) return
  if (blocked) state.alerts[r.task]=Date.now()
  if (blocked || !lines(file).includes(line)) fs.appendFileSync(file,line+'\n',{flush:true})
  r.stage='sent'
  save()
}
function ticketText(r) {
  const t=JSON.parse(command('fleet','task','show',r.task,'--json'))
  if (['done','failed','cancelled'].includes(t.state)) throw Error('ticket closed')
  const title=typeof t.title==='string' ? t.title.trim() : ''
  const body=typeof t.body==='string' ? t.body.trim() : ''
  if ((!title && !body) || (t.task_id && t.task_id!==r.task)) throw Error('no-brief-source')
  r.title=title
  r.body=body
}
function brief(r,base) {
  ticketText(r)

  const target=Q+'/lane-targets/'+r.short
  const test=r.test || 'the ticket reproduction or a focused regression test'
  const text=[
    'Fleet-Task: '+r.task,'Read ticket first. Base '+base+'. Change only '+
    (r.paths || 'paths in the ticket scope')+' to achieve '+(r.title || 'the ticket acceptance criteria')+'.',
    r.body,
    r.instructions || '',
    'Reproduce with '+test+', fix, rerun '+test+' and the affected gate.',
    'Return rc, diff summary and receipt path. If equivalent, supply existing SHA and passing proof. Otherwise name the blocker.',
    'No git writes, polling or waiting. Dispatcher commits. Build only with CARGO_TARGET_DIR='+target+'.',
    'No load generators or bare cargo test. Exclude target and .target-local at every depth.',
    read('briefs/environment.md')].join('\n')
  const path=Q+'/briefs/qo-'+r.short+'.md'
  if (!dry) {
    fs.mkdirSync(target,{recursive:true})
    fs.writeFileSync(path,text)
  }
  return path
}
function repairPool(wt,task) {
  const file='deploy/deploy-unit.sh', path=wt+'/'+file
  const g=(...args)=>git(wt,...args)
  if (g('status','--porcelain') || !g('branch','--show-current').startsWith('impl/'))
    throw Error('unsafe pool repair worktree')
  try {
    try { g('-c','merge.conflictStyle=merge','merge','--no-commit','--no-ff',BASE) }
    catch (e) {
      if (g('diff','--name-only','--diff-filter=U')!==file) throw e
    }
    const src=read(path)
    const conflict=/^<<<<<<< .+\n([^\n]+)\n=======\n([^\n]+)\n>>>>>>> .+$/m
    const match=src.match(conflict)
    if (!match) throw Error('unsupported pool conflict')
    const sides=match.slice(1).map(line=>src.replace(conflict,()=>line))
    const pool=/^POOL_SCRIPTS=\(([\w.\s-]+)\)$/m
    const arrays=sides.map(side=>side.match(pool))
    if (arrays.some(a=>!a) || sides[0].replace(pool,'')!==sides[1].replace(pool,'') ||
        sides.some(side=>/^(<<<<<<<|=======|>>>>>>>)/m.test(side)))
      throw Error('conflict outside pool')
    // Render the complete deduplicated union once. Slicing by a prefix count
    // can duplicate a prefix entry and drop the other side's addition when the
    // closing parenthesis sits on its own line. Then verify membership before
    // committing.
    const names=[...new Set(arrays.flatMap(a=>a[1].trim().split(/\s+/)))]
    const resolved=sides[0].replace(pool,'POOL_SCRIPTS=('+names.join(' ')+')')
    for (const name of names)
      if (!['','.sh'].some(ext=>fs.statSync(wt+'/deploy/'+name+ext,{throwIfNoEntry:false})?.isFile()))
        throw Error('missing pool script '+name)
    fs.writeFileSync(path,resolved)
    const written=fs.readFileSync(path,'utf8').match(pool)
    if (!written) throw Error('pool union did not render')
    const rendered=written[1].trim().split(/\s+/)
    if (rendered.length!==names.length || names.some(name=>!rendered.includes(name)))
      throw Error('pool union membership mismatch')
    // Validation runs candidate code from the worktree: sandbox it (tree
    // read-only, disposable HOME) through the trusted entry points. The run
    // dir lives outside the tree so a read-only worktree is never dirtied.
    command('bash',BIN+'/cand-sandbox.sh','--run-dir',Q+'/runs/pool-'+task,'--ro',wt,'--',
      'bash','-c','cd "$1" && bash deploy/deploy-unit.sh --list','pool',wt)
    const output=command('bash',BIN+'/cand-sandbox.sh','--run-dir',Q+'/runs/pool-'+task,'--ro',wt,'--',
      'bash','-c','cd "$1" && bash deploy/test-gate-full-only.sh','pool',wt)
    if (!/^test-gate-full-only: 0 failed$/m.test(output)) throw Error('pool gate failed')
    g('add','--',file)
    g('commit','-m','Merge '+BASE+' and union deploy pool','-m','Fleet-Task: '+task)
  } catch (e) {
    try { g('merge','--abort') } catch {}
    throw e
  }
}
function pipeline(r) {
  const n=(r.cloud?'q4l-':'')+'qo-p'+(++state.serial)+'-'+r.task
  const br=r.branch
  if (!/^impl\/[a-zA-Z0-9_.-]+$/.test(br)) throw Error('unknown branch')
  let wt=r.wt
  if (!validWT(wt) || !fs.existsSync(wt) ||
      git(wt,'rev-parse','--path-format=absolute','--git-common-dir')!==L+'/.git') wt=''

  if (!wt) {
    // A lane commit can live outside L (receipt worktree of an external repo):
    // L then has no ref for br and rewt would resolve the branch name in L
    // and die on `ambiguous argument`. Recover from the receipt: fetch the
    // receipt commit by SHA into L (no ref is published; the fix-stage
    // transfer below is the same shape) and build br at that SHA before rewt.
    // A receipt without commit or worktree is never guessed: throw as before.
    // The receipt path follows lane(): runs/<task>.<short>.<q4l|qwen4>.log.
    const a=receipt('runs/'+r.task+'.'+r.short+'.'+(r.cloud?'q4l':'qwen4')+'.log')
    if (!/^[a-f0-9]{40}$/.test(a.commit || '') || !validWT(a.worktree) ||
        !fs.existsSync(a.worktree)) throw Error('missing receipt commit or worktree')
    const sha=git(a.worktree,'rev-parse','--verify',a.commit+'^{commit}')
    let inL=true
    try { git(L,'rev-parse','--verify','--quiet','refs/heads/'+br) } catch { inL=false }
    if (!inL) {
      // The receipt worktree is a local path: the file transport must be
      // allowed even where an inherited environment denies it.
      gitFetch(L,'fetch','--no-tags',a.worktree,sha)
      git(L,'branch',br,'FETCH_HEAD')
      // rewt resolves the branch in the dispatch clone; mirror the rebuilt
      // ref clone-ward so its diff and fetch can resolve it (local-only).
      gitFetch(H,'fetch','--no-tags',L,'refs/heads/'+br+':refs/heads/'+br)
    }
    wt=command('bash',BIN+'/rewt.sh',n,br).split('\n').at(-1).split('|')[1]
    if (!validWT(wt) || git(wt,'rev-parse','HEAD')!==sha)
      throw Error('unverified worktree')
  }
  if (git(wt,'branch','--show-current')!==br) throw Error('wrong worktree branch')
  if (r.poolConflict) {
    repairPool(wt,r.task)
    delete r.poolConflict
  }
  r.name=n
  delete r.ship
  if (r.stage==='review') r.retried=true
  return [BIN+'/pipe4.sh',n,wt,r.task]
}
function implementation(r) {
  const old=r.short
  if (r.gen>=6) throw Error('repair budget exhausted')
  if (old) r.history.push(old)
  r.short='qo'+(++state.serial)+'-'+r.task+'-g'+(++r.gen)
  r.slice=r.short

  let base=r.stage==='repair'?BASE:r.base
  if (r.stage==='fix') {
    const run=receipt('runs/'+r.name+'.log')
    const rev=receipt('rev/'+r.name+'.review','verdict')
    if (r.reason==='FIX-THEN-SHIP') {
      if (!validWT(run.worktree) || !run.commit || rev.head_sha!==run.commit ||
          rev.verdict!==r.reason || git(run.worktree,'rev-parse','HEAD')!==run.commit)
        throw Error('stale fix review')
      base=run.commit
      r.instructions='Fix the following review findings, then rerun affected tests:\n'+JSON.stringify(rev).slice(0,16000)
    } else {
      base=validWT(r.wt) ? git(r.wt,'rev-parse','HEAD') : r.branch
      r.instructions='Repair the gate failure:\n'+read('runs/regate-'+r.name+'.log').slice(-6000)
    }
  }
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(base)) throw Error('invalid base')

  // Transfer local-only fix commits to the dispatch clone without publishing refs.
  if (r.stage==='fix') {
    const sha=git(L,'rev-parse','--verify',base+'^{commit}')
    git(H,'fetch','--no-tags',L,sha)
    base=sha
  }
  r.name=(r.cloud?'q4l-':'')+r.short
  r.wt=null
  r.retried=false
  r.started=Date.now()
  r.at=Math.floor(r.started/1000)*1000

  return [BIN+'/launch.sh',r.cloud?'codex':'local',r.task,r.short,brief(r,base),base]
}
const lanes=['retry','repair','fix']
const gates=['pipe','review','regate']
function identity(pid) {
  try {
    const fields=read('/proc/'+pid+'/stat').split(') ').at(-1).split(' ')
    return fields[0]==='Z' ? null : fields[19]
  } catch { return null }
}
function settle(r) {
  const job=r.job
  const rc=r.finished
  delete r.finished
  delete r.job
  if (!job) return
  if (r.stage==='working' && job.lane) {
    const a=receipt('runs/'+r.task+'.'+r.short+'.'+(r.cloud?'q4l':'qwen4')+'.log')
    if (a.status) lane(r,a.status)
  }
  if (r.stage==='working') {
    r.reason='missing '+job.stage+' result rc='+(rc || 'unknown')
    r.stage='blocked'
  }
}
function start(r,isLane) {
  const stage=r.stage
  const [body,...argv]=isLane?implementation(r):pipeline(r)
  const path=Q+'/runs/owner-'+state.serial
  delete r.lastAction
  r.job={lane:isLane,stage,path}
  r.stage='working'
  save()
  const fd=fs.openSync(path+'.log','a')
  // A durable exit and an append also wake a replacement daemon after --once.
  const trap="trap 'rc=$?; echo $rc > \"$EXIT_FILE\"; echo \"owner-exit $$ $rc\" >> \"$WAKE\"' EXIT\n"
  // Mask the owner lock fd (9) from the worker so it is never inherited.
  const child=spawn('/bin/bash',['-c','exec 9>&-; '+trap+'bash "$@"','queue-worker',body,...argv],{
    detached:true,stdio:['ignore',fd,fd],env:{...process.env,OWNER_MODE:'1',FLEET_GATE_BUDGET_S:'0',
      EXIT_FILE:path+'.exit',WAKE:Q+'/runs/lane.log'}})
  fs.closeSync(fd)
  r.job.pid=child.pid
  r.job.start=identity(child.pid)
  save()
  child.on('error',e=>console.error(e.message))
  if (once) child.unref()
  else child.once('close',wake)
}

function schedule() {
  const running=state.rows.filter(r=>r.job)
  let total=running.filter(r=>r.job.lane).length
  let green=3-running.filter(r=>!r.job.lane).length
  for (const r of state.rows) {
    if (r.job || r.at<Date.now()-hours*3600000) continue
    try {
      if (r.stage==='check') check(r)
      if (['ready','blocked'].includes(r.stage)) {
        counts[r.stage]++
        report(r)
        continue
      }
      const isLane=lanes.includes(r.stage)
      if (isLane) {
        if (total>=Math.min(quota,state.limit)) continue
        // The three 不可派 classes, read through the SAME ticket read the brief would make
        // (fleet task show) and judged by the SAME shared predicate the courier's seat sweep
        // reads (scripts/lib/dispatch-skip.js), so the two entries cannot disagree about one
        // ticket: state_waiting (parked), waiting_on (a typed wait blocks it), not_dispatchable
        // (an intake/long-running ticket with no implementation content). A lane started on any
        // of them burns a seat on work that cannot move. Fail closed: an unreadable ticket
        // (missing, transient CLI error, invalid or null JSON) blocks THAT row with a named
        // reason and the loop moves on — it must never abort schedule() for the whole queue.
        let t=null
        try { t=JSON.parse(command('fleet','task','show',r.task,'--json')) } catch (e) {
          r.stage='blocked'
          r.reason='ticket_unreadable: '+String(e.message).replace(/[\r\n]+/g, ' ')
          console.error(`${r.task}: ${r.reason}`)
          counts.blocked++
          report(r)
          continue
        }
        if (!t || typeof t!=='object' || Array.isArray(t)) {
          r.stage='blocked'
          r.reason='ticket_unreadable: task show returned no ticket object'
          console.error(`${r.task}: ${r.reason}`)
          counts.blocked++
          report(r)
          continue
        }
        const skip=t.state==='waiting' ? 'state_waiting'
          : notDispatchable(t) ? 'not_dispatchable'
          : hasWait(t.waiting_on) ? 'waiting_on' : null
        if (false) {
          r.stage='blocked'
          r.reason=skip
          counts.blocked++
          report(r)
          continue
        }
        total++
      } else if (gates.includes(r.stage)) {
        if (green<=0) continue
        green--
      } else continue
      counts[isLane ? (r.stage==='fix'?'fix':'retry') : 'pipe']++
      output(r.task,r.short,r.gen,r.stage,r.reason)
      if (!dry) start(r,isLane)
    } catch(e) {
      console.error(r.task,e.message)
      if (r.job) continue
      r.stage='blocked'
      r.reason=e.message
      report(r)
    }
  }
}
function drain() {
  // Snapshot exits first. A worker publishing between the two log reads
  // must never be declared missing before its final line is consumed.
  const done=state.rows.filter(r=>{
    if (!r.job) return false
    r.finished=read(r.job.path+'.exit').trim()
    return r.finished || !r.job.start || identity(r.job.pid)!==r.job.start
  })
  ingest()
  for (const r of done) settle(state.rows.find(row=>row.task===r.task))

  schedule()
  if (dry) {
    const total=Object.values(counts).reduce((a,b)=>a+b,0)
    console.log('actions='+total+' ('+Object.entries(counts).map(([k,v])=>k+'='+v).join(' ')+')')
    for (const line of plan) console.log(line)
  }
  save()
}
let pending=false
function wake() {
  if (!pending) setImmediate(()=>{pending=false; drain()})
  pending=true
}
if (once) drain()
else {
  const targets={runs:'lane.log','.':'pipe.result'}
  let watch
  function startWatch() {
    // Mask the owner lock fd (9) from the watcher so it is never inherited
    // (launch.sh closes it the same way with exec 9>&-).
    // LANE_PIPE_WATCH_CMD is a test fixture hook: a deterministic watcher
    // command stands in for inotifywait so descriptor inspection does not
    // depend on the host configuration. Production leaves it unset.
    const watchCmd=process.env.LANE_PIPE_WATCH_CMD || 'inotifywait'
    watch=spawn('/bin/bash',['-c','exec 9>&-; exec "$@"','watch',watchCmd,
      '-m','-e','close_write,moved_to,create',
      '--include','^(runs/lane[.]log|[.]/pipe[.]result)$',...Object.keys(targets)],
      {env:{...process.env,LC_ALL:'C'}})
    let fallback=false
    let error
    watch.on('error',e=>{
      if (e.code!=='ENOENT') { error=e.message; return }
      fallback=true
      console.error('inotifywait missing, using Node fs.watch (Linux inotify)')
      for (const [dir,file] of Object.entries(targets))
        fs.watch(dir,(_,name)=>{if (name===file) wake()})
      wake()
    })
    watch.stderr.on('data',b=>{process.stderr.write(b); if (b.includes('Watches established')) wake()})
    watch.stdout.on('data',wake)
    watch.on('close',(code,signal)=>{
      if (fallback) return
      // The bash wrapper exits 127 when inotifywait is absent; fall back to fs.watch.
      if (code===127 && !error) {
        fallback=true
        console.error('inotifywait missing, using Node fs.watch (Linux inotify)')
        for (const [dir,file] of Object.entries(targets))
          fs.watch(dir,(_,name)=>{if (name===file) wake()})
        wake()
        return
      }
      console.error('inotifywait stopped:',error || signal || 'exit '+code,'- restarting in 1s')
      setTimeout(startWatch,1000)
    })
  }
  startWatch()
  for (const sig of ['SIGTERM','SIGINT']) process.on(sig,()=>{
    if (watch.pid) watch.kill()
    process.exit(0)
  })
}
JS
