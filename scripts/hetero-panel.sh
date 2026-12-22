#!/usr/bin/env bash
# hetero-panel.sh — thin wrapper around scripts/dispatch-panel.js for PM two-engine panel runs.
#
# Usage:
#   scripts/hetero-panel.sh <prompt.md> [--attach FILE]... [--astra] [--trio] [--upload] [--timeout 15m] [--run-id NAME] [--out-dir DIR] [--author-cmd PATH] [--dry-run]
#
# Seats:
#   Default: PM's pinned judge engine resolved via scripts/resolve-dispatch.sh --role reviewer.
#   With --astra: adds a second independent seat (codex:astra).
#   With --trio: only the three seats from resolve-dispatch.sh --role trio. Mutually exclusive with --astra.
#
# Exit codes:
#   0  all seats processed and receipts written
#   1  internal error (e.g. missing panel.json or unreadable recorded stderr file)
#   2  usage / CLI argument error
#   4  propagated from dispatch-panel.js (de-identification refusal, empty/unreadable prompt, etc.)
#
# All-failed diagnostics (in OUT_DIR):
#   <engine>.rc          numeric exit code: process exit code when available,
#                        124 for dispatcher timeout (missing/null rc, status=timeout),
#                        125 for other launch/dispatcher failures lacking a numeric rc.
#   <engine>.stderr.txt  tail (max 200 lines) of engine stderr (empty when engine wrote no stderr).

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DISPATCH_PANEL_JS="$SCRIPT_DIR/dispatch-panel.js"
RESOLVE_DISPATCH_SH="$SCRIPT_DIR/resolve-dispatch.sh"

PROMPT_FILE=""
ATTACH_FILES=()
USE_ASTRA=0
USE_TRIO=0
DO_UPLOAD=0
TIMEOUT="15m"
RUN_ID=""
OUT_DIR=""
AUTHOR_CMD=""
DRY_RUN=0

usage() {
  cat <<'EOF' >&2
Usage: scripts/hetero-panel.sh <prompt.md> [--attach FILE]... [--astra] [--trio] [--upload] [--timeout 15m] [--run-id NAME] [--out-dir DIR] [--author-cmd PATH] [--dry-run]
EOF
  exit 2
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    -h|--help)
      usage
      ;;
    --attach)
      [[ $# -ge 2 ]] || usage
      ATTACH_FILES+=("$2")
      shift 2
      ;;
    --astra)
      USE_ASTRA=1
      shift
      ;;
    --trio)
      USE_TRIO=1
      shift
      ;;
    --upload)
      DO_UPLOAD=1
      shift
      ;;
    --timeout)
      [[ $# -ge 2 ]] || usage
      TIMEOUT="$2"
      shift 2
      ;;
    --run-id)
      [[ $# -ge 2 ]] || usage
      RUN_ID="$2"
      shift 2
      ;;
    --out-dir)
      [[ $# -ge 2 ]] || usage
      OUT_DIR="$2"
      shift 2
      ;;
    --author-cmd)
      [[ $# -ge 2 ]] || usage
      AUTHOR_CMD="$2"
      shift 2
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --*)
      echo "hetero-panel: unknown option: $1" >&2
      usage
      ;;
    *)
      if [[ -z "$PROMPT_FILE" ]]; then
        PROMPT_FILE="$1"
        shift
      else
        echo "hetero-panel: unexpected argument: $1" >&2
        usage
      fi
      ;;
  esac
done

[[ -n "$PROMPT_FILE" ]] || usage
if [[ "$USE_TRIO" -eq 1 && "$USE_ASTRA" -eq 1 ]]; then
  echo "hetero-panel: --trio and --astra cannot be combined" >&2
  usage
fi
if [[ ! -f "$PROMPT_FILE" ]]; then
  echo "hetero-panel: prompt file not found: $PROMPT_FILE" >&2
  exit 4
fi

TMP_WORK=""
cleanup() {
  if [[ -n "$TMP_WORK" && -d "$TMP_WORK" ]]; then
    rm -rf "$TMP_WORK"
  fi
}
trap cleanup EXIT

BASE_TMP="${XDG_RUNTIME_DIR:-${TMPDIR:-/tmp}}"
TMP_WORK="$(mktemp -d "${BASE_TMP%/}/hetero-panel.XXXXXX")"

if [[ -z "$OUT_DIR" ]]; then
  OUT_DIR="$(mktemp -d "${BASE_TMP%/}/hetero-panel-out.XXXXXX")"
else
  mkdir -p "$OUT_DIR"
fi

if [[ -z "$RUN_ID" ]]; then
  RUN_ID="panel-$(date -u +%Y%m%dT%H%M%SZ)-$$"
fi

# Assemble prompt with any --attach files
EFFECTIVE_PROMPT="$PROMPT_FILE"
if [[ ${#ATTACH_FILES[@]} -gt 0 ]]; then
  EFFECTIVE_PROMPT="$TMP_WORK/prompt.md"
  cat "$PROMPT_FILE" > "$EFFECTIVE_PROMPT"
  for f in "${ATTACH_FILES[@]}"; do
    if [[ ! -f "$f" ]]; then
      echo "hetero-panel: attached file not found: $f" >&2
      exit 2
    fi
    printf '\n\n---\n## Attached: %s\n\n' "$f" >> "$EFFECTIVE_PROMPT"
    cat "$f" >> "$EFFECTIVE_PROMPT"
  done
fi

PANEL_OUT="$TMP_WORK/panel"
PANEL_ARGS=(
  "$DISPATCH_PANEL_JS"
  --prompt-file "$EFFECTIVE_PROMPT"
  --out-dir "$PANEL_OUT"
  --timeout "$TIMEOUT"
)
if [[ "$USE_TRIO" -eq 1 ]]; then
  # Seats come only from the resolver. available: is not part of the seat id.
  # Inherit a parent snapshot or create one for this panel so a later feed edit
  # cannot change the seats mid-run.
  if [[ -z "${AUTOPILOT_TRIO_SNAPSHOT:-}" ]]; then
    export AUTOPILOT_TRIO_SNAPSHOT="$TMP_WORK/trio-snapshot.json"
  fi
  TRIO_OUT="$(bash "$RESOLVE_DISPATCH_SH" --role trio)" || { echo "hetero-panel: trio resolver failed" >&2; exit 3; }
  [[ "$(printf '%s\n' "$TRIO_OUT" | grep -c .)" -eq 3 ]] || { echo "hetero-panel: trio resolver did not return three seats" >&2; exit 3; }
  while IFS= read -r line; do
    [[ -n "$line" ]] || continue
    seat="${line%% available:*}"
    seat_effort=""
    if [[ "$line" =~ effort:([A-Za-z0-9]+) ]]; then
      seat_effort="${BASH_REMATCH[1]}"
    fi
    if [[ -n "$seat_effort" ]]; then
      PANEL_ARGS+=(--seat "${seat}:${seat_effort}")
    else
      PANEL_ARGS+=(--seat "$seat")
    fi
  done <<< "$TRIO_OUT"
else
  # Resolve default judge seat from resolve-dispatch.sh (no hardcoded model id)
  RESOLVED_JSON="$(bash "$RESOLVE_DISPATCH_SH" --role reviewer)"
  PRIMARY_SEAT="$(node -e '
const data = JSON.parse(process.argv[1]);
const m = String(data.model || "").trim();
if (!m) process.exit(1);
if (m.includes(":")) { console.log(m); }
else if (String(data.runner || "").trim()) { console.log(String(data.runner).trim() + ":" + m); }
else if (["sonnet","opus","haiku","fable"].includes(m)) { console.log("claude-native:" + m); }
else { console.log(m); }
' "$RESOLVED_JSON")"
  PANEL_ARGS+=(--seat "$PRIMARY_SEAT")
  if [[ "$USE_ASTRA" -eq 1 ]]; then
    # `astra` is a seat name. dispatch-panel maps it to the feed trio's astra model
    # when AUTOPILOT_TRIO_SNAPSHOT is set, otherwise the routing-table default.
    if [[ -z "${AUTOPILOT_TRIO_SNAPSHOT:-}" ]]; then
      export AUTOPILOT_TRIO_SNAPSHOT="$TMP_WORK/trio-snapshot.json"
    fi
    bash "$RESOLVE_DISPATCH_SH" --role trio >/dev/null || { echo "hetero-panel: trio resolver failed" >&2; exit 3; }
    PANEL_ARGS+=(--seat "codex:astra")
  fi
fi
if [[ -n "$AUTHOR_CMD" ]]; then
  PANEL_ARGS+=(--author-cmd "$AUTHOR_CMD")
fi
if [[ "$DRY_RUN" -eq 1 ]]; then
  PANEL_ARGS+=(--dry-run)
fi

# Run dispatch-panel in foreground; propagate its exit code (e.g. exit 4 on leak-guard hit)
set +e
node "${PANEL_ARGS[@]}"
PANEL_RC=$?
set -e
if [[ "$PANEL_RC" -ne 0 ]]; then
  exit "$PANEL_RC"
fi
if [[ "$DRY_RUN" -eq 1 ]]; then
  exit 0
fi

PANEL_JSON="$PANEL_OUT/panel.json"
if [[ ! -f "$PANEL_JSON" ]]; then
  echo "hetero-panel: missing panel.json at $PANEL_JSON" >&2
  exit 1
fi

RECEIPT_DIR="$OUT_DIR/receipts/$RUN_ID"
mkdir -p "$RECEIPT_DIR"

# Extract seats from panel.json and copy answers to receipts/<run>/<engine>.md
SEAT_LINES="$(node -e '
const fs = require("fs");
const panel = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
for (const s of (panel.seats || [])) {
  const name = String(s.seat || "unknown").replace(/[^a-zA-Z0-9._-]/g, "_");
  const outPath = s.out_path || "";
  const status = s.status || "unknown";
  console.log([name, status, outPath].join("\t"));
}
' "$PANEL_JSON")"

ANSWER_PATHS=()
BLOB_REFS=()
TOTAL_SEATS=0
FLEET_CMD="${AUTOPILOT_FLEET_BIN:-fleet}"
FLEET_MISSING_NOTICED=0

while IFS=$'\t' read -r ENGINE STATUS OUT_PATH; do
  [[ -n "$ENGINE" ]] || continue
  TOTAL_SEATS=$((TOTAL_SEATS + 1))
  if [[ "$STATUS" != "ok" || -z "$OUT_PATH" || ! -f "$OUT_PATH" ]]; then
    echo "seat=$ENGINE status=$STATUS sha16=- critical=0"
    continue
  fi

  RECEIPT_MD="$RECEIPT_DIR/${ENGINE}.md"
  cp "$OUT_PATH" "$RECEIPT_MD"
  SHA16="$(sha256sum "$RECEIPT_MD" | awk '{print substr($1, 1, 16)}')"
  printf '%s\n' "$SHA16" > "${RECEIPT_MD}.sha256"

  CRIT_COUNT="$(grep -c '🔴' "$RECEIPT_MD" || true)"
  VERDICT_LINE="$(grep -iE '^(verdict|score)[[:space:]]*:' "$RECEIPT_MD" | head -n 1 | tr '\r\n' '  ' || true)"

  if [[ -n "$VERDICT_LINE" ]]; then
    echo "seat=$ENGINE sha16=$SHA16 critical=$CRIT_COUNT verdict=\"$VERDICT_LINE\""
  else
    echo "seat=$ENGINE sha16=$SHA16 critical=$CRIT_COUNT"
  fi

  ANSWER_PATHS+=("$RECEIPT_MD")

  if [[ "$DO_UPLOAD" -eq 1 ]]; then
    if command -v "$FLEET_CMD" >/dev/null 2>&1; then
      BLOB_REF="$("$FLEET_CMD" upload "$RECEIPT_MD" 2>/dev/null | tail -n 1 || true)"
      if [[ -n "$BLOB_REF" ]]; then
        BLOB_REFS+=("$BLOB_REF")
      fi
    elif [[ "$FLEET_MISSING_NOTICED" -eq 0 ]]; then
      echo "hetero-panel: fleet CLI not found; skipping upload" >&2
      FLEET_MISSING_NOTICED=1
    fi
  fi
done <<< "$SEAT_LINES"

for p in "${ANSWER_PATHS[@]}"; do
  echo "$p"
done
for b in "${BLOB_REFS[@]}"; do
  echo "$b"
done

if [[ "$TOTAL_SEATS" -gt 0 && ${#ANSWER_PATHS[@]} -eq 0 ]]; then
  node -e '
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const panel = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const outDir = process.argv[2];
const maxLines = 200;
function tailLines(text, n) {
  if (!text) return "";
  const hadNl = text.endsWith("\n");
  const lines = text.split("\n");
  if (hadNl) lines.pop();
  const sliced = lines.length > n ? lines.slice(-n) : lines;
  return sliced.join("\n") + (hadNl ? "\n" : "");
}
function writeAtomic0600(destPath, content) {
  const dir = path.dirname(destPath);
  const tmp = path.join(
    dir,
    `.${path.basename(destPath)}.tmp-${process.pid}-${crypto.randomBytes(6).toString("hex")}`,
  );
  let fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
  try {
    fs.fchmodSync(fd, 0o600);
    fs.writeFileSync(fd, content, "utf8");
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, destPath);
  } catch (err) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}
// Numeric dispatcher exit codes when no process exit code is available:
//   124 = timeout (matches GNU timeout / dispatch-author.sh)
//   125 = other dispatcher/launch failure lacking a numeric rc (e.g. barred, launch_failed)
function resolveNumericRc(seat) {
  if (typeof seat.rc === "number" && Number.isInteger(seat.rc) && seat.rc >= 0) {
    return seat.rc;
  }
  if (typeof seat.rc === "string" && /^\d+$/.test(seat.rc.trim())) {
    return Number(seat.rc.trim());
  }
  if (seat.status === "timeout") return 124;
  return 125;
}
const readErrors = [];
for (const s of (panel.seats || [])) {
  const name = String(s.seat || "unknown").replace(/[^a-zA-Z0-9._-]/g, "_");
  const rcText = String(resolveNumericRc(s));
  writeAtomic0600(path.join(outDir, `${name}.rc`), rcText + "\n");
  const hasStderrPath = s.stderr_path !== undefined && s.stderr_path !== null && s.stderr_path !== "";
  if (hasStderrPath) {
    if (typeof s.stderr_path !== "string") {
      readErrors.push(`${s.seat || name}: invalid stderr_path`);
      continue;
    }
    let errText;
    let rfd;
    try {
      rfd = fs.openSync(s.stderr_path, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
      if (!fs.fstatSync(rfd).isFile()) {
        throw new Error("not a regular file");
      }
      errText = tailLines(fs.readFileSync(rfd, "utf8"), maxLines);
    } catch (err) {
      const reason = err && (err.code || err.message) ? (err.code || err.message) : String(err);
      readErrors.push(`${s.seat || name} (${s.stderr_path}): ${reason}`);
      continue;
    } finally {
      if (rfd !== undefined) {
        try { fs.closeSync(rfd); } catch {}
      }
    }
    writeAtomic0600(path.join(outDir, `${name}.stderr.txt`), errText);
  } else {
    writeAtomic0600(path.join(outDir, `${name}.stderr.txt`), "");
  }
}
if (readErrors.length > 0) {
  for (const msg of readErrors) {
    process.stderr.write(`hetero-panel: failed to read stderr for ${msg}\n`);
  }
  process.exit(1);
}
' "$PANEL_JSON" "$OUT_DIR"
  echo "hetero-panel: all engines failed; stderr kept in $OUT_DIR" >&2
fi
