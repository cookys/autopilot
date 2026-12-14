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
# The REAL fleet task show shape: done_when is the counts object {total, checked} — never
# item text — and the item texts live in the done_when_items array (each item's .text).
# Before the fix, done_when won via `o.done_when ?? o.done_when_items` and the counts object
# yielded zero items: a ticket that HAD done_when items was bounced to the foreman.
printf '%s\n' '{"title":"A goal","done_when":{"total":2,"checked":0},"done_when_items":[{"text":"first","seeded_default":true},{"text":"second"}]}' > "$HOME/ticket.json"
timeout 30 bash "$root/scripts/dispatch-ticket.sh" "$id" --dry-run > /dev/null
grep -Fx -- '- first' "$brief"
grep -Fx -- '- second' "$brief"
# Negative control (revert to `o.done_when ?? o.done_when_items` → this goes RED): the
# counts object alone carries no text, so the foreman path must stay the verdict — a
# ticket whose done_when field is only {total,checked} with no done_when_items is NOT
# complete (needs_spec=true, role=foreman).
printf '%s\n' '{"title":"A goal","done_when":{"total":2,"checked":0}}' > "$HOME/ticket.json"
out_nodwi="$(timeout 30 bash "$root/scripts/dispatch-ticket.sh" "$id" --dry-run)"
[[ "$out_nodwi" == *'needs_spec=true'* && "$out_nodwi" == *'role=foreman'* ]]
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
# A REAL run (no --dry-run) of the done-when-complete shape must launch: the fake runner
# touches $HOME/started. Clean the job file and dispatch log first (a real run leaves them; a
# leftover terminal state would exercise the finished-run reading instead of the launch).
rm -f "$HOME/.autopilot/state/dispatch-ticket/$id.md" \
      "${AUTOPILOT_DISPATCH_RUNS_DIR:-$TMPDIR}/dispatch-ticket-$id.json" \
      "${AUTOPILOT_DISPATCH_RUNS_DIR:-$TMPDIR}/dispatch-ticket-$id.dispatch.log"
timeout 30 bash "$root/scripts/dispatch-ticket.sh" "$id" > /dev/null
[ -e "$HOME/started" ]
printf 'PASS dispatch-ticket dry-run and done_when\n'