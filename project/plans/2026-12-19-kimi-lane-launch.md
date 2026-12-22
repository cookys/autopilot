# kimi 席 lane-launch（runner-kimi 分支）與三個保留限制

Fleet-Task: 01MA5N8HHNY3RAA59AJC8Q92BC

## 做法
lane-launch 新增 runner-kimi 引擎路徑（model_by_size、每單一把車道鎖、fleet child start/end、engine-stats）。分支 lane/kimilane4 已審 SHIP；PM 合併條件 01MA5Y4RDC：補派出前 repo 拒絕、寫明三個限制。

## Scope（M6）
```yaml
scope:
  - { id: kimi-lane-launch, repo: autopilot, paths: [docs/scripts-inventory.md, platforms/codex/plugin/references/lane-launch.example.json, platforms/codex/plugin/scripts/lane-launch.sh, platforms/codex/plugin/scripts/lib/cn-model-dispatch-gate.js, platforms/codex/plugin/scripts/lib/config-keys.json, platforms/codex/plugin/scripts/lib/lane-config.js, platforms/codex/plugin/scripts/test-lane-launch.sh, project/plans/2026-12-19-kimi-lane-launch.md, project/projects/INDEX.md, references/lane-launch.example.json, scripts/lane-launch.sh, scripts/lib/cn-model-dispatch-gate.js, scripts/lib/config-keys.json, scripts/lib/lane-config.js, scripts/test-lane-launch.sh] }
```

## runner-kimi 分支保留的三個限制
| 限制 | 強制處（file:line，scripts/ 下；codex 鏡像同構） |
|---|---|
| (a) 只派 fleet 與 autopilot 的純程式碼 repo：hetero clone 的 origin slug 不在 `CN_REPO_ALLOWLIST`（cookys/autopilot、cookys/fleet）即 rc 2、印一行理由、出站前拒絕；origin 讀不到或非 slug 也拒（fail closed） | `scripts/lane-launch.sh:226`（`kimi_repo_gate`）；呼叫點 `:242`（請求引擎，鎖、brief 複製、事件、dispatch 之前）、`:607`（每個 fallback 引擎）；allowlist 來源 `scripts/lib/cn-model-dispatch-gate.js:25` |
| (b) 出站掃描照舊：最終 prompt 與 runner 實際讀的位元組都過 outbound-secret-scan，命中即在 spawn 前拒絕 | `scripts/dispatch-hetero.sh:8773`（最終 prompt 掃描）、`:4789`（`seal_runner_prompt_bytes`）；lane-launch 不繞過，kimi 照常走 dispatch-hetero |
| (c) brief 不准帶主機事實、憑證、畫面、transcript：受限雲端須乾淨 brief 且在新建非 repo 沙箱 | `scripts/dispatch-hetero.sh:6635`（呼叫 CN gate `check`，含 `--prompt-file`）；判定在 `scripts/lib/cn-model-dispatch-gate.js:138`（`scanBrief`）、`:157`（`parseBrief`）、`:367`（`check`） |

## 驗證
`scripts/test-lane-launch.sh` 案例 kimi-repo：infra-repo 樣 repo 被拒（rc 2、無 dispatch、無 brief 副本）；autopilot 樣 repo 放行；負對照（拿掉 `kimi_repo_gate`）infra-repo 樣 repo 被派出＝紅。皆用樁，不呼叫 kimi 雲端。

## Review log
- 審查：lane/kimilane4 head 877560bb06 SHIP；本單新增 repo 閘門待審。
