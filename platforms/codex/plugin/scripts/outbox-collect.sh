#!/usr/bin/env bash
# outbox-collect.sh — main-line collector for the sandbox outbox (plan 2026-12-19-sandbox-outbox.md
# P1, Fleet-Task 01MA7EBAFSQSQH32QBSQSS1MKT).
#
# dispatch-hetero.sh --sandbox bwrap creates <dispatch state root>/outbox/<ticket>/<dispatch-id>/
# (0700, outside the sandbox) and binds ONLY that leaf writable into the worker as
# AUTOPILOT_OUTBOX, so a sandboxed local engine's readback survives the lane's reap. This script
# collects it after the lane ends:
#
#   scripts/outbox-collect.sh <ticket> [--dest DIR]
#
#   <ticket>    26-character ULID. Only that ticket's outbox leaves are touched.
#   --dest DIR  where collected files land (default: $AUTOPILOT_OUTBOX_COLLECT_DEST when set,
#               else <state root>/collected/<ticket>/ — under the state root, same
#               filesystem. Never a hardcoded host path.)
#
# Per dispatch leaf directory, in order:
#   1. comments.jsonl (when present) is posted through `fleet task comment <ticket> <text>`; each
#      line is one JSON object {"dispatch_id","seq","text"}; posted lines are recorded in
#      <dest>/posted.tsv keyed by dispatch-id + seq, so a re-run never posts the same line twice.
#      comments.jsonl is NOT copied as a collected file: its content lives on as posted comments.
#      It is stat-checked first (regular file, not a symlink, nlink=1 — grok g1 finding 3) and the
#      whole leaf's reject pass runs BEFORE any line is read or posted, so a rejected leaf leaks
#      no line text and posts nothing. A dispatch_id containing CR/LF/TAB is rejected (finding 4);
#      a text newline passes through as ONE argv (quoted), never split into two comments.
#   2. every other REGULAR file is copied to <dest>/<dispatch-id>/, sha256 compared, and the
#      source deleted ONLY after the hashes match (a mismatch keeps the source and exits 4).
#
# Untrusted input rules (plan 三家共識 §4): the leaf's CONTENTS are data the sandbox wrote.
# Only regular files are collected — a symlink, device/fifo/socket, hardlink (nlink > 1), or any
# path under a nested `.git` is REJECTED with one stderr line and left in place (never followed,
# never copied, never executed, never sourced). EVERY symlink rejects the whole leaf, directories
# included (`-L` is tested before `-d`; grok g1 finding 2 — a directory symlink never reaches
# the copy pass). File count and total size are capped (defaults 200 files / 50 MiB per leaf;
# $AUTOPILOT_OUTBOX_COLLECT_MAX_FILES / $AUTOPILOT_OUTBOX_COLLECT_MAX_BYTES); over the cap the
# leaf is rejected whole (exit 3) with its files left in place. An empty leaf is left untouched.
# No TTL: uncollected leaves are residue the sweep lists, never auto-deleted.
#
# Secret scan (grok g1 finding 7): report bytes and comment text are untrusted too — before any
# copy and before any post, the leaf's file contents are scanned with the repo's shared
# scripts/lib/outbound-secret-scan.js rules (private-key blocks, token assignments, service
# token prefixes). One hit rejects the WHOLE leaf (exit 3, source kept, nothing posted).
#
# Exit: 0 collected (or nothing to collect); 2 usage; 3 a leaf was rejected (over cap / untrusted
# entry / secret hit); 4 a sha256 mismatch kept a file; 5 a comment failed to post (lines not
# recorded as posted, so the next run retries them).
#
# Mirrored to platforms/codex/plugin/scripts/outbox-collect.sh. Test:
# hooks/tests/sandbox-outbox.test.sh.

set -uo pipefail

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
# shellcheck source=lib/repo-identity.sh
[ -r "$SELF_DIR/lib/repo-identity.sh" ] && . "$SELF_DIR/lib/repo-identity.sh" || true
# The state root comes from the same place dispatch-hetero.sh's runs dir comes from
# (scripts/lib/runtime-paths.js); the fast-root rewrite (lib/fast-tmp.sh) keeps it off the tmp
# top level under the production rails, exactly like the outbox itself.
[ -r "$SELF_DIR/lib/fast-tmp.sh" ] && . "$SELF_DIR/lib/fast-tmp.sh" && autopilot_fast_tmp_default || true

FLEET="${AUTOPILOT_FLEET_BIN:-${FLEET_BIN:-fleet}}"
MAX_FILES="${AUTOPILOT_OUTBOX_COLLECT_MAX_FILES:-200}"
MAX_BYTES="${AUTOPILOT_OUTBOX_COLLECT_MAX_BYTES:-52428800}"   # 50 MiB per leaf
COMMENT_MAX_BYTES=3900   # fleet accepts at most 4,000 bytes; stay under with the key line
TASK_ID_RE='^[0-9A-HJKMNP-TV-Z]{26}$'

_json_escape() { printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' | tr '\000-\037' ' '; }

# One comments.jsonl line -> "dispatch_id<TAB>seq<TAB>text" on stdout (TAB-separated, text last so
# embedded TABs survive), or NOTHING (parse failure / wrong field types / a field missing) with
# rc 0, or NOTHING with rc 3 when dispatch_id carries CR/LF/TAB (grok g1 finding 4: such an id
# would corrupt the posted.tsv dedupe key — it must be reported as a failed leaf, never parsed
# into a key, and the line text must never reach stderr). One node process per line: the
# collector is main-line, run by hand or by the readback loop, not a hot path. seq is emitted
# as-is (numbers never contain TAB). Text keeps its newlines: the caller passes them through as
# ONE argv (finding 4), so no newline check on text here.
comment_line_json() {
  printf '%s' "$1" | node -e '
let d = "";
process.stdin.on("data", c => d += c).on("end", () => {
  let o;
  try { o = JSON.parse(d); } catch { process.exit(0); }
  if (!o || typeof o !== "object") process.exit(0);
  const di = o.dispatch_id, sq = o.seq, tx = o.text;
  if (typeof di !== "string" || !di || typeof sq !== "number" || typeof tx !== "string") process.exit(0);
  if (/[\r\n\t]/.test(di)) process.exit(3);
  process.stdout.write(di + "\t" + String(sq) + "\t" + tx);
});' 2>/dev/null
}

# Byte cap on ONE comment (grok g1 finding 5: fleet counts BYTES and the text may be multi-byte;
# `cut -c` counts characters, so a multibyte body clipped by characters still exceeds the limit).
# dd slices whole bytes: a count past the file length simply copies the whole input.
comment_clip_bytes() {
  local s="$1" n
  n="$(printf '%s' "$s" | wc -c | tr -d ' ')"
  [ "$n" -le "$COMMENT_MAX_BYTES" ] && { printf '%s' "$s"; return 0; }
  printf '%s' "$s" | LC_ALL=C dd bs=1 count="$COMMENT_MAX_BYTES" status=none 2>/dev/null
}

# Secret scan (grok g1 finding 7): the leaf's bytes are untrusted like its entries. Scans the
# leaf's files with the repo's shared outbound-secret-scan rules (private-key blocks, token
# assignments, service token prefixes) BEFORE anything is copied or posted.
#   leaf_secret_scan <file>... -> rc 0 clean; rc 1 a hit (categories on stdout, never the text);
#   rc 2 the scanner is unavailable (no node / no lib) — the caller treats "cannot scan" as a
#   reject: an unscannable leaf is not collected, same degrade-down as an over-cap leaf.
# Only files the leaf pass already cleared (regular, not a symlink, nlink=1) are passed in.
# The scanner CLI has NO `--` option (a `--` argument is read as a file named "--"), so a
# dash-leading leaf filename is passed through as-is: the scan is one file per call and the
# name never reaches a shell word-split.
leaf_secret_scan() {
  local scan="$SELF_DIR/lib/outbound-secret-scan.js" f out rc
  [ -r "$scan" ] || return 2
  command -v node >/dev/null 2>&1 || return 2
  for f in "$@"; do
    [ -f "$f" ] && [ ! -L "$f" ] || continue
    # Capture stdout AND the scanner's rc separately: `$?` right after the assignment is the
    # pipeline's rc (tail), not node's. tail -n 1 keeps only the categories line (never a hit).
    out="$(node "$scan" "$f" 2>/dev/null | tail -n 1)"
    rc=$?
    [ "$rc" -eq 2 ] && return 2          # the scanner failed on this file: cannot scan
    if [ -n "$out" ]; then printf '%s' "$out"; return 1; fi
  done
  return 0
}

die() { echo "outbox-collect: $*" >&2; exit 2; }

TICKET=""
DEST=""
while [ $# -gt 0 ]; do
  case "$1" in
    --dest) [ $# -ge 2 ] || die "--dest needs a directory"; DEST="$2"; shift 2 ;;
    --dest=*) DEST="${1#--dest=}"; shift ;;
    -*) die "unknown argument: $1 (usage: outbox-collect.sh <ticket> [--dest DIR])" ;;
    *)  [ -n "$TICKET" ] && die "one ticket per call (got $TICKET and $1)"; TICKET="$1"; shift ;;
  esac
done
[ -n "$TICKET" ] || die "usage: outbox-collect.sh <ticket> [--dest DIR]"
[[ "$TICKET" =~ $TASK_ID_RE ]] || die "ticket must be a 26-character ULID (got: $TICKET)"

# The dispatch state root: the runs dir dispatch-hetero.sh writes manifests to (AUTOPILOT_DISPATCH_RUNS_DIR
# wins, else the rail-resolved runs dir). Empty = no state root = nothing to collect.
OUTBOX_ROOT=""
if [ -n "${AUTOPILOT_DISPATCH_RUNS_DIR:-}" ] && [ -d "${AUTOPILOT_DISPATCH_RUNS_DIR}/outbox/$TICKET" ]; then
  OUTBOX_ROOT="${AUTOPILOT_DISPATCH_RUNS_DIR}/outbox/$TICKET"
elif declare -F runs_dir_ensure >/dev/null 2>&1 && runs_dir_ensure && [ -n "${RUNS_DIR_ENSURED:-}" ] && [ -d "$RUNS_DIR_ENSURED/outbox/$TICKET" ]; then
  OUTBOX_ROOT="$RUNS_DIR_ENSURED/outbox/$TICKET"
fi
if [ -z "$OUTBOX_ROOT" ]; then
  echo "{\"ticket\":\"$TICKET\",\"collected\":0,\"rejected\":0,\"sha_mismatch\":0,\"comments_posted\":0,\"comments_failed\":0,\"dest\":\"${DEST:-}\",\"note\":\"no outbox for this ticket\"}"
  exit 0
fi

if [ -z "$DEST" ]; then
  DEST="${AUTOPILOT_OUTBOX_COLLECT_DEST:-}"
fi
if [ -z "$DEST" ]; then
  # Default: <state root>/collected/<ticket> — UNDER the state root (grok g1 finding 6: the
  # runs-dir sibling put reports outside the root P1 defines), same filesystem as the outbox.
  _state_root="${OUTBOX_ROOT%/outbox/$TICKET}"
  DEST="$_state_root/collected/$TICKET"
fi
mkdir -p -- "$DEST" || die "cannot create dest $DEST"

POSTED_FILE="$DEST/posted.tsv"
touch -- "$POSTED_FILE" || die "cannot write $POSTED_FILE"

# posted <dispatch-id> <seq> — is this line already posted? (posted.tsv lines are
# "<dispatch-id>\t<seq>\t<posted-at>"; ids are ULIDs/hetero-<epoch>-<pid>-<hex>, so the key is
# grep-safe after escaping the regex metacharacters.)
posted() {
  local key
  key="$(printf '%s\t%s' "$1" "$2" | sed 's/[][\.*^$/(){}?+|]/\\&/g')"
  grep -q "^${key}	" -- "$POSTED_FILE" 2>/dev/null
}
mark_posted() {
  printf '%s\t%s\t%s\n' "$1" "$2" "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" >> "$POSTED_FILE"
}

collected=0; rejected=0; sha_mismatch=0; comments_posted=0; comments_failed=0

# collect_leaf <dispatch-id> <leaf-dir>
collect_leaf() {
  local rid="$1" leaf="$2"
  local f rel dst sum dst_sum nlink size cats
  local n_files=0 n_bytes=0 leaf_reject=0 comments_failed_leaf=0 secret_reject=0
  local cj_untrusted=0 cj_ok=0 cj="$leaf/comments.jsonl"

  # Pass 1 — walk the leaf ONCE (find -print0, sorted) and reject it WHOLE when anything is
  # untrusted or over cap: NOTHING is copied, posted or deleted before this pass finishes
  # (grok g1 findings 2, 3, 7: comments.jsonl content must never be read or posted from a leaf
  # that is about to be rejected, and no line text may reach stderr).
  local -a entries=() scan_files=()
  while IFS= read -r -d '' f; do entries+=("$f"); done < <(find "$leaf" -depth -print0 2>/dev/null | LC_ALL=C sort -z)

  for f in "${entries[@]+"${entries[@]}"}"; do
    rel="${f#$leaf/}"
    case "/$rel/" in
      */.git/*) echo "outbox-collect: rejected $f: nested .git path" >&2; leaf_reject=1 ;;
    esac
    # Symlink check FIRST (grok g1 finding 2: `-d` follows links, so a directory symlink used to
    # `continue` past the reject — the leaf's regular files then got copied and the source
    # deleted). EVERY symlink rejects the whole leaf, directory symlinks included.
    if [ -L "$f" ]; then echo "outbox-collect: rejected $f: symlink" >&2; leaf_reject=1; continue; fi
    [ -d "$f" ] && continue
    # Untrusted content: regular files only. A device/fifo/socket or hardlink is rejected: never
    # followed, never copied, left in place. (NOTE: `[ ! -F x ]` is unreliable on some bash
    # builds — "unary operator expected" — so the positive `-f` form is used.)
    if [ ! -f "$f" ]; then echo "outbox-collect: rejected $f: not a regular file" >&2; leaf_reject=1; continue; fi
    nlink="$(stat -c %h -- "$f" 2>/dev/null || echo 1)"
    if [ "$nlink" -gt 1 ] 2>/dev/null; then echo "outbox-collect: rejected $f: hardlink (nlink=$nlink)" >&2; leaf_reject=1; continue; fi
    if [ "$rel" = "comments.jsonl" ]; then
      # comments.jsonl is not collected; it is posted (pass 2). A comments.jsonl that failed
      # ANY of the checks above rejects the leaf whole: its lines are never read (finding 3).
      cj_ok=1
      continue
    fi
    n_files=$((n_files + 1))
    size="$(stat -c %s -- "$f" 2>/dev/null || echo 0)"
    n_bytes=$((n_bytes + size))
    scan_files+=("$f")
  done
  # comments.jsonl existence was decided by the walk above: present and cleared by every check.
  if [ -e "$cj" ] || [ -L "$cj" ]; then
    [ "$cj_ok" -eq 1 ] || { cj_untrusted=1; echo "outbox-collect: rejected $cj: not a plain file (symlink, hardlink or non-regular)" >&2; }
  fi
  if [ "$n_files" -gt "$MAX_FILES" ]; then
    echo "outbox-collect: rejected $leaf: $n_files files over cap $MAX_FILES" >&2
    rejected=$((rejected + 1)); return 0
  fi
  if [ "$n_bytes" -gt "$MAX_BYTES" ]; then
    echo "outbox-collect: rejected $leaf: $n_bytes bytes over cap $MAX_BYTES" >&2
    rejected=$((rejected + 1)); return 0
  fi
  if [ "$leaf_reject" -eq 1 ] || [ "$cj_untrusted" -eq 1 ]; then
    echo "outbox-collect: rejected $leaf: contains an untrusted entry" >&2
    rejected=$((rejected + 1)); return 0
  fi

  # Secret scan (grok g1 finding 7): collected files AND the comment lines, before anything is
  # copied or posted. A hit (or an unusable scanner) rejects the WHOLE leaf: source kept,
  # nothing posted. The scan of comments.jsonl sees the raw lines, so a token inside comment
  # text is caught before any of it goes to fleet.
  local scan_rc=0
  if [ "${#scan_files[@]}" -gt 0 ]; then
    cats="$(leaf_secret_scan "${scan_files[@]}")"
    scan_rc=$?
    if [ "$scan_rc" -eq 1 ]; then
      echo "outbox-collect: rejected $leaf: secret pattern in collected files ($cats)" >&2
      secret_reject=1
    elif [ "$scan_rc" -eq 2 ]; then
      echo "outbox-collect: rejected $leaf: secret scanner unavailable" >&2
      secret_reject=1
    fi
  fi
  if [ "$secret_reject" -eq 0 ] && [ "$cj_ok" -eq 1 ]; then
    cats="$(leaf_secret_scan "$cj")"
    scan_rc=$?
    if [ "$scan_rc" -eq 1 ]; then
      echo "outbox-collect: rejected $leaf: secret pattern in comments ($cats)" >&2
      secret_reject=1
    elif [ "$scan_rc" -eq 2 ]; then
      echo "outbox-collect: rejected $leaf: secret scanner unavailable" >&2
      secret_reject=1
    fi
  fi
  if [ "$secret_reject" -eq 1 ]; then
    rejected=$((rejected + 1)); return 0
  fi

  # Pass 2 — comments.jsonl (only after the whole leaf passed pass 1): post each unposted line.
  # Dedupe key: dispatch-id + seq (posted.tsv under DEST). A bad line, a CR/LF/TAB dispatch_id
  # or a node failure sets comments_failed_leaf: the file is KEPT for the next run (finding 4)
  # and the line's raw text is NEVER echoed (finding 3: it is untrusted input).
  local line obj dispatch_id seq text body rc
  if [ "$cj_ok" -eq 1 ]; then
    while IFS= read -r line; do
      [ -n "$line" ] || continue
      obj="$(comment_line_json "$line")"
      rc=$?   # rc 3 = dispatch_id carried CR/LF/TAB (finding 4); anything else non-zero or an
              # empty obj = bad JSON / wrong field types / node failure. All are "unusable line".
      if [ "$rc" -ne 0 ] || [ -z "$obj" ]; then
        echo "outbox-collect: comments.jsonl has an unusable line (bad JSON, bad dispatch_id with CR/LF/TAB, or node failure) — leaf kept for retry" >&2
        comments_failed=$((comments_failed + 1))
        comments_failed_leaf=1
        continue
      fi
      # obj is "<dispatch_id>\t<seq>\t<text>" (text last: embedded TABs survive).
      dispatch_id="${obj%%	*}"
      obj="${obj#*	}"
      seq="${obj%%	*}"
      text="${obj#*	}"
      if posted "$dispatch_id" "$seq"; then continue; fi
      # One comment per line, keyed for idempotent readback (fleet has no write idempotency key).
      # The text (newlines included) goes as ONE quoted argv (finding 4), never split.
      body="[sandbox outbox $dispatch_id seq=$seq] $text"
      body="$(comment_clip_bytes "$body")"
      if timeout 15 "$FLEET" task comment "$TICKET" "$body" >/dev/null 2>&1; then
        mark_posted "$dispatch_id" "$seq"
        comments_posted=$((comments_posted + 1))
      else
        echo "outbox-collect: comment failed (dispatch $dispatch_id seq $seq) — line kept for retry" >&2
        comments_failed=$((comments_failed + 1))
        comments_failed_leaf=1
      fi
    done < "$cj"
  fi

  # Copy + verify + delete, one file at a time. The source is deleted ONLY after the sha256 match.
  for f in "${entries[@]+"${entries[@]}"}"; do
    rel="${f#$leaf/}"
    [ "$rel" = "comments.jsonl" ] && continue
    [ -f "$f" ] && [ ! -L "$f" ] || continue
    dst="$DEST/$rid/$rel"
    mkdir -p -- "$(dirname -- "$dst")" || { echo "outbox-collect: cannot create $(dirname -- "$dst")" >&2; sha_mismatch=$((sha_mismatch + 1)); continue; }
    if ! cp -- "$f" "$dst" 2>/dev/null; then echo "outbox-collect: copy failed: $f" >&2; sha_mismatch=$((sha_mismatch + 1)); continue; fi
    sum="$(sha256sum -- "$f" 2>/dev/null | cut -d' ' -f1)"
    dst_sum="$(sha256sum -- "$dst" 2>/dev/null | cut -d' ' -f1)"
    if [ -z "$sum" ] || [ "$sum" != "$dst_sum" ]; then
      echo "outbox-collect: sha256 mismatch for $f — source kept" >&2
      sha_mismatch=$((sha_mismatch + 1)); continue
    fi
    rm -f -- "$f" || { echo "outbox-collect: could not delete collected $f" >&2; continue; }
    collected=$((collected + 1))
  done

  # comments.jsonl: delete only when every line posted AND the leaf was not rejected above;
  # a failed or unusable line keeps the file so the next run retries it (the posted.tsv keys
  # make the retry safe: posted lines are skipped).
  if [ -f "$cj" ] && [ ! -L "$cj" ] && [ "$comments_failed_leaf" -eq 0 ]; then
    rm -f -- "$cj" 2>/dev/null || true
  fi

  # Remove the leaf dir only when it is now empty (a rejected leaf keeps everything).
  rmdir -- "$leaf" 2>/dev/null || true
  return 0
}

# Iterate the ticket's dispatch leaves. Only directories directly under the ticket dir.
if [ ! -d "$OUTBOX_ROOT" ]; then
  echo "{\"ticket\":\"$TICKET\",\"collected\":0,\"rejected\":0,\"sha_mismatch\":0,\"comments_posted\":0,\"comments_failed\":0,\"dest\":\"$DEST\",\"note\":\"no outbox for this ticket\"}"
  exit 0
fi

shopt -s nullglob
for leaf in "$OUTBOX_ROOT"/*/; do
  leaf="${leaf%/}"
  rid="$(basename -- "$leaf")"
  case "$rid" in
    ''|.|..|*/*) continue ;;
  esac
  collect_leaf "$rid" "$leaf"
done
shopt -u nullglob

# Audit: one JSON line.
printf '{"ticket":"%s","dest":"%s","collected":%s,"rejected":%s,"sha_mismatch":%s,"comments_posted":%s,"comments_failed":%s}\n' \
  "$TICKET" "$(_json_escape "$DEST")" "$collected" "$rejected" "$sha_mismatch" "$comments_posted" "$comments_failed"

rc=0
[ "$rejected" -gt 0 ] && rc=3
[ "$sha_mismatch" -gt 0 ] && rc=4
[ "$comments_failed" -gt 0 ] && rc=5
exit "$rc"