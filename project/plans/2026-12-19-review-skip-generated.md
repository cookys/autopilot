# 審查送外排除生成檔（PM 01MA70BEE1：fleet 派的單一缺陷修正，送審排除生成檔，秘密掃描規則不變，負對照仍擋）

Fleet-Task: 01MA6WY8DGW77RP9DBX5CYE295

## 做法
本機引擎實作，本席審查整合；PM 裁定 01MA70BZJKRMMH5ANQWSV4P18T。

## Scope（M6）
```yaml
scope:
  - { id: review-skip-generated, repo: autopilot, paths: [docs/dev/scripts-index.md, docs/scripts-inventory.md, platforms/codex/plugin/scripts/dispatch-review.sh, platforms/codex/plugin/scripts/lib/config-keys.json, platforms/codex/plugin/scripts/lib/review-diff-generated-filter.js, scripts/dispatch-review.sh, scripts/lib/config-keys.json, scripts/lib/review-diff-generated-filter.js, scripts/review-diff-generated-filter.test.js] }
```

## Review log
- 審查：grok g3 SHIP-AS-IS（/fast/seats-twgame/tmp/ap-lane/review-gs3/review.json）。
