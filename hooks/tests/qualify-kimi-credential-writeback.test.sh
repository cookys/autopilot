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

echo "qualify-kimi-credential-writeback: $pass passed, $fail failed"
[ "$fail" = 0 ] || fail "$fail case(s) failed (see FAIL: lines above)"
finalize_test
