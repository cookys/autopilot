#!/usr/bin/env bash
# HARD-FAIL STUB (lane-pipe-cutover u1, plan project/plans/2026-12-19-lane-pipe-cutover.md §2/§7):
# the quota state machine this script used to own (flock + inotify watch + LANE_TARGET quota,
# ready/blocked/alert over queue.jsonl) is retired with the cutover; its water-level semantics
# are absorbed into the ONE shared admission path:
#   scripts/dispatch-refill.sh --target N [--slots S] [--dry-run]
# Every auto-refill entry (refill-sweep, the finished-row AUTOPILOT_AUTO_REFILL hook, a manual
# run) goes through that single per-seat round — its flock recompute is the quota, its census
# rows (<state>/refill-census.jsonl) are the alerts, its reservation/lease store the blocked
# holds. This stub must NOT forward, start a watch, or read or write the queue state: invoking
# it at all is a cutover ordering violation (the private schedulers stop before the shared
# path runs), so it fails loudly (rc 2) and names the replacement. u5 deletes it after the
# caller audit finds none.
echo "queue-owner: retired by the lane-pipe cutover (lane-pipe-cutover u1) — every auto-refill entry now runs scripts/dispatch-refill.sh --target N (one per-seat water-level round); this stub does nothing but fail" >&2
exit 2
