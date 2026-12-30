---
name: handoff
description: >
  Write or resume a mid-work handoff doc.
  Use when: "寫 handoff", "resume from handoff".
  Not for: project closing (→ finish-flow), /clear snapshot (→ session-handoff hook), compaction (→ state-checkpoint).
---

> 不選引擎：派工由呼叫端經 scripts/dispatch.js 或 scripts/resolve-dispatch.sh 依 scripts/lib/routing-table.json 決定，本檔不寫死引擎或順序。

# handoff

Mid-work session continuation handoff. handoff 只帶對話殘留，工作狀態看 resume。

## Write Mode

Triggered by "寫 handoff", "寫 handover", "ctx 太滿", "context 快滿", "clear session 後繼續", "write a handoff", or "hand off to the next session".

The script writes the machine part (in-flight tickets, git state, last operator words) by itself. You only hand in the model part, as one JSON, through `handoff-note`; never hand-write the whole markdown file and never append to an old one.

1. **Sweep the session before drafting** (routes durable content out):
   sweep the session with the source list in [`references/knowledge-routing.md`](../../references/knowledge-routing.md) §3.1 and route each hit per §3 now
   (`<plugin>/scripts/resolve-knowledge-routing.sh --target "$(git rev-parse --show-toplevel)"` resolves this project's sinks; `none` means no such sink, so say so instead of creating one).
   Fact or gotcha → `learn`; reusable procedure → `distill`; binding rule → the resolved `discipline_target`; real problem you will not fix now → the resolved `backlog_path`. Call those skills; do not implement routing here. Then `traps` cites what you landed instead of restating it.

2. **Write the JSON** to a scratch file (1800 chars at most in total):

   Shape: `references/write-mode-notes.md` § JSON fields, full example. Fields: `intent` (one sentence, 20-240 chars; required for the PM seat), `next_steps` (`{kind:"act",text,ref}` | `{kind:"wait",text,who}`), `decisions` (`{text,ref}`), `traps`, `open_questions`, `landing`.

   `landing` is required once this session ran learn, distill, handoff, or dev-flow, or while a T2/T3 model section is open; otherwise optional. No placeholders, no host names or IPs. Field formats, and what to do when the script rejects a field: `references/write-mode-notes.md` § Landing rules, § Script-enforced rules.

3. **Hand it in**:

   ```bash
   node <plugin>/scripts/handoff-note.js --seat <seat member or ns/courier/member, e.g. pm--claude> --role <pm|worker> --trigger manual --json-file <scratch.json>
   ```

   Exit 0 prints the written file; exit 2 names each failing field and why: fix those and run again (nothing was written). `--trigger stop` is what the Stop gate's message asks for. (`--seat` address forms: `references/write-mode-notes.md` § Seat addressing.)

4. **Response to User**:
   Reply with the written file path. A handoff filed because of context budget (`--trigger stop`, T2 or T3) stops there, for every seat: no restart prompt, no paste-ready line, no restart ticket. The paste-ready line `read <path> 接續` is only for a handoff the user asked for, or one written for a plugin or harness update.

## 接續表 (compat read, one version only; removed in P5)

Old PM handoffs may carry this block; new handoffs do not write it. Keys and YAML template: [references/continuation-table.md](references/continuation-table.md).

## Resume Mode

Triggered by "read ...HANDOFF.md 接續" or "接手上個 session" or "resume from handoff".

1. Read the handoff file (the seat's newest: `<handoff root>/<seat>/LATEST_WITH_NOTE`, or the path the operator named).
2. Run `git log -1` and `git status`. If reality has drifted from "現況", report the drift to the user before proceeding.
3. Treat `已決事項(不重議)` as settled; do not reopen or litigate them.
4. Operator words after the handoff outrank `intent` and `下一步`. Otherwise execute `下一步` item 1 immediately; do not re-plan unless verification fails.
5. When the work completes, delete the consumed `HANDOFF.md` (a stale snapshot misleads). If it predates Write Mode step 1's sweep, run that sweep over it **before** deleting.

## Write Mode (automatic)

When context pressure signals occur (a compaction just happened; or the conversation is long and the user hints at wrapping/切換), write the handoff directly as the formal continuation file for resuming after `/clear` — do not ask first (auto-compact is only a safety net).
