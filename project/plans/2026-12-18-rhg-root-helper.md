# read-guard：/usr/local/sbin root 擁有且不可寫的 helper 略過內容掃描

Fleet-Task: 01MA4NE690VCZ1JR0YAKQ6YHEA

## 做法
本機引擎實作，本席審查整合；PM 裁定 01M9G8VWFXS9HMZE51VMNN6F2W。

## Scope（M6）
```yaml
scope:
  - { id: rhg-root-helper, repo: autopilot, paths: [hooks/claude-home-read-guard.js, hooks/claude-home-read-guard.test.js] }
```

## Review log
- 審查：grok grok-4.7 SHIP-AS-IS（rhg-review.out）。
