# hooks/tests/lib/json-assert.sh — JSON-parsing assertions for dispatch results.
#
# Sourced by hooks/tests/lib.sh (after the assert_* definitions). Uses node
# only (no jq): dispatch output mixes printf-spaced early exits with
# JSON.stringify-compact final results, so substring checks on `"key": value`
# spacing are brittle.
#
# Parse contract: the whole mixed text is scanned char by char; every `{`
# starts a string- and escape-aware brace-depth scan for its closing `}`. A
# slice that JSON.parses is collected as one complete outermost object
# (multi-line included) and the scan resumes after it; a `{` with no balanced
# end, or a slice that does not parse, is skipped and the scan resumes at the
# next character. No line-based shortcuts: diagnostics interleaved with the
# JSON must not hide the result.
#
# Result object = the LAST collected object carrying a top-level `status`
# key; when none carries one, the last collected object. Keys are dotted
# paths (e.g. `containment.contained`, `retention_lease.owner`) walked from
# the result object's top level only — never a depth-first search into
# nested objects, never a fallback to an earlier object.
#
#   json_field <text> <key>        print the value at the dotted <key> of the
#                                  result object; strings print raw, other
#                                  values print as JSON.stringify; prints the
#                                  EMPTY string when the path is missing or
#                                  its value is null.
#   assert_json <text> <key> <expected-json> <msg>
#                                  pass when the result object's dotted <key>
#                                  resolves and is deep-equal to
#                                  <expected-json>; fails otherwise.
#   assert_not_json <text> <key> <expected-json> <msg>
#                                  pass when the result object does not have
#                                  <key> == <expected-json>; fails when there
#                                  is no result object at all, when the
#                                  text holds
#                                  a `{"`-started fragment that does not parse
#                                  to completion (a truncated result), or when
#                                  the path resolves equal (never passes
#                                  empty).
# Pass/fail counting and message format follow lib.sh's assert_* helpers.

__json_assert_run() { # <text> <mode> <key> [expected-json]
  JSON_ASSERT_TEXT="$1" node - "$2" "$3" "${4:-}" <<'NODE'
const text = process.env.JSON_ASSERT_TEXT || '';
const [mode, key, expectedRaw] = process.argv.slice(2);
function isObj(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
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
// Matching `}` for the `{` at i, tracking strings and backslash escapes so a
// brace inside a string value never ends the block. -1 when the text runs out
// before the depth closes (a truncated fragment).
function blockEnd(t, i) {
  let depth = 0, inStr = false, esc = false;
  for (let j = i; j < t.length; j++) {
    const c = t[j];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) return j; }
  }
  return -1;
}
// Every complete outermost JSON object in the mixed text, in order of
// appearance, with its span. A `{` whose balanced slice does not parse (or
// whose depth never closes) is skipped and the scan resumes at the next
// character — a valid object may still start inside it. Multi-line objects
// are collected like single-line ones; no line-boundary assumption anywhere.
function collect(t) {
  const out = [];
  let i = 0;
  while (i < t.length) {
    if (t[i] !== '{') { i++; continue; }
    const end = blockEnd(t, i);
    if (end !== -1) {
      let v;
      try { v = JSON.parse(t.slice(i, end + 1)); } catch { v = undefined; }
      if (isObj(v)) { out.push({ value: v, start: i, end }); i = end + 1; continue; }
    }
    i++;
  }
  return out;
}
// The result object: the last collected object with a top-level `status` key;
// the last collected object when none carries one; null when nothing parsed.
function pickResult(objs) {
  for (let i = objs.length - 1; i >= 0; i--) {
    if (Object.prototype.hasOwnProperty.call(objs[i].value, 'status')) return objs[i];
  }
  return objs.length ? objs[objs.length - 1] : null;
}
// Dotted-path walk from the object's top level only: every segment must be an
// own key of an object. No DFS, no arrays-of-keys shortcuts.
function pathGet(obj, path) {
  let cur = obj;
  for (const seg of path.split('.')) {
    if (!isObj(cur) || !Object.prototype.hasOwnProperty.call(cur, seg)) return { found: false };
    cur = cur[seg];
  }
  return { found: true, value: cur };
}
// True when t holds a `{"`-started fragment that does not parse to
// completion: the brace scan runs out, or the balanced slice is not valid
// JSON. That is a truncated result tail — assert_not_json may not pass over it.
function residualTruncated(t) {
  let i = 0;
  while (i < t.length) {
    if (t[i] !== '{' || t[i + 1] !== '"') { i++; continue; }
    const end = blockEnd(t, i);
    if (end === -1) return true;
    try { JSON.parse(t.slice(i, end + 1)); } catch { return true; }
    i = end + 1;
  }
  return false;
}
const objs = collect(text);
if (mode === 'field') {
  const r = pickResult(objs);
  if (!r) process.exit(0); // nothing parsed: print the empty string
  const hit = pathGet(r.value, key);
  if (!hit.found || hit.value === null) process.exit(0); // missing or null: print the empty string
  process.stdout.write(typeof hit.value === 'string' ? hit.value : JSON.stringify(hit.value));
  process.exit(0);
}
let expected;
try { expected = JSON.parse(expectedRaw); } catch { process.exit(2); }
const result = pickResult(objs);
if (!result) process.exit(1); // no result object: never a pass
const hit = pathGet(result.value, key);
const match = hit.found && eq(hit.value, expected);
if (mode === 'has') process.exit(match ? 0 : 1);
if (mode === 'not_has') {
  // Whole text: a cut-off outer object leaves its inner objects collectable, so
  // the unclosed `{"` can sit BEFORE the picked result, not only after it.
  if (residualTruncated(text)) process.exit(1); // truncated JSON: never a pass
  process.exit(match ? 1 : 0);
}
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
    fail "${4:-assert_json}: result object does not have $2 == $3 (or no JSON parsed)"
  fi
}

assert_not_json() {
  if __json_assert_run "$1" not_has "$2" "$3"; then
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
  else
    fail "${4:-assert_not_json}: result object has $2 == $3 (or no result object / truncated JSON tail)"
  fi
}
