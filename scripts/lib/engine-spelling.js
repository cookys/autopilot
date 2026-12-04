'use strict';
// BL-0157 / BL-0187: the Kimi Code seat has been recorded under two spellings -- scorecard rows use
// `kimi-code-k3`, strike rows `kimi-code/k3`. The equivalence is the `kimi-code` provider prefix
// followed by `/` or `-`; nothing else is aliased (`kimi-codex-k3`, `kimi-code/k3-256k` stay
// distinct).
// BL-0446: `glm-5.3` (routing / noncq pools) and `GLM-5.3` (provider bootstrap) are one engine.
// Only those two strings; `glm-5.3-flash` and `local-glm` stay distinct. Canonical is `GLM-5.3`.
// Normalise on READ/COMPARE only: recorded rows and seat_hash inputs are never rewritten,
// because seat_hash is part of each row's identity and the model id is sent to the runner verbatim.

const KIMI_CODE_ENGINE_RE = /^kimi-code[/-](.+)$/u;
const GLM_53_SPELLINGS = ['GLM-5.3', 'glm-5.3'];

// Every spelling equivalent to `engine` (the engine itself when it has no alias).
// The first entry is the canonical spelling used for grouping keys.
function engineSpellings(engine) {
  if (typeof engine !== 'string') return [engine];
  const m = KIMI_CODE_ENGINE_RE.exec(engine);
  if (m) return [`kimi-code/${m[1]}`, `kimi-code-${m[1]}`];
  if (GLM_53_SPELLINGS.includes(engine)) return GLM_53_SPELLINGS.slice();
  return [engine];
}

function sameEngine(a, b) {
  return a === b || engineSpellings(a).includes(b);
}

// One stable spelling per equivalence class, for grouping / dedupe keys only.
function canonicalEngine(engine) {
  return engineSpellings(engine)[0];
}

// Model families of Chinese vendors (family ids as familyOfEngine / seat-fallback KNOWN_FAMILIES spell them).
// A seat in one of these families that is flagged `cn_gate` in routing-table.json (pace) may only take mechanical
// XS/S work and is never the sole reviewer (PM ruling 2026-11-15, DeepSeek reviewer seat).
const CHINESE_FAMILIES = new Set(['minimax', 'moonshot', 'zhipu', 'alibaba', 'deepseek', 'meituan']);

function isChineseFamily(family) {
  return typeof family === 'string' && CHINESE_FAMILIES.has(family.trim().toLowerCase());
}

module.exports = { engineSpellings, sameEngine, canonicalEngine, CHINESE_FAMILIES, isChineseFamily };
