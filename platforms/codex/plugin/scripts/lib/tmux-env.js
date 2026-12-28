'use strict';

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
function tmuxEnv(env) {
  const result = { ...env };
  if (!env.TMUX && env.FLEET_TMUX) {
    const sandboxMatch = !!env.FLEET_TMUX_SANDBOX && env.FLEET_TMUX_SANDBOX === env.TMUX_TMPDIR;
    const stashMatch = !!env.FLEET_TMUX_STASH_TMPDIR && env.FLEET_TMUX_STASH_TMPDIR === env.TMUX_TMPDIR;
    if (sandboxMatch || stashMatch) {
      result.TMUX = env.FLEET_TMUX;
      if (env.FLEET_TMUX_TMPDIR) result.TMUX_TMPDIR = env.FLEET_TMUX_TMPDIR;
      else delete result.TMUX_TMPDIR;
    }
  }
  return result;
}

module.exports = { tmuxEnv };
