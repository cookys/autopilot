---
name: next
description: >
  Scan projects, plans, backlog, and proposals to recommend the next highest-priority task.
  Use when: "/next", "what should I work on", "下一步做什麼".
  Not for: planning, coding, quality checks.
---

> 不選引擎：派工由呼叫端經 scripts/dispatch.js 或 scripts/resolve-dispatch.sh 依 scripts/lib/routing-table.json 決定，本檔不寫死引擎或順序。

# Next — Work Recommender Engine

> Routing overlap? If this intent better matches a sibling skill, redirect per [references/routing-tiebreaks.md](../../references/routing-tiebreaks.md) (prefer backlog scanning over strategic prioritization debate).

Scan all work sources, present categorized results, converge to a single recommendation.

## Project Config (auto-injected)
!`cat .claude/next-config.md 2>/dev/null || true`

## Trigger

| Trigger | When | Notes |
|---------|------|-------|
| **Auto** | After `autopilot:project-lifecycle` completes | Replaces old Backlog Pickup |
| **Manual** | User types `/next` | Any time |
| **Deep** | `/next --deep` | Forces C-level scan |

## Scan Depth (Adaptive)

Read `.claude/next-state.json` to determine depth.

| Level | Condition | Scope | Time |
|-------|-----------|-------|------|
| **A** | Default | Structured data (INDEX/BACKLOG/plans/proposals) | Seconds |
| **B** | Last A > 12 hours ago | A + skill sizes, knowledge staleness, MEMORY.md size | 10-30s |
| **C** | `/next --deep` | B + git log cold zones, TODO/FIXME stats, deploy drift | 1-2 min |

Update `.claude/next-state.json` after each scan with ISO timestamps.

## Execution Flow

### Phase 0: Hygiene (Silent)

Process accumulated digests and improvement-queue without user interaction.
Details: [references/phase0-hygiene.md](references/phase0-hygiene.md)

### Phase 1: Scan All Sources

Source: fleet open tickets only (not docs backlog/plans). Rank by P0, then P1, then oldest.

| Category | Source | Method |
|----------|--------|--------|
| **Dev** | Fleet open tickets | P0 first, then P1, then oldest |
| **Maintenance** | `improvement-queue.json` | Pending items (from Phase 0) |
| | [B] `skills/*/SKILL.md` | Skills > 200 lines |
| | [B] MEMORY.md | > 170 lines |
| | [B] `~/.autopilot/distill/scan-state.json` | mtime > 14 days OR file missing (scan never ran) → list "distill frequency scan overdue" under Maintenance |
| **Knowledge** | `session-digests/` | Phase 0 results |
| | [B] `knowledge/*.md` | `last-verified` > 30 days |
| **Tech Debt** | Fleet open tickets (tech-debt) | List all |
| | [C] `src/` | TODO/FIXME count |
| | [C] `git log --since="30 days ago"` | Untouched src/ subdirectories |

### Phase 2: Rank + Recommend

```
P0: Fleet open tickets, P0
P1: Fleet open tickets, P1
P2: Fleet open tickets, oldest first
P3: Maintenance — improvement-queue + stale knowledge
P4: Tech debt (list only)
```

### Phase 3: Output

```
-- Global Scan (<A/B/C> level) --

[Dev]
  - <item> — <source>, <size>

[Maintenance]
  - <item> — <type> (S)

[Knowledge]
  - <N> session digests processed (<M> recorded, <K> skipped)

[Tech Debt]
  - <item> — fleet open ticket

---
Recommendation: <highest priority item>
  Reason: <why this one>
  Size: <S/L>
  Next: confirm then invoke autopilot:dev-flow
```

If all sources empty: suggest `/next --deep` or propose new features.

### Phase 4: After User Confirms

- User agrees → invoke `autopilot:dev-flow` with selected task
- User picks another → invoke `autopilot:dev-flow` with user's choice
- User skips all → end

## Relationship to Other Skills

| Skill | Relationship |
|-------|-------------|
| `autopilot:dev-flow` | Execution engine — `/next` selects task, dev-flow takes over |
| `autopilot:project-lifecycle` | Invokes `/next` after archiving |
| `digest-review (absorbed)` | Absorbed into Phase 0 |
| `improvement-queue (absorbed)` | Absorbed into Phase 0 ([references/phase0-hygiene.md](references/phase0-hygiene.md)) |
| `memory-health (absorbed)` | B-level partially calls its checks; see `autopilot:learn` skill, Knowledge Health Audit section |

## Autonomous auto-pick (CEO / l4-l6 idle transitions)

When a depth-0 brain picks the next item WITHOUT the user (CEO mode idle
transition), the pick is a proxy decision. Fleet open tickets are the primary
source, ranked P0, then P1, then oldest — the same order as Phase 1. Only when
fleet returns no open tickets does the pick fall back to
[`scripts/next-pick.js`](../../scripts/next-pick.js): `parse` extracts
machine-readable candidate rows from the resolved `<backlog>`, `pick` ranks them
deterministically from a materialized record (user class-weights outrank every
system signal) and appends the pick + record to the
decision ledger for the round-end report. Interactive `/next` keeps this skill's
judgment flow — the script is the autonomous path's deterministic subset, behind
the fleet source.
A row's `age_days` comes from its `Since` date (`parse --today YYYY-MM-DD` fixes the reference day).

Backlog `Effort` values are `XS`–`XL` with an optional `!`/`急` urgent suffix; the retired values `Fix`/`H` are rejected. Migrate a backlog with `node scripts/migrate-backlog-entries.js --rename-effort --apply`.

## See Also

- [Phase 0 Hygiene Details](references/phase0-hygiene.md)
- `autopilot:dev-flow` — task execution after selection
- `autopilot:learn` — called when Phase 0 finds high-value digests
