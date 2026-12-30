'use strict';

const path = require('path');

// Restore the seat's terminal from FLEET_TMUX only when the caller is the
// same sandbox the socket was stashed from — never on a bare inherited
// FLEET_TMUX. Two proofs, either is enough:
//   - the original sandbox rule: FLEET_TMUX_SANDBOX is a nonempty value
//     equal to the current TMUX_TMPDIR;
//   - the SessionStart stash marker: FLEET_TMUX_STASH_TMPDIR is a NONEMPTY
//     sandbox identity equal to the current TMUX_TMPDIR. An empty marker
//     ties no identity (TMUX_TMPDIR was unset at stash time) and never
//     restores: two empty values are equal everywhere, so empty equality
//     proves nothing about which sandbox the caller is in, and an inherited
//     marker must not restore the original terminal in a different sandbox.
// A live TMUX is never replaced. When FLEET_TMUX_TMPDIR is set it replaces
// TMUX_TMPDIR; otherwise TMUX_TMPDIR is dropped so a stale sandbox value
// does not leak into the restored terminal.
// One server per account: seats revived on the legacy `fleet-seatops` socket
// stash that socket in FLEET_TMUX, and restoring it verbatim opened new panes
// on the second server. When the stashed socket's basename is `fleet-seatops`,
// rewrite it to the sibling `fleet` socket in the same directory before
// restoring; pid/session components and TMUX_TMPDIR handling are unchanged.
// Any other socket name restores exactly as stashed. A rewritten socket also
// drops TMUX_PANE: pane ids are per-server, so a pane from the legacy server
// would silently target an unrelated pane on the fleet server.
function singleServerTmux(stashed) {
  const comma = stashed.indexOf(',');
  const socket = comma === -1 ? stashed : stashed.slice(0, comma);
  const rest = comma === -1 ? '' : stashed.slice(comma);
  if (path.basename(socket) !== 'fleet-seatops') return stashed;
  const dir = path.dirname(socket);
  if (!dir || dir === '.') return stashed;
  return path.join(dir, 'fleet') + rest;
}

function tmuxEnv(env) {
  const result = { ...env };
  if (!env.TMUX && env.FLEET_TMUX) {
    const sandboxMatch = !!env.FLEET_TMUX_SANDBOX && env.FLEET_TMUX_SANDBOX === env.TMUX_TMPDIR;
    const stashMatch = !!env.FLEET_TMUX_STASH_TMPDIR && env.FLEET_TMUX_STASH_TMPDIR === env.TMUX_TMPDIR;
    if (sandboxMatch || stashMatch) {
      const restored = singleServerTmux(env.FLEET_TMUX);
      if (restored !== env.FLEET_TMUX) delete result.TMUX_PANE;
      result.TMUX = restored;
      if (env.FLEET_TMUX_TMPDIR) result.TMUX_TMPDIR = env.FLEET_TMUX_TMPDIR;
      else delete result.TMUX_TMPDIR;
    }
  }
  return result;
}

module.exports = { tmuxEnv };
