#!/bin/bash
# HARD-FAIL STUB (lane-pipe-cutover u1, plan project/plans/2026-12-19-lane-pipe-cutover.md §2/§4):
# the watch-death supervisor is retired with the resident owner. The shared water-level round
# (scripts/dispatch-refill.sh --target N) is STRICTLY single shot — no watch process, no sleep
# loop, nothing to restart: the next timer sweep or the finished-row hook picks the seat back
# up. No forwarding, no state read or write: rc 2, pointing at the replacement. u5 deletes it
# after the caller audit finds none.
echo "queue-owner-sup: retired with the resident owner (lane-pipe-cutover u1) — the shared refill round scripts/dispatch-refill.sh --target N is single shot; there is no watch to supervise" >&2
exit 2
