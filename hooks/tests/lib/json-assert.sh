# hooks/tests/lib/json-assert.sh — JSON-parsing assertions for dispatch results.
#
# Sourced by hooks/tests/lib.sh (after the assert_* definitions). Uses node
# only (no jq): dispatch output mixes printf-spaced early exits with
# JSON.stringify-compact final results, so substring checks on `"key": value`
# spacing are brittle.
#
#   json_field <text> <key>        print the value of <key> (last parseable
#                                  object wins; top level first, then DFS);
#                                  strings print raw, other values print as
#                                  JSON.stringify; empty when not found.
#   assert_json <text> <key> <expected-json> <msg>
#                                  pass when any parsed object (incl. nested)
#                                  has <key> deep-equal to <expected-json>.
#   assert_not_json <text> <key> <expected-json> <msg>
#                                  pass when no parsed object has <key> equal
#                                  to <expected-json>; fails when no JSON
#                                  could be parsed at all (never passes empty).
# Pass/fail counting and message format follow lib.sh's assert_* helpers.

__json_assert_run() { # <text> <mode> <key> [expected-json]
  JSON_ASSERT_TEXT="$1" node - "$2" "$3" "${4:-}" <<'NODE'
const text = process.env.JSON_ASSERT_TEXT || '';
const [mode, key, expectedRaw] = process.argv.slice(2);
function isObj(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
function collect() {
  const trimmed = text.trim();
  if (trimmed) {
    try { const v = JSON.parse(trimmed); if (isObj(v)) return [v]; } catch {}
  }
  const out = [];
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (!t.startsWith('{')) continue;
    try { const v = JSON.parse(t); if (isObj(v)) out.push(v); } catch {}
  }
  return out;
}
function eq(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length
      && a.every((x, i) => eq(x, b[i]));
  }
  if (isObj(a) && isObj(b)) {
    const ka = Object.keys(a).sort(), kb = Object.keys(b).sort();
    return ka.length === kb.length && ka.every((k, i) => k === kb[i] && eq(a[k], b[k]));
  }
  return false;
}
// Find all occurrences of key, depth-first (top level handled by caller order).
function walk(node, fn) {
  if (Array.isArray(node)) { for (const x of node) walk(x, fn); return; }
  if (!isObj(node)) return;
  for (const [k, v] of Object.entries(node)) { fn(k, v); walk(v, fn); }
}
function findField(node, key) { // top level first, then DFS
  if (Object.prototype.hasOwnProperty.call(node, key)) return { found: true, value: node[key] };
  let hit = { found: false };
  walk(node, (k, v) => { if (!hit.found && k === key) hit = { found: true, value: v }; });
  return hit;
}
const objs = collect();
if (mode === 'field') {
  for (let i = objs.length - 1; i >= 0; i--) {
    const hit = findField(objs[i], key);
    if (hit.found) {
      process.stdout.write(typeof hit.value === 'string' ? hit.value : JSON.stringify(hit.value));
      process.exit(0);
    }
  }
  process.exit(0); // not found: print nothing
}
let expected;
try { expected = JSON.parse(expectedRaw); } catch { process.exit(2); }
if (!objs.length) process.exit(1); // no parseable JSON: never a pass
const anyMatch = objs.some((o) => {
  let m = false;
  walk(o, (k, v) => { if (k === key && eq(v, expected)) m = true; });
  return m;
});
if (mode === 'has') process.exit(anyMatch ? 0 : 1);
if (mode === 'not_has') process.exit(anyMatch ? 1 : 0);
process.exit(2);
NODE
}

json_field() {
  __json_assert_run "$1" field "$2"
}

assert_json() {
  if __json_assert_run "$1" has "$2" "$3"; then
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
  else
    fail "${4:-assert_json}: no parsed JSON object has $2 == $3"
  fi
}

assert_not_json() {
  if __json_assert_run "$1" not_has "$2" "$3"; then
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
  else
    fail "${4:-assert_not_json}: parsed JSON has $2 == $3 (or no JSON parsed)"
  fi
}
