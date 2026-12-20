# qc-gate-config — per-project qc-gate forcing-function strength

> Copy to `.claude/qc-gate-config.md` in the consuming project to override.
> Resolved by [`scripts/resolve-qc-gate.sh`](../scripts/resolve-qc-gate.sh), which the
> `.githooks/pre-push` hook and `finish-flow` both consult. Sibling of
> [`doa-config.md`](doa-config.md): DOA governs *dispatch authority*, qc-gate governs
> *whether a merge/push to a protected path requires review evidence*.

This is the **anti-skip forcing function**: it makes "merged/pushed without a qc gate"
a loud, deliberate, logged act instead of a silent default. A hook can enforce the
*existence* of review evidence, never its *quality* — and `git push --no-verify` can
bypass it; the goal is to flip the default, not to make bypass impossible.

## Settings (one `key: value` per line; first match wins)

- mode: block
- protected_paths: skills/,agents/,scripts/,references/,hooks/
- evidence: trailer

## Field reference

| Key | Values | Meaning |
|-----|--------|---------|
| `mode` | `block` \| `warn` \| `off` | `block` = on a `develop`/`main` push, pre-push exits non-zero when a first-parent merge touching protected paths lacks evidence on that merge commit (or a merge-free range lacks evidence); lane branch pushes skip the check (fail-closed). `warn` = print the un-reviewed merges, allow the push. `off` = no gate (process-only). |
| `protected_paths` | comma-separated path prefixes | A push is gated only when its range touches one of these. Pure docs / CHANGELOG / INDEX changes don't trip it. |
| `evidence` | `trailer` \| `artifact` \| `either` | `trailer` = a `QC-Verdict: PASS …` git trailer on each first-parent merge to `develop`/`main` (added after qc passes; lane commits need none). `artifact` = a `.qc/<sha>.verdict.json` file (reuses the `qc-panel.sh` verdict-artifact convention). `either` = accept either. |

## Defaults & fail-closed

Unknown / missing / unparseable config → **`mode: block`** with the protected_paths above
(matches `resolve-doa.sh`'s "unknown → fail-closed" stance). Set `mode: warn` or `off`
per project when the gate is too strict for that repo's workflow.

## How evidence gets created

After a qc gate passes (`quality-pipeline` / `finish-flow` / a `reviewer` dispatch), the
landing commit carries the trailer:

```
QC-Verdict: PASS (reviewer <agent-id>, <YYYY-MM-DD>)
```

On `develop`/`main` pushes, the pre-push hook checks each first-parent merge in the range
for this trailer (or the `.qc/` artifact) on that merge commit itself; a range with no merge
checks the whole range, and tags keep the whole-range check. Lane branch pushes skip this check.
Missing evidence + protected path touched + `mode: block` on `develop`/`main` ⇒ push refused.
