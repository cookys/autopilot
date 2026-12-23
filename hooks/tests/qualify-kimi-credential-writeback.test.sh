#!/usr/bin/env bash
# qualify_stage_credential must NOT stage a kimi account login: a path under
# .kimi-code/credentials/ or .kimi-code/oauth/ is refused in both plan and
# execute (non-zero, the cleanroom-launch.sh reason, no copy, original
# untouched). A negative control (mutant dropping the guard) must turn the
# copy cases red. Fake strings only; never a real credential.
set -u
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
source "$REPO/hooks/tests/lib.sh"
LIB="$REPO/scripts/lib/qualify-stage-credentials.sh"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
pass=0; fail=0
chk() { if [ "$1" = 0 ]; then pass=$((pass+1)); echo "PASS: $2"; else fail=$((fail+1)); echo "FAIL: $2"; fi; }

# cases <lib> <tag>: prints "cred-plan=.. cred-exec=.. oauth-plan=.. oauth-exec=.."
# (0 = refused, nothing staged, original unchanged, message cites login-copies.md)
cases() {
  local lib="$1" w="$T/c-$2" kind sub f rc out before after
  mkdir -p "$w/real/.kimi-code/credentials" "$w/real/.kimi-code/oauth" "$w/stage/.kimi-code"
  printf 'FAKE-KIMI-CREDENTIAL-NOT-REAL\n' >"$w/real/.kimi-code/credentials/kimi-code.json"
  printf 'FAKE-KIMI-OAUTH-NOT-REAL\n' >"$w/real/.kimi-code/oauth/kimi-code"
  local res=""
  for kind in cred oauth; do
    case "$kind" in
      cred) sub=credentials; f=kimi-code.json ;;
      oauth) sub=oauth; f=kimi-code ;;
    esac
    for mode in plan execute; do
      before="$(sha256sum -- "$w/real/.kimi-code/$sub/$f" | awk '{print $1}')"
      out="$( ( source "$lib"; qualify_stage_credential "$w/stage/.kimi-code/$sub/$f" "$w/real/.kimi-code/$sub/$f" "$mode" ) 2>&1 )"; rc=$?
      after="$(sha256sum -- "$w/real/.kimi-code/$sub/$f" | awk '{print $1}')"
      [ "$rc" -ne 0 ] && [ ! -e "$w/stage/.kimi-code/$sub/$f" ] && [ ! -e "$w/stage/.kimi-code/$sub/$f.source.sha256" ] \
        && [ "$before" = "$after" ] && printf '%s' "$out" | grep -q 'login-copies.md' \
        && printf '%s' "$out" | grep -q 'kimi 帳號登入的副本可能弄失效正本'
      res="$res $kind-$mode=$?"
    done
  done
  echo "$res"
}

good="$(cases "$LIB" good)"
for k in cred-plan cred-execute oauth-plan oauth-execute; do
  case "$good" in *" $k=0"*) chk 0 "($k) kimi account login refused, nothing staged, original unchanged" ;;
    *) chk 1 "($k) kimi account login not refused as specified [$good]" ;; esac
done

# Relative .kimi-code paths (no leading slash) must be refused too: the guard
# matches "/$real_file", so `.kimi-code/credentials/...` and
# `.kimi-code/oauth/...` cannot slip past by being relative.
rel_cases() {
  local lib="$1" w="$T/r-$2" kind sub f rc out before after
  mkdir -p "$w/.kimi-code/credentials" "$w/.kimi-code/oauth" "$w/stage/.kimi-code"
  printf 'FAKE-KIMI-CREDENTIAL-NOT-REAL\n' >"$w/.kimi-code/credentials/kimi-code.json"
  printf 'FAKE-KIMI-OAUTH-NOT-REAL\n' >"$w/.kimi-code/oauth/kimi-code"
  local res=""
  for kind in cred oauth; do
    case "$kind" in
      cred) sub=credentials; f=kimi-code.json ;;
      oauth) sub=oauth; f=kimi-code ;;
    esac
    for mode in plan execute; do
      before="$(sha256sum -- "$w/.kimi-code/$sub/$f" | awk '{print $1}')"
      out="$( ( cd "$w" && source "$lib"; qualify_stage_credential "stage/.kimi-code/$sub/$f" ".kimi-code/$sub/$f" "$mode" ) 2>&1 )"; rc=$?
      after="$(sha256sum -- "$w/.kimi-code/$sub/$f" | awk '{print $1}')"
      [ "$rc" -ne 0 ] && [ ! -e "$w/stage/.kimi-code/$sub/$f" ] && [ ! -e "$w/stage/.kimi-code/$sub/$f.source.sha256" ] \
        && [ "$before" = "$after" ] && printf '%s' "$out" | grep -q 'login-copies.md' \
        && printf '%s' "$out" | grep -q 'kimi 帳號登入的副本可能弄失效正本'
      res="$res $kind-$mode=$?"
    done
  done
  echo "$res"
}

good_rel="$(rel_cases "$LIB" good)"
for k in cred-plan cred-execute oauth-plan oauth-execute; do
  case "$good_rel" in *" $k=0"*) chk 0 "relative ($k) kimi account login refused, nothing staged, original unchanged" ;;
    *) chk 1 "relative ($k) kimi account login not refused as specified [$good_rel]" ;; esac
done

# Missing source: return 0 and print nothing, even on a kimi login path —
# API-key-only hosts have no such files and recipes call unconditionally.
# The existence check must therefore run before the refusal guard.
missing_cases() {
  local lib="$1" w="$T/m-$2" rc out form mode
  mkdir -p "$w/stage"
  local res=""
  for form in abs rel; do
    for mode in plan execute; do
      case "$form" in
        abs) out="$( ( source "$lib"; qualify_stage_credential "$w/stage/.kimi-code/credentials/kimi-code.json" "$w/.kimi-code/credentials/kimi-code.json" "$mode" ) 2>&1 )"; rc=$? ;;
        rel) out="$( ( cd "$w" && source "$lib"; qualify_stage_credential "stage/.kimi-code/oauth/kimi-code" ".kimi-code/oauth/kimi-code" "$mode" ) 2>&1 )"; rc=$? ;;
      esac
      [ "$rc" = 0 ] && [ -z "$out" ] && [ ! -e "$w/stage/.kimi-code/credentials/kimi-code.json" ] && [ ! -e "$w/stage/.kimi-code/oauth/kimi-code" ]
      res="$res $form-$mode=$?"
    done
  done
  echo "$res"
}

good_missing="$(missing_cases "$LIB" good)"
for k in abs-plan abs-execute rel-plan rel-execute; do
  case "$good_missing" in *" $k=0"*) chk 0 "missing source ($k) returns 0 silently, nothing staged" ;;
    *) chk 1 "missing source ($k) not silent 0 [$good_missing]" ;; esac
done

# Identity/config kimi files still stage (qualify_stage_identity unchanged).
( source "$LIB"; printf 'FAKE-CONFIG\n' >"$T/id-real.toml"; qualify_stage_identity "$T/id-staged.toml" "$T/id-real.toml" ) \
  && [ "$(cat "$T/id-staged.toml")" = FAKE-CONFIG ]; chk $? "kimi config.toml still stages via qualify_stage_identity"

# Negative control: dropping the guard must let execute copy the login (red).
FN='/^qualify_stage_credential() {/,/^}/'
sed_mutant "$LIB" "$T/lib-noguard.sh" "$FN"'s/\*\/\.kimi-code\/credentials\/\*|\*\/\.kimi-code\/oauth\/\*/ZZZ-never-matches/' \
  || chk 1 "negative-control mutant did not apply"
mut="$(cases "$T/lib-noguard.sh" noguard)"
case "$mut" in *" cred-execute=1"*|*" oauth-execute=1"*) chk 0 "negative control: guard dropped => execute copies kimi login (red) [$mut]" ;;
  *) chk 1 "negative control: guard dropped but kimi login still refused [$mut]" ;; esac

# Negative control: reverting to the old guard (case on "$real_file" before
# the existence check) must turn the relative-path and missing-source cases red.
sed_mutant "$LIB" "$T/lib-oldpattern.sh" "$FN"'s/case "\/$real_file" in/case "$real_file" in/' \
  || chk 1 "old-pattern mutant did not apply"
mut_rel="$(rel_cases "$T/lib-oldpattern.sh" oldpattern)"
case "$mut_rel" in *" cred-execute=1"*|*" oauth-execute=1"*) chk 0 "negative control: old case pattern => relative kimi login copied (red) [$mut_rel]" ;;
  *) chk 1 "negative control: old case pattern but relative kimi login still refused [$mut_rel]" ;; esac

# Negative control: neutralising the early existence check (the old order ran
# the refusal guard first) must turn the missing-source cases red.
sed_mutant "$LIB" "$T/lib-noearly.sh" "$FN"'s/if \[ ! -f "\$real_file" \]; then/if [ ! -f "$real_file" ] \&\& [ "$real_file" = "__never__" ]; then/' \
  || chk 1 "no-early-existence-check mutant did not apply"
mut_missing="$(missing_cases "$T/lib-noearly.sh" noearly)"
case "$mut_missing" in *" abs-plan=1"*|*" abs-execute=1"*) chk 0 "negative control: existence check after refusal guard => missing source refused (red) [$mut_missing]" ;;
  *) chk 1 "negative control: existence check after refusal guard but missing source still silent 0 [$mut_missing]" ;; esac

echo "qualify-kimi-credential-writeback: $pass passed, $fail failed"
[ "$fail" = 0 ] || fail "$fail case(s) failed (see FAIL: lines above)"
finalize_test
