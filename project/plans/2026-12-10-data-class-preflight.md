# 計畫：供應商預檢 (data-class-preflight)  Fleet-Task 01M9FSMFPJ5F2G05TFPEEAAZWP

## 問題
Muse 考試 prompt 沒宣告 lane，被當 private；家族判成 unknown，派工才拒（裝好、smoke 完才擋，太晚）。
meta 未登記；CN 閘對未登記的非 CN 名稱一律放行，qualification-review-provider 又沒走 lane 閘。

## 改法
1. cloud-operators.json 新增 meta 列（非 restricted、private_lane、transcript 不給），比照 grok；model_patterns 認 muse/meta。
2. data-class-policy.js：famOf / registryFamily / privateFamilyOk，未知名稱查登記表；其他 allowlist 不變。
3. routing-table.json 新增 lane qualification-exam（internal）；qualification-cn-precheck EXAM_LANE 改用它。
4. engine-qualify.js：非 CN 考試 prompt 加 `Lane:` 標頭；main 一開始跑預檢，失敗 rc=3 並印出要補的登記列。
5. qualification-review-provider.js http 路徑在 CN 閘前跑預檢。
6. 新 scripts/lib/supplier-preflight.js（CLI + API）：lane -> operator -> family -> lane-gate；本機端點略過後三項；具名端點先解析 URL 判斷是否私網 LAN。
7. cn-model-dispatch-gate.js 匯出 resolveEndpoint。全部鏡像到 platforms/codex/plugin/scripts/。

## 檔案
scripts/lib/{cloud-operators.json,data-class-policy.js,routing-table.json,qualification-cn-precheck.js,supplier-preflight.js,cn-model-dispatch-gate.js}
scripts/{engine-qualify.js,qualification-review-provider.js}
測試：scripts/tests/supplier-preflight.test.js（12 項）、scripts/engine-qualify-impl-hardening.test.js（lanx 補 URL env）
文件：references 內 engine-onboarding 補第一步

## 測試
反向：拿掉 meta 列、拿掉 lane、拿掉 Lane 標頭注入、未登記供應商，皆紅。
綠：cn-gate、cn-precheck、data-class-gate、codex-mirror-require-closure、engine-qualify-impl-cn/concurrency。
既有紅（origin/develop 同樣紅）：routing-data-single-source 2 項、engine-qualify-impl.test.js、engine-qualify-impl-hardening 的 live rail / dirty-worktree 2 項。

## 回滾
git revert 本 commit；或單點：刪 cloud-operators.json meta 列、EXAM_LANE 還原 'autopilot'。預檢刻意無 env 旗標可略過。

## 範圍

```yaml
scope:
  - { id: data-class-preflight, repo: autopilot, paths: [scripts/leak-guard-registry.json, scripts/engine-qualify.js, scripts/qualification-review-provider.js, scripts/engine-qualify-impl-hardening.test.js, scripts/lib/cloud-operators.json, scripts/lib/cn-model-dispatch-gate.js, scripts/lib/data-class-policy.js, scripts/lib/qualification-cn-precheck.js, scripts/lib/routing-table.json, scripts/lib/supplier-preflight.js, scripts/tests/supplier-preflight.test.js, skills/engine-onboarding/references/supplier-preflight.md, platforms/codex/plugin/scripts/, platforms/codex/plugin/skills/engine-onboarding/references/supplier-preflight.md] }
```
