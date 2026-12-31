#!/usr/bin/env bash
# End-time same-second clamp must not depend on GNU `date -d` epoch syntax.
. "$(dirname "$0")/lib.sh"

TEST_NAME="manifest-end-clamp-bsd-date"
REAL_DATE="$(command -v date)"

BSD_BIN="$TEST_TMP/bsd-date-bin"
mkdir -p "$BSD_BIN"
cat > "$BSD_BIN/date" <<EOF
#!/usr/bin/env bash
for a in "\$@"; do
  if [ "\$a" = "-d" ]; then
    echo "date: illegal option -d (BSD date stub)" >&2
    exit 1
  fi
done
case "\$*" in
  '-u +%Y-%m-%dT%H:%M:%SZ') printf '2026-11-21T02:40:00Z\n' ;;
  '+%s') printf '1795228800\n' ;;
  *) exec "$REAL_DATE" "\$@" ;;
esac
EOF
chmod +x "$BSD_BIN/date"

run_finalize_clamp() { # <script> <review|hetero> <out-file>
  local script="$1" kind="$2" out="$3" fn
  if [ "$kind" = review ]; then fn=review_manifest_finalize; else fn=manifest_finalize; fi
  (
    export PATH="$BSD_BIN:$PATH"
    eval "$(sed -n "/^${fn}()/,/^}/p" "$script")"
    write_review_manifest() { printf '%s %s\n' "$REVIEW_MANIFEST_ENDED_EPOCH" "$REVIEW_MANIFEST_ENDED" > "$out"; }
    write_manifest() { printf '%s %s\n' "$MANIFEST_ENDED_EPOCH" "$MANIFEST_ENDED_AT" > "$out"; }
    REVIEW_MANIFEST_FILE="$out.manifest"
    MANIFEST_FILE="$out.manifest"
    REVIEW_STARTED_EPOCH=1795228800
    DISPATCH_STARTED_EPOCH=1795228800
    "$fn"
  ) >/dev/null 2>&1
}

check_pair() { # <label> <script> <kind> <ok|gnu-fail>
  local label="$1" script="$2" kind="$3" mode="$4" out rc
  out="$TEST_TMP/clamp-$kind-$(basename "$script").txt"
  rm -f "$out"
  run_finalize_clamp "$script" "$kind" "$out"
  rc=$?
  if [ "$mode" = ok ]; then
    assert_eq "$rc" "0" "$label: finalize exit code"
    assert_eq "$(cat "$out" 2>/dev/null)" "1795228801 2026-11-21T02:40:01Z" "$label: clamped epoch and UTC ISO match"
  else
    [ "$(cat "$out" 2>/dev/null)" != "1795228801 2026-11-21T02:40:01Z" ]
    assert_eq "$?" "0" "$label: GNU-only clamp must not produce the expected ISO under BSD date"
  fi
}

check_pair "review BSD date" "$REPO_ROOT/scripts/dispatch-review.sh" review ok
check_pair "hetero BSD date" "$REPO_ROOT/scripts/dispatch-hetero.sh" hetero ok

# Negative control: reintroducing `date -u -d` must fail under the -d-refusing stub.
REVIEW_MUT="$TEST_TMP/dispatch-review-gnu-date.sh"
sed_mutant "$REPO_ROOT/scripts/dispatch-review.sh" "$REVIEW_MUT" \
  's|node -e .*"\$REVIEW_MANIFEST_ENDED_EPOCH"|date -u -d "@$REVIEW_MANIFEST_ENDED_EPOCH" +%Y-%m-%dT%H:%M:%SZ|' \
  && check_pair "review GNU-only negative control" "$REVIEW_MUT" review gnu-fail

HETERO_MUT="$TEST_TMP/dispatch-hetero-gnu-date.sh"
sed_mutant "$REPO_ROOT/scripts/dispatch-hetero.sh" "$HETERO_MUT" \
  's|node -e .*"\$MANIFEST_ENDED_EPOCH"|date -u -d "@$MANIFEST_ENDED_EPOCH" +%Y-%m-%dT%H:%M:%SZ|' \
  && check_pair "hetero GNU-only negative control" "$HETERO_MUT" hetero gnu-fail

finalize_test
