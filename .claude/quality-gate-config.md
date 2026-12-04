# Quality Gate — autopilot Project Config

> Self-hosting: autopilot's own `.claude/quality-gate-config.md`. Loaded when
> `autopilot:quality-pipeline` runs inside the autopilot repo.

## Test Command

```bash
node scripts/affected-suites.js --base develop --fast --jobs 2 --run
```

Test step: select first, then run (from the repository root).

1. Run `node scripts/affected-suites.js --base <target-branch> --head HEAD --json`.
2. `mode: "selective"`: run every path in `suites` (it already includes `always_run`) and every path in `extra_runners`, and nothing else is required. `mode: "full"`: run `bash hooks/tests/run.sh` (the whole suite) plus every `extra_runners` entry, because run.sh does not run those.
3. An empty `suites` list is a pass only when every changed file is prose (selective, no `full_reasons`). An empty list from a non-prose change, or any `full` mode, is never a pass.
4. Release preflight is always the whole suite (`bash hooks/tests/run.sh` plus `extra_runners`), whatever the selector says.

`bash hooks/tests/run.sh` runs the L1 unit suite (`node --test hooks/*.test.js`) plus all L2 integration tests under `hooks/tests/*.test.sh`. Adopted in v2.7.5 (test-suite-foundation ship). The framework + per-layer conventions live in `hooks/tests/README.md`. Skill bodies and agent prompts remain prose — they don't have unit tests, but the hooks/scripts/lib code they orchestrate now does.

## Scan Command

**N/A** — autopilot has no pre-commit scan script. Use the inline completeness gate: `git diff develop..HEAD | grep -iE 'TODO|FIXME|XXX|HACK|placeholder|stub|not.implemented'` returns empty.

## Code Review

Primary: dispatch `autopilot:reviewer` (the methodology-disciplined reviewer that ships with this plugin — reads Three Red Lines into the system prompt).

Fallback: `superpowers:requesting-code-review` — **only if the `superpowers` plugin is installed AND** `autopilot:reviewer` is not available in the current session (e.g., dev-mode plugin and new agents added mid-session that require restart to register). If `superpowers` is not installed, there is no fallback: prompt the user to restart Claude Code so `autopilot:reviewer` registers, rather than skipping review.

Follow `skills/quality-pipeline/references/code-review.md` for the 4-tier severity grading and Handoff enum consumption table.

## Route Overrides

- **S**: completeness scan → review (skip test, skip scan script)
- **L**: completeness scan → review per phase + final pre-merge review (skip test, skip scan script)
- **hotfix**: completeness scan → review only

## autopilot-Specific Notes

- **Description changes are high-risk**: editing a skill's `description:` field changes Claude Code's routing behavior. Always include description changes in the review scope, not as "cosmetic".
- **Inspired By attribution**: if the diff absorbs external OSS / prior art, reviewer must check that `README.md` + `README.zh-TW.md` `Inspired By` sections have a corresponding entry (v2.2.1 mandate + v2.4.0 cross-check).
- **Version sync**: if `plugin.json` or `marketplace.json` version bumps, reviewer must confirm `grep -rn "<old-version>" . | grep -v CHANGELOG | grep -v "docs/plans/"` returns empty.

## CEO Mode

Quality gate is non-negotiable, even in CEO mode. CEO cannot self-certify — the reviewer dispatch is the audit committee.
