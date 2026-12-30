# /l5 front-door — moved detail

Moved verbatim from `skills/l5/SKILL.md` (task 01MAM0RMB824Y4KVG2PW7HA2H4). Read the section named in the SKILL.md pointer.

## Unknown-escalation ladder inheritance

> Ladder: the foreman inherits the unknown-escalation ladder (`scripts/probe-unknown.js` at every round end, budgets from `review-loop-config.md`, work unit = this whole run). The probe never recommends U5 (owner) — a spent budget is `none`; the run's own stop (stall fuse §8 / DOA boundary) reaches U5 and attaches `ladder_receipts:` to its `[ESCALATION]` — see `ceo-agent/references/depth0-control-loop.md` §6.

## session-mode set variants

`--solo` uses `set --level l3 --entry-level l5 --fallback solo --size <size> [--urgent] [--bug]`; a recorded
precondition degradation uses `set --level l3 --entry-level l5 --fallback precondition_failed --size <size> [--urgent] [--bug]`.

A new task after the previous one finished (not a resume) runs `set --new-task --level <the live level> --size <size> [--urgent] [--bug]`
instead of the entry `set` (level unchanged; urgent and bug do not carry over).

## Managed leaf run-id identity

**Bounded leaf lifecycle**: every managed leaf inherits the campaign's stable
`root_run_id`, which the canonical campaign controller derives from the
sealed `campaign_id` and injects on every initial, repair, and resumed
implementation dispatch as `AUTOPILOT_WORKTREE_ROOT_RUN_ID`. This resource
identity is separate from `AUTOPILOT_ROOT_RUN_ID`, which the managed engine
requires to equal the sealed mission root (`contract.mission_runtime.root_run_id`);
any other well-formed value is rejected as `managed_strict_root_identity_mismatch`.
Managed dispatch depth is normalized to at least `1`, so an inherited zero/malformed depth cannot bypass occupancy admission.

## Occupancy and residue disposition

`max_leaf_worktrees_per_root` is a hard occupancy cap (default `8`), so a
retained outcome must be inspected and dispositioned immediately rather than
left until session end. Use `reap-dispatch-worktrees.sh` first, pass its exact
inventory to `reap-dispatch-branches.sh`, then issue and freshness-check one
`LifecycleResidueReceipt`. Freshness is not absence: require its
`zero_residue` field to be exactly `true`; `false` is a resource blocker.
This rail proves resource disposition only and never computes task
`can_close`, generation advance, or finish authority.

## Visual work implementer floor

**Visual work gets a stronger implementer floor** (PM fleet 01M6PXXS16DY81G72PGGM49E6K): special 3D or visual work (3D scenes, shaders, sprite or visual design, anything judged by how it looks) uses an implementer of at least gemini-4-neon-high, claude-sonnet-5-6, gpt-6-astra or claude-opus-5-6, never a cheaper rung. Tests alone cannot check it, and weaker implementers failed it.

## Foreman dispatch topology

工頭派工走 `bash scripts/resolve-dispatch.sh --role foreman --emit-command --prompt-file <brief>`（印出 dispatch-hetero.sh 命令後再執行；--emit-command 本身不派工）（resolver 印出 dispatch-hetero.sh 命令，呼叫者再執行該命令；--emit-command 本身不派工）（這是起工頭用的命令，工頭引擎由 resolver 解析；工頭派的實作手一律走 `implementer_ladder: auto`，見 front-door § Default dispatch topology），不要用 Claude Agent 的 `model:` 繼承 depth-0 的 `[1m]`／Fable。

## Foreman wake incident note (2026-09-02 PEACE)

task-notification 是 best-effort，實測會整批漏送（2026-09-02 PEACE 回報：63 次有 29 次從未送達、1 次遲到 38 分鐘，一個 sonnet 工頭就這樣呆等一個早已跑完的 clippy）。

## Foreman quota digest (v2.35.15, cuda 2026-09-04)

一刀一命的量測依據（cuda 2026-09-04 quota digest）：四個常駐 Sonnet 工頭活 13–33 小時、各 1,900–7,400 次 Bash、佔 79% 支出。

## Capability profile (shadow)

**Capability profile (shadow):** `/l5` fixes heterogeneous-implementer topology only. When the host
supplies a current verified envelope/grant/profile payload, forward it unchanged; never infer
guidance density from the level, runner, or model name. A late mismatch requires a fresh-session
handoff.
The canonical `profile-session.js` lane proves only no-effect context isolation. Existing
heterogeneous rails remain guided until their exact adapter is independently witnessed enforcing
the grant, tools, effects, identity, and terminal outcome.

## bg-quiet routing

Work whose result the next step depends on keeps `run_in_background`; non-urgent work (post-merge suites, post-pin checks) uses `scripts/bg-quiet.sh`, which wakes only on failure or timeout.

## Foreman guard mechanics

`hooks/foreman-guard.js`（default-on）在 PreToolUse 即時執行 ironlaw #6：l4–l6 session 內的子代理，第 41 次 Bash、前景輪詢（`true`／`sleep`／`while … sleep|grep`／`pgrep`／`ps -p`／讀 `/tasks/*.output`）、`Monitor` 一律 deny；depth-0 不受影響。

## Campaign identity

Campaign identity automatically enables the durable ledger and detached lifecycle.
