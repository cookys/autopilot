'use strict';

/**
 * ticket-claim-key.js — the ONE derivation of the (ticket, version) claim key.
 *
 *   revisionOf(row)   -> the revision a fleet task show row carries, or "" when it has none
 *   digestOf(ticket)  -> first 32 hex of sha256(ticket): the stable key a ticket without a
 *                        revision claims under (same formula refill-claim.sh's `version` verb
 *                        uses when --revision is empty)
 *
 * Shared by scripts/ticket-run.sh (claim gate AND the verified writeback's re-check) and
 * scripts/refill-claim.sh, so the two sites can never drift: task.version is the fleet admit
 * dedup key (free text), NOT a revision — only the revision fields are claim keys.
 * Node >= 20.10, built-ins only. No I/O, no state: pure functions.
 */

const crypto = require('crypto');

// A fleet task show row carries the revision at the top level or under `task` (the hub's
// shapes differ); a row with none carries "". The candidate order (task.revision, then the
// row's own revision) is the same one refill-sweep's candidate walk and ticket-run's claim
// gate read, so every entry derives the same key from the same row.
function revisionOf(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return '';
  return [row.task?.revision, row.revision].find((v) => typeof v === 'string' && v !== '') || '';
}

// The digest key: first 32 lowercase hex of sha256 over the ticket id (the same bytes
// refill-claim.sh hashes when --revision is empty).
function digestOf(ticket) {
  return crypto.createHash('sha256').update(String(ticket)).digest('hex').slice(0, 32);
}

module.exports = { revisionOf, digestOf };