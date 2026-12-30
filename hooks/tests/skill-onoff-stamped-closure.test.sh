#!/bin/sh
# skill-onoff-stamped-closure.test.sh — BL-0310: the stamped rows bpack, gdorm,
# dcard-v3 and qs-v3 must carry a closure_roots declaration so stamp-prereg's
# closure gate checks that freeze_files covers every file the row reads, and
# stamp --check must stay green for them (re-stamped with the missing files).
set -u
REPO=$(cd "$(dirname "$0")/../.." && pwd)
BASE="$REPO/evals/skill-onoff"
fail() { echo "FAIL: $1" >&2; exit 1; }
clean() { env -i PATH="$PATH" HOME="$HOME" "$@"; }

for r in bpack gdorm dcard-v3 qs-v3; do
  python3 - "$BASE/prereg/$r.json" <<'PY' || fail "$r lacks closure_roots (closure gate never ran for this row)"
import json, sys
d = json.load(open(sys.argv[1]))
assert isinstance(d.get("closure_roots"), list) and d["closure_roots"], "closure_roots missing or empty"
PY
  clean node "$BASE/stamp-prereg.js" --row "$r" --check >/dev/null 2>&1 || fail "stamp --check $r exit $?"
  echo "  $r: closure_roots present, stamp --check ok"
done

# Negative control: dropping a closure file from freeze_files must make the
# closure gate refuse --check (in a throwaway copy; the real tree is untouched).
TMP=$(mktemp -d) || fail "mktemp failed"
trap 'rm -rf "$TMP"' EXIT INT TERM
cp -r "$BASE" "$TMP/skill-onoff"
python3 - "$TMP/skill-onoff/prereg/gdorm.json" <<'PY' || fail "negative-control setup failed"
import json, sys
p = sys.argv[1]
d = json.load(open(p))
d["freeze_files"] = [f for f in d["freeze_files"] if f != "lib/transcript-query.js"]
json.dump(d, open(p, "w"), indent=2, ensure_ascii=False)
open(p, "a").write("\n")
PY
if clean node "$TMP/skill-onoff/stamp-prereg.js" --row gdorm --root "$TMP/skill-onoff" --check >/dev/null 2>&1; then
  fail "negative control: --check passed with lib/transcript-query.js dropped from freeze_files"
fi
echo "  negative control: dropped closure file refused by the gate"
echo "skill-onoff-stamped-closure: ok"
