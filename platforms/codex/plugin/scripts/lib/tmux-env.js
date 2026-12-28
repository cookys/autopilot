'use strict';

// Recover the seat's terminal: FLEET_TMUX (what SessionStart parks the
// socket under, so Bash has no TMUX) wins whenever TMUX itself is absent —
// the old sandbox-only recovery required the FLEET_TMUX_SANDBOX marker and
// the same TMUX_TMPDIR, which a stashed seat no longer carries.
function tmuxEnv(env) {
  const result = { ...env };
  if (!env.TMUX && env.FLEET_TMUX) {
    result.TMUX = env.FLEET_TMUX;
    if (env.FLEET_TMUX_TMPDIR) result.TMUX_TMPDIR = env.FLEET_TMUX_TMPDIR;
    else delete result.TMUX_TMPDIR;
  }
  return result;
}

module.exports = { tmuxEnv };
