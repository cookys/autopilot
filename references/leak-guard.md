# Leak guard and redactor

Keeps personal data out of tracked files. Two scripts share one pattern engine.

| Piece | File |
|---|---|
| Pattern engine | `scripts/lib/personal-data-patterns.js` (per-user host list: `$AUTOPILOT_LEAK_GUARD_HOSTS`, else `~/.autopilot/leak-guard-hosts.json`; fake-name template: `scripts/lib/leak-guard-hosts.example.json`) |
| Gate | `scripts/leak-guard.js` |
| Per-file exemptions | `scripts/leak-guard-registry.json` |
| Redactor | `scripts/redact-personal.js` over `scripts/lib/personal-data-redact.js` |
| Tracked-tree scrub | `scripts/scrub-tracked.js` |
| Tests | `hooks/tests/leak-guard.test.sh`, `hooks/tests/scrub-tracked.test.sh` |

## What counts

- Home paths under `/home` or `/Users` (the user name must not start with a dot), including the flattened Claude Code project-dir form `-home-<user>-`; `/tmp/claude-<digits>`; `/run/user/<digits>`.
- E-mail addresses, except `noreply@anthropic.com`, any address at `example.com`, `example.org` or `example.net` (a list, not any noreply), and any address whose domain's last label is `invalid` or `test` (RFC 2606, case-insensitive). A git author identity that must stay is registered per file.
- Host names: the local hostname and the per-user fleet list (`$AUTOPILOT_LEAK_GUARD_HOSTS` if set, else `~/.autopilot/leak-guard-hosts.json`, shape `{"strong":[...],"contextual":[...]}`). When the host-list file is absent, the engine runs with the local hostname only and writes one stderr line naming the expected path; an unreadable or malformed file fails closed (exit 2). Ordinary words (`alpha`, `beta`, `testnode`) count only in a host context: `@name`, `ssh name`, `name:` not followed by a digit, a `/name/` path segment not under `local|opt|lib|usr|share`, `name.local`, `cookys-name`. A hyphenated token that contains a strong name is replaced whole (a `cookys-` prefix plus a fleet name becomes `<host>`). Contextual words match lowercase only, so uppercase acronyms never match.
- Private IPv4: 10/8, 172.16/12, 192.168/16, 100.64/10.
- Credential shapes: the prefixes of `hooks/_shared/secret-patterns.js` (reused, not copied).
- A file named `.env` or `*.env`.

There is no benign-list. A false positive gets a per-file registry entry.

## The gate

`node scripts/leak-guard.js --staged` (pre-commit step 1c, and `.githooks/pre-merge-commit`, where `--staged` diffs the merge result against HEAD because a clean merge skips pre-commit), `--range A..B` (`.githooks/pre-push` and `.github/workflows/checks.yml`), or `--tree <rev> [--categories c1,c2]` (`.githooks/pre-push`). `--staged` and `--range` read only lines a change adds, with rename detection (`ACMRT`, so a symlink swapped for a regular file is scanned too). `--tree <rev>` scans every tracked text file at `<rev>` (`git ls-tree -r` + `git cat-file --batch`, skipping binaries and any `evidence/` directory) for `--categories` (default for `--tree` is `host` only). `.githooks/pre-push` also refuses any pushed range that adds a file (`A`, including renames and copies) under `evidence/` or `*/evidence/`. Exit 0 clean, 1 findings, 2 for a usage or git error or a bad registry/host list. There is no warn mode.

On a block it prints `file:line  [category]  value` for every hit and one runnable `redact-personal.js` command covering all blocked files. The command uses absolute paths, so it runs as printed from any directory.

### Reverting a redaction commit

Restoring cleaned data adds it back, so a plain `git revert` of a redaction commit is blocked in `--range` mode. The deliberate path: the revert commit message keeps git's own `This reverts commit <sha>.` line and also carries the trailer `Leak-Guard-Allow-Revert: <sha>` naming the same commit (add it with `git interpret-trailers`). Only lines the reverted commit removed may return, file and text identical; any other personal line the revert adds is still blocked. The rules are strict: the trailer must sit in the final trailer block of the message (parsed with `git interpret-trailers --parse`, so a trailer-looking line followed by another paragraph does not count); `This reverts commit <sha>.` needs its full stop, which `git revert` always writes; removed lines are matched under the reverted commit's old path (`---` side), so a redaction that also renamed the file is allowed back under the old name but the same line in any other file is blocked; and a line may return no more times than the reverted commit removed it. The whole-range diff is the floor: whatever it flags is blocked, exactly as without a trailer. An allowance only takes lines off that list, and it is decided per flagged line with `git blame` at the range head (one blame call per file, over the flagged lines; the head is the range end resolved whole, so a dotted branch or tag name works, `base..` means HEAD, an unresolvable end allows nothing; env_file findings are never covered): the commit that introduced the line must be a valid revert commit of this range (not a merge; trailer in the final trailer block; `This reverts commit <sha>.` and the trailer naming the same commit; that anchor exists, is an ancestor of the head and is not itself in the range, since a cleanup inside the range may be where the data first entered). The range has one shared ledger keyed by (anchor sha, file, text), counted by how often the anchor removed the line (old path on a rename). Every valid revert commit, oldest first, spends it for the lines it added itself, whether or not they survive, so a second trailer for the same cleanup finds it used up. A merge commit never has an allowance, whatever its message says, and a line a merge brings back from a side branch is attributed by blame to the old commit and stays blocked. The log and blame run only when the whole-range scan has a content finding and the range has a revert trailer; a range without a trailer is judged exactly as before. A missing trailer, a trailer naming another commit, or a trailer with no `This reverts` line allows nothing. `--staged` has no such path (`git revert` runs no pre-commit hook).

### Local host name

`os.hostname()` joins the strong list only when it is distinctive (it has a digit, hyphen or underscore). A plain-word name would block every added use of that word, so it counts only in the host contexts listed above. Trade-off: a bare mention of such a machine name, outside those contexts, is not caught.

## The registry

`scripts/leak-guard-registry.json`: `{"version":1,"entries":[{"path","category","reason"}]}`. One full repo path and one category per entry, with a reason. A glob, a directory, an unknown category or a missing reason makes the registry invalid. A missing or invalid registry fails the gate. The registry holds only files that are edited and must keep a hit (guard tests and docs, `endpoints.env.example` and mirrors).

## Tracked-tree scrub

`node scripts/scrub-tracked.js [--apply] [--root DIR] [--registry FILE] [--json]` reads `git ls-files -z -s` and the working-tree bytes of every tracked file, including `evidence/` and any `_archive/` directory. The default is a dry-run (exit 0, no writes). It does not read or write git history, the index, or refs.

Rewritten categories are `home_path`, `tmp_claude_path`, `run_user_path`, `host`, `private_ip` and `email`. A file is rewritten only when its path has an `evidence` or `_archive` directory segment, it is not a shell file (a shell extension, or any `#!` first line because the interpreter cannot be known to be harmless), its real parent directory resolves inside the repository, and its mode is not executable. Every other file with a hit in those categories stays byte-identical and is counted as `manual_code` (files and lines only). Rewritable counts are exactly what `--apply` would change, so a dry-run after `--apply` reports 0. A registry entry for that path and category, and a `TREE_EXEMPT_FILES` pin whose sha256 matches the working-tree bytes, are left as is. `secret`, `env_file`, a hit in a symlink target, a hit in a tracked path, and a hit in a file that is not valid UTF-8 are counted as manual and not rewritten. A file with a NUL byte is skipped and counted. Output is counts only, plus `file:line` for `secret` and `env_file` when the path itself has no hit. The matched text is never printed.

`--apply` exits 2 without writing when the host list file is missing. Writes use a temporary file and `rename`, and keep the mode bits. A second `--apply` changes nothing.

`patterns.redact(text, categories)` takes an optional category filter. The default is unchanged. A hit in a category that was not requested stays byte-identical.

### Identity mode (forward fix)

`node scripts/scrub-tracked.js [--apply] --identities FILE [--exclude PATH]... [--email-domain PATH=DOMAIN]... [--report FILE]` is for values that already reached a public branch (no history rewrite). `FILE` is JSON kept outside the repo (example shape: `{"home_users":[...],"emails":[...],"email_domains":[...]}`). Only a hit that names one of those identities is rewritten, in any tracked text file: `/home/<user>` (`$HOME` in a shell file; flat form `-home-<user>-`, shell `-home-$USER-`) and a fake `u<8 hex>@example.com`. Left byte-identical and listed in the report (file, hit count, reason, never a value): a file whose sha256 appears in another tracked file, a path with a 64-hex segment, a leak-guard sha256 tree exemption, a registry entry, `--exclude`, `project/backlog/`, `.hippo/`, `evals/skill-onoff/prereg/`, `evals/skill-onoff/packs/`. A second run finds nothing. Test: `hooks/tests/scrub-identities.test.sh`.

## The redactor

`node scripts/redact-personal.js [--check | --dry-run] FILE...` rewrites hits to `$HOME` (flattened form `-home-<user>-`), `/tmp/claude-<uid>`, `/run/user/<uid>`, `<email>`, `<host>` (two or more distinct hosts on one line become `<host-a>`, `<host-b>` ... `<host-z>`, `<host-aa>`, `<host-ab>` ... in order of appearance, a repeat reuses its label), `<private-ip>`, `<redacted-secret>` through a tmp file and a rename. `--check` exits 1 on any hit and writes nothing. Binary files are skipped. Not wired to an evidence writer yet.

## Negative controls (all in the test)

Evidence-directory file with a home path is red on `--staged`; directory and glob registry entries are refused; missing or broken registry or broken host list is exit 2; planted home path, synthetic key and new `.env` are red; a pure rename of a file with a legacy hit is green; `--tree` catches a host name in an already-pushed file while ignoring `evidence/`; pre-push refuses newly added `evidence/` files while allowing modifications and deletions; the redactor test goes red when replacement is switched off.
