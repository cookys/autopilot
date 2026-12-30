# 中國雲模型派工範圍

正本：`~/.config/fleet-rules/shared-rules.md`「資料能給哪個模型」。本檔只摘要正本範圍；正本與本檔不一致時，以正本為準。

## 正本允許的範圍

- Kimi、MiniMax：只做 fleet、autopilot 純程式碼。
- GLM：經 opencode go 可做任何私有 repo 程式碼；走其他路與 DeepSeek 一樣只做 fleet、autopilot。
- 沒列到的不派。

閘門 `scripts/lib/cn-model-dispatch-gate.js` 的 T0/T1 宣告機制（`AUTOPILOT_CN_WORK_TIER` 或 `opts.tier`）保留：宣告等級不取代正本範圍，未列到的不派。

出處：計畫 `project/plans/2026-11-25-cn-cloud-public-only.md`，PM 01M89JNT7Z（2026-11-25）。PM 裁定 01MB2D6AYW48KN47FSZ5KHF07V：範圍改回正本。
