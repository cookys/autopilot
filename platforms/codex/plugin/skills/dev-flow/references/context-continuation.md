# Context Continuation (Resuming Prior Work)

> On-demand reference for dev-flow. Loaded only when resuming work on an existing
> feature branch with an active project. Origin: `dev-flow/SKILL.md` Session Start.

When resuming work on an existing feature branch with an active project:

```
1. Check for uncommitted changes: `git status -s`
   If dirty, commit a WIP commit on the branch — do not stash, do not discard. Commit only this work's own files, added one by one with `git add <file>` (never `git add -A` / `git add .`); files not changed by this work stay untouched in the working tree, and write one line on the fleet task naming them.

2. Refresh session start SHA:
   git rev-parse HEAD > .claude/session-start-sha

3. Branch check + freshness (dev-flow start-gate table).

4. Identify the resume point (node + unit) from project docs, the handoff, or prior task state.
   Same session: `node scripts/session-mode.js status` shows `stage` and `unit`.
   New session id, old marker still there (compaction, `claude --resume`): `node scripts/session-mode.js set
   --size <original size> [--urgent] [--bug]` (same flags as the original session), then `node
   scripts/stage-advance.js --resume-from <old session id>`. It copies size, bug, urgent, stage, unit, base_ref,
   high_risk and review_families from the old marker (read only, never changed) and works only while the new marker
   has no stage. It exits 6 and writes nothing when the old marker is missing, expired, unreadable, has no stage, or
   belongs to another repository, or when the new marker's size or urgent/bug flags differ from the old session's
   (exit 6; `set` only raises size and turns flags on, so if the new session already went higher run `node
   scripts/session-mode.js set --new-task --size <old size> [old flags]` and retry); do not retry with a guessed
   stage, use the re-walk below.
   Old marker gone (fallback; the marker is per session): `node scripts/session-mode.js set --size <original size>
   [--urgent] [--bug]`, then `stage-advance.js --to` each node of the `stage-graph.js nodes` walk up
   to the resume node — the first write must be the entry node, and each later call is a legal move
   (a replayed `implement` takes `--unit <unit_kind>:<i>/<N>:<label>` when `nodes` prints a non-null `unit_kind`:
   `<i>` = the resume unit, or `<N>` when resuming past the unit loop).
   Continue with `node scripts/stage-graph.js next --from <stage> --size <size> [flags]`.
   When Mission is active, apply the resume-projection rule below.

5. Skill routing check for the target code area.
```

Context continuation never re-evaluates size. It uses the size from the original session; only the E1 bump (`stage-advance.js` exit 4) moves it, and only upward.

## Resume projection (Mission)

On resume, Mission graph nodes represent **only remaining deliverables**:

- An already integrated deliverable is **omitted** from the executable graph, or marked satisfied by
  an authoritative receipt/commit evidence — never redispatched to re-mutate files already in HEAD.
- Node `output_paths` describe **required mutations for the new candidate**, not the full historical
  file set produced since an old portfolio base.
- A campaign that fails because historical outputs are already present is a **correct rejection**, not
  a cue to rewrite those paths for boundary cosmetics.
- Do not claim this judgment is mechanized until a deterministic resume-projection gate exists
  (see `project/backlog/BACKLOG.md`). Until then, depth-0 authors the successor graph and source coverage
  explicitly.
