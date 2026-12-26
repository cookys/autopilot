# 席位與單子

## 看別席在做什麼

- MCP `seat_screen`: the `seat` argument may be a full address
  `namespace/courier/member`, also on another host (a bare member name only
  resolves on the caller's own courier and otherwise fails `member_unknown`).
- CLI equivalent: `fleet seat screen <namespace/courier/member> -n N`.
- Pause state of a seat: `fleet seat pause-status <seat>`.
- `fleet seat status` needs a full address (`fleet seat status <namespace/courier/member>`);
  with no member it prints usage and does nothing, so it is not a way to list seats.

## 帳號、額度、登記

- `fleet seat account` 由席位自己那台的 courier 實地查。`讀不到` 要看同一行的 `原因=`：
  `caller_not_allowed`（你不是 PM 也不在名單上）、`seat_ops_not_configured`（那台沒設定）、
  `verb_unknown`（那台版本舊）。它看不到伺服器端撤銷。
- `fleet seats --quota` 是回報的池與用量，不是登入帳號；`帳號不符（實際 …）` 表示登記和實際不同。
- `fleet seat config apply` 只寫登記，不重開、不搬目錄、不碰登入檔。
- 登入席改 `pool` 時要連 `config_dir` 一起給。

## 重開、換池、重載

- 一律先 `--dry-run`，讀它印出的 `code=` 和指令列，再決定是否真跑。
- dry-run 通過不等於真跑一定會過；真跑後讀回 `fleet op show <op>` 或 `fleet seat restart status <op>`。
- 席位位址直接放在命令後面，原因用 `--reason` 自己寫。`restart` 用 `--member` 又加 `--wait`，或 `switch-pool` 加 `--wait`，
  會改走舊的 `[seat_restart]` 名單；不在名單的席回 `seat_not_configured`，那不代表席位不存在。
- 不要替操作員自己的席送字、重載或重開。

## 整條線的單

`fleet tasks` lists this courier's rows only. To see a lane's full board —
its own rows plus everything it dispatched to members or helper seats — use
`fleet tasks --all`: this courier's rows AND the hub's same-namespace rows
(hub-only rows are marked `[hub]` in text, `local: false` in `--json`).
`fleet tasks --tree` groups the same set by root and parent. Count what a lane
is holding right now with
`fleet tasks --all --json | jq '[.[] | select(.local)] | length'`.
The whole fleet's open work: `fleet tasks --all --json --open-only`.

## 查計畫

PM 掛上或換版計畫（版本由單上的既有紀錄遞增）：

    fleet pm plan attach <task-id> <file>

讀取最新全文，或指定版本及步驟；`--json` 可輸出機器可讀結果：

    fleet pm plan <task-id>
    fleet pm plan <task-id> --version 2 --step S2 --json

計畫使用 blob 保存，遵循 blob 的有效期限；並行掛載可能產生相同版本，請由 PM 序列化換版。
