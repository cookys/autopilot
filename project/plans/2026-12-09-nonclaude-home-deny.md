# 非 claude 引擎的 worker 拒讀 claude 家目錄（g5 收尾）

Fleet-Task: 01M99NQP8Z2JJ1959P3G58A98J · PM 授權：清積單派工訊息 01M9CY737K7T7JEJ22JJXY1KHC（2026-12-09）

## nonclaude-home-deny

問題：非 Claude 引擎的 bwrap worker 能讀到真正的 claude 家目錄（含憑證與他席 transcript），違反紅線。

機制：
1. `scripts/lib/nonclaude-home-deny.{js,sh}` 算出需遮蔽的 claude 家目錄路徑（兩邊都用完整解析後的路徑比對，symlink 化的 ~/.codex 或 CODEX_HOME 不誤擋）。
2. dispatch-hetero、dispatch-author、dispatch-review、cleanroom-launch 與 codex transport 套用遮蔽。
3. `prepare_managed_codex_home` 與 cleanroom-launch 複製 auth.json 時，拒 symlink 與非一般檔。

驗收：nonclaude-home-deny 測試 172 項、g4 14 項、g5 10 項全綠；g5 測試放在 g4 上為紅；sonnet reviewer SHIP-AS-IS，必修為零。

已知後續（另開單）：CODEX_HOME 指向 claude 家目錄時要拒絕；不可讀 auth.json 由略過改為 fail-closed。

回滾：revert 合併 commit。

## 範圍

```yaml
scope:
  - { id: nonclaude-home-deny, repo: autopilot, paths: [scripts/dispatch-author.sh, scripts/dispatch-hetero.sh, scripts/dispatch-review.sh, scripts/lib/cleanroom-launch.sh, scripts/lib/config-keys.json, scripts/lib/dispatch-author-codex-transport.sh, scripts/lib/nonclaude-home-deny.js, scripts/lib/nonclaude-home-deny.sh, scripts/lib/tmp-residue-registry.json] }
```

Codex 鏡像（platforms/codex/plugin/scripts/ 下同名檔）隨之同步。
