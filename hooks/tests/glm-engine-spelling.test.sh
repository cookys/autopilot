#!/usr/bin/env bash
# BL-0446: glm-5.3 and GLM-5.3 are one engine on read/compare. Canonical spelling is
# GLM-5.3. Recorded rows and other ids (glm-5.3-flash, local-glm) stay distinct.
. "$(dirname "$0")/lib.sh"

SCORECARD="$REPO_ROOT/scripts/engine-scorecard.js"
SPELLING="$REPO_ROOT/scripts/lib/engine-spelling.js"
HELPER="$TEST_TMP/helper.js"

cat >"$HELPER" <<'JS'
const fs = require('fs');
const path = require('path');
const { engineSpellings, sameEngine, canonicalEngine } = require(process.argv[2]);
const [cmd, ...a] = process.argv.slice(3);

function die(msg) {
  process.stderr.write(msg + '\n');
  process.exit(1);
}

if (cmd === 'unit') {
  const spell = engineSpellings('glm-5.3').slice().sort().join(',');
  const spellUp = engineSpellings('GLM-5.3').slice().sort().join(',');
  if (spell !== 'GLM-5.3,glm-5.3' || spellUp !== 'GLM-5.3,glm-5.3') die(`spellings ${spell} / ${spellUp}`);
  if (canonicalEngine('glm-5.3') !== 'GLM-5.3' || canonicalEngine('GLM-5.3') !== 'GLM-5.3') {
    die(`canonical ${canonicalEngine('glm-5.3')} ${canonicalEngine('GLM-5.3')}`);
  }
  if (!sameEngine('glm-5.3', 'GLM-5.3') || !sameEngine('GLM-5.3', 'glm-5.3')) die('sameEngine false');
  if (sameEngine('glm-5.3', 'glm-5.3-flash') || sameEngine('GLM-5.3', 'local-glm')) die('over-alias');
  if (engineSpellings('glm-5.3-flash').join(',') !== 'glm-5.3-flash') die('flash aliased');
  if (engineSpellings('local-glm').join(',') !== 'local-glm') die('local-glm aliased');
  if (canonicalEngine('kimi-code-k3') !== 'kimi-code/k3') die('kimi canonical drifted');
  process.stdout.write('ok');
} else if (cmd === 'scorecard') {
  const mk = (id, engine) => JSON.stringify({
    event_id: id, engine, runner: 'cc-shim', role: 'reviewer', status: 'failed', date: '2026-10-01',
    capability_score: 0.5, family: 'zhipu', cost: { source: 'unknown' }, model_version: 'v1',
    corpus_version: 'c1', harness_version: 'h1', runner_version: 'r1', prompt_config_hash: 'p1',
  });
  fs.writeFileSync(a[0], [
    mk(1, 'glm-5.3'),
    mk(2, 'GLM-5.3'),
    mk(3, 'glm-5.3-flash'),
    mk(4, 'local-glm'),
  ].join('\n') + '\n');
} else if (cmd === 'count') {
  const d = JSON.parse(fs.readFileSync(0, 'utf8'));
  const rows = Array.isArray(d) ? d : (d.rows || d.current || []);
  const glm = rows.filter((r) => r.engine === 'glm-5.3' || r.engine === 'GLM-5.3');
  const engines = rows.map((r) => r.engine).sort().join(',');
  process.stdout.write(`${glm.length},${rows.length},${engines}`);
} else {
  die(`unknown ${cmd}`);
}
JS

node "$HELPER" "$SPELLING" unit
assert_exit_code "$?" "0" "unit: glm-5.3 and GLM-5.3 are one class, canonical GLM-5.3; flash and local-glm stay distinct"

mkdir -p "$TEST_TMP/sc"
node "$HELPER" "$SPELLING" scorecard "$TEST_TMP/sc/scorecard.jsonl"
CUR=$(ENGINE_SCORECARD_DIR="$TEST_TMP/sc" ENGINE_CAPABILITY_DIR="$TEST_TMP/cap" \
  node "$SCORECARD" current --role reviewer --now 2026-10-15 2>&1)
assert_eq "$(printf '%s' "$CUR" | node "$HELPER" "$SPELLING" count)" "1,3,GLM-5.3,glm-5.3-flash,local-glm" \
  "scorecard current: glm-5.3 spellings collapse to canonical GLM-5.3; flash and local-glm stay separate"

finalize_test
