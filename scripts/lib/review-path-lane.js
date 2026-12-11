'use strict';
// Lane for a review-path spend: --lane, else AUTOPILOT_REVIEW_LANE, else the caller repo
// (data-class-policy.laneFromRepo — the same origin-pin inference dispatch-hetero.sh's
// check-lane uses when the brief has no Lane header). Empty means undeclared, fail-closed.
const { laneFromRepo } = require('./data-class-policy');

function resolveReviewLane({ lane = '', env = process.env, repoDir = '' } = {}) {
  const explicit = String(lane || '').trim();
  if (explicit) return explicit;
  const fromEnv = String((env && env.AUTOPILOT_REVIEW_LANE) || '').trim();
  if (fromEnv) return fromEnv;
  return String(laneFromRepo(repoDir || process.cwd()) || '').trim();
}

module.exports = { resolveReviewLane };
