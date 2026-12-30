# 測試臨時目錄共用自清：mkTestTmp

Fleet-Task: 01MAEJYZDRT45WT106MRXJZZ9K

## 做法
PM 裁定 01MB2H06WPKTY87SCXNCKBRS3K：點名的五類測試殘留（knowledge-attach-*、odfk-*、cn-limit-repo-*、seat-close-*、seat-fb-origin-*）跑完或中斷都刪掉自己建的目錄，改共用的建目錄函式，不要一支一支補。新增 scripts/lib/test-tmp.js 共用 mkTestTmp：註冊每個 mkdtempSync 目錄，在 process exit、SIGINT、SIGTERM 時移除（SIGTERM 移除監聽後重新送出，保留 130/143 出口碼）；五支測試改走 mkTestTmp。SIGKILL 仍由既有 tmp-residue sweep 兜底。cf-root-* 來源在 codeforge 倉，超授權未動。

## Scope（M6）
```yaml
scope:
  - { id: test-tmp-self-cleanup, repo: autopilot, paths: [docs/dev/scripts-index.md, docs/scripts-inventory.md, platforms/codex/plugin/scripts/lib/test-tmp.js, platforms/codex/plugin/scripts/tmp-residue-allowlist.json, scripts/knowledge-attach.test.js, scripts/lib/test-tmp.js, scripts/lib/test-tmp.test.js, scripts/open-decision-failure-kind.test.js, scripts/pace-select.test.js, scripts/seat-close-handoff.test.js, scripts/tests/implementer-cn-limit.test.js, scripts/tmp-residue-allowlist.json] }
```

## Review log
- 審查：codex gpt-6.1-terra SHIP-AS-IS（run review-1798603155-225190-575e，head f3c9c01dfe3）。
