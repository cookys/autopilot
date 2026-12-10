# 2026-12-10 三層席位規則單席試驗與分項 Token 實測報告

- Fleet-Task: `01M9DXE3YYNRQH17EPPPARR4XQ`
- 對應設計：[`project/plans/2026-12-10-three-layer-seat-rules.md`](../../../project/plans/2026-12-10-three-layer-seat-rules.md)
- 量測與試驗工具：`scripts/seat-rule-layers.js`（只讀本 repo 檔案並在暫存沙箱執行，不讀 `~/.claude`）

---

## 一、分項 Token 實測摘要

重現命令：

```bash
HOME=$(mktemp -d) node scripts/seat-rule-layers.js measure
```

- **改前規則常駐合計（`CLAUDE.md` + `SessionStart slim`）**：`10,999 B`（`3,144 tok` @ 3.5 B/tok；CJK 加權 `3,571 tok`）；`AGENTS.md` 單獨 `10,226 B`（`2,922 tok`）。
- **改後 L1 核心（`references/seat-rules/core.md`）**：`1,025 B`（`293 tok`；CJK 加權 `415 tok`；上限 `1,200 B`）。
- **改後各角色 L2 與起席常駐合計（`L1 + L2`）**：
  - `pm`：L2 `862 B`（`247 tok`）→ 合計 `1,935 B`（`553 tok`／CJK `741 tok`），較改前 **-82.4%**
  - `lead`：L2 `1,066 B`（`305 tok`）→ 合計 `2,141 B`（`612 tok`／CJK `841 tok`），較改前 **-80.5%**
  - `member`：L2 `883 B`（`253 tok`）→ 合計 `1,960 B`（`560 tok`／CJK `758 tok`），較改前 **-82.2%**
  - `implementer`：L2 `866 B`（`248 tok`）→ 合計 `1,948 B`（`557 tok`／CJK `786 tok`），較改前 **-82.3%**
  - `reviewer`：L2 `582 B`（`167 tok`）→ 合計 `1,661 B`（`475 tok`／CJK `696 tok`），較改前 **-84.9%**
  - `research`：L2 `436 B`（`125 tok`）→ 合計 `1,515 B`（`433 tok`／CJK `632 tok`），較改前 **-86.2%**
- **改後 L3 程序細節（12 檔按需載入，起席常駐 `0 B`）**：總量 `333,889 B`（`95,403 tok`／CJK `84,886 tok`），含新增 2 份抽離 SOP（`branch-and-merge.md` `2,947 B`、`dispatch-and-review.md` `2,566 B`）與 10 份既有參考／目錄規則檔。

---

## 二、單席沙箱試驗結果（先在一席試）

重現命令：

```bash
HOME=$(mktemp -d) node scripts/seat-rule-layers.js pilot --seat ns/pilot/canary-member--claude --json
```

| 測試對象 | 設定狀態 | exit code | Bytes | est_tokens (B/3.5) | sha16 | 判定 |
|---|---|---:|---:|---:|---|---|
| `canary-member--claude`（對照組） | `AUTOPILOT_RULE_LAYERS=0` | 0 | 969 | 277 | `2a754460923afe42` | 無三層標頭（維持原樣） |
| `canary-member--claude`（試驗組 session A / cwd A） | `config.json` 白名單僅列該席 | 0 | 2,159 | 617 | `e5ac50cfa77fc135` | 載入 `L1 Core + L2 Role:member` |
| `canary-member--claude`（試驗組 session B / cwd B） | 同上，不同 session 與 cwd | 0 | 2,159 | 617 | `e5ac50cfa77fc135` | **與 A 完全 byte-identical** |
| `control-other--claude`（非白名單對照席） | 同份 `config.json` | 0 | 969 | 277 | `2a754460923afe42` | **與對照組 100% 相同（零外溢）** |

---

## 三、完整性閘門與負對照驗證

- `node scripts/seat-rule-layers.js check`：`PASS (19 item(s) checked, 0 failure(s))`（exit 0）。
- `node --test scripts/tests/seat-rule-layers.test.js`：13／13 通過，含 8 項負對照：
  1. 刪掉 L1 核心必保錨點（`~/.claude`）→ `checkLayers` 紅。
  2. L1 核心超過 `max_bytes` 上限 → `checkLayers` 紅。
  3. L2 角色檔超過 `max_bytes` 上限 → `checkLayers` 紅。
  4. L2 角色檔缺少必保錨點（`task_progress running`）→ `checkLayers` 紅。
  5. L2 一般席誤塞跨角色禁詞（`open-decision.js open`）→ `checkLayers` 紅。
  6. L3 程序細節檔案遺失 → `checkLayers` 與 CLI `check` 皆紅（exit 1）。
  7. manifest 路徑逃逸 repo root → `renderLayeredContext` 拋錯拒絕。
  8. 撤掉 `hooks/session-start.js` 的三層接線 → `pilot` 必紅（exit 1，`pilot_has_layered_header: false`）。
