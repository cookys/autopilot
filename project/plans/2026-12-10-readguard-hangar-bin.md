# read-guard 認 infra-repo bin 已登記的席位工具

Fleet-Task: 01M9G9E9W1Q3QQNXB4WEVFYPGT（PM P0）

## 問題
ops-2 跑 infra-repo 的 seat-fresh-restart.sh --help 被 claude-home-read-guard 擋下，理由是「會讀預設 Claude 設定目錄」。這是第二次同類誤擋，上一次是 seat-lifecycle.sh，已由 a28e56979 放行。

## 做法
- 新增 hooks/lib/seat-tool-allowlist.json，列出 infra-repo bin 的 seat-* 席位工具；檔頭寫明清單來源，由 infra-repo 維護。
- 執行清單內工具、且路徑在 infra-repo bin 底下時，不因腳本內部可能讀設定目錄而擋。同一行若另有直接讀取設定目錄的動作，照樣擋。

## 不做
不放寬其他規則；不改模式表。

## 驗收
claude-home-read-guard.test.js 全綠，包含兩條反向測例：同行 cat 設定目錄要擋；不在 infra-repo bin 下的同名工具照舊判定。

## Scope（M6）
```yaml
scope:
  - { id: readguard-hangar-bin, repo: autopilot, paths: [hooks/lib/seat-tool-allowlist.json, hooks/claude-home-read-guard.js, hooks/claude-home-read-guard.test.js, hooks/README.md, docs/dev/gate-modes.md] }
```

## Review log
- grok-4.7 low 實作；grok-4.7 medium 審一輪 SHIP-AS-IS，0 條（/fast/seats-user/tmp/gates/sfr/rv.out）。
