# BL-0526 基準重跑：120 支名單在 develop 6693f3cb9 上剩 20 支

2026-11-29，`env -i` 乾淨環境（沙箱 HOME）、單支 150 秒上限、逐支串跑，重跑 `base-red-121-2026-11-27.md` 的完整名單（120 支）。

- 綠 100 支（11-27 的紅在後續合併中已消失，或原本就是環境假紅）。
- 仍紅 14 支（rc=1），逾時 6 支（rc=124，150 秒不夠，未判真假）。
- 11-27 記的「open-decision exit 14」四支（category、cwd-scope、doa、kind）現在全綠，該群結案。

## 仍紅（rc=1）
- `check-claude-md-inventory.test.sh`
- `check-hook-inventory.test.sh`
- `dispatch-hetero-account.test.js`
- `dispatch-hetero-outbound-scan.test.js`
- `dispatch-model-guard-agent-model.test.js`
- `doc-drift-gate.test.sh`
- `fleet-card-mirror.test.sh`
- `git-config-isolation-audit.test.sh`
- `hook-hosting.test.js`
- `no-env-serialisation.test.js`
- `qualification-metrics.test.js`
- `session-root-liveness.test.js`
- `session-start-handoff-inject.test.sh`
- `sync-all.test.sh`

## 逾時（rc=124，需放寬上限再判）
- `account-rails.test.js`
- `dispatch-author.test.sh`
- `dispatch-hetero.test.sh`
- `dispatch-hetero-wall-timeout.test.sh`
- `dispatch-plan-review.test.sh`
- `hetero-review-loop.test.sh`

## 下一步
逐群去偽這 14 支與 6 支：先分真壞與乾淨環境假紅（inventory、doc-drift、sync-all 這幾支在 `env -i` 下可能缺 repo 環境，需帶單號環境再判）；逾時的放寬到 600 秒再跑。
