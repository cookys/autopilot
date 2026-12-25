#!/usr/bin/env bash
set -euo pipefail
hooks=$(cd "$(dirname "$0")/.." && pwd)
box=$(mktemp -d -t "gate-registry-skip-XXXXXX")
trap 'rm -rf "$box"' EXIT
export HOME="$box/home" XDG_STATE_HOME="$box/state" CLAUDE_PLUGIN_ROOT="$box"
export FLEET_SEAT=fixture FLEET_HOOK_OFF=1 AUTOPILOT_GUARD_STATS=off
unset AUTOPILOT_GATE_EVENTS
mkdir -p "$HOME" "$box/hooks"
cp -R "$hooks/_shared" "$box/hooks/"
registry="$box/hooks/gates-registry.tsv"
nongate="$box/hooks/gates-nongate.txt"
events="$XDG_STATE_HOME/autopilot/gate-events.jsonl"
header=$'id\towner_repo\tincident\tadded_at\texpires\tenabled\thard_exempt\trepo\tkind\tsource'
payload='{"tool_name":"Bash","tool_input":{"command":"fixture"}}'
cat >"$box/hooks/probe.js" <<'JS'
const fs = require('fs');
fs.appendFileSync(process.env.HOME + '/ran', fs.readFileSync(0));
console.log('{"hookSpecificOutput":{"permissionDecision":"deny"}}');
process.exit(2);
JS

failures=0
check() {
  local label=$1 want=$2 result=$3 rc=0
  rm -f "$HOME/ran" "$events"
  printf '%s' "$payload" | "${runner[@]}" >"$box/out" || rc=$?
  if [[ $rc != "$want" ]] ||
     { [[ $want == 0 ]] && [[ -e "$HOME/ran" || -s "$box/out" ]]; } ||
     { [[ $want == 2 ]] && ! { grep -q deny "$box/out" && cmp -s "$HOME/ran" <(printf '%s' "$payload"); }; } ||
     { [[ $result == none ]] && [[ -s "$events" ]]; } ||
     { [[ $result != none ]] && ! node - "$events" "$result" <<'JS'
const fs = require('fs');
const assert = require('assert/strict');
const [file, result] = process.argv.slice(2);
if (!fs.existsSync(file)) process.exit(1);
const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
const event = JSON.parse(lines[lines.length - 1]);
const digest = require('crypto').createHash('sha1').update('{"command":"fixture"}').digest('hex').slice(0, 12);
assert.deepEqual(event, {at:new Date(event.at).toISOString(), gate:'probe', seat:'fixture',
  result, ms:event.ms, tool:'Bash', digest});
assert(Number.isInteger(event.ms) && event.ms >= 0);
JS
     }; then
    echo "FAIL $label rc=$rc expected=$want event=$result"
    failures=$((failures+1))
  else
    echo "PASS $label"
  fi
}
row() {
  printf '%s\nprobe\tautopilot\t\t2000-01-01\t%s\t%s\t%s\tautopilot\thook\thooks/probe.js\n' "$header" "$1" "$2" "$3" >"$registry"
}
for mode in preload shell; do
  echo "route $mode"
  runner=(sh "$hooks/fleet-hook-run.sh" probe)
  if [[ $mode == preload ]]; then
    runner=(node --require "$box/hooks/_shared/gate-preload.js" "$box/hooks/probe.js")
  fi
  echo observer >"$nongate"
  echo "$header" >"$registry"
  check a 0 skipped_unregistered
  if grep -q $'^probe\t' "$registry"; then
    echo "FAIL a-no-row"; failures=$((failures+1))
  fi
  printf 'source\tkind\trepo\thard_exempt\tenabled\texpires\tadded_at\tincident\towner_repo\tid\nhooks/probe.js\thook\tautopilot\t0\t0\t2099-01-01\t2000-01-01\t\tautopilot\tprobe\n' >"$registry"
  check reordered 0 skipped_disabled
  row 2099-01-01 0 0
  check b 0 skipped_disabled
  row 2000-01-15 1 0
  check c 0 skipped_expired
  row 2000-01-15 1 1
  check d 2 deny
  rm "$registry"
  check e 2 deny
  # The missing-table fail-open must not create a registry row.
  if grep -q $'^probe\t' "$registry" 2>/dev/null; then
    echo "FAIL e-no-row-on-corrupt"; failures=$((failures+1))
  fi
  echo "$header" >"$registry"
  echo probe >"$nongate"
  check f 2 none
  echo observer >"$nongate"
  row "$(date +%F)" 1 0
  check inclusive 2 deny
  AUTOPILOT_GATE_EVENTS=off check off 2 none
  printf 'broken\n' >"$registry"
  check corrupt 2 deny
  if grep -q $'^probe\t' "$registry"; then
    echo "FAIL corrupt-no-row"; failures=$((failures+1))
  fi
  printf '%s\nbad row\n' "$header" >"$registry"
  check bad-row 2 deny
  if grep -q $'^probe\t' "$registry"; then
    echo "FAIL bad-row-no-row"; failures=$((failures+1))
  fi
done
export FLEET_HOOK_BIN="$box/bin" FLEET_HOOKQ_BIN="$box/q" FLEET_HOOK_OFF=0 AUTOPILOT_HOOKQ=1
cat >"$box/bin" <<'SH'
#!/bin/sh
cat >"$HOME/ran"
echo '{"hookSpecificOutput":{"permissionDecision":"deny"}}'
echo 'fleet-hook-ok v1 probe block' >&2
exit 2
SH
chmod +x "$box/bin"
row 2099-01-01 0 1
check binary-disabled 0 skipped_disabled
row 2099-01-01 1 0
check binary-deny 2 deny
cp "$box/bin" "$box/q"
check hookq-deny 2 deny
row 2000-01-15 1 0
check hookq-expired 0 skipped_expired
# Carrier expiry (fleet 01MAH7VMCWFTG89DXKX9WZH8E0): the depth0-delegate-gate row is past its
# expires but hard_exempt=1 — the executor must still invoke the hook (the JS lookup that
# gate-preload consumes AND the sh awk lookup); the category rows decide what blocks. The real
# registry also carries a 無 incident row, so passing here proves both parsers accept it.
cp "$hooks/gates-registry.tsv" "$registry"
cp "$hooks/gates-nongate.txt" "$nongate"
node - "$registry" <<'JS'
const fs = require('fs');
const file = process.argv[2];
fs.writeFileSync(file, fs.readFileSync(file, 'utf8').split('\n').map((line) => {
  const cols = line.split('\t');
  if (cols[0] === 'depth0-delegate-gate') cols[4] = '2000-01-01'; // expires; hard_exempt stays 1
  if (cols[0] === 'depth0-tmux-server') cols[5] = '0'; // enabled=0: the lookup must skip this one
  return cols.join('\t');
}).join('\n'));
JS
cat >"$box/hooks/depth0-delegate-gate.js" <<'JS'
const fs = require('fs');
fs.appendFileSync(process.env.HOME + '/ran', fs.readFileSync(0));
console.log('{"hookSpecificOutput":{"permissionDecision":"deny"}}');
process.exit(2);
JS
cp "$box/hooks/depth0-delegate-gate.js" "$box/hooks/depth0-tmux-server.js"
carrier_ok=1
node - "$box" <<'JS' || carrier_ok=
const assert = require('assert/strict');
const box = process.argv[2];
const { registry } = require(box + '/hooks/_shared/gate-registry.js');
const lookup = registry(box + '/hooks');
assert.equal(lookup('depth0-delegate-gate'), 'run'); // expired but hard_exempt
assert.equal(lookup('depth0-tmux-server'), 'skipped_disabled');
JS
rm -f "$HOME/ran" "$events"; : >"$box/out"
rc=0
printf '%s' "$payload" | sh "$hooks/fleet-hook-run.sh" depth0-delegate-gate >"$box/out" 2>/dev/null || rc=$?
if [[ $rc == 2 ]] && grep -q deny "$box/out" && [[ -s "$HOME/ran" ]] && [[ $carrier_ok == 1 ]]; then
  echo "PASS carrier-expired-hard-exempt"
else
  echo "FAIL carrier-expired-hard-exempt js=$carrier_ok rc=$rc"; failures=$((failures+1))
fi
rm -f "$HOME/ran"; : >"$box/out"
rc=0
printf '%s' "$payload" | sh "$hooks/fleet-hook-run.sh" depth0-tmux-server >"$box/out" 2>/dev/null || rc=$?
if [[ $rc == 0 && ! -e "$HOME/ran" && ! -s "$box/out" ]]; then
  echo "PASS category-row-skipped"
else
  echo "FAIL category-row-skipped rc=$rc"; failures=$((failures+1))
fi
export FLEET_HOOK_OFF=1 AUTOPILOT_HOOK_BRANCH_PROTECTION=1
ln -s "$hooks/../scripts" "$box/scripts"
cp "$hooks"/{post-tool-chain,post-tool-chain-lib,opt-in-multiplexer,stop-aggregator-lib}.js "$box/hooks/"
# post-tool-chain-lib requires _shared/seat-cap.js, which since the hookfold merge
# requires ../lib/ask-guard.js: the chain fixture needs the repo's hooks/lib too.
cp -R "$hooks/lib" "$box/hooks/lib"
cp "$hooks/opt-in-manifest.json" "$box/hooks/"
for stem in ask-decision foreman-guard branch-protection inbox-drain-gate; do
  cp "$box/hooks/probe.js" "$box/hooks/$stem.js"
done
direct=$(node -p "Object.values(require('$hooks/hooks.json').hooks).flatMap(gs=>gs.flatMap(g=>g.hooks)).find(h=>h.command.endsWith('/ask-decision.js')).command")
# Unregistered chain members pass without running or registering.
echo "$header" >"$registry"
echo observer >"$nongate"
rm -f "$HOME/ran" "$events"
rc=0
sh "$hooks/fleet-hook-run.sh" post-tool-chain --pre foreman-guard <<<"$payload" >"$box/out" || rc=$?
if [[ $rc == 0 && ! -e "$HOME/ran" && ! -s "$box/out" ]] && ! grep -q $'^foreman-guard\t' "$registry"; then
  echo "PASS chain-unregistered"
else
  echo "FAIL chain-unregistered rc=$rc"
  failures=$((failures+1))
fi
# Check successful execution and warning output, rotation, and a failed log write.
row 2099-01-01 1 0
export AUTOPILOT_GATE_EVENTS="$box/custom.jsonl" AUTOPILOT_GUARD_STATS_MAX_BYTES=1
cat >"$box/hooks/probe.js" <<'JS'
const fs = require('fs');
fs.readFileSync(0);
if (process.argv[2] === 'warn') fs.writeSync(1, '{"systemMessage":"fixture"}');
JS
sh "$hooks/fleet-hook-run.sh" probe <<<"$payload"
sh "$hooks/fleet-hook-run.sh" probe warn <<<"$payload" >"$box/out"
grep -q '"result":"allow"' "$box/custom.jsonl.1"
grep -q '"result":"warn"' "$box/custom.jsonl"
grep -q systemMessage "$box/out"
AUTOPILOT_GATE_EVENTS="$box" sh "$hooks/fleet-hook-run.sh" probe <<<"$payload"
echo "PASS allow, warn, override, rotation, write error"
unset AUTOPILOT_GATE_EVENTS AUTOPILOT_GUARD_STATS_MAX_BYTES
cp "$hooks/gates-registry.tsv" "$registry"
cp "$hooks/gates-nongate.txt" "$nongate"
echo 'process.exit(2)' >"$box/hooks/probe.js"
# Register probe disabled so the measured dispatch exercises the disabled lookup.
printf 'probe\tautopilot\t\t2000-01-01\t2099-01-01\t0\t0\tautopilot\thook\thooks/probe.js\n' >>"$registry"
# Measure the shell dispatch from bash to avoid charging a Node process fork to the lookup.
times=()
for i in 1 2 3 4 5; do
  start=${EPOCHREALTIME:-0}
  AUTOPILOT_GATE_EVENTS=off sh "$hooks/fleet-hook-run.sh" probe <<< '{}' || :
  end=${EPOCHREALTIME:-0}
  if [[ $start != 0 ]]; then times+=("$(( ${end/./} - ${start/./} ))"); fi
done
if (( failures )); then echo "$failures failed"; fi
node - "$hooks" "${times[@]}"  <<'JS'
const dir = process.argv[2];
const fs = require('fs');
const assert = require('assert/strict');
const read = name => fs.readFileSync(dir + '/' + name, 'utf8').trimEnd().split('\n');
const { registry } = require(dir + '/_shared/gate-registry.js');
const start = performance.now();
const lookup = registry(dir);
assert.equal(lookup('context-budget'), 'observer');
const elapsed = performance.now() - start;
console.log('registry ms', elapsed);
assert(elapsed < 20);
const micros = process.argv.slice(3).map(Number).sort((a,b) => a-b);
if (micros.length) {
  const median = micros[2] / 1000;
  console.log('shell skip median ms', median);
  // 40ms: the <20ms bound flaked on loaded sandboxes (base HEAD hit 23.5ms);
  // 40 still catches an order-of-magnitude hot-path regression.
  assert(median < 40);
}
const rows = read('gates-registry.tsv');
assert.equal(rows.shift(), 'id\towner_repo\tincident\tadded_at\texpires\tenabled\thard_exempt\trepo\tkind\tsource');
const names = new Set(read('gates-nongate.txt'));
// Autopilot rows are either hooks (hooks/*.js, with the depth0 category sharing the
// carrier hooks/depth0-delegate-gate.js) or scripts (scripts/*.{js,sh} that exist at the
// repo root); any other kind is a registry defect.
const checkAutopilotRow = (id, fields) => {
  if (fields[7] === 'hook') {
    assert.equal(fields[7], 'hook', id);
    // The depth0 category rows share the carrier hook file (hooks/depth0-delegate-gate.js).
    assert([`hooks/${id}.js`, 'hooks/depth0-delegate-gate.js'].includes(fields[8]), id);
  } else if (fields[7] === 'script') {
    assert.match(fields[8], /^scripts\//, id);
    assert(/\.(js|sh)$/.test(fields[8]), id);
    assert(fs.existsSync(dir + '/../' + fields[8]), id);
  } else {
    assert.fail(`autopilot row ${id} kind must be hook or script, got ${fields[7]}`);
  }
};
for (const row of rows) {
  const [id, ...fields] = row.split('\t');
  assert(!names.has(id), id);
  assert.equal(fields.length, 9);
  if (fields[6] === 'autopilot') {
    assert.equal(fields[0], 'autopilot', id);
    checkAutopilotRow(id, fields);
  }
  assert.match(fields[1], /^(?:[A-Za-z0-9]{26}|無)?$/);
  for (const date of fields.slice(2,4)) assert.match(date, /^\d{4}-\d{2}-\d{2}$/);
  for (const flag of fields.slice(4,6)) assert.match(flag, /^[01]$/);
  if (fields[5] === '1') assert(['claude-home-read-guard', 'cn-cli-outbound-guard',
    'commit-secret-scan', 'native-msg-record', 'depth0-delegate-gate', 'depth0-secret-print'].includes(id), id);
  names.add(id);
}
// Negative control (Fleet-Task 01MAMBYYHVJHKS97K6BDK39DBR): the same judgment must reject
// a script-kind row whose source file does not exist at the repo root.
{
  let rejected = false;
  try {
    checkAutopilotRow('fake-missing-script',
      ['autopilot', '', '2000-01-01', '2099-01-01', '1', '0', 'autopilot', 'script', 'scripts/lib/does-not-exist.js']);
  } catch (e) { rejected = true; }
  assert(rejected, 'negative control: script row with missing source must fail');
}
// Expiry-clock matrix (Fleet-Task 01MAKP7V4X40WFAHKSXPHECZT1): with the clock at
// 2027-01-03 every registered guard still judges and the three nongate ids are
// observers, not expired; at 2027-01-07 the two depth0 classes still judge.
// Negative control: on the pre-renewal data (dispatch-model-guard expiring
// 2027-01-02; the three ids absent from gates-nongate.txt) the same questions go red.
const clockJan3 = registry(dir, '2027-01-03');
for (const id of ['dispatch-model-guard', 'subagent-budget', 'pii-read-guard',
  'branch-protection', 'exec-boundary']) {
  assert.equal(clockJan3(id), 'run', id);
}
for (const id of ['ask-decision', 'context-land-gate', 'per-turn-gate']) {
  assert.equal(clockJan3(id), 'observer', id);
}
const clockJan7 = registry(dir, '2027-01-07');
for (const id of ['depth0-recursive-delete', 'depth0-tmux-server']) {
  assert.equal(clockJan7(id), 'run', id);
}
const os = require('node:os');
const path = require('node:path');
const orig = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-clock-orig-'));
try {
  fs.writeFileSync(path.join(orig, 'gates-registry.tsv'), fs.readFileSync(dir + '/gates-registry.tsv', 'utf8')
    .split('\n').map((line) => {
      const cols = line.split('\t');
      if (cols[0] === 'dispatch-model-guard') cols[4] = '2027-01-02'; // the pre-renewal expires
      return cols.join('\t');
    }).join('\n'));
  fs.writeFileSync(path.join(orig, 'gates-nongate.txt'), fs.readFileSync(dir + '/gates-nongate.txt', 'utf8')
    .split('\n').filter((line) => !['ask-decision', 'context-land-gate', 'per-turn-gate'].includes(line.trim())).join('\n'));
  const origLookup = registry(orig, '2027-01-03');
  assert.equal(origLookup('dispatch-model-guard'), 'skipped_expired', 'negative control: pre-renewal expires');
  assert.equal(origLookup('ask-decision'), 'skipped_unregistered', 'negative control: nongate entry removed');
} finally {
  fs.rmSync(orig, { recursive: true, force: true });
}
for (const groups of Object.values(require(dir + '/hooks.json').hooks)) {
  for (const {hooks} of groups) for (const {command} of hooks) {
    const words = command.split('/hooks/').pop().split(' ');
    if (words[0] === 'fleet-hook-run.sh') words.shift();
    // The .sh pre-filters (dirty-protected-paths, stop-aggregator-prefilter) front a
    // registered chain/member; they are not gates themselves, so the stem is the
    // chain they front, whose members are checked below.
    if (words[0].endsWith('-prefilter.sh')) {
      const chain = words.shift().replace(/-prefilter\.sh$/, '');
      if (!names.has(chain)) throw Error(chain);
      for (const member of words.filter(w => !w.startsWith('--'))) assert(names.has(member), member);
      continue;
    }
    const stem = words.shift().replace(/\.(js|sh)$/, '');
    assert(names.has(stem), stem);
    if (['post-tool-chain','stop-aggregator'].includes(stem))
      for (const member of words.filter(w => !w.startsWith('--'))) assert(names.has(member), member);
  }
}
JS
(( failures == 0 )) || exit 1
# --- note subcommand (Fleet-Task 01MAHPXNA3BHGG6C9119PJ4V9Z) ---
# All note cases run in the sandbox box above (HOME/XDG_STATE_HOME pointed at $box),
# against a copied _shared + a fixture registry that includes a 'note-probe' row.
# Keep only the registry copy: the earlier `cp -R "$hooks/_shared" "$box/note-hooks"`
# would put _shared at the wrong level, so the note-hooks dir is built explicitly.
mkdir -p "$box/note-hooks"
cp -R "$hooks/_shared" "$box/note-hooks/_shared"
printf '%s\nnote-probe\tautopilot\t\t2000-01-01\t2099-01-01\t1\t0\tautopilot\thook\thooks/note-probe.js\n' "$header" >"$box/note-hooks/gates-registry.tsv"
ln -sfn "$hooks/../scripts" "$box/note-hooks/scripts"
note_cli=(node "$box/note-hooks/_shared/gate-registry.js" note)
note_events="$box/note-events.jsonl"
export AUTOPILOT_GATE_EVENTS="$note_events" FLEET_SEAT=note-test
rm -f "$note_events"
# block is written as deny, allow as allow — the same result vocabulary hooks write.
"${note_cli[@]}" note-probe block --reason "fixture block" || { echo "FAIL note-block rc"; failures=$((failures+1)); }
"${note_cli[@]}" note-probe allow || { echo "FAIL note-allow rc"; failures=$((failures+1)); }
node - "$note_events" <<'JS' || { echo "FAIL note-rows"; failures=$((failures+1)); }
const fs = require('fs');
const assert = require('assert/strict');
const lines = fs.readFileSync(process.argv[2], 'utf8').split('\n').filter(Boolean);
assert.equal(lines.length, 2, 'two rows written');
const rows = lines.map(l => JSON.parse(l));
assert.equal(rows[0].gate, 'note-probe'); assert.equal(rows[0].result, 'deny');
assert.equal(rows[1].gate, 'note-probe'); assert.equal(rows[1].result, 'allow');
assert.equal(rows[0].seat, 'note-test');
assert.equal(rows[0].tool, ''); assert(Number.isInteger(rows[0].ms));
assert.match(rows[0].digest, /^[0-9a-f]{12}$/);
JS
# gate-prune counts a lone block as one true block; a lone allow adds none.
# (An allow right after a deny with the same seat/tool is a rewrite-and-resend
# in gate-prune's friction rule, so the two cases use separate files.)
rm -f "$note_events"
"${note_cli[@]}" note-probe block --reason "fixture block" || { echo "FAIL note-block-only rc"; failures=$((failures+1)); }
# --now must trail the events the note subcommand just wrote with the real clock
# (a pinned instant fell out of the 14-day window the day after it was written).
node scripts/gate-prune.js --dry-run --registry "$box/note-hooks/gates-registry.tsv" --events "$note_events" \
  --now "$(date -u -d '+1 second' +%Y-%m-%dT%H:%M:%S.000Z)" --state-dir "$box/note-state" --fleet-bin /bin/true 2>/dev/null \
  | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);const g=j.per_gate.find(x=>x.id==='note-probe');if(!g||g.blocks!==1||g.true_blocks!==1){console.error('block-only blocks/true_blocks',g);process.exit(1)}})" \
  || { echo "FAIL note-counted"; failures=$((failures+1)); }
rm -f "$note_events"
"${note_cli[@]}" note-probe allow || { echo "FAIL note-allow-only rc"; failures=$((failures+1)); }
node scripts/gate-prune.js --dry-run --registry "$box/note-hooks/gates-registry.tsv" --events "$note_events" \
  --now "$(date -u -d '+1 second' +%Y-%m-%dT%H:%M:%S.000Z)" --state-dir "$box/note-state" --fleet-bin /bin/true 2>/dev/null \
  | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);const g=j.per_gate.find(x=>x.id==='note-probe');if(!g||g.blocks!==0||g.true_blocks!==0){console.error('allow-only blocks/true_blocks',g);process.exit(1)}})" \
  || { echo "FAIL note-allow-not-counted"; failures=$((failures+1)); }
# Restore the two-row file for the rejection checks below.
rm -f "$note_events"
"${note_cli[@]}" note-probe block --reason "fixture block" >/dev/null 2>&1 || true
"${note_cli[@]}" note-probe allow >/dev/null 2>&1 || true
# Unknown id and bad result: nonzero, no new line.
before=$(wc -l <"$note_events")
"${note_cli[@]}" ghost-gate block 2>/dev/null && { echo "FAIL note-unknown-id rc"; failures=$((failures+1)); }
"${note_cli[@]}" note-probe warn 2>/dev/null && { echo "FAIL note-bad-result rc"; failures=$((failures+1)); }
after=$(wc -l <"$note_events")
if [[ $before != "$after" ]]; then echo "FAIL note-rejections-wrote"; failures=$((failures+1)); fi
# Negative control: a note that writes nothing must fail the counting check above.
# Simulate by truncating the events file and re-running the count on a fresh block-only note
# through a copy whose recordGate is neutered (appendMeasurement replaced by a no-op).
cp -R "$box/note-hooks" "$box/note-broken"
node - "$box/note-broken/_shared/hook-log.js" <<'JS'
const fs = require('fs');
const f = process.argv[2];
fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace(
  'function appendMeasurement(file, row) {', 'function appendMeasurement(file, row) { return; /* negative control: no write */'));
JS
rm -f "$box/note-broken-events.jsonl"
AUTOPILOT_GATE_EVENTS="$box/note-broken-events.jsonl" node "$box/note-broken/_shared/gate-registry.js" note note-probe block 2>/dev/null \
  && { echo "FAIL note-negative-control-would-pass"; failures=$((failures+1)); }
# Help shows a bash example.
"${note_cli[@]}" --help | grep -q 'node .*gate-registry.js" note' || { echo "FAIL note-help"; failures=$((failures+1)); }
unset AUTOPILOT_GATE_EVENTS
rm -rf "$box/note-hooks" "$box/note-broken" "$note_events" "$box/note-state" "$box/note-broken-events.jsonl"
(( failures == 0 ))
