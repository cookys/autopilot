# lane 結束只放自己的 digest 鎖（PM 01MA61F7KR：缺陷修正，非新機制）

Fleet-Task: 01MA5XM79KR11CJB124T9DBJCM

## 做法
本機引擎實作，本席審查整合；PM 裁定 01MA61F7KRZMP6H20VK52XETPC。

## Scope（M6）
```yaml
scope:
  - { id: dlock-release-m6, repo: autopilot, paths: [hooks/tests/dispatch-hetero-digest-release.test.sh, platforms/codex/plugin/scripts/dispatch-hetero.sh, scripts/dispatch-hetero.sh] }
```

## Review log
- 審查：agy gemini-4-neon-high SHIP-AS-IS（review-dlock3.json）。
