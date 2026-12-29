# Unit loop, verification contract, review and quality gate

> Read before the first `implement` of an M, L or XL session, and at any size when a verify command must be proven or work is deferred.
> Moved verbatim from `dev-flow/SKILL.md`; "Session Start" and "Stage protocol" are sections of that file.

### plan-review (the rail writes the stage)

Invoke `autopilot:hetero-review` with the plan file (plan loop) for M, L and XL plans. Gate: a frozen rubric plus `node
scripts/check-phase-review-receipt.js --plan-artifact <file> --dispositions <file>` exiting 0, or a valid opt-out
receipt when `bash scripts/resolve-review-loop.sh --field plan_review` resolves to `off`. For M, either path is
accepted: run the plan review as above, or — only when the knob resolves to `off` — record and validate an opt-out
receipt: `node scripts/hetero-review-loop.js opt-out --phase <phase> --knob plan_review --ledger <ledger> --repo-root <repo>`
then `node scripts/check-phase-review-receipt.js --ledger <ledger> --phase <phase> --branch <b>`. Do not skip the
node: M's walk in `scripts/stage-graph.js` includes `plan-review`, and leaving it without one of the two receipts
above is not a completed plan-review. Enforcer: `scripts/check-phase-review-receipt.js`
([references/hetero-loops.md#plan-review-gate--frozen-rubrics](hetero-loops.md#plan-review-gate--frozen-rubrics)).

### implement

`node scripts/stage-advance.js --to implement [--unit <unit_kind>:<i>/<N>:<label>]` (at /l5–/l6 the engine
writes it). Before the first implement, answer the verification contract (驗證合約, below). Before each unit
(M, L, XL):

1. Does this change move us closer to the **final goal**?
2. Is this unit essential — would skipping it prevent the final goal?
3. Does my understanding match the user's stated goal?

"no" changes the approach; "unsure" first makes the smallest trial cut. Stop only for an authority boundary or a Goal change.

Drift signals (STOP table) → references/card-relocated.md#drift-signals

Continuous execution: proceed between units without asking "continue?". A design decision: choose and record one line. A build/test failure: fix it. Context near limit: write the handoff, then continue. Stop only for an authority boundary or a Goal change.

### verify

`node scripts/stage-advance.js --to verify` (exit 4 = E1 bump). Each unit is verified by a qualified verifier: a seat `node scripts/engine-scorecard.js current --role verifier`
reports qualified (at /l6 the verification-author dispatch; in a campaign the engine's per-deliverable review). It
reads artifacts only (`references/blind-dispatch.md` § Verifier isolation). No qualified seat ⇒ the
`on_engine_unavailable` policy from `scripts/resolve-review-loop.sh`, never a silent skip.

**驗證合約(必答)** —「這個任務做完,跑什麼命令能客觀證明?」

| 答案 | 機械判定 | 路由 |
|------|---------|------|
| 命令,且通過**紅綠驗證** | 見下方紅綠語意 | 紅綠通過 ⇒ **驗證錨定恆成立**(ratchet + 一輪 advisory review)。review 降為**非 gating** 需三條件**同時**:紅綠通過 **且** implementer scorecard-qualified(`engine-scorecard.js` status=qualified,由 `engine-qualify.sh` 的 known-bad 零漏放 bar 產生)**且** risk=low |
| 命令,但未過紅綠(vacuous)或紅無法成立 | 自動降級 | 同「無驗證」列 |
| 「沒有客觀驗證」(合法誠實答案) | 記入 run summary | **審查 gating 常駐**,不分模型強弱(模型強只降輪數 ≤2,不降為零);優先派工具可執行的原生 reviewer,而非 diff-text 軌 |

紅綠語意:
- base = dispatcher 釘死的 immutable base SHA(engine `--base`;dev-flow inline = marker `base_ref`);dirty tree 不是 base。
- base-run = base 的產品碼 + diff 中的驗證 artifact 套上去跑,避免純新增 TDD artifact 被誤降級。
- 紅的資格 = assertion/行為失敗;基礎設施錯誤(檔案不存在、import error、collect 0)不算紅。
- 紅必須可重現(flaky base-fail 重跑一次確認;不可重現 → 降級)。

Engine wiring: the answer flows to `engine implement-review --verify-cmd`; non-gating only per the conjunction,
else keep `--no-verify-first`. Campaign identity requires `engine implement-review --campaign-contract
<campaign.json>`, which owns the durable ledger/resume. verify-cmd is dispatcher-authored, isolated-worktree,
read-only expectation.

**Unit advance gate** (M, L, XL): affected tests pass — a red introduced by this change is fixed; a red already red at the base is recorded on the fleet task and may proceed (see `skills/quality-pipeline/references/test-policy.md`), the qualified verifier passed this unit (artifacts, not the implementer's report), commit, and write one line on the fleet task.

**Backlog safety** (before deferring anything): affects the final goal ⇒ do NOT defer; goal unreachable without
it ⇒ do NOT defer; unsure ⇒ do not defer, proceed. A passing deferral = one backlog row per
[`references/backlog-entry.md`](../../../references/backlog-entry.md), evidence at the pointer, unit marked "Deferred".

**Scope expansion** (L, XL — after every unit): new subsystem, larger public API, estimate doubled, or requirements beyond the OKR ⇒ report one line on the fleet task and continue. Stop only for a Goal change, work beyond the grant, or a tier-2 op.

**Leaving the last unit of an urgent M, L or XL session**: `--to code-review`, never `next` (Stage protocol row; XS/S: urgency is a mark only).

### code-review (the rail writes the stage)

After all units, invoke `autopilot:hetero-review` (code loop) on the full diff, `--phase full --phase-base
<base_ref>`. Strength = the distinct model families `bash scripts/resolve-review-loop.sh --field
required_review_families` resolves from risk and roster — low risk defaults to one family with a fresh-context
reviewer; a shortfall goes through `on_engine_unavailable`, never silently lowered. Gate: `node
scripts/check-phase-review-receipt.js --ledger <ledger> --phase full --branch <b> --phase-base "$(cat
<ledger>/phase-full.base)"` exits 0 (SHIP-AS-IS chain or explicit opt-out). `FIX-THEN-SHIP` ⇒ back to `implement`
(not on the urgent-low path, where each finding opens a new `S` task instead).

### qc-gate

`node scripts/stage-advance.js --to qc-gate` (exit 4 = E1 bump), then:

| Size | Gate |
|------|------|
| XS, S | Project-config gate (default: lint + test); risk flags (money, auth/security, production protocol) ⇒ `autopilot:quality-pipeline` instead. Before committing, check no feature was added beyond the original goal — if one was, remove it or note it on the fleet task and continue |
| M, L, XL | `autopilot:quality-pipeline` (per-size flags from project config), at most 3 fix-review rounds; requires a valid code-review receipt (urgent-low excepted) and, for L/XL, the plan-review receipt. A valid receipt is required before merge at every size: `scripts/land-branch.js` refuses a non-`SHIP-AS-IS` review or a review whose `head_sha` is not the branch tip (content-tree-equal only), so merging first and reviewing in the background is not an accepted path. Only findings on shared core, credentials, data migration and root tools — or a finding with a reachable failure scenario — block the merge; other findings are dispositioned non-blocking in the review, they do not license merging without a receipt |

A failure loops back to `implement`. XS/S commit after the gate (bug: message states root cause + what was wrong +
how it is fixed).

### finish

`node scripts/stage-advance.js --to finish`, then invoke `autopilot:finish-flow`; it owns the size-keyed closing checklist (merge, archive, session end, the urgent-low code-review) and writes one result on the fleet task. Never inline it. CEO mode: execute all rows within DOA, then report.

The merge step deletes the local branch, the remote branch, and the matching worktree, then prunes, using the command block marked `finish-hygiene-commands` in `skills/finish-flow/SKILL.md`. Confirm with `bash scripts/finish-hygiene-check.sh "$(git rev-parse --show-toplevel)"` (exit 0: no branch besides trunk `develop` or `main`, no worktree besides the main checkout).
