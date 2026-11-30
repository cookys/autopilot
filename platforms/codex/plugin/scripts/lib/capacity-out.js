'use strict';

/**
 * capacity-out — where capacity's generated files (pace.v1.json, burn_more.v1.json, ...) are read from.
 * The scheduled writers (systemd timers, ~10 min) write to the live checkout $HOME/live/capacity/out/. The dev checkout
 * $HOME/projects/capacity/out/ is not written by any timer and goes stale (11-29 13:03 file still read on 11-30), so a
 * reader that hardcodes it picks engines on old quota data. Live wins when it has the file; the dev path is the fallback
 * (hosts without a live checkout, sandboxed HOME in tests).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

function capacityOutFile(name, env = process.env) {
  const home = env.HOME || os.homedir();
  const live = path.join(home, 'live', 'capacity', 'out', name);
  if (fs.existsSync(live)) return live;
  return path.join(home, 'projects', 'capacity', 'out', name);
}

module.exports = { capacityOutFile };
