# Skill listing gates (per-role defaults)

One switch per seat: which skills appear in the opening `<available_skills>`
listing for that role. Defaults live in [`config/skill-gates.json`](../config/skill-gates.json);
[`scripts/skill-gates.js`](../scripts/skill-gates.js) emits them as Claude
Code settings `skillOverrides` and measures the before/after listing size.

## Mechanism — only what was verified

Verified against the installed Claude Code 2.1.358 binary (strings search,
2026-12-28): settings key `skillOverrides`, keyed by skill name, values

- `"name-only"` — lists the skill without its description
- `"user-invocable-only"` — hides it from the model listing but keeps `/name`
- `"off"` — hides it from both

Absent = on (full listing). The binary's own settings description reads:
"Per-skill listing overrides keyed by skill name. ... Absent = on."

Checked and **not** used, because no basis was found:

- **Agent frontmatter `skills:`** — no such key in `agents/*.md` or in the
  binary's agent-definition field set (only `tools`, `model`,
  `omitClaudeMd`, `disallowedTools` appear). `disallowedTools` denies tools,
  not skills.
- **plugin.json `skills` list** — `plugin.json` has no skills field; skill
  discovery is a directory scan of `<plugin>/skills/` and `.claude/skills/`.
- **Skill frontmatter `disable-model-invocation`** — exists in the binary,
  but it is a global per-skill switch baked into the `SKILL.md` itself, so
  it cannot give a foreman and an implementer different listings. Not used
  for per-role gating.

## Defaults

| Role | On the listing | Off the listing (still `/name`-reachable) |
|---|---|---|
| foreman | all 33 skills (7,535 description bytes) | none |
| implementer | none (0 bytes) | all 33, `user-invocable-only` |
| main (depth-0) | 24 lifecycle + boundary/PM-used skills (5,543 bytes) | 9 worker/human-only skills, `user-invocable-only` |

`user-invocable-only` is used everywhere, never `off`: a skill named in a
task brief stays reachable by `/name` (and by reading its `SKILL.md` path),
only the opening listing cost is dropped.

## Use

```bash
# Measure before/after (re-runnable; no API call)
node scripts/skill-gates.js --measure

# Emit settings JSON for one role, e.g. into a sandbox config dir or --settings
node scripts/skill-gates.js --emit --role implementer --out <sandbox>/settings.json
node scripts/skill-gates.js --emit --role main > <sandbox>/settings.json

# Validate defaults against skills/ on disk (wired into sync-all.sh --check)
node scripts/skill-gates.js --check
```

`--emit --out` refuses any path under a real config dir — `~/.claude`, or the
profile dir `CLAUDE_CONFIG_DIR` selects when set (exit 2). Merge the emitted
JSON into a sandbox config dir, or pass it via `claude --settings <file>`;
never edit a seat's real config directory.

## Numbers (measured 2026-12-28, this checkout)

Full listing, all 33 skills: **7,535 description bytes / 6,763 chars**.
This is the description-only floor: the live `<available_skills>` block also
carries per-skill name/namespace framing, so a real session's block is larger
(the game seat's ~24,627-char average includes that framing plus other
plugins' skills).

| Role | Listing bytes | Listing chars | Saved vs full |
|---|---|---|---|
| foreman | 7,535 | 6,763 | 0 |
| implementer | 0 | 0 | 7,535 bytes (100%) |
| main | 5,543 | 4,961 | 1,992 bytes (26.4%) |

Re-run `node scripts/skill-gates.js --measure` to reproduce; the numbers
move only when a `SKILL.md` description or `config/skill-gates.json` changes,
and `--check` (in `sync-all.sh --check`) fails on unknown skill keys or bad
values.
