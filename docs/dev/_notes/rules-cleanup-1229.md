# 規則文件瘦身盤點 — 2026-12-29（Fleet-Task 01MB023816Y2CRF0801HRAC53K）

判準：刪=期限到/檔案不存在（已 ls、git grep 查過）/被新裁定取代/別處已有正本；併=多處寫同一事只留一處；改短=只留規則+例外+出處；留=說得出防哪次事故；問PM=碰憑證/帳號/root/花錢/對外/不可回復/確認框，保留原文。

## CLAUDE.md（改前 5894 → 改後 6197 字元；加引導表 9 列 +1，刪除/改短 -2）
- L3-8 Goal｜留｜一字不改（任務明定）
- L19-30 How we work｜留｜防主線留前景工作、輪詢燒 context、未驗收停；L28 sleep 括註改短（規則保留）
- L33-43 Worktree/分支衛生｜留｜防誤提交主幹、孤兒 worktree、live 跑未 pin 分支；安全類憑證禁令在 L42/L75 保留
- L47 歷史句｜刪｜2026-12-27 瘦身前全文連結刪（檔案仍在封存目錄，可自行查）
- L51「3 methodology agents」｜刪｜ls agents/*.md 實查為 10 檔（foreman/hands/implementer 等），舊數不存在；改為 34 skills、62 hooks（check-hook-inventory 實跑確認）
- L55 script-guidance 連結｜改短｜正本在 scripts/CLAUDE.md，引導表已指向
- L57-77 Process rules｜留｜含憑證禁令、CN gate 受限雲端禁令、無 hosted CI 裁定、安全類不可消失
- L79-90 Don't｜留｜含不推公開庫（L90）、不宣稱未驗證跨平台事實
- 新增「要做什麼、先看哪裡」表｜併｜9 列 ≤10，只放路徑；路徑已 ls 確認存在（docs/dev/architecture.md、docs/scripts-inventory.md、.claude/knowledge/INDEX.md、docs/dev/how-we-work.md、docs/dev/versioning.md、references/hetero-dispatch.md）；fleet repo docs/architecture.md 為他 repo，依任務原文列入
- 表下句「寫新腳本或技能前先查清單，有八成像的就改現有的」｜併｜原散在 scripts/CLAUDE.md 與 AGENTS.md，併入表下

## AGENTS.md（改前 10116 → 改後 7307 字元）
- L1-5 導言/子目錄 AGENTS｜併｜保留一句「規則正本見 CLAUDE.md」+ 連結；子目錄 AGENTS 實查 5 檔皆存
- L93-108 Orchestration Discipline 重複 references/CLAUDE.md｜併｜刪 8 條重複，改一句見 references/CLAUDE.md
- L9-23 結構、L26-37 慣例/變更政策、L38-56 測試/建置/PR、L57-61 供稿｜留｜非 Claude 工具獨有；與 CLAUDE.md 重複者（severity、resolve-dispatch、prefer scripts）留此一處正本
- L64-89 觸發表、decision cards、dispatch rails、hetero review、hooks-only｜留｜SessionStart 未注入的平台必讀；decision card 含 --not-authorized 等安全邊界，不可刪
- L111-114 Cross-Platform｜併｜保留一句指向 portability 正本

## mods/CLAUDE.md（改前 1609 → 改後 1609，未改）
- L5-15 全部｜留｜已查：PALETTE/ui-lint L8、$.env.get 字面量 L11、real-claude-env 憑證隔離 rc 98 皆為實存機制與安全邊界；無重複可併

## platforms/CLAUDE.md（改前 3246 → 改後 3091）
- L8 Codex 套件｜改短｜刪「不蘊含 Claude hook parity」重複句（正本在 references/multi-agent-portability.md）；保留不手改生成套件、D4=NOT_READY 邊界
- L10 版本釘版｜改短｜刪括註解釋，保留 opt-in/disabled 不預設 0 的例外（防 3 階描述損壞）；「frozen 3.0.0 須操作員確認」屬問PM 類，原文保留
- L17 跨平台掃描路徑｜留｜實證版本（OpenCode 1.15.10、codex-cli 0.146.0、agy 1.0.1）為防未驗證宣稱的依據

## references/CLAUDE.md（改前 5686 → 改後 5135）
- L5-7 導言｜改短｜刪「多控制器皆產過失敗」敘述，規則與 P0 backlog 正本保留
- L14 2026-07-28 事故敘述｜刪｜經驗故事，規則（行數等於來源階段總數即停）保留
- L22 背景代理停泊｜改短｜刪重複觀察敘述，保留「勿假設自動喚醒、每階段預算一次喚醒」規則
- 其餘派工/CI 規則｜留｜防配額死亡誤判、env 跨呼叫遺失、grep FAIL 假綠 CI

## scripts/CLAUDE.md（改前 5957 → 改後 5804）
- L26 存在不等於在跑｜改短｜刪一例，規則與 evidence-discipline 正本保留
- L37-38 wiring 四件｜改短｜刪重複結論句；四件清單保留
- 其餘清單、語言選擇、heavy-run、hooks 測試｜留｜check-claude-md-inventory 要求每腳本有名（844 支實跑確認）；byte 上限 6000

## skills/CLAUDE.md（改前 1522 → 改後 1317）
- L9 mechanism-vs-guidance｜改短｜刪 finish-flow 舉例，保留「需求清單不變=機制、須分兩 commit」例外與判準
- 其餘 boy-scout、scorecard-first、resolve-dispatch｜留｜eval 證據門防無證據改寫

## 問 PM（保留原文未動）
- CLAUDE.md L42/L75 憑證、L77 CN gate 受限雲端私有 repo 拒絕、platforms/CLAUDE.md L10 版本凍結須操作員確認、AGENTS.md decision cards 安全邊界

## 改前改後字元數（wc -m）
| 檔 | 改前 | 改後 |
|---|---|---|
| CLAUDE.md | 5894 | 6197 |
| AGENTS.md | 10116 | 7307 |
| mods/CLAUDE.md | 1609 | 1609 |
| platforms/CLAUDE.md | 3246 | 3091 |
| references/CLAUDE.md | 5686 | 5135 |
| scripts/CLAUDE.md | 5957 | 5804 |
| skills/CLAUDE.md | 1522 | 1317 |
| 合計 | 34030 | 30460 |

驗收：`bash scripts/sync-all.sh --check` rc 0（22 rituals 全綠，含 check-claude-md-inventory、check-canonical-invariants）。未改程式碼、hook、測試；未提交（harness 託管）。
