# wasted-turns --self 拒跑條件（PM 裁定 01M9HF0Q2W）

Fleet-Task: 01M9GWZXP87HT679FHN7KWV426（wasted-turns P7）

## 問題
週跑若用帳號層 timer，會讀到同帳號多席或操作員帳號的 session 紀錄，超出卡 card-54「席位唯讀自己這席」的範圍（infra-repo updater 01M9HEH580 審出）。

## 做法
- scripts/wasted-turns-report.js --self：帳號在 redline 清單（hooks/claude-home-redline-accounts.json，env 可覆寫）→ 拒跑、退出碼 4、stderr 一行，可選 --refuse-log 追加 JSON 一行。
- --seat 指定的席為 operator_only（scripts/lib/seat-decl.js）→ 同上拒跑。
- --self 只掃本席 transcript；分類在本機程序內完成、不呼叫模型；輸出只有計數與時間窗。

## 不做
不排程（排程由各席被叫醒後自跑，infra-repo 另排）；--aggregate、--usage-only 不變。

## 驗收
scripts/wasted-turns-report.test.js 修前紅修後綠；實跑一席只出計數；操作員帳號拒跑留一行紀錄。

## Scope（M6）
```yaml
scope:
  - { id: wasted-turns-refuse, repo: autopilot, paths: [scripts/wasted-turns-report.js, scripts/wasted-turns-report.test.js, docs/scripts-inventory.md] }
```

## Review log
- neon g1 SHIP-AS-IS（/fast/seats-user/tmp/gates/gwzx/g1.rv）。
