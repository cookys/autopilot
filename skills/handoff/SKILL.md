---
name: handoff
description: >
  Write or resume a mid-work handoff doc.
  Use when: "寫 handoff", "resume from handoff".
  Not for: project closing (→ finish-flow), /clear snapshot (→ session-handoff hook), compaction (→ state-checkpoint).
---

# handoff

Mid-work session continuation handoff. handoff 只帶對話殘留，工作狀態看 resume。When context is full, write the handoff as the formal continuation file for resuming after `/clear` (not just a backup); auto-compact is only a safety net.

## Write Mode

Triggered by "寫 handoff", "寫 handover", "ctx 太滿", "context 快滿", "clear session 後繼續", "write a handoff", or "hand off to the next session".

The script writes the machine part (in-flight tickets, git state, last operator words) by itself. You only hand in the model part, as one JSON, through `handoff-note`; never hand-write the whole markdown file and never append to an old one.

1. **Sweep the session before drafting** (routes durable content out; a handoff is a snapshot and gets replaced):
   sweep the session with the source list in [`references/knowledge-routing.md`](../../references/knowledge-routing.md) §3.1 and route each hit per §3 now
   (`<plugin>/scripts/resolve-knowledge-routing.sh --target "$(git rev-parse --show-toplevel)"` resolves this project's sinks; `none` means no such sink, so say so instead of creating one).
   A fact or gotcha goes to `learn`, a reusable procedure to `distill`, a binding rule to the resolved `discipline_target`, a real problem you will not fix now to the resolved `backlog_path`. Call those skills; do not implement routing here. Then `traps` cites what you landed instead of restating it.

2. **Write the JSON** to a scratch file (five fields plus optional `landing`, 1800 chars at most in total):

   ```json
   {
     "intent": "one sentence, 20-240 chars: what the seat is doing and why (required for the PM seat)",
     "next_steps": [
       {"kind": "act",  "text": "the concrete next command or edit", "ref": "<in-flight ticket id>"},
       {"kind": "wait", "text": "what you wait for", "who": "<who owes it>"}
     ],
     "decisions": [{"text": "settled, do not reopen", "ref": "<ticket id | commit sha | op:<n>>"}],
     "traps": ["gotcha that would burn the next reader"],
     "open_questions": ["unresolved question"],
     "landing": ["<path>@<sha>", "task:<26-char id>", "drop:<why this produced no file>", "none"]
   }
   ```

   `landing` is optional in the schema. After this session ran learn, distill, handoff, or dev-flow, or while a T2/T3 model section is still open, the Stop hook requires it: each entry is exactly one of those four forms. `path@sha` must already be in the cwd repo (`git cat-file -e`). `task:` is a format check only. `none` means there was nothing to land. `drop:` needs a reason. The hook blocks that omission at most once per session.

   Rules the script enforces: no placeholders (`無`, `略`, `見 fleet pm resume`, ...); every `decisions` item has a `ref`; a `wait` item needs only `who`; when every next step is an `act`, at least one carries a ticket id that is in the live sections; a ticket id not in the live sections is rejected (only a warning when the fleet list was cut at 500 or unavailable); when open work changed since the previous handoff you cannot re-file the previous model part verbatim; no host names or IPs (the scrub rejects them). Operator words after the handoff outrank `intent`.

3. **Hand it in**:

   ```bash
   node <plugin>/scripts/handoff-note.js --seat <seat member or ns/courier/member, e.g. pm--claude> --role <pm|worker> --trigger manual --json-file <scratch.json>
   ```

   `--seat` accepts a short seat name or a full `ns/courier/member` address; when the environment has no `FLEET_ADDRESS`, pass the full address. With a full address the storage directory is the same as for the short seat name.

   Exit 0 prints the written file; exit 2 names each failing field and why: fix those and run again (nothing was written). `--trigger stop` is what the Stop gate's message asks for.

4. **Response to User**:
   Reply with the written file path. A handoff filed because of context budget (`--trigger stop`, T2 or T3) stops there, for every seat: no restart prompt, no paste-ready line, no restart ticket. The paste-ready line `read <path> 接續` is only for a handoff the user asked for, or one written for a plugin or harness update.

### 接續表 (compat read, one version only; removed in P5)

Old PM handoffs carry a `## 接續表` block with these keys. New handoffs do not write it; a resumed seat may still read it from an old file. Keys: `operator_thread`, `artifacts`, `pending_rulings`, `subagent_outputs`, `card_notes` (with an `executor` sub-field).

```yaml
## 接續表
operator_thread: <thread or 無>
artifacts: <paths or 無>
pending_rulings: 無
subagent_outputs: <reports or 無>
card_notes:
  executor: <address or 無>
```

## Resume Mode

Triggered by "read ...HANDOFF.md 接續" or "接手上個 session" or "resume from handoff".

1. Read the handoff file (the seat's newest: `<handoff root>/<seat>/LATEST_WITH_NOTE`, or the path the operator named).
2. Verify state against reality:
   ```bash
   git log -1
   git status
   ```
   If reality has drifted from "現況", report the drift to the user first before proceeding.
3. Treat `已決事項(不重議)` as settled; do not reopen or litigate them.
4. Execute `下一步` item 1 immediately; do not re-plan unless verification fails.
5. When the work later completes, delete the consumed `HANDOFF.md` file as part of session-end cleanup (a handoff is a snapshot; a stale one misleads a later reader). Deletion is only safe because Write Mode step 3.5 already routed the durable 段 out; if this handoff predates that step, run 3.5's walk over it **before** deleting.

## Proactive Offer Rule

When context pressure signals occur (a compaction just happened; or the conversation is long and the user hints at wrapping/切換), write the handoff as the formal continuation file for resuming after `/clear` (auto-compact is only a safety net). OFFER in one sentence: "需要我寫 handoff 檔案嗎？寫完可 /clear 接續。" (The user should never have to ask "需要寫 handoff 嗎?" themselves).
