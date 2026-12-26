'use strict';

// Recover the seat's terminal only when its environment identifies the fleet sandbox.
function tmuxEnv(env) {
  const result = { ...env };
  if (!env.TMUX && env.FLEET_TMUX && env.FLEET_TMUX_SANDBOX && env.TMUX_TMPDIR === env.FLEET_TMUX_SANDBOX) {
    result.TMUX = env.FLEET_TMUX;
    if (env.FLEET_TMUX_TMPDIR) result.TMUX_TMPDIR = env.FLEET_TMUX_TMPDIR;
    else delete result.TMUX_TMPDIR;
  }
  return result;
}

module.exports = { tmuxEnv };
