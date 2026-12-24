# handoff Write Mode — moved detail

Moved verbatim from `skills/handoff/SKILL.md` (task 01MAM0RMB824Y4KVG2PW7HA2H4). Read the section named in the SKILL.md pointer.

## JSON fields, full example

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

## Landing rules

`landing` is optional in the schema. After this session ran learn, distill, handoff, or dev-flow, or while a T2/T3 model section is still open, the Stop hook requires it: each entry is exactly one of those four forms. `path@sha` must already be in the cwd repo (`git cat-file -e`). `task:` is a format check only. `none` means there was nothing to land. `drop:` needs a reason. The hook blocks that omission at most once per session.

## Script-enforced rules

Rules the script enforces: no placeholders (`無`, `略`, `見 fleet pm resume`, ...); every `decisions` item has a `ref`; a `wait` item needs only `who`; when every next step is an `act`, at least one carries a ticket id that is in the live sections; a ticket id not in the live sections is rejected (only a warning when the fleet list was cut at 500 or unavailable); when open work changed since the previous handoff you cannot re-file the previous model part verbatim; no host names or IPs (the scrub rejects them). Operator words after the handoff outrank `intent`.

## Seat addressing

`--seat` accepts a short seat name or a full `ns/courier/member` address; when the environment has no `FLEET_ADDRESS`, pass the full address. With a full address the storage directory is the same as for the short seat name.
