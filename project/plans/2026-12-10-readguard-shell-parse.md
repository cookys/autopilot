# read-guard 波浪號慣用法改用 shell 清單結構判斷

Fleet-Task: 01M9G3SFBCJG61587YJ0Y7DG53（PM 裁定訊息 01M9G3MW7MKA8N5TMMD654KADF）

## 問題
infra-repo seat-lifecycle.sh 的 tilde 展開慣用法被 read-guard 誤擋；原 regex 判斷太寬或太窄，容易被刻意組合繞過。

## 做法
hooks/claude-home-read-guard.js 以 shell 清單結構（and-or 清單、if 區塊、行尾運算子續行）判斷放行，只認兩種結構化形狀；其餘仍擋。

## 不做
不放寬其他規則；不碰 deny 紀錄出口。

## 驗收
claude-home-read-guard.test.js 全綠，含刻意組合（||、pipe、&&、換行續行、heredoc、註解）仍擋的反向測例；起席腳本 seat-lifecycle.sh 實測 allow。

## Scope（M6）
```yaml
scope:
  - { id: readguard-shell-parse, repo: autopilot, paths: [hooks/claude-home-read-guard.js, hooks/claude-home-read-guard.test.js] }
```

## Review log
- g1 grok FIX-THEN-SHIP，已於 fc30eb8be 修；g2 grok-4.7 SHIP-AS-IS，0 條（/fast/seats-user/tmp/gates/rgsp-rv2.out）。
