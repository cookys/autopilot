#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
sandbox="$(mktemp -d "$root/.dispatch-ticket-test.XXXXXX")"
trap 'rm -rf "$sandbox"' EXIT
export HOME="$sandbox/home" TMPDIR="$sandbox/tmp"
mkdir -p "$HOME" "$TMPDIR"
export AUTOPILOT_FLEET_BIN="$sandbox/fleet" DISPATCH_TICKET_TICKET_RUN="$sandbox/runner" DISPATCH_TICKET_RESOLVE_DISPATCH="$sandbox/resolver"
cat > "$AUTOPILOT_FLEET_BIN" <<'STUB'
#!/usr/bin/env bash
cat "$HOME/ticket.json"
STUB
cat > "$DISPATCH_TICKET_RESOLVE_DISPATCH" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' '{"model":"test-seat"}'
STUB
cat > "$DISPATCH_TICKET_TICKET_RUN" <<'STUB'
#!/usr/bin/env bash
touch "$HOME/started"
STUB
chmod +x "$AUTOPILOT_FLEET_BIN" "$DISPATCH_TICKET_TICKET_RUN"
id=01M9RGEMT45SDZMXAA0STQQ20C
brief="$HOME/.autopilot/state/dispatch-ticket/$id.md.dry"
printf '%s\n' '{"title":"A goal","done_when":{"items":["first","second"]}}' > "$HOME/ticket.json"
out="$(timeout 30 bash "$root/scripts/dispatch-ticket.sh" "$id" --dry-run)"
[[ "$out" == *"$brief"* && "$out" == *'would run:'* ]]
[[ ! -e "$HOME/started" ]]
grep -Fx -- '- first' "$brief"
grep -Fx -- '- second' "$brief"
grep -Fx 'Engine: test-seat' "$brief"
! grep -Fx -- '- missing' "$brief"
printf '%s\n' '{"title":"A goal","done_when":["array item"]}' > "$HOME/ticket.json"
timeout 30 bash "$root/scripts/dispatch-ticket.sh" "$id" --dry-run > /dev/null
grep -Fx -- '- array item' "$brief"
! grep -Fx -- '- first' "$brief"
# Missing done_when → the foreman path: role=foreman on the output line, the foreman
# brief header, and the foreman branch. (A needs_spec ticket is never bounced.)
id2=01M9RGEMT45SDZMXAA0STQQ21C
brief2="$HOME/.autopilot/state/dispatch-ticket/$id2.md.dry"
printf '%s\n' '{"title":"A goal","done_when":[]}' > "$HOME/ticket.json"
out2="$(timeout 30 bash "$root/scripts/dispatch-ticket.sh" "$id2" --dry-run)"
[[ "$out2" == *'role=foreman'* && "$out2" == *'needs_spec=true'* ]]
grep -Fx 'Role: foreman' "$brief2"
grep -Fx '## 先補齊驗收條件寫回單上，再交本機實作' "$brief2"
[[ "$out2" == *"--branch foreman/"* ]]
printf 'PASS dispatch-ticket dry-run and done_when\n'