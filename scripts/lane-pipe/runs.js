// Run metadata is a JSON header followed by dispatch output and a final receipt.
'use strict'
const fs = require('node:fs')
const path = require('node:path')
const dir = path.join(process.env.STATE, 'runs')
const [mode, ...args] = process.argv.slice(2)
function parse(line) {
  try { return JSON.parse(line) } catch { return null }
}
function time(value) {
  if (!value) return undefined
  return Number(value) ? Number(value) * (value < 1e12 ? 1000 : 1) : Date.parse(value)
}
function run(file) {
  const stat = fs.statSync(file)
  let pid, start, task, last
  for (const line of fs.readFileSync(file,'utf8').split('\n')) {
    const row = parse(line)
    pid = row?.dispatch_pid ?? pid ?? row?.pid ?? line.match(/^(?:dispatch_)?pid=(\d+)/)?.[1]
    start ??= time(row?.started_epoch ?? row?.started_at)
    task ??= row?.task ?? row?.task_id
    if (typeof row?.status === "string" || (args[1] === "raw_log" && row?.raw_log)) last = row
  }
  let live = false
  if (!last && Number.isSafeInteger(+pid) && +pid > 0) {
    try { process.kill(+pid, 0); live = true } catch (err) { live = err.code === 'EPERM' }
  }
  return {task: task ?? path.basename(file).split('.')[0], live, last,
    start: start ?? stat.birthtimeMs, end: time(last?.ended_epoch ?? last?.ended_at) ?? stat.mtimeMs}
}
function runs() {
  return fs.readdirSync(dir).filter(n => /(?:\.txt|\.[^.]+\.[^.]+\.log)$/.test(n))
    .map(n => run(path.join(dir,n)))
}
function cutoff(hours) {
  if (!(+hours > 0 && Number.isFinite(+hours))) throw Error('expected positive hours')
  return Date.now() - hours * 3600000
}
function readout() {
  const samples = path.join(process.env.STATE,'readout-samples.jsonl')
  if (args[0] === '--report') {
    const since = cutoff(args[1])
    const rows = (fs.existsSync(samples) ? fs.readFileSync(samples,'utf8') : '')
      .split('\n').map(parse).filter(r => time(r?.at) >= since)
    const full = rows.filter(r => r.running === r.quota).length
    const share = rows.length ? Number((100*full/rows.length).toFixed(2))+'%' : 'n/a'
    console.log('at_quota='+share+' ('+full+'/'+rows.length+')')
    return
  }
  const sample = args.includes('--sample')
  const options = args.filter(x => x !== '--sample')
  if (['--hours','--since'].includes(options[0])) options.shift()
  const since = cutoff(options[0] ?? 6)
  const quota = Number(process.env.LANE_TARGET)
  const all = runs()
  const live = all.filter(r => r.live)
  console.log('quota='+quota+'\nrunning='+live.length)
  for (const r of live) console.log('lane='+r.task)
  const counts = new Map(), gaps = []
  const starts = all.map(r => r.start).sort((a,b) => a-b)
  for (const r of all) {
    if (!r.last || r.end < since) continue
    const status = r.last.status
    counts.set(status,(counts.get(status) || 0)+1)
    const next = starts.find(s => s >= r.end && s > r.start)
    if (next) gaps.push((next-r.end)/1000)
  }
  for (const [status,count] of counts) console.log(status+'='+count)
  gaps.sort((a,b) => a-b)
  const i = Math.floor(gaps.length/2)
  console.log('median_seconds='+(gaps.length ? (gaps[i]+gaps[(gaps.length-1)>>1])/2 : 'n/a'))
  if (sample) fs.appendFileSync(samples,JSON.stringify({at:new Date().toISOString(),quota,running:live.length})+'\n')
}
// Boundary clearance: an implementation with a commit whose latest receipt is a
// boundary_rejected must be re-dispatched until a fresh receipt proves the
// boundary check passed. A rejection with no commit is never cleared by a clean
// re-dispatch (nothing to clear); it rides the normal retry chain instead.
function boundary() {
  const log = args[0]
  if (!log) throw Error('expected receipt log')
  let last = null
  for (const line of fs.readFileSync(log,'utf8').split('\n')) {
    const row = parse(line)
    if (row && typeof row.status === 'string') last = row
  }
  if (!last || last.status !== 'boundary_rejected') { console.log('none'); return }
  console.log(last.commit ? 'uncleared' : 'uncommitted')
}
if (mode === 'readout') readout()
else if (mode === 'boundary') boundary()
else if (mode === 'busy') console.log(runs().some(r => r.live && r.task === args[0]) ? 'yes':'no')
else if (mode === 'field') console.log(run(args[0]).last?.[args[1]] ?? '')
else throw Error('unknown mode')
