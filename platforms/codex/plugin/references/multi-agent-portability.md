# Multi-Agent Portability — Verified Facts

How autopilot's skills, agents, and hooks map onto the various coding-agent platforms that share overlapping conventions. **Every claim below has a source URL, an empirical-verification note, or is explicitly marked as unverified.** Past lesson (cuts both ways): a previous version of this doc fabricated env vars and CLI subcommands; the *correction* of that version then over-corrected — it labelled `agy plugin validate` and the root-`plugin.json` requirement as "fabricated," but installing real `agy` 1.0.1 (2026-05-29) showed both are genuine. Assert only what you've run or cited.

Last verified: 2026-08-05 (Codex 0.146.0 structured `PreToolUse` denial was retained as D1 probe evidence only; the production package registers the `PostCompact` manual+auto boundary plus, since v2.36.11, the advisory `dirty-protected-paths` reminder on `Stop`/`SessionEnd` (registration only; Codex live-fire unverified), and does not ship Codex-thread-bound direct-mutation enforcement; agy native response+usage JSON on 1.1.10; Grok headless JSON usage on 0.2.118; OpenCode truncation on installed 1.17.15 and isolated 1.18.11; Claude Code driver/hook baseline on 2.1.220; earlier package and portability probes retained below).

---

## 1. Platform Comparison

| Dimension | Claude Code | OpenCode | Codex (OpenAI) | Antigravity (`agy`) |
|---|---|---|---|---|
| Plugin manifest | `.claude-plugin/plugin.json` ([docs](https://code.claude.com/docs/en/plugins-reference)) | `opencode.json` ([docs](https://opencode.ai/docs/config/)) | `.codex-plugin/plugin.json` inside a plugin package; repo-local marketplaces use `.agents/plugins/marketplace.json`. Verified empirically with `codex plugin marketplace add ./platforms/codex` on codex-cli 0.142.5. `~/.codex/config.toml` remains the per-user config surface. | **root `plugin.json`** for `agy plugin validate`; `.claude-plugin/plugin.json` for `agy plugin install` (detects `source: claude-code`). Verified empirically agy 1.0.1 — agy natively imports Claude Code plugins, no `gemini-extension.json` needed. |
| Skill format | `SKILL.md` with YAML frontmatter (`name`, `description`) | same SKILL.md format ([docs](https://opencode.ai/docs/skills/)) | same SKILL.md format ([docs](https://developers.openai.com/codex/skills)) | same SKILL.md format ([docs](https://antigravity.google/docs/skills)) |
| Skill discovery paths | `<plugin>/skills/`, `.claude/skills/` | `.opencode/skills/`, `.claude/skills/`, `.agents/skills/`, `~/.config/opencode/skills/`, `~/.claude/skills/` ([docs](https://opencode.ai/docs/skills/)) | `<repo>/.agents/skills/`, `~/.agents/skills/`, `/etc/codex/skills/`, bundled ([docs](https://developers.openai.com/codex/skills)); installed Codex plugins can also declare `skills: "./skills/"` in `.codex-plugin/plugin.json` (verified 2026-07-01). | imported via `agy plugin install <repo>` (registry, not a scan path). `agy plugin validate <repo>` reads `skills/` by convention. The codelabs `~/.gemini/antigravity/skills/` path is NOT the plugin mechanism — superseded by empirical agy 1.0.1 testing. |
| Plugin code | bash/JS hooks invoked by Claude Code via `hooks.json` | in-process TypeScript module exporting hooks ([docs](https://opencode.ai/docs/plugins/)) | Autopilot's Codex package exposes generated lifecycle skill projections plus the existing production `PostCompact` (`manual|auto`) command hook. The structured `PreToolUse` denial is retained as D1 probe evidence only; no Codex-thread-bound direct-mutation enforcement is shipped. Canonical sources live under `platforms/codex/`; generated package mirrors are byte-gated. The separate `hook-probe/` and unregistered `pre-effect.js` remain non-production evidence tooling. This does not imply Claude hook parity. | imports Claude Code plugins directly (`source: claude-code`); reuses `hooks/hooks.json` + `skills/` + `agents/` |
| Plugin env vars | `CLAUDE_PLUGIN_ROOT` (in hook commands; [issue #27145](https://github.com/anthropics/claude-code/issues/27145)) | none injected; plugins receive `{ project, client, $, directory, worktree }` as context argument ([docs](https://opencode.ai/docs/plugins/)) | `CODEX_HOME` (defaults to `~/.codex/`); plugin hooks receive `PLUGIN_ROOT` / `PLUGIN_DATA` plus `CLAUDE_PLUGIN_ROOT` / `CLAUDE_PLUGIN_DATA` compatibility vars per Codex docs; **no** `CODEX_PLUGIN_ROOT` | unverified — `agy plugin validate/install` don't reveal runtime hook env injection (would need to observe a hook process spawned by agy) |
| Plugin CLI | n/a (loaded at install) | n/a (auto-discovered) | `codex plugin {marketplace,add,list,remove}` — verified through codex-cli 0.146.0. `marketplace upgrade` refreshes configured **Git** snapshots and rejects a local marketplace name. Local install flow: `codex plugin marketplace add ./platforms/codex`, then `codex plugin add autopilot@autopilot-local`. | `agy plugin {validate,install,uninstall,list,enable,disable,import,link}` — verified agy 1.0.1. `validate <path>` + `install <path>` both exit `[ok]` on this repo. |
| Hook event names | `SessionStart / PreCompact / PreToolUse / PostToolUse / Stop` ([docs](https://code.claude.com/docs/en/hooks)) | `session.created / session.compacted / tool.execute.before / tool.execute.after / …` ([docs](https://opencode.ai/docs/plugins/)) | `SessionStart / PreToolUse / PermissionRequest / PostToolUse / PreCompact / PostCompact / UserPromptSubmit / SubagentStart / SubagentStop / Stop` documented; installed production package retains `PostCompact` for both `manual` and `auto`. The `PreToolUse` structured denial is probe evidence only; plugin hooks require trust review before running. | imports Claude Code `hooks.json`; runtime event-firing behavior unverified |
| **Capability tier** | **full-plugin** (skills + agents + hooks load natively) | **full-plugin** (skills via `.agents/skills/`, agent bodies via `{file:..}`, plugin hooks in-process) | **adapter-tier** for seven generated lifecycle projections plus the production `PostCompact` recovery boundary. D1 `PreToolUse` denial is an unregistered probe; no Codex-thread-bound direct-mutation enforcement is shipped. Managed Engine admission, other Claude hooks, apps, MCP servers, and general hook parity are not claimed. | **instruction-tier** (skills do NOT load in `-p`; methodology must travel inside the prompt — see § agy spike; interactive-mode untested) |

### Things explicitly NOT verified

These remain **unverified** (searched + not confirmed, OR only partially probed):

- `CODEX_PLUGIN_ROOT`, `AGY_PLUGIN_ROOT`, `GEMINI_PLUGIN_ROOT`, `AGENT_PLUGIN_ROOT`, `OPENCODE_PLUGIN_ROOT` environment variables — none documented; `agy plugin validate/install` testing does not exercise runtime hook env injection, so the `agy`/`gemini` ones remain genuinely unconfirmed. **Do not use in code.**
- Whether `agy` actually fires the imported `hooks.json` hooks at runtime, and what env it injects — `agy plugin install` registers them (`components: [..., hooks]`) but firing behavior was not observed.

### Corrected — previously mislabelled as NOT verified

Don't claim cross-platform env vars or CLI subcommands without verifying — by official doc URL OR by running the real tool. Both fabrication (`CODEX_PLUGIN_ROOT` etc. shipped to main) and over-correction (`agy plugin validate` wrongly called fabricated) happened; no URL or tool run means a Spike candidate, not a fact.

Empirical `agy` 1.0.1 testing (2026-05-29) overturned earlier claims in this doc:

- **`agy plugin validate <path>` EXISTS** and exits `[ok]` on this repo (16 skills / 5 agents / 25 hooks processed). The earlier "not in the subcommand list" claim came from a possibly-stale [deepwiki](https://deepwiki.com/google-antigravity/antigravity-cli/2-getting-started) source. The original PM commit's `agy plugin validate .` instruction was correct.
- **Root `plugin.json` is required by `agy plugin validate`** — removing it yields `Error: missing plugin.json`. So root `plugin.json` is NOT merely npm/GitHub metadata (as a later edit claimed) — it has a real consumer.
- `agy plugin` full subcommand set (verified): `validate, install, uninstall, list, enable, disable, import, link`.

### OpenCode Go (`opencode-go`) — endpoint routing is PER MODEL (verified 2026-09-21, <host>)

Official table: <https://opencode.ai/docs/go/>. Authoritative live model list:
`GET https://opencode.ai/zen/go/v1/models` with `Authorization: Bearer <key>` (31 ids).
Everything below was **re-derived by running it**, not read off the docs alone.

**There is no single base path.** `models.dev` reports one `api` field
(`https://opencode.ai/zen/go/v1`) and one adapter (`@ai-sdk/openai-compatible`) for the
whole provider; that is NOT how the service routes. Each model is served on ONE
protocol, and hitting the wrong one returns `503 Upstream request failed: Endpoint is
unavailable.` — which reads exactly like an outage and is not one. This cost a wrong
conclusion once already ("the provider is down"): it was down for *that model on that
path only*.

| Protocol | Path | Auth header | Body |
|---|---|---|---|
| Anthropic Messages | `/zen/go/v1/messages` | `x-api-key` (Bearer → 401) | `{model, max_tokens, messages}` |
| OpenAI Responses | `/zen/go/v1/responses` | `Authorization: Bearer` (x-api-key → 401) | `{model, input, max_output_tokens}` |
| OpenAI Chat Completions | `/zen/go/v1/chat/completions` | `Authorization: Bearer` | `{model, max_tokens, messages}` |

**`x-opencode-session` is REQUIRED on both.** Omit it and the request fails
`400 MissingSessionID` before the model is ever consulted. Any `ses_`-prefixed string is
accepted — it does not have to be a session the CLI created.

Probed all 31 ids against both paths (`max_tokens`/`max_output_tokens` 16, status only):

- **Messages only (9)**: `kimi-k3`, `minimax-m2.5`, `minimax-m2.7`, `minimax-m3`,
  `qwen3.6-plus`, `qwen3.7-plus`, `qwen3.7-max`, `qwen3.8-max`, `qwen3.8-flash`
- **Responses only (5)**: `muse-spark-1.2-contributor`, `muse-spark-1.3-contributor`,
  `grok-4.6`, `grok-4.7`, `gpt-5.6-luna`
- **Both (5)**: `deepseek-flash`, `deepseek-v4-flash`, `deepseek-v4-flash-vision-exp`,
  `deepseek-v4.1-flash`, `deepseek-v4-pro`
- **Neither — 503 on both (12)**: `glm-5.1`, `glm-5.2`, `glm-5.3`, `glm-5.3-flash`,
  `kimi-k2.6`, `kimi-k2.7-code`, `mimo-v2.5`, `mimo-v2.5-pro`, `hy3`, `hy4-preview`,
  `omen-alpha`, `longcat-2.0`

A model listed by `/v1/models` is therefore **not** evidence it is reachable; 12 of 31
are listed and serve nothing. Re-probe before planning an administration around one.

**Reasoning budget applies here too.** `muse-spark-1.3-contributor` at
`max_output_tokens: 64` returns `status: "incomplete"`, `output_tokens: 64` of which
`reasoning_tokens: 61`, and an output array with **no** `output_text` part. At 4096 it
returns `status: "completed"` with 167 reasoning tokens and the answer. Same failure as
qwen3.8-flash-next on the Anthropic path (v2.36.83), but the signal differs: Responses
says `status: "incomplete"`, Messages says `stop_reason: "max_tokens"`. A transport
added for Responses must diagnose its own signal — the v2.36.83 check does not fire here.

**Third path, 2026-09-23.** The official Go table at <https://opencode.ai/docs/go>
now lists Chat Completions as its own route. The 2026-09-21 "neither" list above
only probed Messages and Responses, so it is not a reachability verdict for
`/v1/chat/completions`. Live probe the same day: `mimo-v2.6-pro` is 503 on both of
those and **200** on `POST /v1/chat/completions` (`choices[0].message.content` was
`PONG`; `reasoning_content` came back beside it and is not the answer). The Go
table puts MiMo, GLM, Kimi, DeepSeek, Hy, and LongCat on that path, and
muse-spark on Responses. The client rules on that page also want a stable
`x-opencode-session` and a user agent that is not a generic HTTP-library name.

`scripts/qualification-review-provider.js` speaks all three
(`QRP_HTTP_PROTOCOL=messages|responses|chat_completions`) and sends
`x-opencode-session` when `QRP_OPENCODE_SESSION` is set. The chat path also sends
`User-Agent: autopilot-qualify/1.0`. `QRP_CLI_KIND=opencode` remains
ALWAYS-REFUSED (2026-09-07 adversarial probe: `--agent plan` does not block
bash), so the CLI is not a fallback for an HTTP seat.

### OpenCode 2.x adaptor — verified current host (opencode v2.0.32, spike 2026-10-18)

opencode 2.x removed `run --dir`, `--pure` and `--variant`, so every v1-shaped call exits rc=1. Autopilot keeps **two adaptors side by side**, chosen from the major number of `<opencode> --version` (read once per call). An unknown major refuses with a precondition failure; nothing is guessed. v1 behaviour is unchanged. One owner for argv/env/cwd: `scripts/lib/opencode-containment.js` (`buildPlan`; shell callers use its `plan` / `assert-plan` CLI).

| | v1 (1.x) | v2 (2.x) |
|---|---|---|
| argv | `run --dir <dir> --pure -m M [--agent locked] [--variant V] --format json` | `run --standalone -m M#V --agent locked --format json` (`--dir/--pure/--variant` do not exist) |
| working dir | `--dir` | the process cwd **and `$PWD`** (v2 resolves its project dir from `$PWD`: a `spawn(cwd:)` without `PWD` wrote a file into the caller's directory) |
| background service | none | `--standalone` is mandatory: without it `run` talks to the background `opencode serve --service`, the caller's env is ignored and `Agent not found: "locked"` follows (spike t17) |
| deny-all config | `OPENCODE_CONFIG_CONTENT` `{permission, agent}` | v2-native keys `{permissions:[{action,resource,effect}], agents:{locked:{mode,permissions}}}`; a v1-shaped config is also honoured but the canonical form is the v2 one |
| project config | empty `--dir` | `OPENCODE_DISABLE_PROJECT_CONFIG=1` plus an empty cwd outside any git worktree |
| credentials | `auth.json` copied into a clean home | credentials live in `opencode.db`: `auth export --standalone` (real env, 0600 file in the seat's temp root) then `auth import --standalone` under the clean home; the export file is deleted at once and the whole root after the call |
| tool names in events | `bash`, ... | `read`, `shell`, `execute`, ... |
| plugins / MCP | `--pure` | **no equivalent and no env switch found**: a global config home with an MCP server or a v2-style plugin loads (spike t14/t18). Only the clean config home keeps them out (P2). |
| effort | `--variant V` (max clamps to xhigh) | `#V` appended to the model (same clamp); an unknown variant fails closed (`Variant "x" is not available`) |
| write-capable implementer | `run --dir <wt> --pure ...` | `run --standalone -m M#V --format json`, cwd = worktree, `PWD` set; a plain `write` tool call completed without `--auto` in a clean home (live check 2026-10-18) |

Ambient `OPENCODE_PERMISSION` (measured 2026-10-18, isolated HOME/`XDG_*`, no model call): on v1 (1.19.3) `OPENCODE_PERMISSION='{"*":"allow",...}'` REPLACES the injected top-level `permission` in `debug config` (the inject's `"*":"deny"` is gone) and adds allow rules to the `locked` agent's ruleset, but the agent's own `permission: {"*":"deny"}` sits last and still resolves read, bash and edit to deny (`debug agent locked`). A live tool call was not run (a nonexistent model cannot issue one), so this is a resolved-ruleset result, not an executed-tool result. On v2 (2.0.32) the string `OPENCODE_PERMISSION` is absent from the binary, so it is not read. Both adaptors clear it anyway, together with `OPENCODE_CONFIG`, `OPENCODE_CONFIG_DIR` and `OPENCODE_CLI_CONFIG_CONTENT` (`CLEARED_ENV` in `scripts/lib/opencode-containment.js`; the assertions refuse a plan whose effective env still carries one).

Audit (v2): a hallucinated call to a tool the locked agent does not have comes back as `tool_use` with `state.status:"error"` and `No tool named "<x>" is currently available` and `providerResult.executed:false` (spike t13). Only that exact shape is let through (nothing ran); any `completed`, `running` or other error tool event still voids the seat. v1 stays strict. Fixtures: `scripts/lib/fixtures/opencode-v2/` (trimmed real streams t6/t7/t13).

Discovery and plugin interface (v2.0.32, verified 2026-10-18 by running the real binary in a sandbox with private HOME and `XDG_*`):

- `opencode debug --help` lists only `agents`, `config`, `paths`. `debug skill` and `debug agent <name>` no longer exist (BL-0054's `Unknown subcommand "skill"`), and `debug config|agents` go through the background service: with the owner's service already on port 49374 they die with `Managed service port 49374 on 127.0.0.1 is already in use by another process`, and they do not accept `--standalone` (`Unrecognized flag: --standalone in command opencode debug config`).
- `opencode api --standalone GET /api/skill|agent|plugin` works on a private server but returns `"data":[]`: the lists fill asynchronously after boot (log shows `location services booted` at 46 ms, `agent.updated` events about 250 ms later). `opencode serve --hostname 127.0.0.1 --port N` (password from env `OPENCODE_SERVER_PASSWORD`, HTTP basic user `opencode`) populated them within seconds: `/api/skill` listed 32 skills incl. `dev-flow`, `/api/agent/autopilot-reviewer` returned `"system":"# Reviewer — Autopilot Methodology Code Reviewer..."` (the resolved `{file:}` body, no frontmatter), `/api/plugin` listed `{"id":"autopilot.lifecycle","source":{"type":"local",...},"state":{"status":"active"}}`. `scripts/lib/opencode-discovery-probe.js` is the one implementation.
- `GET /api/config` (works at once, no wait) shows the normalised config: v1 `plugin` is read as `plugins`, v1 `agent`+`prompt: "{file:..}"` as `agents`+`system`.
- Plugin shape: the log line `configured plugin path must be a directory target=.../plugin-package/autopilot.ts` shows 2.x rejects a configured plugin that is a file; a directory is resolved to `<dir>/server`, else `<dir>/index` (binary strings: `Pg({directory})` tries `["server",""]`, `tui`, `rpc`). The default export must carry `id` plus `setup` or `effect` (binary string: `Plugin must export a default definition with an id and an effect or setup function.`); the 1.x `{id, server}` shape therefore never loaded, silently. A plugin that has both `server` and `setup` loads on both 1.19.3 (uses `server`) and 2.0.32 (uses `setup`). In 1.x a directory needs `package.json` `main`, which 2.x ignores.
- Tool hook: `context.tool.hook("execute.after", cb)` receives `{tool, sessionID, agent, messageID, id, input, status, ...}` (binary: the `trigger("tool","execute.after",{tool,sessionID,agent,messageID,id,input,status})` site); the arguments are `input`, not 1.x's `args`.
- The plugin only runs once an instance is serving (`opencode run --standalone`, `opencode serve`); `api --standalone` and `debug` never log `[autopilot] plugin loaded`.
- Even `opencode --version` appends a `cli starting` line to `<XDG_DATA_HOME>/opencode/log/opencode.log` (observed: the real log grew by one line per call), so any probe that must not touch the owner's data runs it with the sandbox env too.

Known limits: `opencode debug config|agents|models` go through the service and cannot probe a seat's env; the hostile-project-config case (spike t12) was inconclusive because the model made no tool call, so the protection rests on `OPENCODE_DISABLE_PROJECT_CONFIG=1` (verified with an AGENTS.md canary, p1) plus the empty cwd, not on the permission layer winning. Standalone runs made by the spike under the real home (not the seats) wrote sessions to the real `opencode.db`. The opt-in live test `hooks/tests/opencode-deny-all-live.test.sh` still exercises the v1 shape only.

### Headless auto-approve flags — corrections (2026-06-17 survey)

The capability tier above hinges on whether a platform can run a worker non-interactively; that requires a real auto-approve flag. Two corrections from the survey, each tagged with its verification state per `[[feedback_spike-before-assert]]` — assert only what's cited or run:

- **Gemini `--yolo` / `--approval-mode=yolo` — REAL.** Present in the Gemini CLI source (`config.ts` approval-mode handling) but **omitted from the headless-mode docs**, so prior autopilot notes that only listed `--dangerously-skip-permissions` (Claude) and agy's flag were incomplete. This is the Gemini-CLI analogue of CC's `--dangerously-skip-permissions`. *Caveat (P1): like every auto-approve flag, it suppresses tool-authorization prompts only — NOT the model's own clarifying question (see [`blind-dispatch.md`](blind-dispatch.md) § "Clarifying questions survive auto-approve").*
- **`kiro-cli chat --classic` subcommand form — UNVERIFIED.** Seen referenced but not confirmed against a real `kiro-cli` run or an official doc URL. **Do not encode in code or rely on the `--classic` form** until a spike or a doc citation confirms it. Spike candidate, not a fact.

### Verified by Spike (Phase 3, OpenCode 1.15.10)

- `__dirname` is **`undefined`** in OpenCode's Bun ESM plugin context — use `import.meta.url + fileURLToPath`.
- OpenCode `{file:../...}` cross-layer resolution **works** (caveat: a literal `{file:..}` inside a description field triggers spurious parse attempts).
- "OpenCode auto-substitutes `${CLAUDE_PLUGIN_ROOT}` in hooks" — still no evidence; OpenCode doesn't use Claude's hooks.json at all.

### Verified by Spike (agy 1.0.5 headless dispatch, 2026-06-11)

Heterogeneous outbound dispatch — Claude Code shelling out to agy via Bash — is empirically proven:

- **`agy -p` / `--print` is a full agentic loop**, not single-shot completion: one invocation created two files then ran `ls` to confirm (multi-turn tool chain, artifacts verified on disk). Functional equivalent of `claude -p`.
- **Real-phase execution verified**: Gemini 3.5 Flash (High) executed a 3-task autopilot plan (the `_bodies` relocation, merged as `a83c04a`) in a git worktree from a **six-element Task Prompt alone — no autopilot plugin installed in agy**. Pure-rename fidelity (R100), zero boundary violations, review gate found no Critical/Major.
- Flags verified: `--model "Gemini 3.5 Flash (Low|Medium|High)"` (names from `agy models`), `--dangerously-skip-permissions`, `--sandbox`, `--continue`/`--conversation`, `--print-timeout` (**default 5m** — raise for real phases).
- **Differences vs `claude -p`**: no `--allowedTools`-grade granular allowlist (all-or-nothing) ⇒ **worktree isolation is mandatory** for mutation work; no `--max-turns` / `--output-format json` equivalent observed ⇒ verify by artifacts (files / `git diff`), never by the agent's self-report (observed failure: it skipped printing the requested commit hash while claiming success).
- **Verdict stays at depth 0**: the shelled-out agent implements; the dispatching Claude Code session reviews the diff (quality-pipeline) before merge — same invariant as `references/blind-dispatch.md` § Nested dispatch.
- **Skills do NOT load in `-p` mode** (verified negative, 2026-06-11): with autopilot installed via `agy plugin install` (19 skills + 4 agents copied to `~/.gemini/config/plugins/autopilot/`), a `-p` probe from two different cwds reports "NO SKILLS LOADED", and the `-p` tool inventory contains no skill mechanism. Methodology must travel inside the prompt (see `references/hetero-dispatch.md` — "the contract is the prompt" is a necessity, not a preference). Interactive-mode skill loading remains untested.
- Bonus finding: `-p` tool inventory includes `define_subagent` / `invoke_subagent` / `manage_subagents` — agy headless has its own subagent dispatch surface (semantics unprobed).
- ⚠ **DATA-LOSS HAZARD (mechanism CONFIRMED by sandboxed repro, 2026-06-11): `agy plugin install` does not check whether the destination `~/.gemini/config/plugins/<name>` is a symlink.** If it is a symlink pointing back at the source repo (legacy state — e.g. left by an older agy-era install or a manual link), the install becomes a **self-copy: each file is opened+truncated at "dest" (= the source itself, through the symlink), then read back empty → zero-truncated, file after file**. Repro: clone + `ln -s <clone> $HOME/.gemini/config/plugins/autopilot` + `agy plugin install <clone>` → 1497 files zeroed, `.git/HEAD` destroyed. **Re-verified on agy 1.0.7 (latest as of 2026-06-11): 1503 files zeroed — unfixed upstream.** `scripts/install-antigravity.sh` now hard-guards this (symlink check never bypassable; dirty/unpushed checks behind `--skip-git-checks`) **and installs export-then-install** (agy only ever sees a sacrificial `git archive HEAD` copy — the live repo is structurally out of reach). Raw `agy plugin install/uninstall` outside the script can be wrapped by sourcing [`scripts/agy-shell-guard.zsh`](../scripts/agy-shell-guard.zsh) in your shell rc (blocks while any symlink sits in `~/.gemini/config/plugins/`). The 2026-06-11 incident was this: a symlinked dest from the 5/29 agy-1.0.1 era; the first (failed) install truncated 55 files before dying on a read-only `.git` object (`008efd…` — same object in sandbox, walk order is deterministic); the subsequent uninstall/reinstall were innocent (all sandbox phases clean: clean install ✓, repeat install ✓, failed install over read-only dest ✓, uninstall after failure ✓). **Guards: (1) before ANY `agy plugin` operation, check `ls -la ~/.gemini/config/plugins/` for symlinks (or source `scripts/agy-shell-guard.zsh` in your shell rc to enforce this automatically on raw `agy` calls); (2) run install only via `scripts/install-antigravity.sh` (preflight + export-then-install) or from a sacrificial clone; (3) push first.**

  **Recovery recipe** (worked with zero loss on 2026-06-11 — only because everything was pushed):
  1. `echo 'ref: refs/heads/<branch>' > .git/HEAD` (restore the truncated HEAD).
  2. Rebuild `.git/config` by hand: `[remote "origin"]` url + fetch, `[branch "<branch>"]` tracking, `core.hooksPath` if the repo uses one.
  3. `rm .git/index .git/ORIG_HEAD .git/FETCH_HEAD && git reset` (rebuilds the index from HEAD; working tree untouched).
  4. Restore only the zero-byte tracked files, preserving any surviving uncommitted edits: `for f in $(git diff --name-only); do [ ! -s "$f" ] && git restore -- "$f"; done`
  5. `git fsck --no-progress` to confirm (dangling objects are normal); `git fetch` to validate the rebuilt remote config.

### Update — Verified by Spike (agy 1.0.14, 2026-07-02): the "run_command 10s cap" is REFUTED

A three-probe spike (`agy -p --dangerously-skip-permissions`, Gemini 3.5 Flash (High)) corrects a claim that had propagated into [`hetero-dispatch.md`](hetero-dispatch.md)'s engine table ("run_command 10s cap") and downstream project memory:

- **Synchronous foreground commands run to completion well past 10s.** `sleep 20` and `sleep 75` both returned full stdout (epoch deltas 20s / 75s; session wall-clock ~82s). agy auto-transitions a long command to an internal managed task and waits for it (self-narrated: "it has been transitioned to a background task (task-6). I will now wait for it to complete"). The real outer bound is **`--print-timeout`** (default 5m — raise it), **not** a per-command 10s wall.
- **What actually fails: user-managed `&`/`nohup` background jobs across *separate* `run_command` calls.** Each `run_command` is an isolated subshell whose children are reaped on exit, so "launch in bg, poll a marker file in later calls" never sees the marker (8/8 polls `NOT_YET`). You don't need that pattern — run the long task as ONE synchronous foreground command.
- **Recipe to make agy run+verify build/test/E2E**: one synchronous foreground command (no `&` / `nohup` / cross-call poll) + `--print-timeout` above the expected duration + still verify-by-artifact (self-report remains untrustworthy — Invariant 2 / the 1.0.5 "claimed success without printing the commit hash" observation stands).
- **Honest bound (not yet proven)**: only `sleep` (IO-idle) was tested, not a real CPU-bound `cargo test` with heavy stdout. The mechanism (auto-managed-task + wait) should generalise but the multi-minute real-build case is unverified. The earlier "agy only made cosmetic edits on multi-minute tasks" was most likely an older-version cap (the 1.0.5 spike era) or the model electing to background-and-abandon — not a hard 10s limit on 1.0.14.

### kimi / agy tool-less cleanroom seats — verified current host (kimi 2.1.1, agy 1.2.14 spike, agy 1.2.15 live-fire, 2026-10-02/03)

Evidence: `evidence/_archive/plans/2026/10/2026-10-02-final-panel-kimi-agy-isolation/spike-log.md` (probes K1-K4, A1-A3) and `evidence/_archive/plans/2026/10/2026-10-02-final-panel-kimi-agy-isolation/live-fire/`.

- kimi: a custom agent file (`--agent-file`, frontmatter `description` required, `tools: []`) leaves the model with an empty tool snapshot in the session's `wire.jsonl`; a default-agent run leaked a canary through a shell tool call. A missing `description` fails closed (rc 1). kimi has no `--sandbox`/`--tools`/`--no-tools` flag. Doc: https://moonshotai.github.io/kimi-code/en/customization/agents.
- agy: a tool-less agent works, but an invalid agent file silently falls back to the tooled default agent with exit 0 (leaked canary + hostname, spike A2); containment is decided by the post-run log/transcript audit, never the exit code. `agy --sandbox` semantics remain unprobed.
- Both run inside a repo-less bwrap seat with a private HOME and `--clearenv`; the launcher copies only the CLI's credential/config. The kimi live-fire returned a reviewed verdict with the canary absent and the real `~/.kimi-code`, `~/.gemini` and main checkout unchanged. The first agy live-fire (1.2.15) failed closed: the audit voided it (`cannot list the seat agents dir`) because agy 1.2.15 migrates `antigravity-cli/agents` to `config/agents` via an absolute symlink. The launcher now seeds both locations and the audit judges their union; the rerun returned a reviewed SHIP-AS-IS verdict (receipts in `evidence/_archive/plans/2026/10/2026-10-02-final-panel-kimi-agy-isolation/live-fire/agy-rerun/`).
- agy auto-updates (1.2.14 to 1.2.15 within a day on this host), so the dispatch rail warns, advisory only, when the CLI version differs from the one intake probed.

### Codex native child lifecycle — verified current host (codex-cli 0.146.0, 2026-08-02)

The default `collaboration.spawn_agent` schema now exposes five fields:
`task_name`, `message`, `fork_turns`, `model`, and `reasoning_effort`. A child can therefore
receive an explicit model/effort when the caller uses a bounded history fork; a full-history
fork inherits the parent and does not accept overrides. The old 0.144 “three fields unless a
two-line opt-in rewrites the namespace” guidance is retired. This is current-host evidence,
not a promise for every older Codex installation; the committed probe rechecks the schema.

Rerun the schema, observed-child-identity, and terminal-disposition probe with:
`AUTOPILOT_CODEX_NATIVE_CHILD_PROBE=1 bash hooks/tests/codex-enforcement-probe.test.sh`.

Lifecycle remains a separate boundary. Native children are visible through Codex collaboration
list/wait/interrupt operations, but they are not shell workers: they have no process-group or
cgroup identity and are not covered by autopilot's shell reapers. Before terminal status, a
Codex controller must list its native children, wait for completed results, interrupt survivors,
and record a terminal disposition for every child. Merge-back and worktree GC still use the
ordinary Git/controller rails. If the host cannot list or interrupt native children, native
spawn is unsupported for unattended `/l4`–`/l6`; route through autopilot's dispatch scripts.

### Codex installed payload and generation lifecycle — residual probe (0.146.0, 2026-08-02)

One logged-in `codex exec --ephemeral --sandbox read-only --json` run from a disposable clean Git
repo with no `.agents/skills/` proved the installed Autopilot package end to end. Transcript tool
events read both the cached `skills/audit/SKILL.md` and its linked cached
`references/routing-tiebreaks.md`; the final audit identified the planted `beta` → `BETA` case
change and target-only `delta` line. The command exited zero and the scratch tree hash and clean
status were unchanged. This is installed-path evidence, not model self-report.

Marketplace observations must stay split by source type. A uniquely named local marketplace was
installed at generation A (0.1.0), then its source manifests and skill were changed to generation B
(0.2.0). Without reinstalling, `plugin list` remained at installed 0.1.0 and a fresh loader run read
the cached generation-A skill. Exact `codex plugin marketplace upgrade <local-name> --json` exited
1 because that name was not configured as Git. The help contract says the command refreshes Git
marketplace snapshots, but no external Git fixture was published in this bounded probe; therefore
Git snapshot refresh semantics remain **unproven**, and local behavior must not be generalized.

No native pre-discovery install/upgrade generation lifecycle was proven. The disposable plugin
manifest carried `scripts.postinstall`, `scripts.postupgrade`, `lifecycle.install`, and
`lifecycle.upgrade`, all targeting an exit-17 marker script. Codex accepted and cached those fields,
but plugin add exited zero and never invoked the script; the local marketplace upgrade was
inapplicable. The four installed curated plugin manifests inspected contained neither `scripts` nor
`lifecycle`. Unknown accepted fields and ordinary runtime hooks are not an install-time lifecycle
contract. Result: **NO-GO** for retiring committed payload mirrors; keep the mirrors and sync/drift
gates until Codex exposes an automatic, fail-loud generator point on both install and applicable Git
upgrade/refetch paths (or an officially supported equivalent proven by executable evidence).

---

## 2. Key Insight: `.agents/skills/` is the cross-platform intersection

OpenCode and Codex workspace skill discovery both scan `.agents/skills/`. autopilot exploits this by making `.agents/skills/` a symlink to `../skills/` (added in Phase 4 of the v2.7.3 plan). Result: one source-of-truth directory (`skills/`) feeds both platforms without copy duplication. Codex also has a plugin package at `platforms/codex/plugin`; because Codex plugin install does not copy through a symlinked skill directory, `platforms/codex/plugin/skills` is a generated real directory refreshed from the same source-of-truth by `scripts/sync-codex-plugin-skills.sh`, along with linked support files and the byte-mirrored production `PostCompact` hook. The retained `pre-effect.js` mirror is an unregistered probe helper, not a production boundary. **Antigravity does NOT scan a loose skills dir** — it imports the whole repo as a plugin via `agy plugin install <repo>` (see §1 table and the per-platform breakdown below); it reaches the same `skills/` source-of-truth by a different mechanism, not through `.agents/skills/`.

Note plural: `.agents/` (not `.agent/`). Earlier docs got this wrong.

Claude Code uses `<plugin>/skills/` directly (no `.agents/skills/` indirection needed).

---

## 3. SKILL.md as the de facto standard

All four platforms read the same SKILL.md frontmatter shape:

```yaml
---
name: skill-name                  # lowercase-kebab; matches enclosing directory
description: |
  One-sentence trigger guide. Use when: "phrase A", "phrase B".
  Not for: adjacent use cases.
---

# Skill Name

Body markdown — instructions consumed as agent context.
```

Per-platform extensions exist (e.g. Claude Code accepts a `tools:` allowlist; OpenCode accepts `compatibility:` for explicit platform tagging), but unknown-field tolerance is **not established across platforms**. A 2026-08-03 installed Claude Code + Codex plugin-load probe with a disposable `tier:` field ended `inconclusive` because the isolated execution legs could not prove that the loaded skill ran. **Cross-platform skills should therefore keep frontmatter minimal**: `name` + `description` only, unless each target platform has executable acceptance evidence for the added field.

> **`distill` is Claude-Code-function-specific** (v2.9.0). Its SKILL.md text is portable, but its function depends on Claude-Code-only mechanisms — reading `~/.claude/projects/*/*.jsonl` transcripts and writing the `autopilot-distill-skills@skills-dir` plugin pack + personal `~/.claude/skills/`. On other agents it has no transcript source / pack mechanism and is a no-op. This is intentional: autopilot stays multi-agent-portable, but `distill` deepens Claude Code specifically. Keep its `allowed-tools` (a CC extension) — it's a CC-only skill by design.

---

## 4. Manifest divergence (hard to harmonize)

Plugin manifests are partly shared, partly divergent:

- **Claude Code** reads `.claude-plugin/plugin.json` (canonical for version + description in this repo).
- **OpenCode** reads `opencode.json` (different keys: `agent`, `instructions`, `plugin`, `model`, `tools`, `permission`, …). It does not read `plugin.json`.
- **Codex** reads `~/.codex/config.toml` (TOML; per-user, not per-repo).
- **Antigravity** (`agy` 1.0.1, empirical): imports Claude Code plugins directly. `agy plugin validate <repo>` requires the **root `plugin.json`**; `agy plugin install <repo>` reads `.claude-plugin/plugin.json` and registers `source: claude-code`. No `gemini-extension.json` is needed for autopilot — that format is for native Gemini-CLI extensions, a separate path.

autopilot maintains a root `plugin.json` as a mirror of `.claude-plugin/plugin.json`. It has **two real consumers**: (1) `agy plugin validate`, which fails without it; (2) npm registry / GitHub UI metadata. `scripts/sync-version.js --check` enforces the two manifests stay aligned (pre-commit gate). Earlier versions of this doc wrongly called the root manifest "metadata only" — `agy` is a hard dependency on it.

---

## 5. Hooks are non-portable

Per-platform hook systems use different event names, different invocation models (subprocess vs in-process), and different APIs. Attempts to write "universal hook code" with env-var fallback chains create bugs (see git history of `hooks/intent-capture.js` — three rounds of fabricated env var fallback that broke runtime on every non-Claude platform).

The pragmatic split:

- **Claude Code hooks**: `hooks/*.{sh,js}` + `hooks/hooks.json` manifest. Use only `CLAUDE_PLUGIN_ROOT`; if absent, fail-quiet (return `unknown`, exit 0).
- **Claude Code `-p` + PreToolUse `ask` (verified 2026-09-04, CC 2.1.259)**: a hook answering `permissionDecision: "ask"` in headless mode does not hang the run — with default permissions and with `--dangerously-skip-permissions` alike, CC returns an immediate `is_error` tool_result whose text is the hook's `permissionDecisionReason` (elapsed ≈7–9 s end to end), and the model continues. Docs list only allow/deny/ask/defer and do not state this; treat it as observed-on-version. Observed env difference, undocumented: `CLAUDE_CODE_ENTRYPOINT=sdk-cli` under `-p` vs `cli` interactive. The hook stdin JSON carries no headless field (`permission_mode` reflects the flag, not interactivity).
- **Claude Code hook output channels — which reach the MODEL (verified 2026-09-25/26 by probe run)**: official docs ([hooks](https://code.claude.com/docs/en/hooks)) say "Stderr from a hook that exits 0 goes to the debug log only, never the transcript, and Claude never sees it." Beyond stderr:

  | Event | Channel | Reaches model? | Evidence |
  |---|---|---|---|
  | PreToolUse | `hookSpecificOutput.additionalContext` | Yes, incl. inside a subagent, with no `permissionDecision` needed — a `permissionDecision:"allow"` also auto-approves the tool call, so never set it just to carry text | `evidence/2026-09-25-foreman-guard-roles/p1-probe/`, `evidence/2026-09-25-foreman-guard-roles/p1-probe-nodecision/` |
  | PostToolUse / PostToolUseFailure | `additionalContext` | Yes | `evidence/2026-09-26-hook-channel-probe/v1v2/` |
  | Stop | `systemMessage` | No — human UI channel only | `evidence/2026-09-26-hook-channel-probe/v3/` – `v5/` |
  | Stop | `additionalContext` | Accepted but re-fires Stop repeatedly (9× per turn) and derails the answer — unusable | `evidence/2026-09-26-hook-channel-probe/v3/` – `v5/` |
  | Stop | exit 2 | Yes, but forces another model turn | `evidence/2026-09-26-hook-channel-probe/v3/` – `v5/` |
  | UserPromptSubmit | plain stdout, and `additionalContext` | Yes, both, on that prompt | `evidence/2026-09-26-hook-channel-probe/ups/` |

  Subagent identity: a subagent's hook payload carries `agent_id` and `agent_type` but no parent id; `transcript_path` is always the ROOT session file; the child's own transcript at `<dirname(transcript_path)>/<session_id>/subagents/agent-<agent_id>.jsonl` exists by its first tool call, first record is the dispatcher prompt. Evidence: `evidence/2026-09-25-foreman-guard-roles/p0/`. These rows are Claude Code-specific; no claim is made about other harnesses.
- **OpenCode hook surface**: `.opencode/plugin-package/server.ts` (in-process TS). The path `.opencode/plugins/autopilot.ts` does not exist. Use the context argument's `project` / `directory` / `worktree` for paths; do not read env vars.
- **Codex thin-shell behavior (verified 2026-07-05, codex-cli 0.142.2, gpt-5.5)**: after `codex plugin marketplace add ./platforms/codex` + `codex plugin add autopilot@autopilot-local`, all five thin-shelled entries (l3/l4/l5/l6/think-tank-dialectic, v2.31.16 payload) surface as `autopilot:<name>` skills loaded from the plugin cache, and a wiring probe on `autopilot:l5` showed codex following the shell's MUST-READ links — artifact evidence: `cat` exec events on `skills/l5/references/hetero-impl-loop.md` + `skills/ceo-agent/references/level-front-door.md` in the transcript (relative links resolve inside the cache copy). Caveat observed: with many plugins enabled codex warns it shortens skill descriptions to fit a "2% skills context budget" — description-based routing may degrade on crowded installs. CC-side natural-behavior evidence (no-hint goals → spontaneous Reads) lives in `hooks/tests/slash-entry-natural-probe.test.sh`.
- **Codex production boundary (verified 2026-08-05, codex-cli 0.146.0)**: `platforms/codex/plugin` declares generated lifecycle skill projections plus the existing `PostCompact` matcher `manual|auto` (and, since v2.36.11, the advisory `dirty-protected-paths` reminder on `Stop` + `SessionEnd` — warn-only, registration verified by the package test, live-fire on Codex not yet probed). The structured `PreToolUse` denial and its exit-17 fail-open control are retained as D1 probe evidence only; `platforms/codex/hooks/pre-effect.js` is unregistered and non-production. The production package therefore ships no Codex-thread-bound direct-mutation enforcement; D4 remains `NOT_READY/NO_SHIP`. PostCompact retains its existing fail-closed reconciliation contract. The [sanitized receipt](../evidence/_archive/projects/2026/08/2026-08-05-codex-native-lifecycle-enforcement/codex-pre-effect-production-live-receipt.json) records the probe evidence and no-ship verdict. `platforms/codex/hook-probe/` remains warning-only/shape-only; its one-shot driver is evidence tooling, not another production authority.
- **Strict-L5 provider boundary (implemented 2026-08-04)**: the shared CLI/Engine payload compiles one frozen six-claim policy and exact `{runner,model,role,effort,endpoint,family}` roster projection. Only ordinary `AUTOPILOT_LEVEL=l4|l5|l6 engine implement-review` receives the branded, process-local qualification and live-probe closures (l4 since v2.36.8, with the l4 roster profile: implementer + reviewer required, verification-author seat and QC panel optional; l5/l6 require both); they are consumed before workflow dispatch and cannot be replaced by a platform environment variable, work order, disk receipt, or serialized callback. This is an Autopilot Engine trust boundary, not a claim that every host has equivalent hook or model-routing semantics; l3 and unset levels remain explicitly non-strict.
- **Antigravity**: `agy plugin install <repo>` registers `skills` + `agents` + `hooks` components from the Claude Code plugin. Whether agy *fires* the imported hooks at runtime (and with what env) is unverified — install only confirms registration, not execution. Install via `scripts/install-antigravity.sh` (validate → install → list).
- **Seat child-start report (`hooks/subagent-refill.js` PreToolUse queue + SubagentStart `child-start` + UserPromptSubmit floor nudge).** Read from the capability files and the packages, not inferred:
  - **Claude Code — can.** `hooks/hooks.json` registers those events, and `src/harness/capabilities/claude-code.json` records hooks as `known-existing-host`.
  - **Grok — partial.** `src/harness/capabilities/grok.json` (2026-10-23, grok 1.0.67, `.grok/hooks` event log) verified `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse` and `Stop` only. `SubagentStart` / `SubagentStop` are absent from that set. Execution of autopilot's own `hooks/hooks.json` is explicitly not verified. The prompt nudge and the PreToolUse queue can run on a native Grok hook file; the child-start/stop pair is a gap.
  - **Codex — cannot, in the shipped package.** The comparison table above documents `SubagentStart` / `SubagentStop` / `UserPromptSubmit` / `PreToolUse`, but `platforms/codex/hooks/hooks.json` registers only `PostCompact`, `Stop` and `SessionEnd`. Live-fire of the documented subagent events is unverified.
  - **agy — cannot, as shipped.** `src/harness/capabilities/agy.json` verified native `SessionStart`, `PreToolUse`, `PostToolUse` and `Stop` from `.agents/hooks.json`. `UserPromptSubmit` and `Subagent*` were not observed. Autopilot's `hooks/hooks.json` is not loaded (agy reads `hooks.json` at the plugin root). Gap: no verified subagent lifecycle event.
  - **OpenCode — cannot for this pair.** `platforms/opencode/README.md` and `src/harness/capabilities/opencode.json`: tool hooks verified, session hooks unavailable. No verified `SubagentStart` / `SubagentStop` equivalent. Gap: child-start/stop cannot be hooked.
- **Stop-fill block (`hooks/subagent-refill.js` Stop, `AUTOPILOT_STOP_FILL`).** The gate prints `decision:"block"` on Claude Code's Stop event when this seat still has startable work and the turn launched no Fleet-Task subagent (at most twice). The list is the own seat's `startable_tasks` from `fleet patrol floor --all --json` (rows with `budget_capped: true` are not named). A `stale: true` entry, `capped: "budget"`, or a list whose every row is budget-capped allows the Stop and writes one advisory line. Without `startable_tasks` the hook keeps the older startable integer and `fleet tasks --mine` filter. That block is not portable:
  - **Claude Code — can.** `hooks/hooks.json` registers this hook on Stop, separate from `stop-aggregator.js`, and a `decision:"block"` stdout is the verified Stop channel (section above).
  - **Codex — cannot block.** `platforms/codex/hooks/hooks.json` registers Stop, but the shipped Stop hook is the warn-only `dirty-protected-paths` reminder. This gate is not in that package, and a Claude-style `decision:"block"` is not a verified Codex Stop result.
  - **Grok — Stop exists, this block does not.** `src/harness/capabilities/grok.json` verified a native Stop event. Execution of autopilot `hooks/hooks.json` is not verified, so the gate does not run there.
  - **agy — cannot, as shipped.** Native Stop was observed, but agy does not load `hooks/hooks.json`.
  - **OpenCode — cannot.** Session hooks, including Stop, are unavailable. No Stop-block equivalent is verified.

---

## 6. Migration checklist for cross-agent changes

When touching anything that crosses platform boundaries:

- [ ] Every env var / path / CLI command referenced has an official-doc URL cited inline.
- [ ] No platform-specific code paths use env vars that haven't been verified.
- [ ] Skill changes happen only in `skills/<name>/SKILL.md` (one source of truth).
- [ ] Agent body changes happen in `agents/<role>.md` (Claude Code) and propagate via `scripts/sync-agent-bodies.sh` (Phase 3+; output: `.opencode/agent-bodies/`).
- [ ] `scripts/sync-version.js --check` passes (pre-commit gate enforces).
- [ ] If introducing a new claim about a platform, either (a) cite source, or (b) write a Spike script in `docs/plans/` that produces a yes/no answer empirically.

---

## 7. Harness primitives are Claude-Code-only (capability-gated)

Claude Code ships session-control primitives that other agents do not have: `/goal`,
`/loop`, the `Monitor` tool, and nested subagent dispatch (the `Agent` tool inside
subagent sessions). autopilot **deepens** CC by referencing these where they
add leverage, but gates each behind a "if your agent supports it" framing so non-CC agents
degrade to the manual equivalent. This mirrors the `dispatch-config.md` chain pattern: the
enhancement is optional, the fallback is always documented.

The gating is **documentation prose, not a runtime capability probe** — autopilot does not
ship a "does this agent support /goal?" detector (that would be its own project). A skill
that mentions `/goal` always states the non-CC fallback inline.
Autopilot's own mods, the show tool, and hook guard rails are Claude Code specific.

| Primitive | What it is (verified) | Source | autopilot integration | Non-CC fallback |
|---|---|---|---|---|
| `/goal` | Session-scoped completion condition; after each turn a small fast model (Haiku default) judges the condition and continues or stops. Wrapper around a **prompt-based Stop hook**. Evaluator reads the transcript only — **does not call tools**. Requires **CC v2.1.139+**. Unavailable (visibly, not silently) under `disableAllHooks` / `allowManagedHooksOnly`. | [goal docs](https://code.claude.com/docs/en/goal) | `ceo-agent` convergence primitive — drive autonomous work until OKR met (see ceo-agent SKILL.md "Harness primitives"). | Manual: re-prompt at each Stop / dev-flow decision point. |
| `/loop` | Re-runs a prompt or slash command on a time interval (or self-paced); stops when you stop it or the work is judged done. | [scheduled-tasks docs](https://code.claude.com/docs/en/scheduled-tasks#run-a-prompt-repeatedly-with-%2Floop) | `project-config-template/loop.md` — unattended babysit of `next` / `debug` / `quality-pipeline`. | Manual: re-invoke the skill each cycle. |
| `Monitor` | Tool that watches a condition / long-running process and re-invokes the agent on change. | CC tool (present in this build, `claude 2.1.161`) | `finish-flow` / `quality-pipeline` CI-polling — wait on a CI run without busy-looping. | Manual: poll `gh run watch` / re-check by hand. |
| Nested dispatch | Subagents can spawn their own subagents, max depth 5. Requires **CC v2.1.172+** ("Sub-agents can now spawn their own sub-agents (up to 5 levels deep)"). Empirically verified 2026-06-11 on 2.1.172: a subagent gets `Agent` by default (no frontmatter needed) AND an explicit `tools:` allowlist containing `Agent` is honored; children get `Agent` but not `Task`; `subagent_type: Explore` works at depth 2 and its child has no Edit/Write (but does carry `Agent` — depth caps are contract-level). Negative on v2.1.170 (grants stripped — server-side rollout). OpenCode / Codex / Antigravity: ❌ no documented equivalent (unverified-by-absence; spike before asserting otherwise). | [CC changelog v2.1.172](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md) + nest-probe spikes 2026-06-11 | Handoff ENUMs stay canonical; an agent whose `tools:` includes `Agent` MAY self-consume a `PARALLEL_DISPATCH` / `SEQUENTIAL_DISPATCH` handoff. Policy (canonical statement in `docs/dev/agents-contract.md` § Orchestration): autopilot self-caps at **depth ≤ 2**. Review-integrity rules at any depth: `references/blind-dispatch.md` § Nested dispatch. | Hand the Handoff ENUM back to the calling skill — the skill-layer round-trip in `docs/dev/agents-contract.md` § Orchestration works on every platform. |
| Native task persistence (`TaskCreate`/`TaskList`) | **SUPERSEDED 2026-08-20 (CC 2.1.237): the 08-18 "runtime absence" was a MODEL-GENERATION GATE, not a runtime fact.** CC ≥2.1.233 (released 2026-08-14) disables TodoWrite+TaskCreate/Get/Update/List on Opus ≥4.8 / Sonnet ≥5 / Fable ≥5 / Mythos ≥5 behind statsig `tengu_rosy_wren` (default false; binary diff: gate absent in the 2.1.231 bundle, present in 2.1.234). The 08-18 probe ran sonnet(-5) — a gated model — so it measured the gate, not the runtime. Official opt-ins ([agent-sdk/todo-tracking](https://code.claude.com/docs/en/agent-sdk/todo-tracking)): `CLAUDE_CODE_ENABLE_TODO_TOOLS=1` env var, or naming a task tool in `allowedTools`/`tools`; `CLAUDE_CODE_ENABLE_TASKS=0` swaps back to legacy TodoWrite. Verified 2026-08-20 A/B/C (same scratch sandbox, same frozen prompt, sonnet, 2.1.237): interactive without env → ToolSearch-backed `NO_TASK_TOOL`; interactive with env → TaskCreate fires + `tasks/<sid>/1.json` residue (blocks/blockedBy schema intact); **headless `-p` with env → TaskCreate tool_use in stream-json + the same JSON residue** — forcing-function TaskCreates ARE observable in `-p` under the env pin. Caveat: [issue #80401](https://github.com/anthropics/claude-code/issues/80401) documents a second, model-matched remote kill-switch (`tengu_vellum_ash`, cached in `~/.claude.json`) that can unregister exactly these four tools mid-session — pin the env var, never trust the server default. Evidence: `evidence/2026-08-20-interactive-cc-drivability-spike/`. The 2026-08-18 record follows — its observations were correct; its interpretation over-generalized. **RE-VERIFIED 2026-08-18 (CC 2.1.234): NO task tool exists in headless `claude -p` at all** — probed twice, once under `--setting-sources project --strict-mcp-config` and once under default setting sources, scratch HOME + credentials-only config dir both times. Both runs: the subject's own `ToolSearch` found no match, the model answered `NO_TASK_TOOL`, and zero `tasks/*.json` residue appeared. So this is a runtime absence, not a flag artifact and not a moved path. Evidence: `evidence/2026-08-18-headless-task-tool-probe/`. Anything below describing headless task creation held at 2.1.175 and does NOT hold now; treat forcing-function TaskCreates as unobservable in `-p` regardless of turn count. Original 2026-06-12 record follows. **Session-scoped, not global** — empirically verified 2026-06-12 (CC 2.1.x): tasks persist as durable JSON (`~/.claude/tasks/<session-id>/<n>.json`, one file per task, `blocks`/`blockedBy` dependency fields, `.lock` sidecar) and survive session end; but a **fresh session's `TaskList` cannot see them** (headless probe: session A created `p0a-probe-tte-20260612` → file on disk → fresh session B `TaskList` = empty). Cross-session access exists ONLY by re-attaching to the lineage: `claude -p --resume <session-id>` saw the probe task. No global/project-scoped task list surface found (`claude --help` has `--session-id`/`--resume`/`--fork-session`, nothing task-scoped). | Spike 2026-06-12 (task-tree-engine P0a), `claude 2.1.175` | The task tree (`scripts/tree.js`) is dormant (ADR-0002) and is not the cross-session source of truth. Forcing-function TaskCreates (dev-flow `intent`-node tasks) are per-session by design — unaffected. | No task-tree fallback; `scripts/tree.js` is dormant (ADR-0002). |

**Task-tree engine is dormant.** Do not treat `scripts/tree.js` or `docs/projects/<proj>/tree/events.jsonl` as the live cross-session store. See [docs/dev/adr/0002-task-tree-and-qc-panel-dormant.md](../docs/dev/adr/0002-task-tree-and-qc-panel-dormant.md). `references/tree-contracts.md` is the historical contract.

**`agy -p` judge mode — VIABLE (spike 2026-06-12, task-tree-engine P0b, agy 1.0.7).** Role prompt
(`.opencode/agent-bodies/reviewer.body.md`) + a real 112-line diff → Gemini 3.5 Flash (Medium)
produced a schema-conformant verdict JSON (`{verdict, confidence, findings[], achieved[], missed[]}`)
with sane findings, twice. Operational use of P4's `qc-panel.js` is dormant ([docs/dev/adr/0002-task-tree-and-qc-panel-dormant.md](../docs/dev/adr/0002-task-tree-and-qc-panel-dormant.md)); do not run it.

<details><summary>Spike raw evidence (2026-06-12)</summary>

P0a — probe task on disk after session A exited, fresh session B sees nothing, resume sees it:

```
$ grep -rl "p0a-probe-tte-20260612" ~/.claude/tasks/
$HOME/.claude/tasks/6995afc6-2f09-4598-88df-61c54782c97d/1.json
$ claude -p --model haiku 'Use the TaskList tool and output its raw result verbatim...'
NO_TASKS_VISIBLE
$ claude -p --model haiku --resume 6995afc6-2f09-4598-88df-61c54782c97d '...TaskList...'
#1 [pending] p0a-probe-tte-20260612
```

P0b — file-write-mode verdict head (full JSON was jq-valid; run dir `/tmp/p0b-judge2/`, ephemeral):

```
{"verdict": "pass", "confidence": 1.0, "findings": [{"severity": "suggestion",
 "file": "scripts/install-antigravity.sh:88", ...}], "achieved": [5 items], "missed": [2 items]}
```

</details>

**`/goal` × autopilot Stop hooks — coexist, but `owner-question-guard` can block a Stop.** The official docs state "`/goal` and a
Stop hook both fire after every turn." `cost-tracker` and `session-summary` are side-effect-only.
`hooks/owner-question-guard.js` does block: it returns Stop `decision: block`. `disableAllHooks` /
`allowManagedHooksOnly` still errors visibly. (Coexistence verified firsthand via
tool schemas + goal docs, 2026-06-02 — see the harness-integration direction memo.)

---

<a id="fleet-work-order-lanes"></a>
## 8. Fleet work-order lanes

Enforcement for fleet work orders sits at fleet's `task_result` re-derivation rather than a Claude hook, so non-Claude harness lanes (`codex`, `agy`, `grok`) run plain CLI with no hook parity claimed. For a work-order lane with a write seat, pass an explicit fresh session id `wo-<task id>` (`resolveMarkerWriteTarget` in `scripts/session-mode.js` refuses inherited ids with exit 3 when a rail exported `AUTOPILOT_PARENT_SESSION_ID`, and a cwd-keyed marker collides between concurrent sessions):

1. `node scripts/work-order-adopt.js --task <id> --session-id wo-<id>`; then `node scripts/stage-advance.js --session-id wo-<id> --to <node>` per node.
2. Plan review (L/XL): `node scripts/dispatch-plan-review.js --repo-root <r> --plan-file <plan> --rubric-file <rubric> --ticket <id> --session-id wo-<id> --generation <n> --manifest-file <m>`; tar `gN.json`, `gN-disp.json`, plan and rubric; `fleet upload <tar> --summary "plan-review <id>"` returns the sha256.
3. Code review (M+): `node scripts/hetero-review-loop.js collect ...` then `finalize ...`; tar the resulting `review-<phase>/` dir; `fleet upload` it.
4. Merge per `finish-flow` "Merge" (the `QC-Verdict` trailer in the last paragraph); tar `qc-runs/<head>.json` from the git common dir; `fleet upload` it.
5. the fleet-flow receipts preflight (planned, not shipped yet; fix what it refuses), then `task_result` with the `Receipt:` lines and the `Used:` line.

`dispatch-author.sh` is a read-only rail (no repo mutation path), so no work-order sequence applies to it; read-only seats and `noncq.js` items do not call `task_result`. Honest limit: a harness that never writes the session marker loses lane-side early refusal, while fleet still refuses at `task_result`.

---

## 9. Related docs

- [`AGENTS.md`](../AGENTS.md) — agents.md-spec readme for any agent
- [`CLAUDE.md`](../CLAUDE.md) — Claude Code-specific conventions
- Directory rules (loaded when a session touches the directory): [`scripts/CLAUDE.md`](../scripts/CLAUDE.md), [`skills/CLAUDE.md`](../skills/CLAUDE.md), [`references/CLAUDE.md`](CLAUDE.md), [`platforms/CLAUDE.md`](../platforms/CLAUDE.md), [`mods/CLAUDE.md`](../mods/CLAUDE.md); each has an `AGENTS.md` stub for agents that do not descend
- [`project/plans/_archive/2026/05/2026-05-22-multi-agent-portability-correction.md`](../project/plans/_archive/2026/05/2026-05-22-multi-agent-portability-correction.md) — the plan that produced this fact version
