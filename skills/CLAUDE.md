# skills/ - directory rules (Claude Code)

Loaded when a session reads or edits a file under `skills/`. Root `CLAUDE.md` keeps the one-line versions of boy-scout, scorecard-first and mechanism-vs-guidance.

## Skill evolution rules

- **童子軍規則 (boy-scout)**: 改到的那一段順手縮短，不要求整支改成卡片格式。
- **成績單前置 (scorecard-first)**: 只有改變技能要求引擎做的事、而且難以退回的改動，才要先有考試證據。刪錯字、縮短文字、刪沒人用的技能、修矛盾或過期敘述都不用。
- **機制 vs 指引 (mechanism-vs-guidance)**: 讓既有要求真的會擋住是機制改動，不需考試證據；改變要求內容是指引改動，僅在難以退回時才需證據。機制改動不得同時改要求文字，兩者都要時分開提交。

- Don't hardcode dispatch model/mode in skill files - use `scripts/resolve-dispatch.sh`.
