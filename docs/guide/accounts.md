# Claude accounts: aliases and automatic switching

> Part of [Autopilot](../../README.md). Settings are in [settings-reference.md](settings-reference.md#claude-accounts-g37); the rail-level behaviour (exit codes, fail closed) is in [references/hetero-dispatch.md](../../references/hetero-dispatch.md#account-layer-g37--which-claude-account-a-claude-spawn-runs-as).

If you work with more than one Claude subscription, autopilot can keep each one under a short name (an alias) and pick the account with the most headroom for every headless `claude` call. When one account hits its usage limit (HTTP 429), the call moves to the next alias and the limited one is left alone until it recovers. This page is the one-time setup, done by you, step by step. Nothing here is automatic: the registry stays absent until you create it, and with no registry every rail behaves as it did before.

**No account switch inside a task.** The dispatch rails (`dispatch-review.sh`, `dispatch-author.sh`, `dispatch-hetero.sh`) pin the default alias: the enabled alias with the lowest `priority` number (ties: the earlier row in `registry.json`) runs the whole call. If it answers a 429 the call fails with the quota exit and no other alias is tried, and while it is cooling the next call fails the same way instead of moving to another account. G41 will add the start-time pick. Other callers (probes, qualification, `qc-panel`, evals) still fail over as described below.

## Shortest use

```
scripts/accounts-onboard.sh personal team     # one profile name per Claude account + organization; it prints the plan and asks [y/N]
# per profile: switch to that account/org in another window, run `claude setup-token` there, paste the token here
scripts/accounts-onboard.sh --help            # the full explanation (also what you get with no argument)
```

A profile is what the rest of this page calls an alias: one Claude login **plus one organization**. One e-mail can belong to several organizations (a personal subscription and a Team plan, say); register each one as its own profile. The name is yours to choose: lowercase letters, digits and `-`, at most 24 characters, never an e-mail address, never `acct-` or `codex-` followed by 8 hex digits.

## One command for O1 to O9

`scripts/accounts-onboard.sh [--yes] [--org <name>=<org-label>]... <A> <B>` does O1 to O9 for you in one interactive run. It first prints a plan ("N profiles, about 2-3 minutes each, you need to: switch account/org, run `claude setup-token` in another window, paste the token") and asks `[y/N]`; the default is N and declining creates nothing. When stdin is not a terminal (a pipe, a redirect) a piped `y` does not count: it refuses, says how to fix it and creates nothing unless you pass `--yes`. Then, per profile:

1. **Org label (no `claude auth status`).** It never calls `claude auth status`, so the current window's login does not matter and need not be switched; `claude setup-token`'s browser login in the other window chooses which organization the token belongs to. The profile's display label (`org_label`) is the `--org` value if given, otherwise the profile name itself.
2. **Directories, token and metadata.** It creates the `0700` directories, tells you (in Traditional Chinese) when to run `claude setup-token` in another window, reads the pasted token silently into `<accounts-dir>/<profile>/token` (`0600`), writes the initial org record into `<accounts-dir>/<profile>/token-meta.json` (schema `autopilot.token-meta/1`, mode `0600`, keys `org_id` (stored lower-case, compared case-insensitively), `org_label`, `org_check` (`verified`, `unverified` or `mismatch`), `account_key` and `identity_check` (step 4); other keys in that file are kept; a file that cannot be read — loose mode, over 4096 bytes, broken JSON — is refused with `meta_unreadable` instead of being overwritten, back it up and move it away to re-register), adds the `registry.json` row (`0600`, row keys unchanged), and runs `env-check`. Never is an e-mail recorded, only its hashed key.
3. **Org header check (`orghdr`).** After `env-check`, and before / independent of the haiku OK call, Node helper mode `orghdr <alias>` reads the alias's `token` file into memory only and calls `POST https://api.anthropic.com/v1/messages` with a one-token OK body (`Authorization: Bearer <token>`, `anthropic-version: 2023-06-01`, `anthropic-beta: oauth-2025-04-20`, `content-type: application/json`, 30 s timeout; overridable in hermetic tests only via `ONBOARD_ORG_URL`). It reads only the response headers `anthropic-organization-id` (validated as a UUID and lowercased) and `anthropic-ratelimit-unified-7d-utilization` (finite number, else empty) — never the response body and never any other header:
   - With an org uuid and none recorded yet: the new profile is refused as a duplicate only when another profile already holds the same `account_key` (same organization AND same member, see step 4); the row fails (`同一個 org 且同一位成員已登記在 <other>`) and the just-added `registry.json` row is taken back (the same member registered twice would count its quota twice). Two profiles in the same organization with different members are two profiles. When the member could not be read back (`account_key` is null), the old fail-closed rule applies: another profile with the same `org_id` refuses it, with a message saying the members cannot be told apart. Otherwise `org_id` (lowercased), `org_check: verified`, `account_key` and `identity_check` are written to `token-meta.json`.
   - With an org uuid and one already recorded: matching confirms `org_check: verified`; a different uuid is a failed row and writes `org_check: mismatch`. If the organization seen by the identity step (step 4) differs from the header's, that is a mismatch row too.
   - HTTP `401` is a failed row (`token 無效`) and stops at that alias; any other org-header lookup failure (`http_<n>`, `request_failed`, `no_org_id`) marks the org row unverified (`org 未驗證`) and never blocks.
4. **Member check (`identity`).** Right after `orghdr`, Node helper mode `identity <alias>` reads the same `token` file into memory only and calls `GET https://api.anthropic.com/api/oauth/profile` (`Authorization: Bearer <token>`, `anthropic-beta: oauth-2025-04-20`, 30 s timeout; overridable in hermetic tests only via `ONBOARD_PROFILE_URL`). It parses the JSON body in memory only for the organization uuid and the account e-mail, and derives one accounting key, `acct-` plus the first 8 hex digits of sha256 of the org uuid, a newline and the e-mail. This is the same key the session alias uses (`identityKey` in `scripts/lib/account-alias.js`). The e-mail is never printed, logged, put in a command line or stored; only the key is. `token-meta.json` gets `account_key` (the key, or `null`) and `identity_check` (`verified` or `unverified`). Any failure (a non-200 answer, broken JSON, no e-mail in the answer) only means `identity_check: unverified` and `account_key: null`; it never blocks and the body is never shown. Team quota is per member, so the key is "organization + member".
5. **Headless OK call.** It runs one haiku `"say OK"` call through `claude-account.js run --alias`. The OK call has its own summary row; a rate-limited (`429`) OK call never erases a verified org.

After all profiles it runs `status`, `pick`, both selftests and ends with a summary table showing each profile's org label, `org 已驗證`, and the 7d utilization as a percent (never e-mail; never the full org id). `claude-account.js status` shows `org="<label>"` per profile, and the `org_check` value as follows (the exact text of `status`: nothing extra for `verified`, ` org_check=unverified`, ` org_check=mismatch`):

- **`verified`**: `org_id` was verified from the token's messages response headers (and matched any earlier recorded `org_id`). `status` shows `org="<label>"` with no `org_check` suffix; a later transient orghdr failure leaves `verified` intact.
- **`unverified`**: the orghdr lookup returned no org id or failed with a non-401 error (`org_id` stays `null`, never blocking). `status` shows `org_check=unverified`; re-running `accounts-onboard.sh` on that alias (keeping the existing token) re-queries the org headers and upgrades it to `verified` once reachable.
- **`mismatch`**: a re-run's token reported a different `anthropic-organization-id` from the recorded `org_id`. The summary row is a failure, `status` shows `org_check=mismatch`, and a later transient lookup failure does not erase it.

**`--org <name>=<org-label>`** sets the display label of a profile (1 to 64 characters, no `@` or double quote, nothing that looks like an e-mail or a credential); without `--org`, the label defaults to the profile name. Organization identity (`org_id`) always comes from the token's own messages response headers. Repeat `--org` for several profiles.

It never runs `setup-token` itself and never prints a token or e-mail. Re-running it is safe (existing tokens are kept unless you choose to overwrite, and already-registered aliases with `org_id: null` are verified automatically without extra flags). `--help`, or no argument, prints the usage and creates nothing. O5 (the first interactive start, in tmux) and O10 (rollback) stay yours; the script prints both commands. The steps below remain the manual route and the reference for what each check expects; if you register by hand, write `token-meta.json` yourself or leave it out (the profile then shows no org).

## Ground rules

- **A token lives in one place only**: a file `~/.config/autopilot/accounts/<alias>/token` with mode `0600`. Never put it in a command line (argv), a log, a chat message, a commit or an environment variable you export by hand. If it ever shows up in one of those, treat it as leaked: revoke it in the Claude account settings and redo step O3. This hand-placed token file is a transitional practice: the target design in fleet `docs/architecture.md` (token storage section) is that no hand-placed token files remain on the host. Remove the hand-placed file once fleet seat startup is managed by the fleet launcher's credential handling.
- **Fail closed.** With a registry present, a broken file (wrong mode, symlink, a stray `.credentials.json`) stops the call before anything is spawned; the account layer never quietly falls back to the login of the shell you are in.
- **Run every command yourself.** `claude setup-token` below is for you to run in your own terminal. Do not ask an agent to run it.
- Placeholders: `<A>` is your first alias, `<B>` the second (lowercase letters, digits and `-`, at most 24 characters; not shaped like `acct-` or `codex-` followed by 8 hex digits). Paths use `~`. Run the `node scripts/...` commands from the autopilot repository root.

A seat whose login is a token in the environment, rather than an alias file, is started by the fleet host's seat launcher, which is not a script in this repository. That launcher declares the seat by exporting `AUTOPILOT_TOKEN_SEAT=1` in the same environment as `CLAUDE_CODE_OAUTH_TOKEN`. Spawn sites in this repo pass that token through to the `claude` child. When the flag is `1` and the token is empty, the spawn refuses and does not fall back to the host login. Leaving the flag unset is an ordinary seat.

## O1. Create the directories (no secret yet)

```
umask 077
mkdir -p ~/.config/autopilot/accounts/<A>/claude ~/.config/autopilot/accounts/<A>/home
mkdir -p ~/.config/autopilot/accounts/<B>/claude ~/.config/autopilot/accounts/<B>/home
chmod 700 ~/.config/autopilot ~/.config/autopilot/accounts ~/.config/autopilot/accounts/<A> ~/.config/autopilot/accounts/<B>
```

Permissions to set: every directory `0700`. Verify: `stat -c '%a %n' ~/.config/autopilot/accounts/<A>`. Expected: `700 ` followed by the path.

## O2. Write the registry (no secret)

```
cat > ~/.config/autopilot/accounts/registry.json <<'EOF'
{"schema":"autopilot.accounts/1","accounts":[{"alias":"<A>","enabled":true,"priority":10},{"alias":"<B>","enabled":true,"priority":20}]}
EOF
chmod 600 ~/.config/autopilot/accounts/registry.json
```

Permissions: `registry.json` `0600`, owned by you, not a symlink. A lower `priority` number is preferred when two aliases are otherwise equal. Unknown keys are rejected. Verify: `stat -c '%a %n' ~/.config/autopilot/accounts/registry.json`. Expected: `600 ` followed by the path.

## O3. Create each token, one account at a time

For alias `<A>`: sign in to that Claude account, check that `claude auth status` shows the account you mean, then run in your own terminal:

```
claude setup-token
```

Follow its prompts; it prints a long-lived token once. Paste it into the file without echoing it and without leaving it in shell history:

```
read -rs T; printf '%s' "$T" > ~/.config/autopilot/accounts/<A>/token; unset T
chmod 600 ~/.config/autopilot/accounts/<A>/token
stat -c '%a %U %n' ~/.config/autopilot/accounts/<A>/token
```

Permissions: `token` `0600`, one line, no spaces, at most 4096 bytes. Expected from `stat`: `600 <you> ` followed by the path. Repeat for `<B>` with the other account. Write down (without the token) what `setup-token` said about the token's lifetime.

## O4. Validate the registry

```
node scripts/claude-account.js env-check --alias <A>
node scripts/claude-account.js env-check --alias <B>
node scripts/claude-account.js status
```

Expected from each `env-check`: `ok alias=<A> mode=0600 config_dir=.../<A>/claude credentials_present=no`. Expected from `status`: a settings line (`mode=auto ...`), then one line per alias with `class=unknown` (no usage snapshot yet) and `cooldown_until=-`. No token text anywhere. Any failure prints one line naming the alias and the reason (exit 2); fix that and repeat.

## O5. First interactive start of each alias

This onboards the alias's own Claude config directory once.

```
node scripts/lane-reopen.js --alias <A> --cwd ~/projects/autopilot --dry-run
```

Expected: a command line that carries the alias only, never the token. Then, inside tmux, run it again without `--dry-run`. Expected: a new tmux window with `claude` running as account `<A>`, and the line `reopened alias=<A> window=<session>:<name>`. Answer the theme and trust prompts once, type `/status`, and note whether it asked you to log in. The old lane is not closed for you; close it yourself once the new one is up. Repeat for `<B>`.

## O6. Prove a bad token never falls back to your own login

Opt-in spike, run by hand only (no suite runs it). It builds a throwaway registry with one alias holding a `FAKE-` token and runs the real `claude` through `run` in it. It spends nothing and never reads your `~/.claude`.

```
node scripts/claude-account.js selftest --real-binary
```

Expected: exit 0 and the line `selftest: fake token -> 401, ambient login not used`. It passes only when all of these hold: the account layer returned 6 (auth stop) and there is positive evidence of an auth stop (the line `STOP_AUTH alias=probe` or a parsed `is_error:true` envelope with `api_error_status` 401; a bare exit 6, empty output or an unrelated error does not count), the output holds no normal answer (`is_error:false`), and the child's `HOME` and `CLAUDE_CONFIG_DIR` were inside the throwaway directory. The probe is a small shell script that records those two values and then `exec`s the binary, so no extra process sits between the account layer and `claude`. Any failed condition is printed and the exit code is 1; if the answer came back, your own login was used: stop and report it. `--binary <path>` picks another `claude`. Paste the transcript into the P8 note.

## O7. One real headless call per alias

```
node scripts/claude-account.js run --alias <A> --purpose operator-check --stdout /tmp/g37-a.json -- claude -p "say OK" --model haiku --output-format json --tools "" --strict-mcp-config
```

Expected: exit 0 and `"is_error":false` in `/tmp/g37-a.json`. Same for `<B>` (write to a different file). Then `node scripts/claude-account.js status`: the audit lines show one `ok` per call, with the alias and purpose and nothing else.

## O8. Check the picker

```
node scripts/claude-account.js pick --purpose operator-check
```

Expected: one line `<alias> class=<ok|unknown|tight> used=<fraction or -> source=<snapshot|none>`. With usage snapshots from the status line present (`ls "${XDG_RUNTIME_DIR}/autopilot/codeforge/usage/quota/"`) it names the alias with more headroom; with none it names the lower `priority` number and `class=unknown`. A statusline snapshot exists only for aliases that had an interactive session.

## O9. Check the limit switch

```
node scripts/claude-account.js selftest --simulate-429 <A>
```

Expected: `<A> rate_limited -> <B> ok`, then `node scripts/claude-account.js status` shows `<A>` with `cooldown_until` (UTC+8). Alias `<A>` runs with a `FAKE-` token (never its own) and is pointed at a local HTTP server inside this command that answers every request itself with a `rate_limit_error` 429 and forwards nothing; no request for `<A>` leaves the machine. `<B>` is the next alias and makes one real call (`say OK`, haiku) on its real route. `node scripts/claude-account.js cooldown --clear <A>` releases the cooldown. Plain `node scripts/claude-account.js selftest` still runs the 5 shim checks only.

## O10. Roll back

If anything looks wrong:

```
mv ~/.config/autopilot/accounts/registry.json ~/.config/autopilot/accounts/registry.json.off
```

Expected: the next rail call returns to the old seeded behaviour. For one shell only, `export AUTOPILOT_ACCOUNT_MODE=off` does the same (it is audited as `mode_off`). To go back, move the file back.

## Changing the host default

Every dispatch rail runs `claude-account.js run --pin-default`, which uses the enabled registry row with the lowest `priority` number (a tie goes to the earlier row). To make another alias the default for a while, for example for a pilot window, without editing JSON:

```
node scripts/claude-account.js set-default <alias>
```

The alias gets priority (lowest priority among the other enabled rows) minus 1, so it is strictly lowest; no other byte of `registry.json` changes. It refuses (exit 2, nothing written) an alias that is not registered or is disabled, a registry file that is not exactly the one-line form the writers emit (JSON plus a final newline), and a case where no strictly lower number exists (`priority_floor`; only one priority may change). An alias that is already the strictly lowest prints `default_unchanged` and writes nothing. Before writing, the command copies `registry.json` to `registry.json.bak.<ms>` (0600) and prints the rollback command; writes are atomic (temp file then rename, 0600). Rollback, which puts the backup back byte for byte after checking it still validates:

```
node scripts/claude-account.js set-default --restore <accounts-dir>/registry.json.bak.<ms>
```

## Day to day

- `node scripts/claude-account.js status` shows each alias, its class and used fraction, any cooldown, and the last audit lines.
- The local `fleet.quota/1` mirror is refreshed by an opt-in systemd user timer, every 10 minutes: `node scripts/install-quota-mirror.js install`, then `systemctl --user daemon-reload && systemctl --user enable --now quota-mirror.timer`. `uninstall` removes those two units. Templates: [`examples/quota-mirror.service`](examples/quota-mirror.service) and [`examples/quota-mirror.timer`](examples/quota-mirror.timer). The timer is not part of the default install. Autopilot writes the mirror; usage-repo only reads it. A second OS account that holds the minimax and glm provider tokens can run the same tick as a shared producer (`--steps sync-provider-minimax,sync-provider-glm --out-dir <shared-dir>`): the directory must already exist, must not be world-writable, and must be owned by that user or a group they are in. It writes only percentages and reset times under `<shared-dir>/quota` at mode 0640, and it never copies a token. Readers merge that quota directory by listing it in `quota_mirror_dirs` (entries are directories shaped like `<live_dir>/quota`) or in `AUTOPILOT_QUOTA_MIRROR_DIRS` (colon-separated; the environment wins, and an empty value means no extra directories). Per provider, account and window, the newest `observed_at` wins; a tie keeps the local live directory. A missing or unreadable extra directory is skipped, and a row that fails the fleet.quota/1 check is dropped.
- `node scripts/lane-reopen.js --pick --cwd <dir>` reopens a lane on the alias with the most headroom.
- Adding an account later: repeat O1 to O4 for the new alias and add a row to `registry.json`. Disabling one: set `"enabled": false`.
- Eight frozen evaluation runners are replay-only and keep using the logged-in credentials; see the `frozen_legacy` paragraph in the reference above.

## Login expiry check

`node scripts/profile-health.js check [--json]` lists every login profile on this host (`home` = `~/.claude`, plus each directory under `~/.claude-profiles/`) with `loginExpiresAt`, days left and a status (`ok`, `expiring` at 10 days or less, `expired`, `logged_out`, or `unsupported_name` for a directory whose name is not letters, digits and `._-` or is `home`: claude is not run for it and `notify` asks the operator to rename it). It reads only `loggedIn` and `loginExpiresAt` from `claude auth status --json`; the e-mail and organization are never printed or sent. `notify [--to <addr>]` sends to `--to <addr>`, else `AUTOPILOT_PM_ADDRESS` (with neither set, it prints a usage error to stderr and exits 2 without sending), one `[操作員決定]` message per profile that needs a login: machine, OS account, profile, expiry in Taipei time and the exact command (`claude auth login --claudeai`, prefixed with `CLAUDE_CONFIG_DIR="$HOME/.claude-profiles/<name>"` for a non-home profile). It sends once per profile, expiry value and status (state in `$XDG_STATE_HOME/autopilot/profile-health.json`, mode 0600); a failed send is retried on the next run. Example daily systemd user units: [`examples/profile-health.service`](examples/profile-health.service) and [`examples/profile-health.timer`](examples/profile-health.timer); installing them is up to you.

## Profile links

登入 profile 目錄 `~/.claude-profiles/<sub>/` 要共用 `~/.claude` 的設定時，用 `node scripts/profile-link.js apply --profile <sub>`：只替「存在的」`settings.json`、`CLAUDE.md`、`skills`、`hooks`、`plugins`、`agents`、`commands` 建立符號連結，目錄不存在就先建立。`.credentials.json`、`.claude.json`、`metrics/`、`projects/` 一律各 profile 自有，絕不連結。

預設 `apply` 會把 `plugins` 和 `settings.json` 一起連過去。worker 席的設定目錄必須排除這兩項（`apply --profile <sub> --entries CLAUDE.md,skills,hooks,agents,commands`），否則會載到共用來源裡的 plugin 入口。PM 席另外從 `bash scripts/pm-plugin-source.sh <輸出目錄>` 的產出安裝 plugin（該來源的 `hooks/hooks.json` 指向 `mods/register-pm.ts`）。實際在哪台機器、哪個設定目錄安裝，由 infra-repo 負責。

PM 席用 `bash scripts/pm-plugin-source.sh <輸出目錄>` 產出安裝來源時，`plugins/known_marketplaces.json` 與 `settings.json` 的 `extraKnownMarketplaces.autopilot.source` 兩處都要指向同一個輸出目錄。只改其中一處的話，重開 Claude Code 後會以 `settings.json` 的值蓋回另一處。改動前先備份這兩個檔案。重開後要確認面板有載入這個 plugin 來源。

**PM 席換版只用匯出包，不用 git checkout**：PM 席的 plugin 是目錄型匯出包，來源只能是私有分支 `fleet-release`（帶守門私有層）。公開 `develop` 的提交沒帶私有層，換上去會掉守門。換法：1) autopilot 席把目標提交併進 `fleet-release`（本機私有分支，不推 origin），跑 `bash scripts/pm-plugin-source.sh <輸出目錄>`，驗 `claude plugin validate` 通過，附版本號、輸出目錄 sha、與前一版比多的提交清單、守門檔指紋；包超過 50MB 時拆 19MB 分片，附 `SHA256SUMS.txt` 經 fleet upload 傳 PM 席。2) PM 席 `fleet fetch` 各分片，重組後逐片 `sha256sum -c`，舊包整個留著當回滾（改名加日期，不刪）。3) 把 `plugins/known_marketplaces.json` 與 `settings.json` 的 `extraKnownMarketplaces.autopilot.source` 兩處都改指向新目錄（改前備份兩檔），重開 Claude Code，確認面板載入新來源。4) 截圖驗收要用同一包（`claude --plugin-dir <輸出目錄>`），先拍給 autopilot 席看過再換。

- `apply` 只補缺的連結；遇到已存在的非連結項目會拒絕並印出手動處理程序（快照、影響範圍、還原指令、操作員自行確認），不取代、不重連、沒有 `--adopt`。每次 run 記在 `<profile>/.profile-links.json`（只含連結名稱、目標與連結前狀態，不含任何憑證）。
- `status --profile <sub>` 列出每個連結、目標與是否可解析。
- `rollback --profile <sub>` 回復最新一次 run（`--all` 回復全部，由新到舊）：只在該項目仍是符號連結且目標與紀錄相同時才移除，不符的略過並回報（結束碼 1）；目標不動，profile 目錄即使是空的也保留，移除目錄是操作員的手動步驟。
- 登入由操作員自己在瀏覽器完成，本工具不執行也不讀取任何登入資料。

### Login checklist

`node scripts/login-checklist.js --hosts <file> [--json]` prints, for every host, OS account and profile in the file, the numbered steps the operator types once: open a terminal, `node ~/projects/autopilot/scripts/profile-link.js apply --profile <sub>`, `CLAUDE_CONFIG_DIR="$HOME/.claude-profiles/<sub>" claude auth login --claudeai`, sign in with that subscription in the browser, `... claude auth status --text`, then `node ~/projects/autopilot/scripts/profile-health.js check`. Every step starts with "在 <host>、OS 帳號 <user>：". The file is a JSON array such as `[{"host":"<host>","os_account":"team","profiles":["singularaion","stranity"]}]`; unknown keys, names outside the profile-name grammar, empty lists, a repeated (host, OS account) pair and one subscription twice in one OS account are refused (exit 2). `home` (the native `~/.claude`) needs no relogin and yields a note, not a step. The tool only prints: it never runs claude and never reads any credential or `~/.claude` file.


## Lane manifest

Lanes are opened by hand in tmux, so keep a short manifest (one line per lane) to reopen them the same way. There is no manifest file in the repo yet; this is the shape to record:

| column | meaning |
|--------|---------|
| tmux window | window name of the lane |
| cwd | working directory of the session |
| profile | its `CLAUDE_CONFIG_DIR`; empty = the default `~/.claude` |
| model | model the session was started with |
| launch flags | flags only, never prompt text |
| fleet seat | `<project>--claude`, stable per cwd; the `@sub` suffix changes on every restart, so it is not stored |

- On reopen, close the old session first, then start the new one and confirm the address with `fleet whoami`. An unreleased old session makes the new one get a `-2` seat.
- The fleet MCP server is registered in user scope, so a new profile has no fleet until it is started with `--mcp-config <shared file>`.

## Switching a lane between subscriptions

換訂閱用 fleet 的席位指令：`fleet seat switch-pool <席位位址> --to <profile> --reason <文字>`。席位位址取車道紀錄的 `seat` 欄（`~/.config/autopilot/lanes/<lane>.json`）；紀錄沒有 `seat` 就先補上，不要編一個位址。目標是 `home`（沒有池目錄）時 switch-pool 做不到，需人工處理，不要用 switch-pool 指令。帳號別名只由 `scripts/lib/account-alias.js` 算出，工具不會自己開 `.claude.json`，也不碰任何 `.credentials.json`。

- 車道紀錄放 `~/.config/autopilot/lanes/<lane>.json`（權限 0600，欄位同上面的 Lane manifest 表，加 pane 與 session id；不得含提示詞）。
- 回滾：同一個指令，`--to` 改成原本的 profile（目標是 `home` 時仍需人工處理）。

## Switching advice

切換建議腳本 `node scripts/profile-switch-advice.js [--send-to <address>]` 只做建議、不自行執行切換：建議訊息印出 `fleet seat switch-pool <席位位址> --to <profile> --reason <文字>`，席位位址取車道紀錄的 `seat` 欄；紀錄沒有 `seat` 時說明缺什麼、不編位址。目標是 `home` 時 switch-pool 做不到，訊息明講需人工處理、不印指令：

- **移出條件**：該訂閱池 7 天用量達到 `90%`（`TIGHT_THRESHOLD = 0.90`），或同一 `resets_at` 視窗內有 2 筆以上間隔至少 1 小時（最新讀數在 6 小時內）的讀數、依線性消耗速率預估將於 `resets_at` 前用完。目標池須 7 天用量低於 `70%` 且讀數在 6 小時內；若無合格目標，仍輸出 `[建議]` 說明無可用目標，不附切換指令。
- **移回條件**：原訂閱池 `resets_at` 已過，或已進入較新視窗且 7 天用量低於 `70%` 時，建議切回原池。
- **靜默與冷卻**：沒有可用讀數（缺失或超過 6 小時）時不輸出任何建議；每條車道每 24 小時最多建議一次（狀態存於讀數紀錄同目錄的 `profile-switch-advice-state.json`）。
- **紀錄與輸出**：每次將使用到的讀數透過 `scripts/lib/jsonl-store.js` 的 `appendRow` 附加至 `~/.config/autopilot/quota-readings.jsonl`（僅寫入時間戳、別名、profile、百分比與 `resets_at`）。訊息第一行為 `[建議]`、時間使用台北時間（`+08`）；預設印到 stdout，加 `--send-to <address>` 則透過 `fleet send` 送出。
