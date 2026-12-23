// v74/awaiting-steps.ts — the awaiting card's operator-steps rule, extracted from feeds.ts as a pure function
// with zero imports: model.ts takes it directly (mods/live/look-target.test.js loads model.ts with a bare
// `node`, which cannot resolve feeds.ts's own extensionless imports), and feeds.ts re-exports it so every
// existing reader and test keeps one rule.

// The operator steps an awaiting card shows (8 待辦): the card's `awaiting_operator` note split on newlines first
// (blank lines dropped, trimmed) — the store writes the step there and `close --awaiting-operator` rewrites it, so
// it wins over a stale `operator_steps` stored at open (scripts/open-decision.js awaitingTextFor: an explicit
// --awaiting-operator wins; hooks/tests/open-decision-operator-steps.test.sh (e)); when it is absent or splits to
// nothing too, the card's own operator_steps; when that is empty as well, the question as the single step. A card
// with no steps must not vanish from the 待辦 page (it used to be filtered out and the page read 「目前沒有待辦卡」).
// One rule for every reader of the store (the feed parse, the model's durable read, the page draw). Pure.
export function awaitingSteps(c: { operator_steps?: readonly unknown[]; awaiting_operator?: unknown; question: string }): string[] {
  const note = typeof c.awaiting_operator === 'string' ? c.awaiting_operator.split('\n').map(l => l.trim()).filter(l => l !== '') : []
  if (note.length > 0) return note
  const steps = Array.isArray(c.operator_steps) ? c.operator_steps.filter((s): s is string => typeof s === 'string' && s.trim() !== '').map(s => s.trim()) : []
  return steps.length > 0 ? steps : [c.question]
}
