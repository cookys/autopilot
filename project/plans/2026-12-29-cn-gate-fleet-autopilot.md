# 派工守門：fleet/autopilot 放行訂閱 minimax、kimi

Fleet-Task: 01MB0MQNVDX8DP426Y0H8AJ656
Runner: qwen4-a3b（本機引擎）；審查用非作者非 Claude 家族。

## 問題

派工守門把 fleet repo 一律當「私有 repo」，擋掉 minimax-m4 和 kimi-code/kimi-k3.2-flash，和操作員准的範圍不符（ask a-b998899a、a-8d9da8a7）。四種派法（local --endpoint minimax、opencode opencode-go/minimax-m4、cc-shim --endpoint minimax、kimi kimi-code/kimi-k3）都回 precondition_failed。

實際擋點（本沙箱重現，原文同單）：`scripts/lib/data-class-policy.js` 的 `checkLaneStrict` restricted lane 分支（約 360-408 行）只放 Claude/OpenAI/Google/xAI/本地自架，未查 fleet/autopilot 的 code-only 例外：

```
data-class-lane: repo (<fleet checkout>) is private: private lane "(missing)" refused minimax-m4 family=minimax (cloud Chinese or unknown)
```

機轉：`laneFromRepo` 的 origin pins（`DEFAULT_ORIGIN_PINS`）只收 `github.com/cookys/autopilot`、`github-autopilot/cookys/autopilot`、`github.com/cookys/fleet` 三種形态；fleet 实际 checkout 的 remote 若不匹配 pin（例如 ssh alias `github-autopilot:cookys/fleet.git`），lane 推断為 ''（未註冊＝private），minimax/moonshot 家族就被私有 lane 規則擋下。派工守門 `cn-model-dispatch-gate.js` 那半的 repo_allowlist 分支（d-68d55b35）早就存在且放行，擋下的是 lane 這半。

模型池提示（`scripts/lib/model-pool.js:116-117`）寫「fleet/autopilot code only, never private repos」，與 lane 守門的「fleet 是私有 repo」各說各話，操作員無所適從。

fleet repo 的 remote.origin.url 實際值在本沙箱無法確認（/fast/seats-twgame/fleet-co 不存在）；解法因此用 host 无关的 slug 比對（normalizeOriginSlug），覆蓋 github.com、ssh alias、scp 三種形态，不依賴 pin 名單。

## 做法

1. **擋點修复**（`scripts/lib/data-class-policy.js`）：`checkLaneStrict` 的 private 分支加一條窄例外——被判断的 repo（`--repo-dir`）的 origin slug 在明確名單（cookys/fleet、cookys/autopilot，由 `cn-model-dispatch-gate` 的 `originAllowlisted`／`normalizeOriginSlug` 對 remote.origin.url 判斷，不用資料夾名稱），且模型家族是走既有訂閱的 minimax、moonshot(kimi)，才放行。例外的武裝條件（實作時收窄，見下）：`check-lane` 只在「被 enforcing 的 private 判斷就是 repo 自己的 lane 判斷」（`repoBlocked`：repo 的 lane 成為 effective lane）且 origin 在名單時才點火；簡報在一個內部（釘住）repo 上宣告 private lane 是另一種訊號，例外不覆盖（否則 `hooks/tests/data-class-gate.test.js` 的「unregistered brief Lane 在 autopilot repo 仍擋」會紅）。infra lane 不適用。其他私有 repo 照舊擋。
2. **外送內容檢查一條不拿掉**：transcript／hard-closed class 在例外之前就擋（現行順序不動）；任務書的主機事實、金鑰、私人資料掃描在派工守門 `cn-model-dispatch-gate.js` 的 repo_allowlist 分支照跑（現行 outbound scan 不動），lane 例外不碰簡報內容。
3. **單一正本**（`scripts/lib/cn-repo-allowlist-families.json` + `scripts/lib/model-pool.js`）：repo slug 名單（`repo_allowlist_slugs`）與 lane 例外家族名單（`private_lane_code_families`: minimax、moonshot）住進同一份 JSON；`model-pool.js` 加讀取函式（文件缺 key 时退回 builtin 文件，fail-closed 到空名單）；`cn-model-dispatch-gate.js` 的 `CN_REPO_ALLOWLIST` 改為由同一讀取函式導出（getter，lane-launch.sh 的用法不變），`originAllowlisted` 讀同一份。`data-class-policy.js` 經 `cn-model-dispatch-gate`／`model-pool` 讀同一份，兩邊不各寫一份。
4. **模型池文字與守門一致**（`scripts/lib/model-pool.js:116-117`）：hint 改寫為與守門實際行為一致（fleet/autopilot repo 的 code-only 派工；其他私有 repo 不放行），不再寫「never private repos」這種與 lane 守門矛盾的模糊詞。
5. **擋下訊息寫明規則與範圍**（`scripts/lib/data-class-policy.js`）：private 分支擋下時，理由補一行准許範圍（哪幾條 repo slug、哪幾個家族、code-only），让操作員知道例外存在但本次不符合。

## 不做

- 不放行其他私有 repo；不放行其他家族（deepseek 等留在原機制，不进 lane 例外）；不用資料夾名稱判斷 repo。
- 不動 `DEFAULT_ORIGIN_PINS`／lane 推断（那會把整個 lane 變 internal、放行所有家族，超出准許範圍）。
- 不動 outbound scan、transcript allowlist、hard-closed class。
- 不合併 develop、不上線（主線審查後才 land；上線後真派驗證由主線/PM 排）。

## 驗收（done_when）

- 先紅後綠：新測試第一題（fleet origin alias + minimax，lane 判定）在修前必須 rc=3。
- 測試覆盖：fleet 准、autopilot 准、fleet 的工作樹准、hangar 擋、pm 擋、遊戲 repo 擋、資料夾假冒 fleet 名稱擋、任務書含主機位址擋。
- `node scripts/lib/cn-model-dispatch-gate.test.js` 與 `node scripts/lib/model-pool.test.js` 全綠；affected-suites --fast 0 紅。
- 本計畫頁先於程式產出。

## 撤銷

revert 本分支合併 commit。