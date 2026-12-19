'use strict';

// scripts/lib/readback-gate.js — pure decision library for the read-only readback rail (plan
// project/plans/2026-12-13-readonly-readback-rail.md §3–§6, first cut). No model call, no command
// execution, no file writes: every function here only decides. The rail (scripts/dispatch-readback.sh,
// a later cut) is the only consumer that may run what checkArgv approves, and it runs argv arrays
// through `timeout 30 -- <argv...>` with no shell.
//
// Exports:
//   checkArgv(argv, {taskId, repoRoot})       per-slot allowlist over one model-requested argv
//   FLEET_READ_SHAPES                         the two fleet read shapes the broker also shares (§5.4)
//   familyOfModel(model)                      model name -> family (the derivation checkFamily uses)
//   checkFamily({checker, implementerFamily}) same-family and unknown-family refusal (§3.1)
//   projectTask(taskJson)                     cloud-verifier field projection (§3.1/§3.2)
//   validateVerdict(obj)                      readback-verdict/1 schema check (§4)
//
// Fleet-Task: 01M9P828VZBR934MBYR05SVS6K
// Node >= 20.10, built-ins only.

const fs = require('fs');
const path = require('path');

// 26-char ULID alphabet the fleet uses (no I, L, O, U), same as scripts/lib/fleet-task-ref.js.
const ID26_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
// <ref> rule, plan §3.4: this charset, 1..200 chars, never starting with "-".
const REF_RE = /^[A-Za-z0-9._/@^~-]{1,200}$/;

// ---- fleet read shapes (§5.4: the broker shares exactly these two with this rail) ----------------

// One fleet read shape: the exact literal argv the rail runs, with <id> as the task-id placeholder
// at idSlot. Kept as data so the broker cut can reuse the literals instead of re-deriving them.
const FLEET_READ_SHAPES = Object.freeze([
  Object.freeze({ argv: Object.freeze(['fleet', 'task', 'show', '<id>', '--json']), idSlot: 3 }),
  Object.freeze({ argv: Object.freeze(['fleet', 'task', 'done-when', '<id>', 'show']), idSlot: 3 }),
]);

// ---- checkArgv (§3.4) ------------------------------------------------------------------------------

function isRef(s) {
  return typeof s === 'string' && REF_RE.test(s) && !s.startsWith('-');
}

// A repo-relative path that exists and resolves inside realpath(repoRoot): absolute, ".."-escaping,
// symlink-to-outside and missing paths are all refused (plan §3.4: 「不存在的檔也拒」).
function safeRepoPath(p, repoRootReal) {
  if (typeof p !== 'string' || p === '') return false;
  if (path.isAbsolute(p)) return false;
  // No `.`/`..` segments at all: lexical collapsing before realpath would approve
  // `link/../file` while the kernel walks the symlink (grok RRBG g1).
  if (p.split('/').some((seg) => seg === '..' || seg === '.')) return false;
  const target = path.join(repoRootReal, p);
  if (!fs.existsSync(target)) return false; // a missing file is refused too
  let real;
  try {
    real = fs.realpathSync(target);
  } catch {
    return false;
  }
  const rel = path.relative(repoRootReal, real);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

// checkArgv(argv, {taskId, repoRoot}) -> {ok:true, argv} | {ok:false, why}
// argv is the model-requested array (non-empty string slots only). Git argvs come back rewritten
// to `git -C <repoRoot> ...` (plan §3.4: git 一律 git -C <repo>); fleet/sha256sum/readfile pass
// through verbatim.
function checkArgv(argv, opts = {}) {
  const { taskId, repoRoot } = opts;
  if (!Array.isArray(argv) || argv.length === 0) return { ok: false, why: 'empty_argv' };
  if (!argv.every((x) => typeof x === 'string' && x !== '' && !x.includes('\0'))) return { ok: false, why: 'bad_slot' };
  if (typeof taskId !== 'string' || !ID26_RE.test(taskId)) return { ok: false, why: 'bad_task_id' };
  if (typeof repoRoot !== 'string' || repoRoot === '') return { ok: false, why: 'bad_repo_root' };
  let repoRootReal;
  try {
    repoRootReal = fs.realpathSync(repoRoot);
  } catch {
    return { ok: false, why: 'repo_root_unreadable' };
  }
  if (!fs.statSync(repoRootReal).isDirectory()) return { ok: false, why: 'repo_root_not_a_directory' };

  const a = argv;
  const n = a.length;

  // fleet task show <id> --json   (<id> pinned to the --task value)
  if (n === 5 && a[0] === 'fleet' && a[1] === 'task' && a[2] === 'show' && a[4] === '--json') {
    if (a[3] !== taskId) return { ok: false, why: 'task_id_mismatch' };
    return { ok: true, argv: a.slice() };
  }
  // fleet task done-when <id> show   (<id> pinned to the --task value)
  if (n === 5 && a[0] === 'fleet' && a[1] === 'task' && a[2] === 'done-when' && a[4] === 'show') {
    if (a[3] !== taskId) return { ok: false, why: 'task_id_mismatch' };
    return { ok: true, argv: a.slice() };
  }
  // git merge-base --is-ancestor <ref> <ref>
  if (n === 5 && a[0] === 'git' && a[1] === 'merge-base' && a[2] === '--is-ancestor') {
    if (!isRef(a[3]) || !isRef(a[4])) return { ok: false, why: 'bad_ref' };
    return { ok: true, argv: ['git', '-C', repoRoot, 'merge-base', '--is-ancestor', a[3], a[4]] };
  }
  // git log --oneline -n <1..50> <ref>|<ref>..<ref>
  if (n === 6 && a[0] === 'git' && a[1] === 'log' && a[2] === '--oneline' && a[3] === '-n') {
    const count = a[4];
    if (!/^\d{1,2}$/.test(count)) return { ok: false, why: 'bad_log_count' };
    const num = Number(count);
    if (num < 1 || num > 50) return { ok: false, why: 'bad_log_count' };
    if (!isRef(a[5])) return { ok: false, why: 'bad_ref' };
    // A range "<ref>..<ref>" is one slot: "." is in the <ref> charset (plan §3.4).
    return { ok: true, argv: ['git', '-C', repoRoot, 'log', '--oneline', '-n', count, a[5]] };
  }
  // git rev-parse <ref>
  if (n === 3 && a[0] === 'git' && a[1] === 'rev-parse') {
    if (!isRef(a[2])) return { ok: false, why: 'bad_ref' };
    return { ok: true, argv: ['git', '-C', repoRoot, 'rev-parse', a[2]] };
  }
  // sha256sum <path>
  if (n === 2 && a[0] === 'sha256sum') {
    if (!safeRepoPath(a[1], repoRootReal)) return { ok: false, why: 'path_not_in_repo' };
    return { ok: true, argv: a.slice() };
  }
  // readfile <path>   (virtual command the rail itself reads, first 64 KiB — plan §3.4)
  if (n === 2 && a[0] === 'readfile') {
    if (!safeRepoPath(a[1], repoRootReal)) return { ok: false, why: 'path_not_in_repo' };
    return { ok: true, argv: a.slice() };
  }
  return { ok: false, why: 'not_in_allowlist' };
}

// ---- checkFamily (§3.1) ---------------------------------------------------------------------------

// Family from a model name (plan §3.1): qwen*→qwen, gpt-*|*terra*→openai, grok*→xai,
// claude*|opus*|sonnet*|haiku*→anthropic, anything else→unknown.
function familyOfModel(model) {
  const m = String(model || '').toLowerCase();
  if (/^qwen/.test(m)) return 'qwen';
  if (/^gpt-/.test(m) || m.includes('terra')) return 'openai';
  if (/^grok/.test(m)) return 'xai';
  if (/^(claude|opus|sonnet|haiku)/.test(m)) return 'anthropic';
  return 'unknown';
}

// checkFamily({checker, implementerFamily}) -> {ok:true} | {ok:false, why:'same_family'|'unknown_family'}
// The rail refuses a checker whose family equals the implementer's, and refuses a checker whose
// family cannot be derived (unknown can never be proven different-family). implementerFamily may
// arrive as a family label ('openai') or a model name ('qwen4-a3b'); both normalize to a family.
function checkFamily({ checker, implementerFamily } = {}) {
  const checkerFamily = familyOfModel(checker);
  if (checkerFamily === 'unknown') return { ok: false, why: 'unknown_family' };
  let impl = familyOfModel(implementerFamily);
  if (impl === 'unknown') impl = String(implementerFamily || '').toLowerCase();
  if (checkerFamily === impl) return { ok: false, why: 'same_family' };
  return { ok: true };
}

// ---- projectTask (§3.1/§3.2: cloud-verifier field projection) -------------------------------------

// The cloud verifier sees only the field whitelist: id, title, state, done_when (per item: text,
// checked, evidence ref) and merge-sha-class fields (sha-suffixed keys holding 7..40 hex).
// Everything else is dropped, including the task body, seat views, transcripts, comments and
// credential values.
const SHA_KEY_RE = /sha$/i;
const SHA_VALUE_RE = /^[0-9a-f]{7,40}$/i;

function projectDoneWhenItem(item) {
  if (!item || typeof item !== 'object') return null;
  const out = {};
  if (typeof item.text === 'string') out.text = item.text;
  if (typeof item.checked === 'boolean') out.checked = item.checked;
  if (typeof item.evidence === 'string') out.evidence = item.evidence; // the evidence ref (g6 shape)
  return out;
}

function projectTask(taskJson) {
  const t = taskJson && typeof taskJson === 'object' ? taskJson : null;
  const out = {};
  if (!t) return out;
  const id = t.id != null ? t.id : t.task_id;
  if (id != null) out.id = String(id);
  if (typeof t.title === 'string') out.title = t.title;
  if (typeof t.state === 'string') out.state = t.state;
  // done_when: the per-item whitelist projection (text / checked / evidence ref). A plain string
  // done_when (the text form some readers parse) passes through as-is.
  const items = Array.isArray(t.done_when_items) ? t.done_when_items
    : (t.done_when && typeof t.done_when === 'object' && Array.isArray(t.done_when.items) ? t.done_when.items : null);
  const summary = t.done_when && typeof t.done_when === 'object' ? t.done_when : null;
  if (items) {
    out.done_when = { items: items.map(projectDoneWhenItem).filter((x) => x !== null) };
    if (summary) {
      if (typeof summary.total === 'number') out.done_when.total = summary.total;
      if (typeof summary.checked === 'number') out.done_when.checked = summary.checked;
    }
  } else if (typeof t.done_when === 'string') {
    out.done_when = t.done_when;
  }
  // Merge-sha-class fields: only sha-suffixed keys whose value is 7..40 hex survive.
  for (const [k, v] of Object.entries(t)) {
    if (SHA_KEY_RE.test(k) && typeof v === 'string' && SHA_VALUE_RE.test(v.trim())) out[k] = v.trim();
  }
  return out;
}

// Classify only release references in the task's waiting_on and the done-when reading.
// git is injected so this function has no process or filesystem side effects.
function liveFacts(taskReading, doneWhen, git) {
  let task = {};
  // The rail captures `fleet task show --json` with 2>&1, so courier warning lines can precede the JSON.
  const start = taskReading.indexOf('{'), end = taskReading.lastIndexOf('}');
  try { task = JSON.parse(taskReading.slice(start, end + 1)); } catch {}
  const waiting = JSON.stringify(task.waiting_on || '');
  const refs = [...new Set((waiting + '\n' + doneWhen).match(/release:autopilot@[0-9a-f]{7,40}\b/g) || [])];
  const head = git(['rev-parse', 'HEAD']);
  const releases = refs.map((ref) => {
    const sha = ref.split('@')[1];
    const result = git(['merge-base', '--is-ancestor', sha, 'HEAD']);
    return { ref, status: result.rc === 0 ? 'LIVE' : result.rc === 1 ? 'NOT LIVE' : 'UNKNOWN' };
  });
  return { head: head.rc === 0 ? head.stdout.trim().slice(0, 12) : 'UNKNOWN', releases };
}

// ---- validateVerdict (§4: readback-verdict/1) -----------------------------------------------------

const ACTIONS = new Set(['deliverable', 'send_back', 'keep_waiting']);
// Typed waiting_on (plan §4, the grammar of `fleet task progress … waiting --waiting-on <typed>`;
// release:/go: shapes follow the retired waiting-typed-guard grammar, kept in scripts/lib/readback-gate.js):
//   task:<26碼>[@merged] | card:d-xxxxxxxx | person:<addr> msg:<id> | resource:… | external:…
//   | release:<component>@<7-40 hex> | go:<26碼>
const TYPED_WAIT_RE = /^(?:(?:task:[0-9A-HJKMNP-TV-Z]{26})(?:@merged)?|card:d-[0-9a-f]{8}|person:\S+ msg:\S+|resource:\S+|external:\S+|release:[a-z][a-z0-9_-]*@[0-9a-f]{7,40}|go:[0-9A-HJKMNP-TV-Z]{26})$/;

function isTypedWaiting(v) {
  return typeof v === 'string' && TYPED_WAIT_RE.test(v.trim());
}

// A wait names a live release when it carries release:<component>@<sha> (bare or behind an
// external:/resource: prefix) whose sha agrees, on the shorter length, with a LIVE fact.
function waitsOnLiveRelease(wait, facts) {
  if (typeof wait !== 'string') return false;
  const live = (facts.releases || []).filter((r) => r.status === 'LIVE' && typeof r.ref === 'string');
  if (live.some((r) => r.ref === wait.trim())) return true;
  const REF = /^release:([a-z][a-z0-9_-]*)@([0-9a-f]{7,40})$/;
  const named = wait.match(/release:[a-z][a-z0-9_-]*@[0-9a-f]{7,40}/g) || [];
  return named.some((w) => {
    const [, wc, ws] = REF.exec(w);
    return live.some((r) => {
      const m = REF.exec(r.ref);
      return Boolean(m) && m[1] === wc && (m[2].startsWith(ws) || ws.startsWith(m[2]));
    });
  });
}

function validateVerdict(obj, facts = {}) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { ok: false, why: 'not_an_object' };
  if (obj.schema !== 'readback-verdict/1') return { ok: false, why: 'bad_schema' };
  if (typeof obj.task !== 'string' || !ID26_RE.test(obj.task)) return { ok: false, why: 'bad_task' };
  if (!['verdict', 'no_verdict', 'precondition_failed'].includes(obj.status)) return { ok: false, why: 'bad_status' };
  if (!Number.isInteger(obj.turns) || obj.turns < 0) return { ok: false, why: 'bad_turns' };
  if (!Array.isArray(obj.commands_run) || obj.commands_run.length > 0 && !obj.commands_run.every((c) => c && typeof c === 'object'
    && Array.isArray(c.argv) && c.argv.every((x) => typeof x === 'string')
    && Number.isInteger(c.rc) && typeof c.tail === 'string')) return { ok: false, why: 'bad_commands_run' };
  if (!Array.isArray(obj.rejected_requests) || obj.rejected_requests.length > 0 && !obj.rejected_requests.every((r) => r && typeof r === 'object'
    && Array.isArray(r.argv) && r.argv.every((x) => typeof x === 'string')
    && typeof r.why === 'string' && r.why !== '')) return { ok: false, why: 'bad_rejected_requests' };
  if (!Array.isArray(obj.criteria)) return { ok: false, why: 'bad_criteria' };
  for (const c of obj.criteria) {
    if (!c || typeof c !== 'object') return { ok: false, why: 'bad_criteria_entry' };
    if (!Number.isInteger(c.n) || c.n < 1) return { ok: false, why: 'bad_criteria_n' };
    if (typeof c.text !== 'string') return { ok: false, why: 'bad_criteria_text' };
    // reading: a verbatim quote of a reading, or explicitly "unparsed" (plan §4). Whether a quote
    // is verbatim is the rail's job to check against the readings it fed back; here it must exist.
    if (typeof c.reading !== 'string' || c.reading === '') return { ok: false, why: 'bad_criteria_reading' };
    if (typeof c.matches !== 'boolean') return { ok: false, why: 'bad_criteria_matches' };
    if (!('missing_step' in c)) return { ok: false, why: 'bad_criteria_missing_step' };
    if (c.missing_step !== null && typeof c.missing_step !== 'string') {
      return { ok: false, why: 'bad_criteria_missing_step' };
    }
    const rec = c.recommend;
    if (!rec || typeof rec !== 'object') return { ok: false, why: 'bad_recommend' };
    if (!ACTIONS.has(rec.action)) return { ok: false, why: 'bad_recommend_action' };
    if (rec.action === 'keep_waiting') {
      // keep_waiting with an empty (or untyped) waiting_on is a schema violation: refuse and feed
      // back (plan §4: `action:"keep_waiting"` 而 `waiting_on` 為空 → schema 拒絕，回餵重出).
      if (rec.waiting_on == null || String(rec.waiting_on).trim() === '' || !isTypedWaiting(rec.waiting_on)) {
        return { ok: false, why: 'keep_waiting_needs_typed_waiting_on' };
      }
    } else if (rec.waiting_on != null && rec.waiting_on !== '' && !isTypedWaiting(rec.waiting_on)) {
      // Any other action may carry a waiting_on only when it is typed.
      return { ok: false, why: 'bad_waiting_on' };
    }
    if (waitsOnLiveRelease(rec.waiting_on, facts)) return { ok: false, why: 'waits_on_live_release' };
  }
  const s = obj.summary;
  if (!s || typeof s !== 'object') return { ok: false, why: 'bad_summary' };
  for (const k of ['deliverable', 'send_back', 'keep_waiting']) {
    if (!Number.isInteger(s[k]) || s[k] < 0) return { ok: false, why: `bad_summary_${k}` };
  }
  if (!Array.isArray(s.named_waits)) return { ok: false, why: 'bad_summary_named_waits' };
  for (const w of s.named_waits) {
    if (!isTypedWaiting(w)) return { ok: false, why: 'bad_summary_named_wait' };
    if (waitsOnLiveRelease(w, facts)) return { ok: false, why: 'waits_on_live_release' };
  }
  return { ok: true };
}

module.exports = {
  checkArgv,
  FLEET_READ_SHAPES,
  familyOfModel,
  checkFamily,
  projectTask,
  validateVerdict,
  liveFacts,
};
