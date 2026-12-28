'use strict';
/**
 * retired-hooks — hook names an older registration may still pass as arguments.
 *
 * Failure it prevents: a seat that has not reloaded the plugin keeps the old hooks.json argument list while it runs the
 * new files, and the Stop aggregator wrote one `unknown_member` fail-open notice on every Stop.
 *
 * RETIRED_STOP_MEMBERS: names to skip silently in the Stop member list. A name here is gone from that list only:
 * operator-quote-source-guard still runs on other events. A name must never be in stop-aggregator-lib.js MEMBERS
 * (stop-aggregator.test.js checks it).
 */
const RETIRED_STOP_MEMBERS = Object.freeze([
  // Removed from the Stop MEMBERS list (git history of hooks/stop-aggregator-lib.js).
  'operator-quote-source-guard',
  'pm-intake-b',
  'inbox-drain-gate',
  'pm-own-fault-gate',
  'fleet-stop',
  // Removed hooks (29c6d0ac4).
  'mcp-health',
  'config-protection',
  // Wiring removed, the file stays for scripts/replay-stop-guard.js (01MAKP7V4X40WFAHKSXPHECZT1).
  'owner-question-guard',
  // Removed hooks (01MAKR2MQWD241R4T6S3KGD50Q).
  'pm-backlog-stop-gate',
  'pm-p0-stop-gate',
]);

module.exports = { RETIRED_STOP_MEMBERS };
