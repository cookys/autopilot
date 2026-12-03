#!/usr/bin/env bash
# Stub for scripts/dispatch-review.sh used by review-candidate.test.sh. Logs the --model, copies the
# diff file the seat received to $RC_DIFF_DIR/<model>.diff (RO2 parity), and answers per RC_VERDICT:
#   ship (default) -> SHIP-AS-IS, no findings
#   fix            -> FIX-THEN-SHIP with one critical finding
#   resolve        -> BL-0146: answers every prior finding the spec addendum lists as `resolved`
#                     (evidence src/value.txt:1), no new finding; SHIP-AS-IS when the spec lists none
#   resolve_s1     -> as resolve, but only for the ids of seat 1 (`prior:s1.`): the other ids stay unanswered
model=""
diff=""
spec=""

# One relative path under dir. "/" stays a nested provider/model id (opencode-go/x.y).
# "." and ".." segments are traversal and are refused (empty result).
seat_model_file() {
  local id="$1" dir="$2" ext="$3" seg rel=""
  [ -n "$id" ] || return 0
  case "$id" in
    /*|..|../*|*/..|*/../*) return 0 ;;
  esac
  IFS=/ read -ra parts <<< "$id"
  for seg in "${parts[@]}"; do
    case "$seg" in
      ""|.|..) return 0 ;;
    esac
    rel="${rel:+$rel/}$seg"
  done
  printf '%s\n' "$dir/$rel.$ext"
}

while [ "$#" -gt 0 ]; do
  [ "$1" = "--model" ] && model="$2"
  [ "$1" = "--diff-file" ] && diff="$2"
  [ "$1" = "--spec-file" ] && spec="$2"
  shift
done
printf '%s\n' "$model" >> "$RC_LOG"
[ -n "${RC_FAIL_MODEL:-}" ] && [ "$model" = "$RC_FAIL_MODEL" ] && exit 3
if [ -n "${RC_DIFF_DIR:-}" ] && [ -n "$diff" ] && [ -f "$diff" ]; then
  seat_file="$(seat_model_file "$model" "$RC_DIFF_DIR" diff)"
  if [ -n "$seat_file" ]; then
    mkdir -p "$(dirname "$seat_file")"
    cp "$diff" "$seat_file"
  fi
fi
# BL-0146 D4: what the packet around the diff holds (tree listing, delta.diff), kept apart from
# RC_DIFF_DIR whose every file the driver reads as a seat diff.
if [ -n "${RC_PACKET_DIR:-}" ] && [ -n "$diff" ] && [ -f "$diff" ]; then
  pdir="$(dirname "$diff")"
  mkdir -p "$RC_PACKET_DIR"
  for ext in tree delta spec; do
    seat_file="$(seat_model_file "$model" "$RC_PACKET_DIR" "$ext")"
    [ -n "$seat_file" ] || continue
    mkdir -p "$(dirname "$seat_file")"
    case "$ext" in
      tree) [ -d "$pdir/tree" ] && (cd "$pdir/tree" && find . -type f | sort) > "$seat_file" ;;
      delta) [ -f "$pdir/delta.diff" ] && cp "$pdir/delta.diff" "$seat_file" ;;
      spec) [ -f "$pdir/spec.md" ] && cp "$pdir/spec.md" "$seat_file" ;;
    esac
  done
fi
case "${RC_VERDICT:-ship}" in
  resolve|resolve_s1)
    if [ -n "$spec" ] && grep -q '^- \[prior:' "$spec"; then
      RC_MODEL="$model" RC_SPEC="$spec" node -e '
        const fs = require("fs");
        const only = process.env.RC_VERDICT === "resolve_s1" ? "prior:s1." : "";
        const ids = fs.readFileSync(process.env.RC_SPEC, "utf8").split("\n")
          .map((l) => /^- \[([^\]]+)\] \|/.exec(l)).filter(Boolean)
          .flatMap((m) => m[1].split(/,\s*/)).filter((id) => id.startsWith(only));
        const answer = JSON.stringify({ findings: "none", resolutions: ids.map((id) => ({ finding_id: id, status: "resolved", evidence: "src/value.txt:1" })) });
        process.stdout.write(JSON.stringify({ runner: "cc-shim", model: process.env.RC_MODEL, status: "reviewed", verdict: "SHIP-AS-IS", findings: answer,
          no_finding_proof: "checked=src/value.txt hunk; evidence=read diff.patch lines; conclusion=prior findings are gone", raw_log: null, error: null, usage: null }) + "\n");
      '
      exit 0
    fi
    ;;
esac
if [ "${RC_VERDICT:-ship}" = "fix" ]; then
  printf '{"runner":"cc-shim","model":"%s","status":"reviewed","verdict":"FIX-THEN-SHIP","findings":"🔴 [rc-001] src/value.txt:1 planted defect: the value is wrong","no_finding_proof":null,"raw_log":null,"error":null,"usage":null}\n' "$model"
  exit 0
fi
printf '{"runner":"cc-shim","model":"%s","status":"reviewed","verdict":"SHIP-AS-IS","findings":"[]","no_finding_proof":"checked=src/value.txt hunk; evidence=read diff.patch lines; conclusion=change satisfies acceptance","raw_log":null,"error":null,"usage":null}\n' "$model"
