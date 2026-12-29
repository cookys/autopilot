# dispatch-entry（工頭自動產生 M6 計畫）

Fleet-Task: 01MAZ2KH0M8PA7RWEECFH80R8E
來源：工頭自動產生（m6-autoplan）
Brief-SHA256: 7d0021a6a7217a8b6b8a1aa7fe71b368dee26eb43e1b2cd2ddeb37c9afc456a9
Size: S
Impl-Engine: codex:gpt-6.1-terra

## 問題
Lane: autopilot--claude
Item: dispatch-entry
Fleet-Task: 01MAZ2KH0M8PA7RWEECFH80R8E
# 任務：新增派工單一入口 scripts/dispatch.js
你是實作者，直接改檔並提交。不要讀 skill 或流程文件，不要寫計畫，不要整檔讀 scripts/dispatch-hetero.sh（兩萬四千行；只用 grep 查你需要的欄位）。
沙箱裡測試跑不了（跳過、沒網路、bwrap 起不來）不是停下理由：照樣改、照樣提交，最後寫一行「沒測到：<哪些>」。不要回 NO_OP。

## 做法
依來源 brief（sha256: 7d0021a6a7217a8b6b8a1aa7fe71b368dee26eb43e1b2cd2ddeb37c9afc456a9）修改 scope 列出的檔案。

## 不做
不修改 scope 以外的檔案；不改動 M6 閘門規則。

## 驗收
用暫存 git repo（有一個檔與一個 commit，--base HEAD）和假的 DISPATCH_ENTRY_RAIL shell 腳本（依呼叫次數輸出指定 JSON）。HOME 指到暫存目錄。至少：
1. 任務書沒寫檔 → exit 2、一行含補法，假腳本沒被呼叫。
2. 沒有驗收指令 → exit 2。
3. 第一次 engine_unavailable、第二次 committed → exit 0，用了兩個引擎，分支第二次帶 -r2。
4. no_op（refused）三次 → exit 1，總結列三次。
5. question_suspected 後 committed → exit 0。
6. precondition_failed → 只呼叫一次、exit 非 0、輸出含它的 error。
7. 假腳本睡著不動（IDLE_MS 調小）→ 被砍掉後換下一個。
8. 假腳本記下收到的 --prompt-file 內容含「沙箱須知」。
9. 多餘參數 → 非 0。

## 撤銷
撤銷：revert 該分支合併 commit。

```yaml
scope:
  - { id: dispatch-entry, repo: autopilot, paths: [docs/dev/scripts-index.md, docs/scripts-inventory.md, platforms/codex/plugin/scripts/dispatch.js, scripts/dispatch.js, scripts/dispatch.test.js] }
```

## Review log
- 工頭自動產生（來源 brief sha256: 7d0021a6a7217a8b6b8a1aa7fe71b368dee26eb43e1b2cd2ddeb37c9afc456a9），scope 僅含 brief 指名檔案。
