#!/usr/bin/env bash
# dev-setup.sh - Set up or check autopilot development-mode harnesses.
#
# Backward-compatible default:
#   ./scripts/dev-setup.sh
#     Sets up Claude Code dev mode exactly as before.
#
# Multi-harness entry point:
#   ./scripts/dev-setup.sh --check
#   ./scripts/dev-setup.sh --check --harness codex
#   ./scripts/dev-setup.sh --harness codex --install
#
# Non-Claude harnesses are check-only unless --install is explicit.

set -euo pipefail

MARKETPLACE_NAME="autopilot"
PLUGIN_NAME="autopilot"
PLUGIN_KEY="${PLUGIN_NAME}@${MARKETPLACE_NAME}"
REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
CLAUDE_DIR="$HOME/.claude"
INSTALLED_JSON="$CLAUDE_DIR/plugins/installed_plugins.json"
CACHE_BASE="$CLAUDE_DIR/plugins/cache/$MARKETPLACE_NAME/$PLUGIN_NAME"
DEV_LINK="$CACHE_BASE/dev"
KNOWN_MARKETPLACES_JSON="$CLAUDE_DIR/plugins/known_marketplaces.json"
# Overridable so tests never run the real claude CLI.
CLAUDE_BIN="${DEV_SETUP_CLAUDE_BIN:-claude}"

MODE="setup"
HARNESS=""
ALL=0
INSTALL=0
UNINSTALL=0
FORCE=0
CHECK=0
FAILURES=0
WARNINGS=0
TEMP_FILES=()

if [[ -f "$REPO_DIR/.codex-plugin/plugin.json" && ! -f "$REPO_DIR/.claude-plugin/plugin.json" ]]; then
  echo "Error: scripts/dev-setup.sh must be run from the autopilot source repository, not the generated Codex plugin payload." >&2
  echo "Run it from the clone that contains .claude-plugin/plugin.json and platforms/codex/." >&2
  exit 1
fi

cleanup_temp_files() {
  if [[ "${#TEMP_FILES[@]}" -gt 0 ]]; then
    rm -f "${TEMP_FILES[@]}"
  fi
}
# ${tmp:-} covers the hooks.json mktemp in codex_hooks_commit; cleared after mv so EXIT cannot delete the destination.
trap 'cleanup_temp_files; rm -f "${tmp:-}"' EXIT

usage() {
  cat <<'EOF'
Usage:
  scripts/dev-setup.sh
      Set up Claude Code dev mode (backward-compatible default).

  scripts/dev-setup.sh --check [--harness claude|codex|opencode|agy|grok|--all]
      Read-only readiness dashboard. Missing optional CLIs warn; repo drift or
      known hazardous state fails.

  scripts/dev-setup.sh --harness claude
      Set up Claude Code dev mode.

  scripts/dev-setup.sh --harness codex --install
      Sync and install the local Codex plugin package, and merge a user-level
      hooks.json entry that points at this checkout.

  scripts/dev-setup.sh --harness codex --uninstall
      Remove the dev-install hooks.json entries and the derived marketplace
      directory. Does not run codex plugin remove.

  scripts/dev-setup.sh --harness opencode --install
      Ensure repo symlinks and install optional OpenCode TypeScript deps.

  scripts/dev-setup.sh --harness agy --install
      Install through scripts/install-antigravity.sh only.

  scripts/dev-setup.sh --harness grok --install
      Install this clone as a Grok Build plugin (grok plugin install --trust).

  scripts/dev-setup.sh --all --install
      Run all setup paths. This can mutate user-level harness state.

Options:
  --check       Read-only status checks.
  --install     Permit mutating setup for non-Claude harnesses.
  --uninstall   Remove the Codex dev-install hooks entry (only with --harness codex).
  --force       Update the Codex plugin even while Codex sessions are running (they must restart).
  --harness H   Select claude, codex, opencode, agy, or grok.
  --all         Select all harnesses.
  -h, --help    Show this help.
EOF
}

status() {
  local level="$1"
  local harness="$2"
  local message="$3"
  printf '%-4s %-10s %s\n' "$level" "$harness" "$message"
  case "$level" in
    FAIL) FAILURES=$((FAILURES + 1)) ;;
    WARN) WARNINGS=$((WARNINGS + 1)) ;;
  esac
}

die() {
  echo "Error: $*" >&2
  exit 1
}

have_cmd() {
  command -v "$1" >/dev/null 2>&1
}

make_temp_file() {
  local path
  path="$(mktemp "${TMPDIR:-/tmp}/autopilot-dev-setup.XXXXXX")" || die "mktemp failed"
  TEMP_FILES+=("$path")
  printf '%s\n' "$path"
}

require_repo_manifest() {
  if [[ ! -f "$REPO_DIR/.claude-plugin/plugin.json" ]]; then
    die ".claude-plugin/plugin.json not found in $REPO_DIR"
  fi
}

plugin_entry_exists() {
  PY_INSTALLED_JSON="$INSTALLED_JSON" PY_PLUGIN_KEY="$PLUGIN_KEY" python3 - <<'PY'
import json
import os
import sys

path = os.environ["PY_INSTALLED_JSON"]
key = os.environ["PY_PLUGIN_KEY"]
try:
    with open(path, encoding="utf-8") as f:
        data = json.load(f)
except Exception:
    sys.exit(2)
if key not in data.get("plugins", {}):
    sys.exit(1)
sys.exit(0)
PY
}

registry_points_to_dev_link() {
  PY_INSTALLED_JSON="$INSTALLED_JSON" PY_PLUGIN_KEY="$PLUGIN_KEY" PY_DEV_LINK="$DEV_LINK" python3 - <<'PY'
import json
import os
import sys

path = os.environ["PY_INSTALLED_JSON"]
key = os.environ["PY_PLUGIN_KEY"]
dev_link = os.environ["PY_DEV_LINK"]
try:
    with open(path, encoding="utf-8") as f:
        data = json.load(f)
except Exception:
    sys.exit(2)
for entry in data.get("plugins", {}).get(key, []):
    if entry.get("installPath") == dev_link:
        sys.exit(0)
sys.exit(1)
PY
}

update_claude_registry() {
  PY_INSTALLED_JSON="$INSTALLED_JSON" PY_PLUGIN_KEY="$PLUGIN_KEY" PY_DEV_LINK="$DEV_LINK" python3 - <<'PY'
import datetime
import json
import os
import shutil

path = os.environ["PY_INSTALLED_JSON"]
key = os.environ["PY_PLUGIN_KEY"]
dev_link = os.environ["PY_DEV_LINK"]
backup = f"{path}.bak-{datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%dT%H%M%SZ')}"

with open(path, encoding="utf-8") as f:
    data = json.load(f)
shutil.copy2(path, backup)

now = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"
entry = {
    "scope": "user",
    "installPath": dev_link,
    "version": "dev",
    "installedAt": now,
    "lastUpdated": now,
    "gitCommitSha": "dev",
}
data.setdefault("plugins", {})[key] = [entry]

tmp_path = f"{path}.tmp"
with open(tmp_path, "w", encoding="utf-8") as f:
    json.dump(data, f, indent=2)
    f.write("\n")
with open(tmp_path, encoding="utf-8") as f:
    json.load(f)
os.replace(tmp_path, path)
print(backup)
PY
}

# Describe how Claude Code knows the autopilot marketplace. Prints one line:
#   directory <path> | <other-source-type> | missing
# Dev mode needs a DIRECTORY marketplace at this repo: the full plugin loader
# (/reload-plugins, /login, some startups) ignores installed_plugins.json
# installPath for a string-source plugin and, unless the marketplace is
# directory/file sourced, copies the marketplace clone into
# cache/<mkt>/<plugin>/<version>/ and loads THAT (2026-10-06: a months-old
# 2.36.36 copy silently shadowed the dev symlink).
marketplace_source_desc() {
  node "$REPO_DIR/scripts/lib/load-source.js" marketplace-desc --claude-dir "$CLAUDE_DIR" --name "$MARKETPLACE_NAME"
}

marketplace_settings_desc() {
  node "$REPO_DIR/scripts/lib/load-source.js" marketplace-settings-desc --claude-dir "$CLAUDE_DIR" --name "$MARKETPLACE_NAME"
}

check_marketplace_settings_mismatch() {
  local mismatch
  mismatch="$(node -e '
    const { detectLoadSource } = require(process.argv[1]);
    const r = detectLoadSource({ claudeDir: process.argv[2], repoDir: process.argv[3], behindUpstream: null });
    process.stdout.write((r.flags || []).includes("marketplace_settings_mismatch") ? "1" : "0");
  ' "$REPO_DIR/scripts/lib/load-source.js" "$CLAUDE_DIR" "$REPO_DIR")"
  if [[ "$mismatch" = "1" ]]; then
    local known settings
    known="$(marketplace_source_desc)"
    settings="$(marketplace_settings_desc)"
    status WARN "claude" "autopilot marketplace source mismatch: $KNOWN_MARKETPLACES_JSON is \"$known\" but $CLAUDE_DIR/settings.json is \"$settings\"; next start uses settings.json, so set both to the same source"
  fi
}

marketplace_is_dev_directory() {
  local desc kind path
  desc="$(marketplace_source_desc)"
  kind="${desc%% *}"
  path="${desc#* }"
  [[ "$kind" = "directory" && -n "$path" && "$(readlink -f "$path" 2>/dev/null || true)" = "$(readlink -f "$REPO_DIR")" ]]
}

marketplace_fix_hint() {
  printf 'claude plugin marketplace add %s' "$REPO_DIR"
}

# Single doctor message shared by --check and dev-update.sh's equivalent.
marketplace_warn_text() {
  local desc
  desc="$(marketplace_source_desc)"
  printf 'autopilot marketplace source is "%s", not a directory marketplace at %s — /reload-plugins can copy it into a versioned cache dir and load a stale plugin; fix: %s' \
    "$desc" "$REPO_DIR" "$(marketplace_fix_hint)"
}

# WARN (never delete) about semver-named dirs under CACHE_BASE: the full loader
# creates them and they can shadow the dev symlink. .in_use/ holds one file per
# live session pid.
check_stale_version_dirs() {
  local d name pids live
  [[ -d "$CACHE_BASE" ]] || return 0
  # scripts/lib/load-source.js owns the detection (shared with the status watcher's load_source fact)
  while IFS=$'\t' read -r name pids live; do
    [[ -n "$name" ]] || continue
    d="$CACHE_BASE/$name/"
    if [[ -n "$pids" ]]; then
      status WARN "claude" "versioned plugin cache dir $d can shadow the dev symlink; .in_use lists pid(s): ${pids} (alive: ${live:-none}). Safe to remove once no listed pid is alive: rm -rf $d"
    else
      status WARN "claude" "versioned plugin cache dir $d can shadow the dev symlink (no .in_use pids listed). Safe to remove: rm -rf $d"
    fi
  done < <(node "$REPO_DIR/scripts/lib/load-source.js" stale-dirs --cache-base "$CACHE_BASE")
}

check_agents_symlink() {
  local harness="$1"
  local link="$REPO_DIR/.agents/skills"
  if [[ ! -L "$link" ]]; then
    status FAIL "$harness" ".agents/skills is not a symlink; run scripts/setup-symlinks.sh"
    return 1
  fi
  if [[ "$(readlink "$link")" != "../skills" ]]; then
    status FAIL "$harness" ".agents/skills points to $(readlink "$link"), expected ../skills"
    return 1
  fi
  if [[ ! -d "$link" ]]; then
    status FAIL "$harness" ".agents/skills target is not readable"
    return 1
  fi
  status OK "$harness" ".agents/skills -> ../skills"
  return 0
}

check_claude() {
  require_repo_manifest
  check_marketplace_settings_mismatch

  if [[ ! -f "$INSTALLED_JSON" ]]; then
    status WARN "claude" "$INSTALLED_JSON missing; install autopilot in Claude Code first"
    return 0
  fi

  if plugin_entry_exists; then
    status OK "claude" "$PLUGIN_KEY is registered"
  else
    local rc=$?
    if [[ "$rc" = "2" ]]; then
      status WARN "claude" "installed_plugins.json is not readable JSON"
    else
      status WARN "claude" "$PLUGIN_KEY is not registered"
    fi
  fi

  if [[ -L "$DEV_LINK" && "$(readlink -f "$DEV_LINK")" = "$(readlink -f "$REPO_DIR")" ]]; then
    status OK "claude" "dev cache symlink points at this repo"
  else
    status WARN "claude" "dev cache symlink missing or stale: $DEV_LINK"
  fi

  if [[ -f "$INSTALLED_JSON" ]] && registry_points_to_dev_link; then
    status OK "claude" "registry installPath points at dev symlink"
  else
    status WARN "claude" "registry installPath does not point at dev symlink"
  fi

  # Third layer: the marketplace source type. Superseded the 2026-07-17
  # "stale marketplace clone" check — with a directory marketplace there is no
  # clone to go stale, and the full loader reads this repo in place.
  if marketplace_is_dev_directory; then
    status OK "claude" "autopilot marketplace is directory-sourced at $REPO_DIR"
  else
    status WARN "claude" "$(marketplace_warn_text)"
  fi

  check_stale_version_dirs
  check_autocompact_window
}

# The auto-compact window Claude Code will use (scripts/lib/autocompact-window.js). With none set, a
# 1M-context session compacts only near 1M; resets between 150k and 300k cut cost about 20% in
# evidence/2026-10-12-context-reset-cost/README.md. Project settings are read from $PWD.
check_autocompact_window() {
  if ! have_cmd node; then
    status WARN "claude" "node not found; auto-compact window not checked"
    return 0
  fi
  local line level message
  line="$(node -e '
    const r = require(process.argv[1]).resolve({ projectDir: process.argv[2] });
    const models = Object.entries(r.per_model || {}).map(([m, w]) => `${m}=${w}`).join(", ");
    if (!r.enabled) console.log(`OK\tauto-compact is off (${r.disabled_by}); context-budget T2 is the only reset prompt`);
    else if (r.configured !== null) console.log(`OK\tauto-compact window ${r.configured} (${r.source}: ${r.origin})`);
    else if (models) console.log(`OK\tauto-compact window set per model only: ${models}; other models compact near their full window`);
    else console.log("WARN\tno autoCompactWindow set: a 1M-context session compacts only near 1M; set \"autoCompactWindow\": 250000 in ~/.claude/settings.json or run /autocompact");
  ' "$REPO_DIR/scripts/lib/autocompact-window.js" "$PWD" 2>/dev/null)" || line=""
  if [[ -z "$line" ]]; then
    status WARN "claude" "auto-compact window could not be read"
    return 0
  fi
  level="${line%%$'\t'*}"
  message="${line#*$'\t'}"
  status "$level" "claude" "$message"
}

# Audit of ~/.autopilot/config.json (scripts/lib/config-audit.js): unknown or mistyped keys, bad values,
# contradictory context_budget settings, defaults that changed since your config_schema_version. Advice only.
check_config_file() {
  if ! have_cmd node; then
    status WARN "config" "node not found; ~/.autopilot/config.json not checked"
    return 0
  fi
  local out rc=0
  out="$(node "$REPO_DIR/scripts/lib/config-audit.js" --project-dir "$PWD" 2>/dev/null)" || rc=$?
  if [[ $rc -eq 0 ]]; then
    status OK "config" "$out"
    return 0
  fi
  if [[ $rc -ne 1 || -z "$out" ]]; then
    status WARN "config" "config audit could not run"
    return 0
  fi
  local line
  while IFS= read -r line; do
    [[ -n "$line" ]] && status WARN "config" "$line"
  done <<< "$out"
  status OK "config" "reference for every setting: docs/guide/settings-reference.md"
}

# Retired runners left in the host topology file (scripts/topology-prune.js; registry
# scripts/lib/retired-runners.json). --check reports, the normal run prunes (backup first).
check_topology_retired() {
  if ! have_cmd node; then
    status WARN "topology" "node not found; topology retired runners not checked"
    return 0
  fi
  local out rc=0
  out="$(node "$REPO_DIR/scripts/topology-prune.js" --check 2>&1)" || rc=$?
  if [[ $rc -eq 0 ]]; then
    status OK "topology" "$out"
  else
    status WARN "topology" "$out; fix: node $REPO_DIR/scripts/topology-prune.js --fix (or rerun dev-setup.sh without --check)"
  fi
}

# Repo-local core.hooksPath shadow check (BL-0395). A local path into .claude/worktrees/
# shadows the global lab hooks and vanishes when the lane is removed; anything outside
# the repo's own .githooks and the global lab hooks dir (detected the same way as
# install-hooks.sh: global core.hooksPath containing _lab_chain) is flagged.
check_hooks_path() {
  local top local_hp resolved resolved_real repo_githooks worktrees_dir global_hp lab_dir lab_real
  top="$(git -C "$PWD" rev-parse --show-toplevel 2>/dev/null || true)"
  [[ -n "$top" ]] || top="$REPO_DIR"

  local_hp="$(git -C "$top" config --local --path core.hooksPath 2>/dev/null || true)"
  if [[ -z "$local_hp" ]]; then
    status OK "hooks" "repo-local core.hooksPath is unset"
    return 0
  fi

  case "$local_hp" in
    /*) resolved="$local_hp" ;;
    *) resolved="$top/$local_hp" ;;
  esac
  resolved_real="$(readlink -m "$resolved" 2>/dev/null || printf '%s' "$resolved")"
  repo_githooks="$(readlink -m "$top/.githooks" 2>/dev/null || printf '%s' "$top/.githooks")"
  worktrees_dir="$(readlink -m "$top/.claude/worktrees" 2>/dev/null || printf '%s' "$top/.claude/worktrees")"

  global_hp="$(git config --global --get core.hooksPath 2>/dev/null || true)"
  case "$global_hp" in "~/"*) global_hp="$HOME/${global_hp#\~/}" ;; esac
  lab_dir=""
  if [[ -n "$global_hp" && -f "$global_hp/_lab_chain" ]]; then
    lab_dir="$global_hp"
  fi
  lab_real=""
  if [[ -n "$lab_dir" ]]; then
    lab_real="$(readlink -m "$lab_dir" 2>/dev/null || printf '%s' "$lab_dir")"
  fi

  if [[ "$resolved_real" == "$worktrees_dir" || "$resolved_real" == "$worktrees_dir/"* ]]; then
    status FAIL "hooks" "repo-local core.hooksPath points into a lane worktree ($local_hp); it shadows the global lab hooks and vanishes when the lane is removed; fix: git config --local --unset core.hooksPath (or run scripts/install-hooks.sh)"
    return 1
  fi

  if [[ "$resolved_real" == "$repo_githooks" ]] || { [[ -n "$lab_real" && "$resolved_real" == "$lab_real" ]]; }; then
    status OK "hooks" "repo-local core.hooksPath is $local_hp"
    return 0
  fi

  status FAIL "hooks" "repo-local core.hooksPath points outside the repo's .githooks and the global lab hooks dir: $local_hp; fix: git config --local --unset core.hooksPath (or run scripts/install-hooks.sh)"
  return 1
}

prune_topology_retired() {
  have_cmd node || return 0
  node "$REPO_DIR/scripts/topology-prune.js" --fix || echo "WARN: topology-prune --fix failed; run it by hand: node $REPO_DIR/scripts/topology-prune.js --fix" >&2
}

# Idempotent: skip when already directory-sourced at this repo.
register_dev_marketplace() {
  if marketplace_is_dev_directory; then
    echo "Marketplace already directory-sourced at $REPO_DIR"
    return 0
  fi
  if ! have_cmd "$CLAUDE_BIN"; then
    echo "WARN: '$CLAUDE_BIN' CLI not found on PATH; register the dev marketplace yourself: $(marketplace_fix_hint)" >&2
    return 0
  fi
  echo "Registering $REPO_DIR as a directory marketplace…"
  if ! "$CLAUDE_BIN" plugin marketplace add "$REPO_DIR"; then
    echo "WARN: marketplace registration failed; run manually: $(marketplace_fix_hint)" >&2
  fi
}

setup_claude() {
  require_repo_manifest

  if [[ ! -f "$INSTALLED_JSON" ]]; then
    echo "Error: $INSTALLED_JSON not found -- is Claude Code installed?" >&2
    exit 1
  fi

  if ! plugin_entry_exists 2>/dev/null; then
    echo "Error: $PLUGIN_KEY not found in installed_plugins.json." >&2
    echo "" >&2
    echo "First install the plugin via the normal (end-user) flow:" >&2
    echo "  /plugin marketplace add cookys/autopilot" >&2
    echo "  /plugin install autopilot@autopilot" >&2
    echo "" >&2
    echo "Then re-run this script to switch to dev mode." >&2
    exit 1
  fi

  "$REPO_DIR/scripts/setup-symlinks.sh"

  register_dev_marketplace

  if [[ -L "$DEV_LINK" && "$(readlink -f "$DEV_LINK")" == "$(readlink -f "$REPO_DIR")" ]]; then
    if registry_points_to_dev_link 2>/dev/null; then
      echo "Already in dev mode: $PLUGIN_KEY -> $REPO_DIR"
      return 0
    fi
  fi

  mkdir -p "$CACHE_BASE"
  rm -rf "$DEV_LINK"
  ln -s "$REPO_DIR" "$DEV_LINK"
  echo "Symlink: $DEV_LINK -> $REPO_DIR"

  backup_path="$(update_claude_registry)"

  echo ""
  echo "Done: $PLUGIN_KEY -> $REPO_DIR (version: dev)"
  echo "Backup: $backup_path"
  echo "Restart Claude Code or run /reload-plugins to activate."
  echo ""
  echo "For future updates: cd $REPO_DIR && git pull --ff-only   (then /reload-plugins in Claude Code)"
  echo "  (or run ./scripts/dev-update.sh -- pulls + prints the reload reminder; the marketplace is a directory source, so no clone to refresh)"
  echo "  Optional: enable the version-drift-check hook to be nudged when behind."
  echo ""
  echo "To revert to the release version (end-user install):"
  echo "  /plugin marketplace remove autopilot && /plugin marketplace add cookys/autopilot"
  echo "  /plugin install autopilot@autopilot"
}

check_codex_cli_state() {
  local marketplace_out list_out version

  if ! have_cmd codex; then
    status WARN "codex" "codex CLI not found on PATH"
    return 0
  fi
  version="$(codex --version 2>/dev/null | head -1 || true)"
  [[ -n "$version" ]] || version="version unavailable"
  status OK "codex" "codex CLI found: $version"

  if [[ "${AUTOPILOT_DEV_SETUP_ACTIVE_CLI_CHECKS:-0}" != "1" ]]; then
    status WARN "codex" "plugin marketplace/install state not probed in strict read-only mode"
    return 0
  fi

  marketplace_out="$(codex plugin marketplace list 2>/dev/null || true)"
  if grep -q '^autopilot-local[[:space:]]' < <(printf '%s\n' "$marketplace_out"); then
    status OK "codex" "autopilot-local marketplace is configured"
  else
    status WARN "codex" "autopilot-local marketplace is not configured"
  fi

  list_out="$(codex plugin list 2>/dev/null || true)"
  if grep -q 'autopilot@autopilot-local' < <(printf '%s\n' "$list_out"); then
    status OK "codex" "autopilot@autopilot-local is installed"
  else
    status WARN "codex" "autopilot@autopilot-local is not installed"
  fi
}

check_codex() {
  local sync_out

  check_agents_symlink "codex" || true

  sync_out="$(make_temp_file)"
  if "$REPO_DIR/scripts/sync-codex-plugin-skills.sh" --check >"$sync_out" 2>&1; then
    status OK "codex" "Codex plugin payload mirror is in sync"
  else
    status FAIL "codex" "Codex plugin payload drift detected; run scripts/sync-codex-plugin-skills.sh"
    sed 's/^/      /' "$sync_out"
  fi
  rm -f "$sync_out"

  check_codex_cli_state
}

# Live Codex sessions pin PLUGIN_ROOT to the versioned cache directory
# (~/.codex/plugins/cache/autopilot-local/autopilot/<version>/) at session start. Both
# `codex plugin remove` (documented: "remove its local cache") AND `codex plugin add` on an
# already-installed plugin (verified codex-cli 0.153.4, 2026-09-07: the previous version
# directory is deleted, only the new one remains) replace that directory, so every running
# session then reports `PostCompact … MODULE_NOT_FOUND …/<old-version>/hooks/post-compact.js`
# at its next compaction until it is restarted. Refuse to update under live sessions unless
# the operator says so. Override the process probe in tests via DEV_SETUP_CODEX_PIDS.
codex_live_session_pids() {
  if [[ -n "${DEV_SETUP_CODEX_PIDS+x}" ]]; then
    printf '%s\n' "$DEV_SETUP_CODEX_PIDS"
    return 0
  fi
  pgrep -x codex 2>/dev/null | tr '\n' ' '
}

codex_config_dir() {
  if [[ -n "${CODEX_HOME:-}" ]]; then
    printf '%s\n' "$CODEX_HOME"
  else
    printf '%s\n' "$HOME/.codex"
  fi
}

# Merge or strip the dev hook entries in $CODEX_HOME/hooks.json. Built-in Node only.
# Exit 2 when the existing file is not a JSON object (caller must not have written it).
codex_hooks_apply() {
  local mode="$1"
  local dest="$2"
  local src="$REPO_DIR/platforms/codex/hooks/hooks.json"
  local stable="$REPO_DIR/platforms/codex/plugin/hooks"
  node - "$mode" "$dest" "$src" "$stable" <<'EOF'
const fs = require('fs');
const [mode, dest, src, stable] = process.argv.slice(2);
const prefix = 'node "' + stable.replace(/\/+$/, '') + '/';
const pluginToken = '${PLUGIN_ROOT}/hooks/';

function rewriteCommand(command) {
  if (typeof command !== 'string' || !command.includes(pluginToken)) {
    throw new Error('hooks manifest command is missing ${PLUGIN_ROOT}/hooks/: ' + command);
  }
  const next = command.split(pluginToken).join(stable.replace(/\/+$/, '') + '/');
  if (next.includes('||')) throw new Error('hook command must not contain a shell fallback');
  return next;
}

function loadAdditions() {
  const doc = JSON.parse(fs.readFileSync(src, 'utf8'));
  const hooks = doc && doc.hooks;
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) {
    throw new Error('source hooks manifest has no hooks object');
  }
  const out = { hooks: {} };
  for (const [event, groups] of Object.entries(hooks)) {
    out.hooks[event] = groups.map((group) => {
      const copy = JSON.parse(JSON.stringify(group));
      for (const hook of copy.hooks || []) {
        if (hook && typeof hook.command === 'string') hook.command = rewriteCommand(hook.command);
      }
      return copy;
    });
  }
  return out;
}

function isOurs(command) {
  return typeof command === 'string' && command.startsWith(prefix);
}

function readExisting() {
  if (!fs.existsSync(dest)) return { missing: true };
  const raw = fs.readFileSync(dest, 'utf8');
  let doc;
  try { doc = JSON.parse(raw); } catch (err) {
    console.error('Error: ' + dest + ' is not valid JSON; left untouched');
    process.exit(2);
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    console.error('Error: ' + dest + ' is not a JSON object; left untouched');
    process.exit(2);
  }
  return { missing: false, raw, doc };
}

function eventHas(groups, command) {
  return (groups || []).some((group) => (group.hooks || []).some((hook) => hook && hook.command === command));
}

function installDoc(existing, additions) {
  const doc = existing.missing ? { hooks: {} } : JSON.parse(JSON.stringify(existing.doc));
  if (!doc.hooks || typeof doc.hooks !== 'object' || Array.isArray(doc.hooks)) doc.hooks = {};
  for (const [event, groups] of Object.entries(additions.hooks)) {
    if (!Array.isArray(doc.hooks[event])) doc.hooks[event] = [];
    for (const group of groups) {
      const cmds = (group.hooks || []).map((hook) => hook && hook.command).filter(Boolean);
      if (cmds.length > 0 && cmds.every((command) => eventHas(doc.hooks[event], command))) continue;
      doc.hooks[event].push(JSON.parse(JSON.stringify(group)));
    }
  }
  return doc;
}

function stripDoc(doc) {
  const clone = JSON.parse(JSON.stringify(doc));
  let removed = 0;
  const hooks = clone.hooks;
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) return { doc: clone, removed };
  for (const event of Object.keys(hooks)) {
    if (!Array.isArray(hooks[event])) continue;
    const kept = [];
    let eventRemoved = 0;
    for (const group of hooks[event]) {
      if (!group || typeof group !== 'object' || !Array.isArray(group.hooks)) {
        kept.push(group);
        continue;
      }
      let groupRemoved = 0;
      const hooksLeft = group.hooks.filter((hook) => {
        if (hook && isOurs(hook.command)) {
          groupRemoved += 1;
          return false;
        }
        return true;
      });
      eventRemoved += groupRemoved;
      if (groupRemoved === 0) {
        kept.push(group);
        continue;
      }
      if (hooksLeft.length === 0) continue;
      kept.push(Object.assign({}, group, { hooks: hooksLeft }));
    }
    removed += eventRemoved;
    if (eventRemoved === 0) continue;
    if (kept.length === 0) delete hooks[event];
    else hooks[event] = kept;
  }
  if (removed > 0 && Object.keys(hooks).length === 0) delete clone.hooks;
  return { doc: clone, removed };
}

function canonical(doc) {
  return JSON.stringify(doc, null, 2) + '\n';
}

const existing = readExisting();
if (mode === 'install') {
  const next = canonical(installDoc(existing, loadAdditions()));
  if (!existing.missing && existing.raw === next) {
    process.stdout.write('unchanged\n');
    process.exit(0);
  }
  process.stdout.write(next);
  process.exit(0);
}
if (mode === 'uninstall') {
  if (existing.missing) {
    process.stdout.write('absent\n');
    process.exit(0);
  }
  const stripped = stripDoc(existing.doc);
  if (stripped.removed === 0) {
    process.stdout.write('unchanged\n');
    process.exit(0);
  }
  if (Object.keys(stripped.doc).length === 0) {
    process.stdout.write('delete\n');
    process.exit(0);
  }
  const next = canonical(stripped.doc);
  if (next === existing.raw) {
    process.stdout.write('unchanged\n');
    process.exit(0);
  }
  process.stdout.write(next);
  process.exit(0);
}
throw new Error('unknown hooks mode');
EOF
}

codex_hooks_commit() {
  local mode="$1"
  local dir
  dir="$(codex_config_dir)"
  local dest="$dir/hooks.json"
  local out status
  # The trailing x keeps the JSON document's final newline; command substitution would drop it.
  set +e
  out="$(codex_hooks_apply "$mode" "$dest"; status=$?; printf x; exit "$status")"
  status=$?
  set -e
  if [[ "$status" -eq 2 ]]; then
    return 1
  fi
  if [[ "$status" -ne 0 ]]; then
    die "failed to merge Codex hooks.json"
  fi
  out="${out%x}"
  if [[ "$out" == "unchanged" || "$out" == unchanged$'\n' || "$out" == "absent" || "$out" == absent$'\n' ]]; then
    printf 'codex hooks: %s %s\n' "${out%%$'\n'}" "$dest"
    return 0
  fi
  if [[ -f "$dest" ]]; then
    local bak="$dir/hooks.json.bak-$(date +%Y%m%dT%H%M%S%N)"
    cp -p "$dest" "$bak"
    printf 'codex hooks: backed up %s\n' "$bak"
  fi
  if [[ "$out" == "delete" || "$out" == delete$'\n' ]]; then
    rm -f "$dest"
    printf 'codex hooks: deleted empty %s\n' "$dest"
    return 0
  fi
  mkdir -p "$dir"
  local tmp=""
  tmp="$(mktemp "$dir/hooks.json.tmp.XXXXXX")"
  printf '%s' "$out" > "$tmp"
  mv -f "$tmp" "$dest"
  tmp=""
  printf 'codex hooks: wrote %s\n' "$dest"
}

# Copy platforms/codex marketplace + plugin, with an empty hooks manifest so the
# dev install does not register the same commands as the user-level hooks.json.
refresh_codex_dev_marketplace() {
  local dest="$1"
  rm -rf "$dest"
  mkdir -p "$dest/.agents/plugins"
  cp -p "$REPO_DIR/platforms/codex/.agents/plugins/marketplace.json" "$dest/.agents/plugins/marketplace.json"
  cp -a "$REPO_DIR/platforms/codex/plugin" "$dest/plugin"
  printf '%s\n' '{"hooks":{}}' > "$dest/plugin/hooks/hooks.json"
}

# User-level hooks.json points at this checkout so PostCompact survives plugin-cache replacement (plugin add/remove deletes PLUGIN_ROOT).
setup_codex() {
  have_cmd codex || die "codex CLI not found on PATH"
  local live
  live="$(codex_live_session_pids | tr -s ' ' | sed 's/^ //; s/ $//')"
  if [[ -n "$live" && "${FORCE:-0}" -ne 1 ]]; then
    die "Codex session(s) running (pid: $live). Updating the plugin replaces the versioned cache directory their PLUGIN_ROOT points at, so they would fail PostCompact with MODULE_NOT_FOUND until restarted. Close them (or start new conversations afterwards) and re-run, or pass --force to update anyway."
  fi
  "$REPO_DIR/scripts/setup-symlinks.sh"
  "$REPO_DIR/scripts/sync-codex-plugin-skills.sh"

  # Refuse before any plugin mutation when the user hooks file cannot be merged.
  codex_hooks_commit install

  local market
  market="$(codex_config_dir)/autopilot-dev-marketplace"
  refresh_codex_dev_marketplace "$market"
  printf 'codex dev marketplace: refreshed %s\n' "$market"

  local listed configured configured_real market_real
  listed="$(codex plugin marketplace list 2>/dev/null || true)"
  market_real="$(readlink -f "$market")"
  if grep -q '^autopilot-local[[:space:]]' <<<"$listed"; then
    configured="$(awk '/^autopilot-local[[:space:]]/ { print $NF; exit }' <<<"$listed")"
    configured_real="$(readlink -f "$configured" 2>/dev/null || printf '%s' "$configured")"
    if [[ "$configured_real" != "$market_real" ]]; then
      # `codex plugin marketplace remove <name>` exists (verified on codex-cli
      # 0.163.0; it only drops the registration, unlike `plugin remove`, which
      # deletes the versioned cache). Use it when autopilot-local points
      # somewhere other than the derived dev marketplace, then re-add. The grep
      # guard above still skips add when the configured path is already this
      # directory. User-level and plugin-level hooks are not de-duplicated by
      # name here; the derived marketplace ships an empty hooks manifest so the
      # question never arises.
      codex plugin marketplace remove autopilot-local || true
      codex plugin marketplace add "$market"
    fi
  else
    codex plugin marketplace add "$market"
  fi
  # `plugin add` upgrades an installed plugin in place (official plugin-creator reference:
  # cachebuster + add, no remove). A preceding `remove` only added a second cache deletion.
  codex plugin add autopilot@autopilot-local
  if [[ -n "$live" ]]; then
    printf 'note: Codex session(s) %s still reference the previous plugin cache; start a new conversation in each.\n' "$live" >&2
  fi
}

uninstall_codex() {
  local dir market hooks_status=0
  dir="$(codex_config_dir)"
  market="$dir/autopilot-dev-marketplace"
  codex_hooks_commit uninstall || hooks_status=$?
  # Drop the registration while the directory still exists, but only when it is
  # ours: a dangling autopilot-local makes every later `marketplace list` fail.
  if have_cmd codex; then
    local listed configured
    listed="$(codex plugin marketplace list 2>/dev/null || true)"
    if grep -q '^autopilot-local[[:space:]]' <<<"$listed"; then
      configured="$(awk '/^autopilot-local[[:space:]]/ { print $NF; exit }' <<<"$listed")"
      if [[ "$(readlink -f "$configured" 2>/dev/null || printf '%s' "$configured")" == "$(readlink -m "$market")" ]]; then
        codex plugin marketplace remove autopilot-local || true
      fi
    fi
  fi
  if [[ -e "$market" ]]; then
    rm -rf "$market"
    printf 'codex dev marketplace: removed %s\n' "$market"
  else
    printf 'codex dev marketplace: absent %s\n' "$market"
  fi
  # Do not run `codex plugin remove`: that deletes the versioned cache a live
  # session's PLUGIN_ROOT still points at.
  printf 'hint: codex plugin remove deletes the versioned plugin cache; run it for autopilot@autopilot-local only when no Codex session is running.\n'
  if [[ "$hooks_status" -ne 0 ]]; then
    exit "$hooks_status"
  fi
}

check_opencode() {
  check_agents_symlink "opencode" || true

  if [[ -f "$REPO_DIR/.opencode/opencode.json" ]]; then
    status OK "opencode" ".opencode/opencode.json exists"
  else
    status FAIL "opencode" ".opencode/opencode.json missing"
  fi

  if have_cmd opencode2; then
    status OK "opencode" "opencode2 CLI found: $(opencode2 --version 2>/dev/null | head -1)"
  else
    status WARN "opencode" "opencode2 CLI not found on PATH"
  fi

  if "$REPO_DIR/scripts/sync-opencode-plugin.sh" --check >/dev/null 2>&1; then
    status OK "opencode" "OpenCode V2 extension payload is in sync"
  else
    status FAIL "opencode" "OpenCode V2 extension payload drift detected; run scripts/sync-opencode-plugin.sh"
  fi

  if [[ -d "$REPO_DIR/platforms/opencode/plugin/node_modules" ]]; then
    status OK "opencode" "OpenCode V2 extension dependencies installed"
  else
    status WARN "opencode" "OpenCode V2 extension dependencies missing; run --harness opencode --install"
  fi
}

setup_opencode() {
  "$REPO_DIR/scripts/install-opencode.sh"
}

check_agy() {
  local dest="$HOME/.gemini/config/plugins/$PLUGIN_NAME"

  if [[ -L "$dest" ]]; then
    status FAIL "agy" "$dest is a symlink; remove it before any agy plugin operation"
  else
    status OK "agy" "no symlink hazard at $dest"
  fi

  if ! have_cmd agy; then
    status WARN "agy" "agy CLI not found on PATH"
    return 0
  fi
  local version
  version="$(agy --version 2>/dev/null | head -1 || true)"
  [[ -n "$version" ]] || version="version unavailable"
  status OK "agy" "agy CLI found: $version"

  if [[ "${AUTOPILOT_DEV_SETUP_ACTIVE_CLI_CHECKS:-0}" != "1" ]]; then
    status WARN "agy" "plugin registry state not probed in strict read-only mode"
    return 0
  fi

  if grep -qi 'autopilot' < <(agy plugin list 2>/dev/null); then
    status OK "agy" "autopilot appears in agy plugin list"
  else
    status WARN "agy" "autopilot not found in agy plugin list"
  fi
}

setup_agy() {
  "$REPO_DIR/scripts/install-antigravity.sh"
}

check_grok() {
  require_repo_manifest

  if ! have_cmd grok; then
    status WARN "grok" "grok CLI not found on PATH"
    return 0
  fi

  local version
  version="$(grok --version 2>/dev/null | head -n 1 || true)"
  if [[ -n "$version" ]]; then
    status OK "grok" "grok CLI found: $version"
  else
    status WARN "grok" "grok CLI present but --version failed"
  fi

  if [[ ! -f "$REPO_DIR/plugin.json" ]]; then
    status FAIL "grok" "repo root plugin.json missing (required for grok plugin install)"
    return 1
  fi
  if [[ ! -d "$REPO_DIR/skills" ]]; then
    status FAIL "grok" "repo root skills/ missing"
    return 1
  fi
  status OK "grok" "repo root is a Grok-installable plugin payload"

  if [[ "${AUTOPILOT_DEV_SETUP_ACTIVE_CLI_CHECKS:-0}" != "1" ]]; then
    status WARN "grok" "plugin registry state not probed in strict read-only mode (set AUTOPILOT_DEV_SETUP_ACTIVE_CLI_CHECKS=1)"
    return 0
  fi

  if grep -qi 'autopilot' < <(grok plugin list 2>/dev/null); then
    status OK "grok" "autopilot appears in grok plugin list"
  else
    status WARN "grok" "autopilot not found in grok plugin list"
  fi
}

setup_grok() {
  require_repo_manifest

  if ! have_cmd grok; then
    die "grok CLI not found on PATH — install Grok Build first (https://x.ai/cli)"
  fi

  if [[ ! -f "$REPO_DIR/plugin.json" || ! -d "$REPO_DIR/skills" ]]; then
    die "repo root is not a Grok plugin payload (need plugin.json + skills/)"
  fi

  echo "Installing local clone into Grok Build:"
  echo "  grok plugin install $REPO_DIR --trust"
  grok plugin install "$REPO_DIR" --trust

  echo ""
  echo "Installed. Verify with:"
  echo "  grok plugin list"
  echo "  grok plugin details autopilot"
  echo "  grok inspect   # expect 28 skills under plugin: autopilot"
  echo ""
  echo "Note: Grok host ≠ Grok runner. Hooks runtime parity with Claude is partial;"
  echo "see docs/guide/installation.md § Grok Build and src/harness/capabilities/grok.json."
}

# Report-only. Never install. status() counts only WARN and FAIL, so INFO does not
# raise WARNINGS. Exit 0: every line OK. Exit 3 (no drift, at least one target not
# installed): INFO, except a line that begins with "hint:" which stays WARN.
# Any other non-zero exit: WARN.
report_token_discipline() {
  if ! have_cmd node; then
    status WARN "tokens" "node not found; token-discipline blocks not checked"
    return 0
  fi
  local out td_status=0 line level
  out="$(node "$REPO_DIR/scripts/install-token-discipline.js" --check 2>&1)" || td_status=$?
  token_level() {
    if [[ "$td_status" -eq 0 ]]; then
      printf 'OK'
    elif [[ "$td_status" -eq 3 ]]; then
      if [[ "$1" == hint:* ]]; then printf 'WARN'; else printf 'INFO'; fi
    else
      printf 'WARN'
    fi
  }
  if [[ -z "$out" ]]; then
    status "$(token_level "")" "tokens" "token-discipline --check exit $td_status"
    return 0
  fi
  while IFS= read -r line; do
    [[ -n "$line" ]] || continue
    status "$(token_level "$line")" "tokens" "$line"
  done <<< "$out"
}

run_check_for() {
  case "$1" in
    claude) check_claude ;;
    codex) check_codex ;;
    opencode) check_opencode ;;
    agy) check_agy ;;
    grok) check_grok ;;
    *) die "unknown harness: $1" ;;
  esac
}

run_setup_for() {
  case "$1" in
    claude) setup_claude ;;
    codex) setup_codex ;;
    opencode) setup_opencode ;;
    agy) setup_agy ;;
    grok) setup_grok ;;
    *) die "unknown harness: $1" ;;
  esac
}

parse_args() {
  if [[ "$#" -eq 0 ]]; then
    HARNESS="claude"
    MODE="setup"
    return 0
  fi

  while [[ "$#" -gt 0 ]]; do
    case "$1" in
      --check)
        CHECK=1
        MODE="check"
        shift
        ;;
      --install)
        INSTALL=1
        shift
        ;;
      --uninstall)
        UNINSTALL=1
        shift
        ;;
      --force)
        FORCE=1
        shift
        ;;
      --all)
        ALL=1
        shift
        ;;
      --harness)
        [[ $# -ge 2 ]] || die "--harness requires a value"
        HARNESS="$2"
        case "$HARNESS" in claude|codex|opencode|agy|grok) ;; *) die "--harness must be claude|codex|opencode|agy|grok" ;; esac
        shift 2
        ;;
      -h|--help)
        usage
        exit 0
        ;;
      --enable-fleet-stop)
        # fleet-stop hook removed 2026-12-25: the old flag stays accepted (old setup commands keep working) but does nothing.
        echo "--enable-fleet-stop 已移除，這個選項不再有作用" >&2
        shift
        ;;
      *)
        die "unknown argument: $1"
        ;;
    esac
  done

  if [[ "$ALL" = "1" && -n "$HARNESS" ]]; then
    die "--all and --harness are mutually exclusive"
  fi

  if [[ "$CHECK" = "1" && "$INSTALL" = "1" ]]; then
    die "--check and --install are mutually exclusive"
  fi

  if [[ "$UNINSTALL" = "1" && "$INSTALL" = "1" ]]; then
    die "--uninstall and --install are mutually exclusive"
  fi

  if [[ "$UNINSTALL" = "1" && "$CHECK" = "1" ]]; then
    die "--uninstall and --check are mutually exclusive"
  fi

  if [[ "$INSTALL" = "1" && -z "$HARNESS" && "$ALL" = "0" ]]; then
    die "--install requires --harness <name> or --all"
  fi

  if [[ "$UNINSTALL" = "1" ]]; then
    if [[ "$ALL" = "1" || "$HARNESS" != "codex" ]]; then
      die "--uninstall is valid only with --harness codex"
    fi
    MODE="uninstall"
  elif [[ "$INSTALL" = "1" ]]; then
    MODE="setup"
  elif [[ "$CHECK" = "1" ]]; then
    MODE="check"
    if [[ -z "$HARNESS" && "$ALL" = "0" ]]; then
      ALL=1
    fi
  elif [[ -z "$HARNESS" && "$ALL" = "0" ]]; then
    MODE="check"
    ALL=1
  elif [[ "$HARNESS" = "claude" ]]; then
    MODE="setup"
  else
    MODE="check"
  fi

  if [[ -z "$HARNESS" && "$ALL" = "0" ]]; then
    HARNESS="claude"
  fi
}

main() {
  parse_args "$@"

  if [[ "$MODE" = "uninstall" ]]; then
    uninstall_codex
    exit 0
  fi

  if [[ "$MODE" = "check" ]]; then
    if [[ "$ALL" = "1" ]]; then
      for harness in claude codex opencode agy grok; do
        run_check_for "$harness"
      done
    else
      run_check_for "$HARNESS"
    fi
    check_hooks_path
    check_config_file
    check_topology_retired
    report_token_discipline

    echo ""
    echo "Summary: $FAILURES failure(s), $WARNINGS warning(s)"
    if [[ "$FAILURES" -gt 0 ]]; then
      exit 1
    fi
    exit 0
  fi

  prune_topology_retired

  if [[ "$ALL" = "1" ]]; then
    for harness in claude codex opencode agy grok; do
      run_setup_for "$harness"
    done
  else
    run_setup_for "$HARNESS"
  fi
}

main "$@"
