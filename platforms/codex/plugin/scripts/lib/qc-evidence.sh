# scripts/lib/qc-evidence.sh — the ONE implementation of the qc-gate decision
# ("does this range touch a protected path, and does it carry review evidence?").
# Sourced by scripts/qc-evidence-status.js (the status fact) and used by
# hooks/tests/land-branch.test.sh to confirm landing merges carry evidence.
# (.githooks/pre-push no longer enforces it; Fleet-Task 01MAKR2MQWD241R4T6S3KGD50Q.)
#
# Caller sets before calling:
#   REPO_ROOT   work-tree top level (for .qc/<sha>.verdict.json)
#   PROTECTED   bash array of protected path prefixes
#   EVIDENCE    trailer | artifact | either
#
# qc_protected_files <range>   prints each changed file under a protected prefix; rc 0 iff any
# qc_touches_protected <range> rc 0 iff the range touches a protected path
# qc_has_evidence <range>      rc 0 iff the range carries review evidence per EVIDENCE;
#                              sets QC_EVIDENCE_KIND=trailer|artifact (the kind that satisfied it).
#                              An artifact whose JSON basis is pm_adjudicated counts only when
#                              scripts/lib/qc-verdict-check.js accepts it; any other artifact
#                              still counts by file existence.

qc_protected_files() { # range
  local range="$1" f p found=1
  while IFS= read -r f; do
    [ -z "$f" ] && continue
    for p in "${PROTECTED[@]}"; do
      p="${p#"${p%%[![:space:]]*}"}"; p="${p%"${p##*[![:space:]]}"}"  # trim (defensive; resolver also normalizes)
      [ -z "$p" ] && continue
      case "$f" in "$p"*) printf '%s\n' "$f"; found=0; break ;; esac
    done
  done < <(git diff --name-only "$range" 2>/dev/null)
  return "$found"
}

qc_touches_protected() { # range
  [ -n "$(qc_protected_files "$1")" ]
}

qc_has_evidence() { # range
  local range="$1"
  QC_EVIDENCE_KIND=""
  if [ "$EVIDENCE" = "trailer" ] || [ "$EVIDENCE" = "either" ]; then
    # here-string, NOT `git log | grep -q`: under `set -o pipefail` grep -q closes
    # the pipe on its first match and git log gets SIGPIPE (141), which pipefail
    # surfaces as the pipeline's exit → the `&& return 0` silently misfires and a
    # legitimately-trailered push is racily blocked. Buffer first, then match.
    grep -qiE '^[[:space:]]*QC-Verdict:[[:space:]]*PASS' <<< "$(git log "$range" --format=%B 2>/dev/null)" && { QC_EVIDENCE_KIND=trailer; return 0; }
  fi
  if [ "$EVIDENCE" = "artifact" ] || [ "$EVIDENCE" = "either" ]; then
    local sha verdict checker
    checker="$(dirname "${BASH_SOURCE[0]}")/qc-verdict-check.js"
    while IFS= read -r sha; do
      verdict="$REPO_ROOT/.qc/${sha}.verdict.json"
      [ -f "$verdict" ] || continue
      # Existence is enough unless the file itself says basis=pm_adjudicated.
      # The checker prints the refusal reason on stderr and exits 1; keep scanning.
      if node "$checker" "$verdict"; then
        QC_EVIDENCE_KIND=artifact
        return 0
      fi
    done < <(git rev-list "$range" 2>/dev/null)
  fi
  return 1
}
