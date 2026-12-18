#!/usr/bin/env bash
# reap-main-wt.sh — RETIRED transitional deleter (fail-closed stub).
#
# This script used to remove the main-checkout-adjacent worktrees on the same unauthorised
# judgement as reap-unmerged.sh (dirty count excluding untracked files, `ps` path-string idle
# check). The worktree-lifecycle release condition (plan 2026-12-17, Fleet-Task
# 01MA1SX5R37CNEKBH2T86BMMTQ) owns every automatic removal now: lifetime lock, registered
# process family, `git status --ignored` clean outside the lifetime-file whitelist, and HEAD
# with no commit outside the pinned develop_sha. The unified entry owns that judgement; this
# stub deletes NOTHING and exits non-zero.
#
# The unified entry:
#   node "<repo>/scripts/repo-residue-sweep.js" reap --auto --yes --repo <repo-dir>
#
# Do not restore deletion behaviour here. If this entry point is still invoked somewhere,
# retire that caller and point it at the unified entry above.
set -uo pipefail
printf 'reap-main-wt.sh is retired: transitional deleters are fail-closed. Use the unified entry instead:\n  node scripts/repo-residue-sweep.js reap --auto --yes --repo <repo-dir>\n' >&2
exit 1