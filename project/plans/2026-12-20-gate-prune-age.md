# gate-prune 觀察未滿 14 天不停用、owner 席位讀設定、冪等排程安裝

Fleet-Task: 01MA7R9VKDB3BBTVEJJW4R13CZ

## 做法
本機引擎實作，本席審查整合；PM 裁定 01MA7R9VKDB3BBTVEJJW4R13CZ。

## Scope（M6）
```yaml
scope:
  - { id: gate-prune-age, repo: autopilot, paths: [docs/dev/scripts-index.md, docs/guide/settings-reference.md, docs/scripts-inventory.md, platforms/codex/plugin/scripts/gate-prune-daily.sh, platforms/codex/plugin/scripts/gate-prune-install.sh, platforms/codex/plugin/scripts/gate-prune.js, platforms/codex/plugin/scripts/lib/config-keys.json, scripts/gate-prune-daily.sh, scripts/gate-prune-install.sh, scripts/gate-prune.js, scripts/gate-prune.test.js, scripts/lib/config-keys.json] }
```

## Review log
- 審查：astra SHIP-AS-IS（/fast/seats-twgame/tmp/ap-lane/review-prune-fx4-rv/review.json）。
