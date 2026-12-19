#!/usr/bin/env bash
# Resolve the foreman backend after argument parsing.
foreman_backend_select() {
  [ -n "$MODEL" ] || return 1
  # The model family must match the backend; anything else (qwen4-a3b, glm, ...) is refused
  # before any worktree, as the old kimi-only gate did (grok FGB g1).
  local family=
  case "$MODEL" in grok*|composer*) family=grok ;; kimi*) family=kimi ;; esac
  [ -n "$FOREMAN_BACKEND" ] || FOREMAN_BACKEND="$family"
  case "$FOREMAN_BACKEND" in kimi|grok) ;; *) return 1 ;; esac
  [ "$FOREMAN_BACKEND" = "$family" ]
}

# A decision is rejected as a whole before any action runs.
foreman_backend_decision() {
  env -i "${FOREMAN_ENV[@]}" node - "$1" "$RUN_DIR" "$2" "$WT" "$3" <<'NODE'
const fs = require('fs'), path = require('path'), cp = require('child_process');
const [stream, dir, turnText, wt, capText] = process.argv.slice(2);
const turn = Number(turnText), cap = Number(capText);
const resultPath = path.join(dir, `turn-${turn}-result.json`);
const result = {schema:'foreman-turn-result/1', turn, actions:[]};
function reject(reason) { result.status='decision_rejected'; result.reason=reason; fs.writeFileSync(resultPath, JSON.stringify(result)); process.stdout.write('rejected 0'); process.exit(0); }
let decision;
try {
  const raw = fs.readFileSync(stream, 'utf8');
  let msg;
  if (/^\s*\{"type":"(thread|turn|item)\./.test(raw)) {
    // codex exec --json: JSONL events; the final message is the last completed agent_message item.
    for (const line of raw.split('\n')) {
      let j; try { j = JSON.parse(line); } catch { continue; }
      if (j && j.type === 'item.completed' && j.item && j.item.type === 'agent_message' && typeof j.item.text === 'string') msg = j.item.text;
    }
    msg = String(msg).trim();
  } else {
    const envelope = JSON.parse(raw);
    // The grok CLI puts the final message in `text` (kimi in `result`), sometimes inside a ```json fence.
    msg = String(typeof envelope.result === 'string' ? envelope.result : envelope.text).trim();
  }
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n```$/.exec(msg);
  decision = JSON.parse(fenced ? fenced[1] : msg);
} catch { reject('invalid JSON envelope or final message'); }
if (!decision || decision.schema !== 'foreman-decision/1' || decision.turn !== turn ||
    !Array.isArray(decision.actions) || !['continue','finish','escalate'].includes(decision.next) ||
    typeof decision.question !== 'string' || typeof decision.handoff !== 'string') reject('invalid decision schema');
const root = fs.realpathSync(dir);
function writePath(p) {
  if (typeof p !== 'string' || !p || p.includes('\0')) return false;
  const full = path.resolve(root, p);
  if (!full.startsWith(root + path.sep)) return false;
  let current = full;
  while (!fs.existsSync(current)) current = path.dirname(current);
  const real = fs.realpathSync(current);
  return real === root || real.startsWith(root + path.sep);
}
function allowed(argv) {
  if (!Array.isArray(argv) || !argv.length || !argv.every(x => typeof x === 'string' && !x.includes('\0'))) return false;
  if (['scripts/dispatch-hetero.sh','scripts/dispatch-review.sh'].includes(argv[0])) return true;
  if (argv[0] === 'node') return ['scripts/wait-dispatch-results.js','scripts/qc-panel.js'].includes(argv[1]);
  if (argv[0] !== 'git') return false;
  const sub = argv[1];
  if (!['status','log','diff','show','rev-parse','branch'].includes(sub)) return false;
  // `git branch --list -D x` deletes before listing: after --list, no option may follow.
  if (sub === 'branch' && (argv[2] !== '--list' || argv.slice(3).some(x => x.startsWith('-')))) return false;
  // Disallow options which can invoke helpers or write files.
  return !argv.slice(2).some(x => /^(--(output|exec|ext-diff|textconv|open-files-in-pager|config-env)(=|$)|-c$)/.test(x));
}
for (const a of decision.actions) {
  if (!a || typeof a.id !== 'string' || !a.id) reject('action id required');
  if (a.type === 'write') {
    if (typeof a.text !== 'string' || !writePath(a.path)) reject('write path outside run directory or invalid');
  } else if (a.type === 'run') {
    if (!allowed(a.argv)) reject('argv outside whitelist');
    if (a.timeout_s !== undefined && !(Number.isFinite(a.timeout_s) && a.timeout_s > 0)) reject('invalid action timeout');
  } else reject('invalid action type');
}
fs.writeFileSync(path.join(dir, `decision-${turn}.json`), JSON.stringify(decision, null, 2));
if (decision.actions.length > cap) { result.status='tool_cap_reached'; fs.writeFileSync(resultPath, JSON.stringify(result)); process.stdout.write(`cap ${decision.actions.length}`); process.exit(0); }
for (const a of decision.actions) {
  if (a.type === 'write') {
    const p = path.resolve(root,a.path);
    try { fs.mkdirSync(path.dirname(p),{recursive:true}); fs.writeFileSync(p,a.text); result.actions.push({id:a.id,rc:0}); }
    catch(e) { result.actions.push({id:a.id,rc:1,stderr_tail:String(e.message).slice(-2000)}); }
  } else {
    const r = cp.spawnSync(a.argv[0], a.argv.slice(1), {cwd:wt, encoding:'utf8', timeout:Math.min(a.timeout_s || 600,600)*1000, maxBuffer:8388608});
    result.actions.push({id:a.id,rc:r.status === null ? 1 : r.status, stdout_tail:String(r.stdout || '').slice(-2000), stderr_tail:String(r.stderr || r.error || '').slice(-2000)});
  }
}
if (decision.handoff) fs.writeFileSync(path.join(root,'HANDOFF.md'),decision.handoff);
result.status='executed';
fs.writeFileSync(resultPath,JSON.stringify(result));
process.stdout.write(`${decision.next} ${decision.actions.length}`);
NODE
}
