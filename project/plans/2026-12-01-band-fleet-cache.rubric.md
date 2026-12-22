# Rubric — 2026-12-01-band-fleet-cache.md

> Source plan: doc/plans/2026-12-01-band-fleet-cache.md

R1: 只動 mods/live（usage-repo lane 唯一歸屬），不改 fleet CLI。
R2: 真的呼叫 fleet 時，argv 前加 `nice -n 10`。
R3: 快取放 `$XDG_RUNTIME_DIR/autopilot-band-fleet/`（缺 → `/tmp/autopilot-band-fleet-<uid>`），dir 0700。
R4: band 畫面行為不改（R1–R7 不涉及）；失敗路徑永不 throw（同 repo feed 慣例）。
R5: `flock` binary 缺／spawn 失敗 → 降級直跑原 argv＝現狀行為，不會更差。
R6: 快取檔併發寫 → tmp+rename 原子寫；讀到半份檔（非原子寫入的舊版）→ JSON parse 失敗視同損壞，降級直跑。
R7: TTL 太長畫面舊 → TTL=30 s 常數（量測後定：30 s ≈ 每席分鐘 0.2 次 spawn，10 s ≈ 0.6），可調；畫面最舊約 TTL＋一次拉取時間。
R8: 保證失敗的做法（不做）：在繪圖路徑同步 spawn、把快取放 repo 內、對 fleet CLI 加重試。
