#!/usr/bin/env node
'use strict';

// Deterministic Mission Convergence checker CLI (plan P2 surface). Thin
// executable wrapper over src/mission/cli.js so the documented
// `init|grant|consume|control|check|receipt` operations and the
// `node bin/autopilot.js mission ...` route share one canonical implementation
// built on the pure Mission reducer. No operation bypasses canonical
// state/grant/control validation.

const { runMissionCli } = require('../src/mission/cli');

if (require.main === module) {
  // Fleet-Task 01MAHJ9DHE0ZHNA2NJV09P8M1R: a caller's GIT_DIR (a git hook, `!` alias,
  // `rebase --exec`) would redirect the repo-identity and base-sha git calls inside
  // src/mission (runtime.js git()) to the caller's repo while the CLI judges --repo/cwd.
  // Clear the repo-selecting GIT_* set before any argument or git call — main program
  // only: a required instance must not touch the importer's environment.
  // Contract and rationale: lib/git-env-sanitize.js.
  require('./lib/git-env-sanitize').gitEnvSanitize();
  process.exit(runMissionCli(process.argv.slice(2), { cwd: process.cwd() }));
}
