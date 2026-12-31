#!/usr/bin/env node
'use strict'
// idle-push.js — 閒置單推播：把「沒人開工、也沒寫在等什麼」的單推給它的席，逾時仍無動靜就報 PM。
//
// 每輪 refill-sweep.sh 對每個席叫一次（見 scripts/refill-sweep.sh 的 idle push 段）。合同：
//   node scripts/idle-push.js --state-dir D [--dry-run] [--out F] [--log F] [--exclude ID]... [--exclude-file F] --seat <ns/courier/member>...
// 一律 exit 0，stdout 一行 JSON：
//   {at, dry_run, seats:[{seat, skip, outstanding, push:[{id,priority,title}], skipped:{}}],
//    escalate:[{seat,task}], sent, error?}
// 引數不對 exit 2。--out 把同一份 JSON 也寫到 F。--log F 只在真的推了或升級了、sent>0 或有
// error 時把同一行附加到 F（其餘情況一個檔都不留）。--exclude 可重複，與 --exclude-file 合併使用。
//
// 開關 AUTOPILOT_IDLE_PUSH："0" 關（連 fleet 都不叫）；"1" 開；未設或空＝只在 fleet repo 的
// checkout 開（peers cwd 的 origin repo 名稱必須是 fleet）。AUTOPILOT_IDLE_PUSH_DRY_RUN=1 與
// --dry-run 同義：不送、不寫 ledger。時鐘走 AUTOPILOT_IDLE_PUSH_NOW_MS，否則 Date.now()。
//
// 席的閘門（順序固定，第一個命中就是 skip，該席永不推）：
//   1 off                                 AUTOPILOT_IDLE_PUSH == "0"
//   2 operator_unknown:address            席址不是三段、或任一段不是 [A-Za-z0-9._@-]+
//   3 operator_unknown:directory_unreadable / operator_unknown:no_directory_row
//                                         peers 讀不到，或沒有這一列
//   4 operator_seat                       peers 列的 operator_owned / operator_run 為 true
//   5 operator_seat / operator_unknown:hub_toml
//                                         hub.toml [seat_remote] operator_seats 裡認得這是操作員的席
//                                         （檔不存在＝空清單；讀不到或陣列解析不起來＝unknown）
//   6 operator_unknown:config_unreadable / operator_seat / operator_unknown:not_registered
//                                         seat config show 讀不到、protected、或不是 registered
//   7 off                                 開關未設時，cwd 的 origin repo 名稱不是 fleet
//   8 seat_paused / pause_unreadable
//   9 limit_unknown / limit_hit / login_expired / backend_unhealthy
// 1–6 的 skip 連 escalation 都不做（席的身分還沒確定就什麼都不動）；7–9 仍然讀單，把
// outstanding 的推播拿去 escalation，只是不再推新的。
//
// 候選單（queue row）：state 是 open|queued|task_accepted；assignee_addr == 席址（否則
// assignee == courier/member）；kind 未設或 work；單號是合法的 26 碼 Crockford base32（否則記
// bad_id 跳過——單上的文字一律不可信，推播內文只用驗證過的單號）；不在 exclude 清單；沒
// snooze；idle >= 2h；
// lib/dispatch-eligibility.js 的 eligibilityVerdict 說 ok。被拒的原因進 skipped 計數。
// lastActivity(row) 取 comments[].at（author 為 null 的註解不算）、last_progress_at、
// stage.since、accepted_at、first_progress_at、created_at、lease_evidence_at 的最大值。
// 順序：P0 先、P1 次、其餘；同級先 created_at 舊的先，再比 task_id。
//
// Ledger <state-dir>/idle-push-ledger.json = {entries:{"<seat> <task>":{seat,task,pushed_ms,
// activity_ms,escalated_ms}}}。缺檔＝空；讀不到或破損＝{error:"ledger_unreadable"}，什麼都不送。
// 一張單對同一席只推一次。outstanding＝該席有 entry、單還在席的 rows 裡、state 還是
// open|queued|task_accepted、沒有等待、且 lastActivity <= entry.activity_ms（沒動靜）。
// slots = 3 - outstanding，推前 slots 張沒有 entry 的候選。Ledger 先寫再送；只有「確定沒送到」
// （行程起不來 ENOENT/EACCES/ENOEXEC/E2BIG，或 fleet exit 2/3/4）才把 entry 撤掉再寫一次；
// 送的結果不明（其他 exit、被信號殺、timeout）就留著 entry、永不重送，error=send_unknown；
// ledger 寫不下去就不送。送的內文只有 PUSH_HEADER 加每行一個驗證過的單號：不帶標題、不帶優先級。
// 非 --dry-run 先做一趟 dry 評估（探路）：沒東西可推可升級就印這趟結果直接回——不建 state dir、
// 不建 lock、不寫 ledger。有東西才拿 <state-dir>/idle-push.lock 的跨行程鎖（flock -n 3，fd 開到
// process 結束）：status 1＝別人握著（error=locked），其他失敗＝error=lock_unavailable，兩種都不送；
// 拿到鎖後重讀 ledger 與 rows 再走一趟真的。escalation：outstanding 且距 pushed_ms >= 1h 且還沒
// escalated_ms 且單號驗證過，每席一封 `fleet send :pm`（內文只用驗證過的席址與單號）；
// escalated_ms 送前先寫入，確定沒送到（not_sent）才撤掉。
//
// 每個子行程都是 spawnSync + args 陣列 + timeout 20000。所有讀取「讀不到或 JSON 解析不起來」
// 一律當 unreadable，絕不拿預設值當答案。

const fs = require('fs')
const path = require('path')
const { spawnSync } = require('child_process')

const { eligibilityVerdict } = require('./lib/dispatch-eligibility.js')
const { hasWait } = require('./lib/dispatch-skip.js')
const { bin: defaultFleetBin } = require('./lib/fleet-task.js')

const CHILD_TIMEOUT_MS = 20000
const IDLE_MS = 2 * 60 * 60 * 1000
const ESCALATE_MS = 60 * 60 * 1000
const PER_SEAT_CAP = 3
const TITLE_MAX = 40
const LEDGER_FILE = 'idle-push-ledger.json'
const PICKABLE_STATES = new Set(['open', 'queued', 'task_accepted'])
// 單號與席址各段的合法字元：推播內文與 :pm 內文只用通過驗證的值（單上的文字不可信）。
const TASK_ID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/
const SEAT_PART_RE = /^[A-Za-z0-9._@-]+$/
// 確定沒送到的兩種情況：行程起不來的 error code，與 fleet 明確拒絕的 exit status。只有這些
// 才撤 ledger 預約、讓下一輪重推；其他一切（含信號與 timeout）都當結果不明，預約留著。
const NOT_SENT_SPAWN_CODES = new Set(['ENOENT', 'EACCES', 'ENOEXEC', 'E2BIG'])
const NOT_SENT_STATUSES = new Set([2, 3, 4])
// 席的身分還沒確定（閘門 1–6）：這些 skip 連 escalation 都不做。
const NO_ESCALATION_SKIPS = new Set([
  'off',
  'operator_unknown:address',
  'operator_unknown:directory_unreadable',
  'operator_unknown:no_directory_row',
  'operator_seat',
  'operator_unknown:hub_toml',
  'operator_unknown:config_unreadable',
  'operator_unknown:not_registered',
])
const PUSH_HEADER = '[idle-push] 這幾張單超過 2 小時沒動靜、也沒寫等待，請開工，或在單上寫明在等什麼：'

// ---- 子行程與讀取 ------------------------------------------------------------------------------

// 一個子行程：args 陣列、timeout 20000。error / signal 都沒有可用的 status，一律當失敗。
function spawn_(bin, args) {
  try {
    const r = spawnSync(bin, args, { encoding: 'utf8', timeout: CHILD_TIMEOUT_MS })
    if (!r || r.error || r.signal) return { status: null, stdout: '' }
    return { status: typeof r.status === 'number' ? r.status : null, stdout: typeof r.stdout === 'string' ? r.stdout : '' }
  } catch {
    return { status: null, stdout: '' }
  }
}

// JSON 解讀：先整段試，再退到第一個 [ 或 { 到最後一個 ] 或 }（前面的 log 行不能蓋掉載體）。
function parseJson(text) {
  const s = String(text == null ? '' : text).trim()
  if (!s) return undefined
  try { return JSON.parse(s) } catch { /* 退成切片再試 */ }
  const start = s.search(/[[{]/)
  const end = Math.max(s.lastIndexOf(']'), s.lastIndexOf('}'))
  if (start === -1 || end <= start) return undefined
  try { return JSON.parse(s.slice(start, end + 1)) } catch { return undefined }
}

// 讀一趟 fleet 的 JSON：只有 okStatus 裡的 status 算讀到，否則 unreadable。
function readFleetJson(bin, args, okStatus) {
  const r = spawn_(bin, args)
  if (!okStatus.includes(r.status)) return { unreadable: true }
  const value = parseJson(r.stdout)
  if (value === undefined) return { unreadable: true }
  return { value }
}

function readPeers(bin) {
  const got = readFleetJson(bin, ['peers', '--json'], [0])
  if (got.unreadable) return { unreadable: true }
  return Array.isArray(got.value.members) ? { members: got.value.members } : { unreadable: true }
}

// quota 一輪讀一次，所有席共用。
function readQuota(bin) {
  const got = readFleetJson(bin, ['seats', '--quota', '--json'], [0])
  if (got.unreadable) return { unreadable: true }
  return Array.isArray(got.value) ? { rows: got.value } : { unreadable: true }
}

function readSeatConfig(bin, seat) {
  const got = readFleetJson(bin, ['seat', 'config', 'show', seat, '--json'], [0])
  return got.unreadable ? { unreadable: true } : { value: got.value }
}

// `fleet tasks` 的 exit 3 是「清單被截斷」，仍可用；其他非 0 才是讀不到。
function readSeatRows(bin, seat) {
  const r = spawn_(bin, ['tasks', '--assignee', seat, '--json'])
  if (r.status !== 0 && r.status !== 3) return { unreadable: true }
  const value = parseJson(r.stdout)
  if (Array.isArray(value)) {
    return { rows: value.filter((x) => x && typeof x === 'object').map((row) => ({ id: taskIdOf(row), row })).filter((x) => x.id) }
  }
  return r.status === 3 ? { rows: [] } : { unreadable: true }
}

// 送一封，回傳三種結果：'sent'（exit 0）、'not_sent'（確定沒送到：行程起不來
// ENOENT/EACCES/ENOEXEC/E2BIG，或 fleet exit 2/3/4）、'unknown'（其他一切：exit 1、exit 5、
// 被信號殺、timeout）。'unknown' 時預約留著、永不重送。
function send(bin, to, text) {
  let r
  try {
    r = spawnSync(bin, ['send', to, text], { encoding: 'utf8', timeout: CHILD_TIMEOUT_MS })
  } catch {
    return 'unknown'
  }
  if (!r) return 'unknown'
  if (r.error) return NOT_SENT_SPAWN_CODES.has(r.error.code) ? 'not_sent' : 'unknown'
  if (r.signal != null || r.status == null) return 'unknown' // 被信號殺或 timeout：結果不明
  if (r.status === 0) return 'sent'
  return NOT_SENT_STATUSES.has(r.status) ? 'not_sent' : 'unknown'
}

// ---- 純判斷 ------------------------------------------------------------------------------------

const toMs = (v) => {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string' && /^\d+$/.test(v.trim())) return Number(v.trim())
  const t = Date.parse(String(v == null ? '' : v))
  return Number.isFinite(t) ? t : null
}

const taskIdOf = (row) => {
  const id = row && row.task_id != null ? row.task_id : row ? row.id : null
  return typeof id === 'string' ? id.trim() : ''
}

// 一張單「最後動靜」：任何一個戳記的最大值。author 為 null 的註解是機制註解，不算人的動靜。
function lastActivity(row) {
  const stamps = []
  const comments = Array.isArray(row.comments) ? row.comments : []
  for (const c of comments) {
    if (!c || typeof c !== 'object' || c.author == null) continue
    const at = toMs(c.at)
    if (at != null) stamps.push(at)
  }
  for (const key of ['last_progress_at', 'accepted_at', 'first_progress_at', 'created_at', 'lease_evidence_at']) {
    const at = toMs(row[key])
    if (at != null) stamps.push(at)
  }
  const stage = row.stage && typeof row.stage === 'object' ? toMs(row.stage.since) : null
  if (stage != null) stamps.push(stage)
  return stamps.length ? Math.max(...stamps) : null
}

const priorityOf = (row) => String(row.priority == null ? '' : row.priority).trim()
const priorityRank = (p) => {
  const v = p.toUpperCase()
  return v === 'P0' ? 0 : v === 'P1' ? 1 : 2
}

const oneLine = (title) => String(title == null ? '' : title).replace(/[\r\n\t]+/g, ' ').trim().slice(0, TITLE_MAX)

// ---- hub.toml 的操作員席清單 --------------------------------------------------------------------

const stripComment = (line) => line.replace(/#.*$/, '')
const bracketDelta = (s) => (s.match(/\[/g) || []).length - (s.match(/\]/g) || []).length

// 只認 [seat_remote] 段裡的 operator_seats；值可以跨行、可以有 # 註解。
// {seats:[]} 讀得到；{unreadable:true} 是檔讀不到（不是 ENOENT）或陣列解析不起來。
function hubOperatorSeats(env) {
  const base = env.XDG_CONFIG_HOME || (env.HOME ? path.join(env.HOME, '.config') : '')
  if (!base) return { unreadable: true }
  let text
  try {
    text = fs.readFileSync(path.join(base, 'fleet', 'hub.toml'), 'utf8')
  } catch (e) {
    if (e && e.code === 'ENOENT') return { seats: [] }
    return { unreadable: true }
  }
  let inSection = false
  let collecting = false
  let depth = 0
  let buf = ''
  let raw = null
  let open = false // 找到 key 但陣列沒閉合：解析不起來
  for (const line of String(text).split('\n')) {
    const t = stripComment(line).trim()
    if (collecting) {
      buf += ' ' + t
      depth += bracketDelta(t)
      if (depth <= 0) { collecting = false; raw = buf.trim(); break }
      continue
    }
    if (!t) continue
    const section = /^\[([^\]]*)\]$/.exec(t)
    if (section) { inSection = section[1].trim() === 'seat_remote'; continue }
    if (!inSection) continue
    const kv = /^([A-Za-z0-9_.-]+)\s*=\s*(.*)$/.exec(t)
    if (!kv || kv[1].trim() !== 'operator_seats') continue
    const value = kv[2].trim()
    open = true
    depth = bracketDelta(value)
    if (depth > 0) { collecting = true; buf = value; continue }
    raw = value
    break
  }
  if (open && raw == null) return { unreadable: true } // 陣列開了沒關到結尾
  if (raw == null) return { seats: [] } // 沒這個 key：空清單
  if (!raw.startsWith('[') || !raw.endsWith(']') || bracketDelta(raw) !== 0) return { unreadable: true }
  const seats = []
  for (const token of raw.slice(1, -1).split(',')) {
    const item = token.trim()
    if (!item) continue
    if (!/^"([^"]*)"$/.test(item) && !/^'([^']*)'$/.test(item)) return { unreadable: true }
    seats.push(item.slice(1, -1).trim())
  }
  return { seats }
}

// 清單裡任何一種寫法指的是這一席，就是操作員的席。
function namesSeat(entry, parts) {
  const v = String(entry || '').trim()
  if (!v) return false
  const [ns, courier, member] = parts
  return v === `${ns}/${courier}/${member}` || v === `${courier}/${member}` || v === `${ns}/${courier}`
    || v === courier || v === member
}

// ---- ledger ------------------------------------------------------------------------------------

const ledgerPath = (stateDir) => path.join(stateDir, LEDGER_FILE)

// 缺檔＝空。任何其他問題（讀不到、JSON 破、shape 不對）＝ unreadable，呼叫端什麼都不送。
function readLedger(file) {
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (e) {
    if (e && e.code === 'ENOENT') return { entries: {} }
    return { unreadable: true }
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return { unreadable: true }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { unreadable: true }
  const raw = parsed.entries
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { unreadable: true }
  const entries = {}
  for (const [key, value] of Object.entries(raw)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { unreadable: true }
    if (!Number.isFinite(value.pushed_ms) || !Number.isFinite(value.activity_ms)) return { unreadable: true }
    entries[key] = {
      seat: typeof value.seat === 'string' ? value.seat : '',
      task: typeof value.task === 'string' ? value.task : key.split(' ').slice(1).join(' '),
      pushed_ms: value.pushed_ms,
      activity_ms: value.activity_ms,
      ...(Number.isFinite(value.escalated_ms) ? { escalated_ms: value.escalated_ms } : {}),
    }
  }
  return { entries }
}

// tmp + rename。寫不下去回 false，呼叫端因此不送。
function writeLedger(file, entries) {
  const tmp = `${file}.${process.pid}.tmp`
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(tmp, `${JSON.stringify({ entries })}\n`)
    fs.renameSync(tmp, file)
    return true
  } catch {
    try { fs.rmSync(tmp, { force: true }) } catch { /* 清不掉也無所謂 */ }
    return false
  }
}

// ---- 引數 ------------------------------------------------------------------------------------

function parseArgs(argv) {
  const opts = { stateDir: null, out: null, log: null, excludeFile: null, excludes: [], dryRun: false, seats: [] }
  for (let i = 0; i < argv.length; i++) {
    let flag = argv[i]
    let value = null
    const eq = flag.indexOf('=')
    if (flag.startsWith('--') && eq > 2) {
      value = flag.slice(eq + 1)
      flag = flag.slice(0, eq)
    } else if (['--state-dir', '--out', '--log', '--exclude-file', '--exclude', '--seat'].includes(flag)) {
      value = argv[i + 1]
      if (value == null || value === '') throw new Error(`${flag} needs a value`)
      i += 1
    }
    if (value != null && value === '') throw new Error(`${flag} needs a value`)
    switch (flag) {
      case '--dry-run': opts.dryRun = true; break
      case '--state-dir': opts.stateDir = value; break
      case '--out': opts.out = value; break
      case '--log': opts.log = value; break
      case '--exclude-file': opts.excludeFile = value; break
      case '--exclude': opts.excludes.push(value); break
      case '--seat': opts.seats.push(value); break
      default: throw new Error(`unknown argument: ${flag}`)
    }
  }
  if (!opts.stateDir) throw new Error('--state-dir is required')
  if (!opts.seats.length) throw new Error('at least one --seat is required')
  return opts
}

// exclude file：一行一個 id。讀不到＝空清單（少一張不推，不會多推）。
function readExclude(file) {
  const ids = new Set()
  if (!file) return ids
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return ids
  }
  for (const line of String(text).split('\n')) {
    const id = line.trim()
    if (id) ids.add(id)
  }
  return ids
}

// ---- 席的閘門 --------------------------------------------------------------------------------

// 回傳 skip 字串，或 null（過了所有閘門）。ctx 帶共用讀取（lazy：只在需要時叫 fleet）。
function seatGate(ctx, seat) {
  const env = ctx.env
  if (env.AUTOPILOT_IDLE_PUSH === '0') return 'off' // 閘門 1
  const parts = String(seat).split('/')
  if (parts.length !== 3 || parts.some((p) => !SEAT_PART_RE.test(p.trim()))) return 'operator_unknown:address' // 閘門 2
  const [ns, courier, member] = parts.map((p) => p.trim())

  // 閘門 3：peers 目錄
  if (!('peers' in ctx)) ctx.peers = readPeers(ctx.bin)
  if (ctx.peers.unreadable) return 'operator_unknown:directory_unreadable'
  const row = ctx.peers.members.find(
    (m) => m && typeof m === 'object' && m.namespace === ns && m.courier === courier && m.member === member,
  )
  if (!row || typeof row !== 'object') return 'operator_unknown:no_directory_row'

  // 閘門 4：peers 列上的操作員旗標
  if (row.operator_owned === true || row.operator_run === true) return 'operator_seat'

  // 閘門 5：hub.toml 的操作員席清單
  const hub = hubOperatorSeats(env)
  if (hub.unreadable) return 'operator_unknown:hub_toml'
  if (hub.seats.some((entry) => namesSeat(entry, [ns, courier, member]))) return 'operator_seat'

  // 閘門 6：seat config
  const cfg = readSeatConfig(ctx.bin, seat)
  if (cfg.unreadable) return 'operator_unknown:config_unreadable'
  const conf = cfg.value && typeof cfg.value === 'object' && !Array.isArray(cfg.value) ? cfg.value : null
  if (!conf) return 'operator_unknown:config_unreadable'
  if (conf.protected === true) return 'operator_seat'
  if (!conf.registered || typeof conf.registered !== 'object' || Array.isArray(conf.registered)) {
    return 'operator_unknown:not_registered'
  }
  if (conf.protected !== false) return 'operator_unknown:not_registered'

  // 閘門 7：開關未設時，只在 fleet checkout 開
  const sw = env.AUTOPILOT_IDLE_PUSH
  if (sw == null || String(sw) === '') {
    const cwd = typeof row.cwd === 'string' ? row.cwd.trim() : ''
    if (!cwd) return 'off'
    const r = spawn_('git', ['-C', cwd, 'remote', 'get-url', 'origin'])
    if (r.status !== 0) return 'off'
    const url = String(r.stdout || '').trim().split('\n').pop().trim()
    const last = url.split('/').filter(Boolean).pop() || ''
    if (last.replace(/\.git$/, '') !== 'fleet') return 'off'
  }

  // 閘門 8：暫停
  if (row.paused_since_ms != null || (row.paused_reason != null && String(row.paused_reason).trim() !== '')) {
    return 'seat_paused'
  }
  const pause = spawn_(ctx.bin, ['seat', 'pause-status', member])
  if (pause.status !== 0) return 'pause_unreadable'
  if (!/: not paused\b/.test(String(pause.stdout || ''))) return 'seat_paused'

  // 閘門 9：配額
  if (!('quota' in ctx)) ctx.quota = readQuota(ctx.bin)
  if (ctx.quota.unreadable) return 'limit_unknown'
  const quotaRow = ctx.quota.rows.find(
    (q) => q && typeof q === 'object' && q.kind === 'seat' && q.courier === `${ns}/${courier}` && q.member === member,
  )
  if (!quotaRow) return 'limit_unknown'
  if (quotaRow.limit_hit === true) return 'limit_hit'
  if (quotaRow.login_expired === true) return 'login_expired'
  if (quotaRow.backend_unhealthy === true || quotaRow.backend_lost === true) return 'backend_unhealthy'
  return null
}

// ---- 一席的活 --------------------------------------------------------------------------------

// 這一席的候選單（還沒扣 slots）與被拒計數。
function seatCandidates(rows, seat, exclude, now) {
  const parts = String(seat).split('/')
  const courierMember = parts.length === 3 ? `${parts[1].trim()}/${parts[2].trim()}` : ''
  const candidates = []
  const skipped = {}
  const bump = (reason) => { skipped[reason] = (skipped[reason] || 0) + 1 }
  for (const { id, row } of rows) {
    // 這一席的單：assignee_addr 就是席址，否則退回 assignee 的 courier/member 寫法。
    const named = row.assignee_addr == null ? '' : String(row.assignee_addr).trim()
    const assignee = row.assignee == null ? '' : String(row.assignee).trim()
    if (named !== seat && !(assignee && assignee === courierMember)) continue
    const kind = row.kind == null ? '' : String(row.kind).trim()
    if (kind && kind !== 'work') continue
    // 單號不合法就不推（內文只放驗證過的單號）；也不進 exclude 判斷。
    if (!TASK_ID_RE.test(id)) { bump('bad_id'); continue }
    if (exclude.has(id)) { bump('excluded'); continue }
    const snoozed = [toMs(row.snoozed_until_ms), toMs(row.snooze_until_ms)]
    if (snoozed.some((ms) => ms != null && ms > now)) { bump('snoozed'); continue }
    const verdictOf = () => eligibilityVerdict(row, {
      refillSeat: seat,
      ownHeld: row.state === 'task_accepted',
      manual: true,
      selfOpenedSkipMinutes: 0,
      nowMs: now,
    })
    const state = String(row.state || '')
    if (!PICKABLE_STATES.has(state)) { bump(verdictOf().reason || 'state_not_pickable'); continue }
    const activity = lastActivity(row)
    if (activity == null || now - activity < IDLE_MS) { bump('not_idle'); continue }
    const verdict = verdictOf()
    if (!verdict.ok) { bump(verdict.reason || 'verdict'); continue }
    candidates.push({ id, row, activity })
  }
  return { candidates, skipped }
}

// outstanding：該席有 entry、單還在 rows 裡、state 還在可推範圍、沒有等待、且沒動靜。
function outstandingEntries(entries, seat, rows, now) {
  const live = new Map(rows.map((x) => [x.id, x.row]))
  const out = []
  for (const [key, entry] of Object.entries(entries)) {
    if (entry.seat && entry.seat !== seat) continue
    const row = live.get(entry.task)
    if (!row) continue
    if (!PICKABLE_STATES.has(String(row.state || ''))) continue
    if (hasWait(row.waiting_on)) continue
    const activity = lastActivity(row)
    if (activity == null || activity > entry.activity_ms) continue
    out.push({ key, entry })
  }
  return out
}

// 一席一封 PM：outstanding、距 pushed_ms >= 1h、還沒 escalated_ms、且單號驗證過（不合法的
// ledger entry 直接忽略）。escalated_ms 送前先寫入 ledger；只有確定沒送到（not_sent）才撤掉；
// 結果不明就留著——下一輪不會再對同一張升級。內文只用驗證過的席址與單號。
function escalateSeat({ seat, bin, now, entries, file, dryRun, outstanding, out }) {
  const seatText = String(seat).split('/').map((p) => p.trim()).join('/')
  const due = outstanding.filter(({ entry }) => entry.task && TASK_ID_RE.test(entry.task) && entry.escalated_ms == null && now - entry.pushed_ms >= ESCALATE_MS)
  if (!due.length) return
  const text = `[idle-push] 推過逾 1 小時仍無動靜：${seatText} 單 ${due.map((d) => d.entry.task).join(' ')}`
  if (dryRun) {
    for (const { key, entry } of due) {
      out.escalate.push({ seat, task: entry.task })
      entries[key] = { ...entry, escalated_ms: now } // dry run 只在記憶體裡記，好讓同一趟不重複列
    }
    return
  }
  // 先寫 escalated_ms 再送：寫不下去就不送（沒有預約，送了下一輪會再報一次 PM）。
  const before = due.map(({ key }) => [key, entries[key]])
  for (const { key, entry } of due) entries[key] = { ...entry, escalated_ms: now }
  if (!writeLedger(file, entries)) {
    for (const [key, value] of before) entries[key] = value
    out.error = out.error || 'ledger_unwritable'
    return
  }
  const res = send(bin, ':pm', text)
  if (res === 'not_sent') {
    // 確定沒送到：撤掉預約再寫一次，下一輪還會升級。
    for (const [key, value] of before) entries[key] = value
    if (!writeLedger(file, entries)) out.error = out.error || 'ledger_unwritable'
    return
  }
  for (const { entry } of due) out.escalate.push({ seat, task: entry.task })
  if (res === 'sent') out.sent += 1
  else out.error = out.error || 'send_unknown' // 結果不明：預約留著，永不重送
}

function main() {
  let opts
  try {
    opts = parseArgs(process.argv.slice(2))
  } catch (e) {
    process.stderr.write(`idle-push: ${e && e.message ? e.message : 'bad arguments'}\n`)
    process.stderr.write('usage: idle-push.js --state-dir D [--dry-run] [--out F] [--log F] [--exclude ID]... [--exclude-file F] --seat <ns/courier/member>...\n')
    process.exit(2)
  }
  const env = process.env
  const now = (() => {
    const raw = env.AUTOPILOT_IDLE_PUSH_NOW_MS
    if (raw != null && /^\d+$/.test(String(raw).trim())) return Number(String(raw).trim())
    return Date.now()
  })()
  const bin = env.AUTOPILOT_FLEET_BIN ? String(env.AUTOPILOT_FLEET_BIN) : defaultFleetBin(env)
  const dryFlag = env.AUTOPILOT_IDLE_PUSH_DRY_RUN
  const dryRun = opts.dryRun || (dryFlag != null && String(dryFlag) !== '' && String(dryFlag) !== '0')
  const exclude = new Set([...readExclude(opts.excludeFile), ...opts.excludes])
  const file = ledgerPath(opts.stateDir)
  const emit = (out) => {
    const line = JSON.stringify(out)
    process.stdout.write(`${line}\n`)
    if (opts.out) {
      try {
        fs.mkdirSync(path.dirname(path.resolve(opts.out)), { recursive: true })
        fs.writeFileSync(opts.out, `${line}\n`)
      } catch { /* stdout 才是合同；--out 寫不下不影響 exit code */ }
    }
    // --log：只在真的推了或升級了、sent>0 或有 error 時附加一行；其餘情況一個檔都不留。
    if (opts.log) {
      const worth = out.seats.some((s) => s.push.length > 0) || out.escalate.length > 0 || out.sent > 0 || out.error != null
      if (worth) {
        try {
          fs.mkdirSync(path.dirname(path.resolve(opts.log)), { recursive: true })
          fs.appendFileSync(opts.log, `${line}\n`)
        } catch { /* stdout 才是合同；--log 寫不下不影響 exit code */ }
      }
    }
  }

  // 閘門 1：開關關掉時連 fleet 都不叫，ledger 也不讀。
  if (env.AUTOPILOT_IDLE_PUSH === '0') {
    emit({ at: now, dry_run: dryRun, seats: opts.seats.map((seat) => ({ seat, skip: 'off', outstanding: 0, push: [], skipped: {} })), escalate: [], sent: 0 })
    return
  }

  // 一趟評估：dry=true 只列（不寫 ledger、不送）；dry=false 才是真的。每趟自己讀 ledger 與
  // rows——拿到鎖之後那趟必須重讀，不能用探路趟的舊資料。
  const pass = (dry) => {
    const out = { at: now, dry_run: dryRun, seats: [], escalate: [], sent: 0 }
    const ledger = readLedger(file)
    if (ledger.unreadable) {
      out.error = 'ledger_unreadable'
      return out
    }
    const entries = ledger.entries // 這一趟的 in-memory ledger；預約留到確定沒送到為止

    const ctx = { env, bin }
    for (const seat of opts.seats) {
      const seatOut = { seat, skip: null, outstanding: 0, push: [], skipped: {} }
      out.seats.push(seatOut)
      const skip = seatGate(ctx, seat)
      if (skip) {
        seatOut.skip = skip
        // 閘門 7–9 的 skip（身分確定、只是現在不能推）照樣讀單，把推過的拿去做 escalation。
        if (!NO_ESCALATION_SKIPS.has(skip)) {
          const rows = readSeatRows(bin, seat)
          if (!rows.unreadable) {
            const outstanding = outstandingEntries(entries, seat, rows.rows, now)
            seatOut.outstanding = outstanding.length
            escalateSeat({ seat, bin, now, entries, file, dryRun: dry, outstanding, out })
          }
        }
        continue
      }

      const got = readSeatRows(bin, seat)
      if (got.unreadable) { seatOut.skip = 'queue_unreadable'; continue }
      const { candidates, skipped } = seatCandidates(got.rows, seat, exclude, now)
      seatOut.skipped = skipped

      const outstanding = outstandingEntries(entries, seat, got.rows, now)
      seatOut.outstanding = outstanding.length

      const slots = Math.max(0, PER_SEAT_CAP - outstanding.length)
      const ordered = candidates.slice().sort((a, b) => {
        const byRank = priorityRank(priorityOf(a.row)) - priorityRank(priorityOf(b.row))
        if (byRank !== 0) return byRank
        const createdA = toMs(a.row.created_at)
        const createdB = toMs(b.row.created_at)
        const byAge = (createdA == null ? 0 : createdA) - (createdB == null ? 0 : createdB)
        if (byAge !== 0) return byAge
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
      })
      const picked = []
      for (const item of ordered) {
        if (picked.length >= slots) break
        if (entries[`${seat} ${item.id}`]) continue // 這張單對這一席推過了，永不 second push
        picked.push(item)
      }
      seatOut.push = picked.map((item) => ({ id: item.id, priority: priorityOf(item.row), title: oneLine(item.row.title) }))

      // ledger 先寫再送；寫不下去就不送（這一輪當作沒推，sent 不動）。dry 趟兩者都不做。
      // 送的結果只有「確定沒送到」才撤預約；結果不明就留著預約、永不重送，error=send_unknown。
      if (picked.length && !dry) {
        const added = {}
        for (const item of picked) {
          added[`${seat} ${item.id}`] = { seat, task: item.id, pushed_ms: now, activity_ms: item.activity }
        }
        if (!writeLedger(file, { ...entries, ...added })) {
          out.error = out.error || 'ledger_unwritable'
          continue
        }
        Object.assign(entries, added)
        // 內文只有固定標頭加每行一個驗證過的單號：不帶標題、不帶優先級（單上的文字不可信）。
        const text = `${PUSH_HEADER}\n${picked.map((item) => item.id).join('\n')}`
        const res = send(bin, seat, text)
        if (res === 'sent') {
          out.sent += 1
        } else if (res === 'not_sent') {
          // 確定沒送到：把剛記的 entry 撤掉再寫一次，下一輪才還會推這張單。
          for (const key of Object.keys(added)) delete entries[key]
          if (!writeLedger(file, entries)) out.error = out.error || 'ledger_unwritable'
        } else {
          // 結果不明：預約留著（ledger 已寫），永不重送；這一趟記一筆 error。
          out.error = out.error || 'send_unknown'
        }
      }
      escalateSeat({ seat, bin, now, entries, file, dryRun: dry, outstanding, out })
    }
    return out
  }

  if (dryRun) {
    emit(pass(true))
    return
  }

  // 非 --dry-run 先探路一趟 dry 評估：沒東西可推、沒東西可升級，就印這趟結果直接回——
  // 不建 state dir、不建 lock、不寫 ledger，一個檔都不留。
  const probe = pass(true)
  const hasWork = probe.seats.some((s) => s.push.length > 0) || probe.escalate.length > 0
  if (!hasWork) {
    emit(probe)
    return
  }

  // 跨行程鎖：flock -n 3 鎖的是本 process 的 fd 3（用 'a' 開、開到 process 結束不關），所以
  // 鎖一路持有到這趟真的跑完。status 1＝別人握著；其他任何失敗＝鎖不可用。兩種都不送。
  let lockStatus = null
  try {
    fs.mkdirSync(opts.stateDir, { recursive: true })
    const fd = fs.openSync(path.join(opts.stateDir, 'idle-push.lock'), 'a')
    // fd 不關：flock 子行程退出後，這個 open file description 繼續握著鎖，直到 process 結束。
    const r = spawnSync('flock', ['-n', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] })
    if (r && !r.error && r.signal == null && typeof r.status === 'number') lockStatus = r.status
  } catch {
    lockStatus = null
  }
  if (lockStatus === 1) {
    emit({ at: now, dry_run: false, seats: [], escalate: [], sent: 0, error: 'locked' })
    return
  }
  if (lockStatus !== 0) {
    emit({ at: now, dry_run: false, seats: [], escalate: [], sent: 0, error: 'lock_unavailable' })
    return
  }
  // 拿到鎖：重讀 ledger 與 rows 走一趟真的（探路到拿到鎖之間可能已經有人推過了）。
  emit(pass(false))
}

main()