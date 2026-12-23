# local_sandbox_endpoint_listed <name>
# One list: scripts/lib/local-sandbox-endpoints.json (PM 01M748P8G8), plus the
# published model pool: a fleet.model-pool local_engines.dispatch row is a local
# endpoint the same way (Fleet 01MAEC9WN3) — bwrap forced, no per-account edit.
# Exit 0 = listed, 1 = not listed, 2 = registry unreadable or malformed.
# The name is the predicate, compared case-insensitively. resolve-endpoint.sh
# uppercases the name into AUTOPILOT_ENDPOINT_<NAME>_*, so QWEN_LOCAL and
# qwen_local are one seat. transport_security is the usage-ledger account alias
# and is not consulted here, so this does not read endpoints.env.
local_sandbox_endpoint_listed() {
  local _here
  # The detached/background child defines these functions from its state file, so
  # BASH_SOURCE points at the state dir, not the repo's scripts/lib. When the
  # dispatch script exported SELF_DIR (= <repo>/scripts), prefer $SELF_DIR/lib;
  # only fall back to BASH_SOURCE for other consumers (Fleet-Task 01MAEA6AGY).
  _here="${SELF_DIR:+$SELF_DIR/lib}"
  [ -n "$_here" ] || _here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  node -e '
    const fs = require("fs");
    const file = process.argv[1];
    const name = String(process.argv[2] == null ? "" : process.argv[2]).toLowerCase();
    let doc;
    try { doc = JSON.parse(fs.readFileSync(file, "utf8")); }
    catch (e) { process.exit(2); }
    const list = doc && doc.local_sandbox_endpoints;
    if (!Array.isArray(list) || list.some((x) => typeof x !== "string" || x.length === 0)) process.exit(2);
    process.exit(list.some((x) => x.toLowerCase() === name) ? 0 : 1);
  ' "$_here/local-sandbox-endpoints.json" "$1"
  local _rc=$?
  [ "$_rc" -eq 1 ] || return "$_rc"
  # Not in the tracked file: the published pool decides. Endpoint-name matching is
  # by the endpoint column only (an id/model/alias never makes an endpoint name
  # listed). Unreadable/absent pool (fleet down, no cache, no row) stays
  # not-listed — the pre-pool behavior.
  node "$_here/model-pool.js" pool-endpoint "$1" --field endpoint --endpoint-only >/dev/null 2>&1
}

# local_sandbox_endpoint_header <name> <header>
# Prints endpoints.<name>.headers.<header> when it is a non-empty string.
# Exit 0 on a hit, 1 otherwise. Header values are lane names, not credentials.
local_sandbox_endpoint_header() {
  local _here
  # The detached/background child defines these functions from its state file, so
  # BASH_SOURCE points at the state dir, not the repo's scripts/lib. When the
  # dispatch script exported SELF_DIR (= <repo>/scripts), prefer $SELF_DIR/lib;
  # only fall back to BASH_SOURCE for other consumers (Fleet-Task 01MAEA6AGY).
  _here="${SELF_DIR:+$SELF_DIR/lib}"
  [ -n "$_here" ] || _here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  node -e '
    const fs = require("fs");
    let doc;
    try { doc = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); }
    catch (e) { process.exit(1); }
    const name = String(process.argv[2] == null ? "" : process.argv[2]).toLowerCase();
    const header = String(process.argv[3] == null ? "" : process.argv[3]).toLowerCase();
    const eps = doc && doc.endpoints;
    if (!eps || typeof eps !== "object" || !header) process.exit(1);
    for (const [k, v] of Object.entries(eps)) {
      if (k.toLowerCase() !== name || !v || typeof v !== "object") continue;
      const headers = v.headers;
      if (!headers || typeof headers !== "object") process.exit(1);
      for (const [hk, hv] of Object.entries(headers)) {
        if (String(hk).toLowerCase() === header && typeof hv === "string" && hv.trim()) {
          process.stdout.write(hv.trim());
          process.exit(0);
        }
      }
    }
    process.exit(1);
  ' "$_here/local-sandbox-endpoints.json" "$1" "$2"
}

# local_sandbox_endpoint_no_token <name>
# Exit 0 when endpoints.<name>.no_token is true, or when the published model pool
# lists <name> WITH a base_url (a pool dispatch row carries no credential fields
# by validation — lane identity is the seat proof, like the tracked no_token
# records; a row without a base_url grants nothing, Fleet 01MAEC9WN3 round 4).
# Exit 1 otherwise.
local_sandbox_endpoint_no_token() {
  local _here
  # The detached/background child defines these functions from its state file, so
  # BASH_SOURCE points at the state dir, not the repo's scripts/lib. When the
  # dispatch script exported SELF_DIR (= <repo>/scripts), prefer $SELF_DIR/lib;
  # only fall back to BASH_SOURCE for other consumers (Fleet-Task 01MAEA6AGY).
  _here="${SELF_DIR:+$SELF_DIR/lib}"
  [ -n "$_here" ] || _here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  node -e '
    const fs = require("fs");
    let doc;
    try { doc = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); }
    catch (e) { process.exit(1); }
    const name = String(process.argv[2] == null ? "" : process.argv[2]).toLowerCase();
    const eps = doc && doc.endpoints;
    if (!eps || typeof eps !== "object") process.exit(1);
    for (const [k, v] of Object.entries(eps)) {
      if (k.toLowerCase() === name && v && v.no_token === true) process.exit(0);
    }
    process.exit(1);
  ' "$_here/local-sandbox-endpoints.json" "$1" && return 0
  # A published row grants no-token only when it carries a base_url: the tokenless
  # probe needs an address to reach, and a row without one has nothing to serve
  # (Fleet 01MAEC9WN3 round 4). A failed lookup (no row, unreadable pool) denies too.
  local _pool_base
  _pool_base="$(node "$_here/model-pool.js" pool-endpoint "$1" --field base_url --endpoint-only 2>/dev/null)" || return 1
  [ -n "$_pool_base" ]
}

# local_sandbox_worktree_parent
# One per-uid directory, mode 0700, owned by this user. Prints the path.
# The implementation is scripts/lib/local-sandbox-parent.js (also required by
# the engine): config key local_sandbox_parent (or AUTOPILOT_LOCAL_SANDBOX_PARENT),
# then this temp dir, then /tmp, then /var/tmp; a candidate must realpath, have
# no .git ancestor, not be tmpfs/ramfs, and not be under /run/user or /dev/shm;
# one lstat after mkdir. A configured bad value is an error. Non-zero from node
# refuses the dispatch. Does not remove the directory: dispatch-hetero removes
# the child worktree, and a later call reuses this parent.
local_sandbox_worktree_parent() {
  local _here raw out
  # The detached/background child defines these functions from its state file, so
  # BASH_SOURCE points at the state dir, not the repo's scripts/lib. When the
  # dispatch script exported SELF_DIR (= <repo>/scripts), prefer $SELF_DIR/lib;
  # only fall back to BASH_SOURCE for other consumers (Fleet-Task 01MAEA6AGY).
  _here="${SELF_DIR:+$SELF_DIR/lib}"
  [ -n "$_here" ] || _here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  # The suffix is the registered residue prefix. Node receives its directory.
  raw="${TMPDIR:-/tmp}/autopilot-local-sbx-$(id -u)"
  out="$(node "$_here/local-sandbox-parent.js" "$(dirname "$raw")")" || return 1
  printf '%s\n' "$out"
}
