---
id: 01M8XXK0KSA84R85TXME1903JC
kind: issue
created: 2026-12-03T12:20:40.185Z
---
- **Since**: 2026-12-03
- **Problem**: 合併閘預設找不到同 repo 的計畫，沒給計畫庫位置就報 plan_repo_unreadable 並放行（fail-open）。重現：不帶計畫庫參數跑閘得 fail_open，帶本 repo 為計畫庫得 pass。預期：計畫在本 repo 時預設就重算。
- **Impact**: 本機合併時閘門悄悄放行，新機制的計畫來源沒被驗到。
- **Trigger**: 下次修改合併閘或計畫庫鏡像時
- **Source**: PM 01M8XXE63P 要求記錄；本次合併已另帶參數手動重跑，結果 pass。
- **Pointer**: none
