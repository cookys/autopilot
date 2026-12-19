#!/usr/bin/env bash
# Static guard: both worker-run codex exec argvs (primary + model-substitute retry) in
# dispatch-hetero.sh must carry -c shell_environment_policy.inherit=all, else codex filters the
# env and the worker shell never sees FLEET_READ_ONLY_SOCKET. (Fleet-Task 01MA73CHXAB0VNZQSHZX4KK7KC)
set -u
SCRIPT="$(cd "$(dirname "$0")/../.." && pwd)/scripts/dispatch-hetero.sh"
want='-c shell_environment_policy.inherit=all'
# each `"$5" exec --ignore-user-config` argv block spans the next 5 lines
total="$(grep -c '"\$5" exec --ignore-user-config' "$SCRIPT")"
withflag="$(grep -A5 '"\$5" exec --ignore-user-config' "$SCRIPT" | grep -cF -- "$want")"
if [ "$total" -ge 2 ] && [ "$total" = "$withflag" ]; then
  echo "PASS dispatch-hetero codex argv carries inherit=all ($withflag/$total)"; exit 0
fi
echo "FAIL dispatch-hetero codex argv missing inherit=all ($withflag/$total)"; exit 1
