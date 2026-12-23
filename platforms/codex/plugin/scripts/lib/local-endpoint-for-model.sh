# local-endpoint-for-model.sh — shared local-endpoint resolution for the dispatch rails.
#
# local_sandbox_endpoint_for_model <model>: prints the endpoint name whose models/aliases list
# <model> (case-insensitive, first match in endpoints order) from
# scripts/lib/local-sandbox-endpoints.json. Empty output (exit 0) when <model> is empty, no
# endpoint lists it, or the registry cannot be read/parsed. Same resolution dispatch-hetero.sh
# --runner local uses; the caller falls back to the routing-table implementer endpoint.
#
# Sourced by dispatch-author.sh (implementer rail) and dispatch-review.sh (reviewer rail).
# dispatch-hetero.sh keeps its own copy: its resolution consults the published model pool
# FIRST (01MAEC9WN3), a behavior the review/author rails do not adopt. Do not "unify" them
# here without that rail's ruling.
#
# The registry path is resolved from this file's own location (BASH_SOURCE), so every rail
# reads the same tracked registry no matter which script sourced the function.

local_sandbox_endpoint_for_model() {
  local _lefm_lib_dir
  _lefm_lib_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  node -e '
    const fs = require("fs");
    let doc;
    try { doc = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); }
    catch (e) { process.exit(0); }
    const want = String(process.argv[2] == null ? "" : process.argv[2]).toLowerCase();
    if (!want) process.exit(0);
    const eps = doc && doc.endpoints;
    if (!eps || typeof eps !== "object") process.exit(0);
    for (const [name, rec] of Object.entries(eps)) {
      if (!rec || typeof rec !== "object") continue;
      for (const key of ["models", "aliases"]) {
        const list = rec[key];
        if (Array.isArray(list) && list.some((x) => typeof x === "string" && x.toLowerCase() === want)) {
          process.stdout.write(name);
          process.exit(0);
        }
      }
    }
    process.exit(0);
  ' "$_lefm_lib_dir/local-sandbox-endpoints.json" "$1" 2>/dev/null || true
}

# local_endpoint_registry_summary: one line naming every registered endpoint and the models
# it lists ("<name>: <model, model>; ..."), for refusal messages that must say what IS
# available. Empty output when the registry cannot be read/parsed.
local_endpoint_registry_summary() {
  local _lefm_lib_dir
  _lefm_lib_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  node -e '
    const fs = require("fs");
    let doc;
    try { doc = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); }
    catch (e) { process.exit(0); }
    const eps = doc && doc.endpoints;
    if (!eps || typeof eps !== "object") process.exit(0);
    const parts = [];
    for (const [name, rec] of Object.entries(eps)) {
      if (!rec || typeof rec !== "object") continue;
      const names = Array.isArray(rec.models) ? rec.models.filter((x) => typeof x === "string") : [];
      if (names.length) parts.push(name + ": " + names.join(", "));
    }
    process.stdout.write(parts.join("; "));
  ' "$_lefm_lib_dir/local-sandbox-endpoints.json" 2>/dev/null || true
}
