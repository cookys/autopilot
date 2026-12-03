#!/usr/bin/env bash
# BL-0486: manifest end clamp must not depend on GNU date -d.
# Extracts the three finalize functions and drives them with a BSD-style date
# (rejects -d, accepts -r). Does not run a real dispatch.
. "$(dirname "$0")/lib.sh"

START_EPOCH=1700000000
END_EPOCH=$((START_EPOCH + 1))
EXPECTED="$(python3 -c 'import datetime,sys; print(datetime.datetime.fromtimestamp(int(sys.argv[1]), datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"))' "$END_EPOCH")"

BSD_BIN="$TEST_TMP/bsd-bin"
mkdir -p "$BSD_BIN"
cat > "$BSD_BIN/date" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "${DATE_ATTEMPTS:?}"
for a in "$@"; do
  if [ "$a" = "-d" ]; then
    echo "date: illegal option -- d" >&2
    exit 1
  fi
done
epoch=""
fmt=""
while [ $# -gt 0 ]; do
  case "$1" in
    -u) shift ;;
    -r) epoch="${2:-}"; shift 2 ;;
    +*) fmt="${1#+}"; shift ;;
    *) shift ;;
  esac
done
if [ -n "$epoch" ]; then
  python3 -c 'import datetime,sys; print(datetime.datetime.fromtimestamp(int(sys.argv[1]), datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"))' "$epoch"
  exit 0
fi
case "$fmt" in
  %s) printf '%s\n' "${FAKE_NOW_EPOCH:?}" ;;
  *) printf '2020-01-01T00:00:00Z\n' ;;
esac
EOF
chmod +x "$BSD_BIN/date"

GNU_BIN="$TEST_TMP/gnu-bin"
mkdir -p "$GNU_BIN"
cat > "$GNU_BIN/date" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "${DATE_ATTEMPTS:?}"
epoch=""
fmt=""
mode=""
while [ $# -gt 0 ]; do
  case "$1" in
    -u) shift ;;
    -d)
      mode=gnu
      raw="${2:-}"
      epoch="${raw#@}"
      shift 2
      ;;
    -r)
      # GNU -r is file mtime, not an epoch. A clamp that tries this first is wrong.
      mode=file
      shift 2
      ;;
    +*) fmt="${1#+}"; shift ;;
    *) shift ;;
  esac
done
if [ "$mode" = "file" ]; then
  echo "date: -r is file mtime" >&2
  exit 1
fi
if [ "$mode" = "gnu" ]; then
  python3 -c 'import datetime,sys; print(datetime.datetime.fromtimestamp(int(sys.argv[1]), datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"))' "$epoch"
  exit 0
fi
case "$fmt" in
  %s) printf '%s\n' "${FAKE_NOW_EPOCH:?}" ;;
  *) printf '2020-01-01T00:00:00Z\n' ;;
esac
EOF
chmod +x "$GNU_BIN/date"

extract_fn() { # <script> <fn-name> <out>
  sed -n "/^$2() {/,/^}/p" "$1" > "$3"
  [ -s "$3" ] || fail "extract $2 from $1 produced nothing"
}

write_author_manifest() { AUTHOR_WRITE_CALLED=1; }
write_review_manifest() { REVIEW_WRITE_CALLED=1; }
write_manifest() { HETERO_WRITE_CALLED=1; }

run_one() { # <label> <bin> <setup-fn>
  local label="$1" bin="$2" setup="$3"
  local frag="$TEST_TMP/${label}.fn.sh"
  DATE_ATTEMPTS="$TEST_TMP/${label}.attempts"
  : > "$DATE_ATTEMPTS"
  export DATE_ATTEMPTS FAKE_NOW_EPOCH="$START_EPOCH"
  extract_fn "$REPO_ROOT/scripts/$setup" "$label" "$frag"
  # shellcheck disable=SC1090
  . "$frag"
  PATH="$bin:$PATH" "$label"
}

# --- author ---
AUTHOR_MANIFEST_FILE="$TEST_TMP/author.manifest.json"
AUTHOR_STARTED_EPOCH="$START_EPOCH"
AUTHOR_WRITE_CALLED=0
run_one author_manifest_finalize "$BSD_BIN" dispatch-author.sh
assert_eq "$AUTHOR_MANIFEST_ENDED_EPOCH" "$END_EPOCH" "author clamp epoch is start+1"
assert_eq "$AUTHOR_MANIFEST_ENDED" "$EXPECTED" "author clamp stamp uses BSD date -r"
assert_eq "$AUTHOR_WRITE_CALLED" "1" "author finalize still writes the manifest"
assert_contains "$(cat "$DATE_ATTEMPTS")" "-d @" "author tries GNU date -d before falling back"
assert_contains "$(cat "$DATE_ATTEMPTS")" "-r $END_EPOCH" "author falls back to date -r"

# --- review ---
REVIEW_MANIFEST_FILE="$TEST_TMP/review.manifest.json"
REVIEW_STARTED_EPOCH="$START_EPOCH"
REVIEW_WRITE_CALLED=0
run_one review_manifest_finalize "$BSD_BIN" dispatch-review.sh
assert_eq "$REVIEW_MANIFEST_ENDED_EPOCH" "$END_EPOCH" "review clamp epoch is start+1"
assert_eq "$REVIEW_MANIFEST_ENDED" "$EXPECTED" "review clamp stamp uses BSD date -r"
assert_eq "$REVIEW_WRITE_CALLED" "1" "review finalize still writes the manifest"
assert_contains "$(cat "$DATE_ATTEMPTS")" "-d @" "review tries GNU date -d before falling back"
assert_contains "$(cat "$DATE_ATTEMPTS")" "-r $END_EPOCH" "review falls back to date -r"

# --- hetero ---
MANIFEST_FILE="$TEST_TMP/hetero.manifest.json"
DISPATCH_STARTED_EPOCH="$START_EPOCH"
HETERO_WRITE_CALLED=0
run_one manifest_finalize "$BSD_BIN" dispatch-hetero.sh
assert_eq "$MANIFEST_ENDED_EPOCH" "$END_EPOCH" "hetero clamp epoch is start+1"
assert_eq "$MANIFEST_ENDED_AT" "$EXPECTED" "hetero clamp stamp uses BSD date -r"
assert_eq "$HETERO_WRITE_CALLED" "1" "hetero finalize still writes the manifest"
assert_contains "$(cat "$DATE_ATTEMPTS")" "-d @" "hetero tries GNU date -d before falling back"
assert_contains "$(cat "$DATE_ATTEMPTS")" "-r $END_EPOCH" "hetero falls back to date -r"

# GNU date -d succeeds and must not consult -r (GNU -r is file mtime).
AUTHOR_STARTED_EPOCH="$START_EPOCH"
AUTHOR_WRITE_CALLED=0
run_one author_manifest_finalize "$GNU_BIN" dispatch-author.sh
assert_eq "$AUTHOR_MANIFEST_ENDED" "$EXPECTED" "author GNU date -d still stamps start+1"
assert_not_contains "$(cat "$DATE_ATTEMPTS")" "-r " "author does not call date -r when GNU -d works"

finalize_test
