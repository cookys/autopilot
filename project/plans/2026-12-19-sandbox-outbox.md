# 沙箱內本機引擎的讀回輸出不丟：outbox 與受限留言出口

- Fleet-Task: 01MA7C67RM1SZC13V0HFEG7H8G
- 日期：2026-12-19
- 來源：PM 裁 A（01MA7C67RM）；操作員在 autopilot 席親口說 2026-12-19T14:55Z「回報 PM 讓他派 trio 系統化解決」。
- trio 原始意見：
  - fable（claude-fable-5-2，Claude Agent consult；panel 內 claude-native 席 status=failed，改由 Agent 跑）：`/fast/seats-twgame/reports/trio-sbxout/fable.md`（本機留存，evidence 不入庫）
  - astra（codex gpt-6.3-astra，hetero-panel --trio）：`/fast/seats-twgame/reports/trio-sbxout/astra.md`（本機留存，evidence 不入庫）
  - neon（agy gemini-4-neon-high，hetero-panel --trio）：`/fast/seats-twgame/reports/trio-sbxout/neon.md`（本機留存，evidence 不入庫）

## 問題

`dispatch-hetero.sh --runner local --sandbox bwrap` 的沙箱只綁了唯讀 broker socket（`scripts/dispatch-hetero.sh` 約 4051–4068 行起 `fleet-readonly-broker.js`，沙箱內 PATH 換成 shim）。worktree 以外的主機目錄在沙箱內唯讀，沙箱暫存在 reap 時 `rm -rf`。結果：
- `fleet task comment／progress` 在沙箱內全部失敗。
- 寫在沙箱暫存的報告在 lane 結束時被清掉。

事故：01MA664KZZ 的 gwin-rb 輪丟了 7 份報告和 7 則留言。

## 三家共識

1. 要有一個保留到主線取走的輸出目錄（outbox）。這個目錄由 dispatch-hetero 在沙箱外建立，權限 0700，只把這一層葉目錄可寫綁進沙箱。
2. 留言出口只放行 comment 和 progress。send 和所有終態操作（result、accept、cancel、requeue、done）一律拒絕。
3. 單號不採信沙箱自報：每次請求都由沙箱外重查「本單＋子單」集合比對，不符就拒。這是獨立重算，不加信任機器。
4. 取件端把 outbox 的內容當不可信資料：
   - 只收一般檔，拒 symlink、裝置檔、硬連結、巢狀 `.git`；
   - 設檔數與大小上限；
   - 不執行、不 source。

## 分歧與裁定（本計畫的選擇）

| 點 | fable | astra | neon | 本計畫 |
|---|---|---|---|---|
| 留言出口的權限判定放哪 | 先擴充 autopilot 既有 broker，之後再下沉 fleet | fleet 驗權＋per-dispatch 權杖，沙箱寫檔案佇列、外層轉送 | fleet 的 per-dispatch socket，建立時綁定單號，不發 token | 兩階段。P2：擴充 autopilot 既有 broker 成「唯讀＋限定寫入」，以派工席身分代寫，加前綴 `[sandbox <engine> <dispatch-id>]`，馬上止血。P3：請 fleet 提供綁定單號的受限 socket（neon 方案），broker 退成薄轉送。權限判定最終歸 fleet（三家一致）。不採 per-dispatch 權杖，因為要發放與撤銷，屬憑證類 |
| broker 當掉時 | 落到 outbox 的 comments.jsonl，主線代貼 | 檔案佇列是主路徑 | 不用檔案佇列 | 採 fable：comments.jsonl 只當備援，由取件腳本補貼並去重（以 dispatch-id＋序號判重） |
| 未取走的 outbox 何時清 | 不自動刪，residue-sweep 列殘留，7 天後清，清前在單上留一行 | 不設 TTL，7 天告警，磁碟不足時停新派工 | 72h TTL | 不 TTL 自動刪。residue-sweep 列殘留並在單上留一行；7 天後由 sweep 刪（tier 0，報告是可重跑的讀回產物） |
| 過渡期雙軌 | 不並存，達標當輪退場 | 雙寫 readback-out/ | 雙軌優先新出口 | 不雙軌（全域規則「Migrate, don't run two systems」）。暫解只在 P1 與 P2 都上 live 之前保留，退場條件見下。P1 上線到證明輪之間，範本仍是暫解，不同時要求兩種輸出。 |

## 實作分段（過審後由 PM 開實作單）

- **P1 outbox（autopilot）**
  - dispatch-hetero 在組 bwrap 參數之前建立 `<派工狀態目錄>/outbox/<單號>/<dispatch-id>/`，放在 /fast，不放 tmp 頂層，因為 tmp 頂層會被 GC。
  - 綁進沙箱固定路徑，並設環境變數 `AUTOPILOT_OUTBOX`。
  - reap 時不刪 outbox；lane 收尾把 outbox 路徑寫進 manifest 和 lane 結束行。
  - 新增取件腳本 `scripts/outbox-collect.sh <單號>`：複製到報告目錄，比對 sha256 相符後刪除來源，再貼 comments.jsonl 裡未貼的留言。
  - 負對照：symlink、巢狀 .git、超量各一例，都要被拒。
- **P2 broker 限定寫入（autopilot）**
  - shim 與 broker 兩端都只列舉放行 `task comment` 和 `task progress`，其餘全拒。
  - progress 剝掉 `--waiting-on`、stage、狀態類旗標，只留文字。
  - 允許的單號由 dispatch-hetero 以 argv 從沙箱外傳入，每次請求重查子單集合。
  - 限每輪則數與單則長度，沿用外送秘密掃描。
  - 負對照：對他單 comment、send、task result 各一例，都要被拒。
- **P3 fleet 受限 socket（fleet，後續單，不擋 P1/P2）**
  - courier 提供啟動時綁定單號與允許動詞的寫入 socket，由 fleet 在伺服端重算任務樹。
  - autopilot broker 改成轉送。

## 分工

- **autopilot**：P1、P2 全部；lane 收尾與主線取件；brief 範本。
- **fleet**：P3；子單查詢介面要穩定。

## 暫解退場（可讀回的事件）

暫解是「brief 叫引擎把報告 commit 進 worktree 的 readback-out/、主線代貼留言」。以下三項都在 live 讀到時，同一次推送移除暫解：
1. live pin 的 sha 含 P1 和 P2。
2. 一輪至少 3 張單的真實讀回：單上留言直接出現且帶 `[sandbox …]` 前綴；報告由 `outbox-collect.sh` 取走；這一輪沒有 `readback-out/` 提交。
3. live 反向探針：沙箱內對他單 comment、send、task result 各一次，全部被拒。

證明輪：P1、P2 上 live（條件 1 成立）後，主線跑一輪「證明輪」——該輪 brief 不帶 readback-out/ 指示，只用 AUTOPILOT_OUTBOX 與沙箱內留言；該輪滿足條件 2、3 後，同一次推送改 brief 範本、加 lint、清殘留。

移除內容：
- brief 範本拿掉 readback-out/ 指示，加 lint 擋 brief 再出現這個字樣；
- 清掉已合分支殘留的 readback-out/。

## 不做

- 不加 hash chain、ledger、attestation。
- 不發 per-dispatch 權杖。
- 不改 worktree 以外主機目錄的唯讀綁定。
