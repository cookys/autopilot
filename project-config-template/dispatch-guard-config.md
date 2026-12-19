# dispatch-guard-config — per-project expensive-model dispatch gate

> Copy to `.claude/dispatch-guard-config.md` in the consuming project to override.
> Resolved in-process by [`hooks/dispatch-model-guard.js`](../hooks/dispatch-model-guard.js)
> (opt-in PreToolUse hook on `Task|Agent`). Override path via
> `$DISPATCH_GUARD_CONFIG_OVERRIDE`. Sibling of the spend-control discipline in
> `scripts/resolve-dispatch.sh`: this hook mechanically reminds the dispatching agent when a
> subagent dispatch would land on a guarded expensive engine or omit `model:` entirely.

This is the **expensive-model dispatch forcing function**: an omitted `model:`
silently inherits the session model (which may be Fable-class), and an explicit
`fable` / `claude-fable-5` lands on a high-cost engine without a second look. The
hook returns a native PreToolUse `permissionDecision: "deny"` whose reason hands the
decision to the **dispatching agent** (default `mode: remind`, v2.36.9): re-dispatch
with a cheaper explicit model, or keep the engine and mark line 1
`Engine: <model> (intentional: <why>)`, which the guard then allows silently. No human
dialog is opened (owner ruling 2026-09-06: the dialog blocked the session; the agent
should judge). `mode: ask` opts back into the interactive dialog. Fail-open on
unreadable payloads (spend control, not a security boundary).

An Agent brief opens `Engine: <model>`, then `Role: <role>`, then `Lane: <slug>`.
For autopilot dispatches (`Lane:` present), the head lines also carry `Size: XS|S|M|L|XL`
and `Used-by: user|e2e|n/a <reason>` (gated by `brief_size_used_by: warn|deny`, default `warn`);
when `Stages:` is absent and `Size:` is present, the hook suggests the coarse `Stages:` line
in `additionalContext`.
The `Cost:` line (exact text from `costLineFor` in
`hooks/lib/brief-header-template.js`) is advisory: the hook never denies for a missing
Cost line, and `sonnet`, `haiku` and any other model carry none by default.

## Settings (one `key: value` per line; first match wins)

- guarded_models: fable
- guarded_models_implementing: fable,opus
- on_missing_model: deny
- brief_size_used_by: warn
- mode: remind

## Field reference

| Key | Values | Meaning |
|-----|--------|---------|
| `guarded_models` | comma-separated tokens | Case-insensitive substring match against `tool_input.model` (e.g. `fable` matches `claude-fable-5`). Empty/garbage → default `fable`. |
| `guarded_models_implementing` | comma-separated tokens | Case-insensitive substring match against `tool_input.model`, applied ONLY when the dispatch is implementation-shaped (`tool_input.mode` is absent or not `"plan"`); union'd with `guarded_models`. Empty/garbage → default `fable,opus`. |
| `on_missing_model` | `deny` \| `ask` \| `allow` | When `model` is omitted, this decides outright: `deny` = native DENY whose reason tells the model to re-dispatch with `model:` (default since v2.36.2 — a missing model is never a human judgment, and an interactive `ask` made the owner click through a dialog); `ask` = permission ASK (the pre-v2.36.2 dialog); `allow` = pass through. Garbage → `deny` (fail-closed). |
| `brief_size_used_by` | `warn` \| `deny` | For autopilot dispatch briefs (`Lane:` present in the first 5 lines), requires `Size: XS\|S\|M\|L\|XL` and `Used-by: user\|e2e\|n/a <reason>` in the head lines: `warn` (default) = allow with advisory `additionalContext`; `deny` = native DENY with `BRIEF_HEADER_TEMPLATE`. When `Size:` is present and `Stages:` is absent, emits the coarse `Stages:` line in `additionalContext` without denying. Garbage → `warn`. |
| `mode` | `remind` \| `ask` \| `warn` \| `off` | `remind` (default since v2.36.9) = native DENY carrying the reminder and the two legal re-dispatches; a dispatch whose Engine header carries `(intentional: …)` is allowed silently; `ask` = native permission ASK (the pre-v2.36.9 dialog); `warn` = advisory stderr only; `off` = inert. Garbage → `remind` (fail-closed, no dialog). |

## Defaults & fail-closed

Unknown / missing / unparseable config keys → **`mode: remind`**, **`on_missing_model: deny`**,
**`guarded_models: fable`**, **`guarded_models_implementing: fable,opus`**,
**`brief_size_used_by: warn`**. Set `mode: warn` to calibrate before enforcing, or
`mode: off` / leave the opt-in hook disabled to skip entirely.

## Enable the hook

The hook is **opt-in** (default-off). Enable via:

```json
{ "hooks": { "dispatch-model-guard": true } }
```

in `~/.autopilot/config.json`, or env `AUTOPILOT_HOOK_DISPATCH_MODEL_GUARD=1`.
