# autopilot — Agent Instructions

Follows the [agents.md](https://agents.md/) convention. **規則正本見 [`CLAUDE.md`](CLAUDE.md)**（引導表也在那裡：要做什麼、先看哪裡）；本檔只留非 Claude 工具獨有的內容。Portability: [`references/multi-agent-portability.md`](references/multi-agent-portability.md)。

Codex, agy and OpenCode do not descend into subdirectories: before working in `scripts/`, `skills/`, `references/`, `platforms/` or `mods/`, read that directory's `AGENTS.md` and the `CLAUDE.md` it names, in full.

## Project structure

```
skills/              34 lifecycle/methodology skills (SKILL.md)
agents/              methodology agents (reviewer, debugger, planner, foreman, …)
hooks/               Claude Code hooks (bash + JS) and hooks.json manifest
platforms/codex/     Codex skills + production PostCompact package + repo-local marketplace
.opencode/           OpenCode wrapper (opencode.json; plugin entry .opencode/plugin-package/server.ts)
.claude-plugin/      Claude Code plugin manifest (canonical for version + description)
plugin.json          Root mirror of .claude-plugin/plugin.json (for non-Claude tools)
references/          Cross-skill reference docs (blind-dispatch, model-routing, portability)
scripts/             Deterministic tooling — prefer these over LLM judgment for mechanical work
docs/                projects/ (active + archive), plans/, BACKLOG.md, CHANGELOG.md
.githooks/           Repo-tracked pre-commit hooks (activated via scripts/install-hooks.sh)
```

## Conventions

- **Severity vocabulary**: `🔴 Critical / 🟠 Major / 🟡 Minor / 🔵 Suggestion` (`think-tank*` skills use lowercase `critical / important / minor` risk tags).
- **No hardcoded dispatch metadata** in skill files. Use `scripts/resolve-dispatch.sh` to map role → `{model, mode, agent}` JSON.
- **Prefer scripts over LLM judgment** for mechanical work (regex scans, JSON parsing, diff filtering). When you write a new script, list it in `docs/dev/scripts-index.md` and the relevant skill's "Available Scripts" table.
- Preserve published and user-facing contracts by default; remove internal compatibility shims once every in-repository consumer is migrated. A deliberate public break requires explicit authorization, a versioning decision, migration notes, CHANGELOG coverage, rollback guidance, and contract validation.
- Choose the least lifecycle-complex implementation; reuse order: standard library, existing dependency, well-maintained library, then custom; justify any new dependency.

## Testing / build

- **Skill structure**: `scripts/validate.sh` checks every `SKILL.md` has YAML frontmatter (`name`, `description`) and the required structure.
- **Version manifest sync**: `node scripts/sync-version.js --check` (read-only); run it before any commit that touches version metadata.
- **Hook inventory drift**: `node scripts/check-hook-inventory.js --check` (read-only) is the single source of truth for the hook tally.
- **Pre-commit gate**: after `scripts/install-hooks.sh` once per clone, `git commit` runs `.githooks/pre-commit` (version, agent-body, canonical-invariants and change-scoped readme/hook-inventory checks). Any drift blocks the commit.
- **No build step for production**: skills, agents and hooks ship as source.
- **Generated, never hand-edited**: `platforms/codex/plugin` is produced by `scripts/sync-codex-plugin-skills.sh`; never hand-edit it or add a Codex hook without a probed adapter phase. Read `platforms/AGENTS.md` first.

## PR / contribution

- **Branch naming**: `feat/<scope>`, `fix/<scope>`, `chore/<scope>`, `docs/<scope>`. Multi-phase work: `<type>/v<version>-<short-name>`.
- **Commit messages**: Conventional Commits style (`type(scope): summary`); one logical change per commit; for phased work, each phase is an independent commit (bisect-friendly).
- **Severity in PR descriptions**: use the unified `🔴 / 🟠 / 🟡 / 🔵` vocabulary for reviewer findings.
- **Plans go in `docs/plans/`** with date prefix (`YYYY-MM-DD-<name>.md`).
- **Spike before assert**: any cross-platform claim (env var, CLI subcommand, directory path) must be verified by official-doc URL or by running the real tool before it is written into reference material.

## What autopilot gives you (any agent)

Codex and OpenCode do not receive the SessionStart injection, so they must read this table themselves and open `skills/<name>/SKILL.md`.

| Trigger | Skill |
|---------|-------|
| Starting code work, "I'm working on X", quick fix, hotfix, continuing from yesterday | `autopilot:dev-flow` |
| Research options, "what do others use", compare X vs Y, 業界怎麼做 | `autopilot:survey` |
| Strategic decision, need perspectives, tradeoff analysis, 要辯論一下 | `autopilot:think-tank` |
| Irreversible decision, genuine stalemate, Hegelian dialectic, 不可逆決策, 兩邊都有道理, 辯證一下 | `autopilot:think-tank-dialectic` |
| Full delegation, "get it done", CEO mode, 搞定, 全權處理 | `autopilot:ceo-agent` |
| Pre-commit/merge quality checks, "is this ready?" | `autopilot:quality-pipeline` |
| Archive project, bootstrap from plan, set up tracking | `autopilot:project-lifecycle` |
| Onboard a repo to autopilot, scaffold .claude config | `autopilot:onboard` |
| Save a lesson, "record this", knowledge audit | `autopilot:learn` |
| Retrospective, commit history analysis, 回顧 | `autopilot:retro` |
| What to work on next, /next, highest priority | `autopilot:next` |
| Compare two implementations, feature parity check | `autopilot:audit` |

**Owner decision cards.** `node scripts/open-decision.js open --category <money|identity|presence|goal|public-release|unbackable-loss|authority> --executor <address> --question <q> --option <label>::<description> --recommendation <label> --why <reason> --not-authorized <boundary>[:<why>]` (two+ `--option`, or `--free-text`). `--category` (else exit 7), `--executor`, `--not-authorized` required; boundary `read_only|reversible|external|irreversible|goal-change|scope-expansion|resources-2x|red-line`; `/l3`–`/l6` refuses (exit 3) a class the DOA lets you decide alone. Close: `close --id <id>`. `--due <ISO|+4h>`: uncounted until due; `--kind remind`: no options, `done --id <id>`; `due-sweep`: `DUE <id> <title>` once each. Write the id; act on `[待決回覆]`.

**Dispatch rails.** Selection table: [references/hetero-dispatch.md](references/hetero-dispatch.md). Scripts: `scripts/dispatch-consult.sh`, `dispatch-discuss.js`, `dispatch-explore.sh`, `dispatch-plan-review.js`, `dispatch-review.sh`, `dispatch-batch.sh`, `dispatch-foreman.sh`, `dispatch-author.sh`, `dispatch-hetero.sh`.

**Hetero review.** Follow `skills/hetero-review/SKILL.md`. Poll with `node scripts/dispatch-status.js` (`--run <run-id>`, or `--log <path>`, or `--list`). Wait with `node scripts/wait-dispatch-results.js --ledger <path> --expect <run_id>.<stage>` (optional `--timeout`, `--poll`, `--json`).

**Claude Code hooks only.** `Lane:`, `Budget-Ack:`, `Bash-Cap:`, and an `Engine:` header on subagent dispatch prompts are enforced by Claude Code hooks. On other platforms they are text conventions to follow by hand.

## Orchestration discipline

見 [`references/CLAUDE.md`](references/CLAUDE.md)（正本，含派工與 CI 讀 log 規則）。

## Cross-platform notes

Platform config and skill discovery differ; see [`references/multi-agent-portability.md`](references/multi-agent-portability.md) for the verified table; see also `platforms/CLAUDE.md` for skill-sharing paths and the Codex/OpenCode packages. Fleet watch, upload/fetch, task_result: `skills/fleet-usage/SKILL.md`.
