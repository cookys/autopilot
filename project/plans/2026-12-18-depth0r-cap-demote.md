# depth0-R：上限時重審也照降級分流，可達缺陷照擋

Fleet-Task: 01M9SS60WJA21C7C9598GNV6NE

## 做法
本機引擎實作，本席審查整合；PM 裁定 01MA3HY75CF00B4ZPK40DK7S9A。

## Scope（M6）
```yaml
scope:
  - { id: depth0r-cap-demote, repo: autopilot, paths: [platforms/codex/plugin/scripts/hetero-review-loop.js, scripts/hetero-review-loop.js, scripts/hetero-review-loop.test.js] }
```

## Review log
- 審查：grok grok-4.7 SHIP-AS-IS（d0r2-review.json）。
