# Knowledge routing — where a lesson goes, and what may be published

> Canonical home for two decisions that were previously unwritten: **which sink a piece of knowledge
> belongs in**, and **what this public repository may disclose**. Consumed by `skills/learn`,
> `skills/handoff`, and `skills/distill`. Each carries an operational excerpt sized for its own flow;
> **this file is canonical on any conflict** — when an excerpt and this file disagree, the excerpt is
> the stale one and gets repaired here first.
>
> Origin: 2026-08-24 design review of two orthogonal defects — knowledge written into layers that
> evaporate, and a disclosure line that existed only in the habits of whoever authored the three
> `docs(knowledge):` commits. Companion to [`evidence-discipline.md`](evidence-discipline.md).

---

## 1. Why this file exists

**This repository is public.** Nothing in it said so, and nothing said what that implies. The four
tracked files under `.claude/knowledge/` are clean — but they are clean because one author had good
habits, not because a rule was written down. A habit is not a policy: it cannot be handed to the next
session, and it cannot be cited by a skill.

The second defect is durability. Knowledge was being written into layers that evaporate:

- `HANDOFF.md` — whose own Resume-Mode step 5 instructs the next session to **delete it**.
- `~/.claude/projects/<slug>/memory/` — machine-local; invisible to every other machine and to CI.
- `.claude/knowledge/` — **gitignored** (the `.claude/knowledge/` entry in `.gitignore`), so a write there produces an untracked
  file that no clone, no reviewer, and no future worktree will ever see.

That is not hypothetical. The ⚠️ row for `claude-code-plugin-dogfood-lessons.md` in
[`../.claude/knowledge/INDEX.md`](../.claude/knowledge/INDEX.md)
records it (2026-05-14, five dogfood lessons) as
**從未 commit 進本 repo** — discovered missing by a doc-sync sweep on 2026-07-16, and never recovered.
It was written. It was indexed. It is gone. That row is the precedent every skill in this family cites.

---

## 2. The disclosure line

State it as **categories, never as an instance list.** An instance list is structurally incapable of
protecting a name it was never told — it silently passes every unknown, which is the same defect that
disqualified the identifier deny-list (§5).

| Publishable | Not publishable |
|---|---|
| Vendor and tool names (`z.ai`, Kimi Code CLI, MiniMax, Grok, Gemini, Codex, agy) | Host names, machine aliases, fleet handles |
| Version numbers and version-bound behavior (`Kimi 0.28.0`, `CC 2.1.233`) | `/home/<user>/` paths and anything else naming a real account |
| Incident narrative — what broke, how it was diagnosed, what fixed it | tmux pane addresses, session/pane coordinates |
| In-repo paths (`src/runners/kimi.js`, `scripts/stage-graph.js`) | Endpoint aliases and named-endpoint handles |
| Error messages, exit codes, CLI flags, API shapes | Anything credential-shaped — tokens, keys, cookies, bearer strings |

### The one question

> **把所有 fleet-specific token 刪掉後,這段還能教人嗎?**

- **Yes** → it is a *publishable class*. The lesson lived in the mechanism, not in the machine.
  Route it to `.claude/knowledge/` (or `references/`, per §3) and complete the promotion contract.
- **No** → it is an *inherently machine-local fact*. The identifiers were not decoration; they were
  the content. Route it to `~/.claude/projects/<slug>/memory/` and stop. Do not attempt to launder it
  into a publishable form by find-and-replacing the names — a lesson whose entire substance was a
  hostname becomes, once the hostname is gone, a sentence that teaches nobody anything.

### Grounding — what the currently-public files actually contain

Verified 2026-08-24 against the four tracked files (`INDEX.md`, `architecture.md`,
`debug-patterns.md`, `git-ref-lifecycle-races.md`):

- They carry vendor names, version numbers, in-repo paths and incident narrative — z.ai's
  deterministic 529, Kimi Code CLI 0.28.0's `--prompt` / `--plan` incompatibility, MiniMax, Grok,
  Gemini, worktree-shared `.git/config` identity bleed.
- They carry **zero** host names, **zero** tmux pane addresses, **zero** `/home/<user>/` paths, and
  **zero** credentials.
- Two honest exceptions, recorded rather than hidden, because a future reader should see them
  classified rather than discover them and doubt the whole table:
  1. `INDEX.md` names a personal GitHub repo (`cookys/TWGameProject`) in its cross-repo mirror
     section. A repo handle, not a fleet token, and already public.
  2. `debug-patterns.md` contains the literal address `<email>` — the fabricated Test Bot
     identity from the 2026-07-16 worktree-identity incident. It is `@`-shaped, and therefore the
     nearest thing in the corpus to the not-publishable column, but it is a synthetic fixture value
     that is *part of the incident narrative*: deleting it would remove what the reader needs to
     recognise the same bleed. A fabricated identity is not a credential.

The table above is not aspirational. It is a description of a corpus that already obeys it.

---

## 3. The destination table

Four sinks, stated as **roles**. The paths below are the shipped defaults; the paths *in this
project* come from `scripts/resolve-knowledge-routing.sh`, which every routing skill calls instead
of naming a directory. Each role has a **write contract**, and the contract is the part that gets
skipped.

| Role (`--field`) | Content | Default | Write contract |
|---|---|---|---|
| `memory_dir` | Anything carrying a fleet token — the "No" branch of the one question | `~/.claude/projects/<slug>/memory/` | **Default sink.** Write directly. No promotion, no review. It is machine-local by design and that is correct. |
| `knowledge_dir` | A publishable, generalizable lesson — a fact or gotcha that survives the token deletion | `.claude/knowledge/` | **Conditional.** The resolver reports `knowledge_gitignored`. `true` → write → `git add -f` → show the user the diff → commit **in the same motion** (§4). `false` → the ordinary commit path, and `-f` is wrong. |
| `discipline_target` | Discipline that binds future sessions — a rule, not a fact | `CLAUDE.md` | Normal review path. In a repo that ships skills of its own, point this at a reference directory instead: autopilot does, which is why its own resolved value is `references/`. |
| `backlog_path` | A real problem you are deliberately not fixing now | `auto` → `project-detect.js` | One row: what breaks, the evidence that it does, and why it is deferred. A deferred problem with no row is a problem that was dropped. |

**`none` is a real answer.** A project that tracks deferred work outside the repo resolves
`backlog_path: none`, and the correct behaviour is to say so — not to create `docs/BACKLOG.md`
because the reference doc once named it. Inventing a path is the failure this resolver exists to
prevent, and it is invisible: the file gets written, nobody reads it.

The `discipline_target` row is the one people miss. The test is **who obeys it**: a fact that a
future session *looks up* is knowledge; a rule that a future session must *follow* is discipline,
and discipline belongs where a skill can cite it by path.

### 3.1 What to sweep — where durable content actually hides

The table above answers *where it goes*. This answers *where to look*, and it is the half that
gets skipped: a lesson only reaches a sink if someone notices it is a lesson. Noticing is not a
feeling — these are the four places it is mechanically findable in a session:

1. **Every correction you made about your own work.** 「原來是…」, 「我搞錯了」, a re-run that
   passed after one that failed. The delta between the two runs *is* the gotcha; write the delta,
   not the apology.
2. **Every operator ruling.** A question you asked and the answer you got sets policy beyond this
   task whenever the answer was not the obvious default. Record the ruling and the reason, not the
   question.
3. **Every command that failed once and then worked.** The wrong invocation is the durable part —
   the next session will reach for the same wrong one.
4. **Every problem you saw and chose not to fix.** That is a backlog row (where a hippo store exists, write it with `node scripts/project-record.js backlog new ...`, not by hand), and it is the
   only sink whose absence is invisible: nothing later goes red because the row is missing.

Two things that look durable and are not. **A plan, a survey, a project doc** is already a tracked
file at its own path; it is not loose context needing a sink — if it is unwritten, it is pending
work, and pending work belongs in the handoff's `## 下一步`. **A one-off fact about this branch,
this diff, this run** dies with the snapshot, correctly.

---

## 4. The promotion contract — 不 commit 就等於沒寫

`.claude/knowledge/` is gitignored on purpose. The `.claude/knowledge/` entry in `.gitignore` was
added 2026-04-12 (`8314ca11c`, in the same commit as `.claude/session-start-sha`); the explanatory
comment above it was added 2026-08-24 by this policy's own commit. Sibling `.claude/*` ignores
accreted later — `settings.local.json` 2026-05-14, `next-state.json` 2026-05-18, `agents/` 2026-06-22,
`worktrees/` 2026-06-24 — the same "the `.claude` dir is local state" decision applied repeatedly. It
is **fail-closed by design**: local scratch never leaks into a public repo by
accident. Each of the four tracked knowledge files got there through an explicit `git add -f` in a
`docs(knowledge):` commit.

The consequence is absolute and worth stating in the bluntest available terms:

> **A write to `.claude/knowledge/` that is not committed did not happen** — a write there is not saved until `git add -f` + commit (read `.claude/knowledge/INDEX.md` first).
> 不 commit 就等於沒寫。

An uncommitted file there is not "saved pending review". It is invisible to `git status` (ignored),
invisible to every other clone, invisible to CI, and one `git clean -xdf` — or one worktree teardown —
from gone. `claude-code-plugin-dogfood-lessons.md` is what that looks like three months later.

This is three steps, with a **mandatory stop** between step 2 and step 3 — not one motion. The stop
exists because `git diff` only displays; it does not ask, block, or wait. An agent that runs all three
in one tool call publishes to a **public repository** with no human decision point in between, and the
low-context handoff path (`handoff` step 3.5 calls `learn`) is exactly the path most likely to run
everything in one shot.

**Step 1 — write, mechanically pre-filter, and show the diff:**

```bash
# 1. write the file
# 2. force it past the ignore rule
git add -f .claude/knowledge/<file>.md .claude/knowledge/INDEX.md
# 3. Layer 1 — mechanical pre-filter for structured shapes (see §5). exit 1 means
#    "classify these", not "abort" — do not treat a nonzero exit as a reason to skip
#    the human gate below; route flagged tokens into the classification the gate does.
node scripts/identifier-scan.js .claude/knowledge/<file>.md
# 4. show the user what is about to become public
git diff --cached .claude/knowledge/
```

**Step 2 — the human disclosure gate (mandatory, blocking):** put approve / edit / cancel on a
decision card or text list, using the diff above as what it shows, and wait for the answer. **STOP
on anything but approve.** Writes to a private repo need no ask.
This is the Layer 2 gate: the scanner in step 1 catches structured shapes so the person reviewing can
spend their attention on the unstructured class it cannot see at all (bare hostnames, client names,
pane addresses, endpoint aliases — §5). Match the gating style of `skills/distill/SKILL.md` Step 3,
which gates per-candidate the same way via a decision card or text list.

**Step 3 — only after explicit approval, in a separate tool call:**

```bash
git commit -m "docs(knowledge): <one-line summary>" -- .claude/knowledge/
```

The trailing `-- .claude/knowledge/` is load-bearing: **the commit must be scoped to exactly what the
diff showed.** `learn` is routinely invoked mid-task (handoff's step 3.5 calls it during in-flight
work), so unrelated staged files may already be sitting in the index. An unscoped `git commit` would
sweep them in under a `docs(knowledge):` message — and the user would have approved a strict subset of
what actually landed. A disclosure gate that displays less than it commits is not a gate.

The `git diff` in step 1 is not the gate itself — it only displays. The **blocking decision-card /
text-list step is the human disclosure gate**: the only point at which a person must act before the bytes become
public, and (together with the Layer 1 scanner) the only defense against the identifier classes that
no scanner can see (§5).

---

## 5. Mechanism vs. gate — what the scanner cannot see

[`scripts/identifier-scan.js`](../scripts/identifier-scan.js) detects **structured tokens only**:
email, IPv4, `/home/<user>/` paths, hostnames ending in one of eight hardcoded suffixes
(`com net org io dev ai local internal` — not a general FQDN pattern; `.edu`, `.uk`, `.tech`, `.co.jp`
and any suffix outside that list are silently uncovered), key shapes. Its covered set is pinned by
`hooks/tests/fixtures/identifier-scan/` — those fixtures, not this paragraph, are the referent for any
claim about what it catches.

There are **two blind spots, not one**, and they are different in kind. The negative scope below is
the load-bearing half — a whole *class* of identifier the scanner cannot see at all. The suffix list
above is a second, narrower blind spot *inside* the structured class it does claim to cover: a
hostname it should plausibly catch but doesn't, because its TLD isn't in the eight-item list. Both are
deliberate, not TODOs — see the negative test fixtures listed just below.

Its **negative scope is the load-bearing half**: bare hostnames, client and company names, tmux pane
addresses and endpoint aliases have **no mechanical detection whatsoever**. A clean exit means "no
structured token matched". It never means "safe to publish". The human review step in §4 is not a
second opinion on the scanner — for that entire class it is the *only* opinion.

**A finding is a prompt to classify, not a verdict.** These are *shape* detectors, and several
shapes are publishable by §2's table. Run against the four tracked knowledge files today, the scanner
returns 5 findings and **all 5 are correct to publish**: `z.ai` ×3 (a vendor name — the FQDN pattern
cannot distinguish a vendor's domain from a host name) and `<email>` / `test.local` (synthetic
fixture identities from the worktree-identity incident narrative). Expect this class; it is not a bug
to be tuned away. What matters is that an unannounced false-positive class is corrosive in exactly
the way §5's opening warns about, only inverted — a scanner that cries wolf on every vendor domain
trains its readers to dismiss it, and the dismissal habit is what carries a real token through.

So: **exit 1 means "classify these", exit 0 means "I found no shapes"**. Neither is a publish
decision. The publish decision is §2's category question, made by a person, every time.

**Why there is no deny-list.** The obvious patch is a file of the machine's real hostnames and client
names for the scanner to grep. It is rejected on
[ADR-0001](../docs/dev/adr/0001-verification-over-attestation.md) grounds, and the reasoning is recorded
here so a future session hits it before rebuilding it:

> A deny-list silently passes every name it was never told, and then the run emits a **"lint-clean"**
> label. That label attests that *a list was consulted* — not that *the text is clean*. It is
> tamper-evidence of a procedure standing in for verification of a property, and it is **worse than
> no lint at all**, because a scanner that says nothing leaves the reviewer alert while one that says
> "clean" manufactures the confidence that ends the review.

The measure of a disclosure defense is what happens to an identifier it has never seen. A category
question (§2) asks the reviewer to classify it. A deny-list waves it through.

---

## 6. Prose and mechanism land in the same commit

The rule that prevents this document's own failure mode:

> **A sentence naming an executable may not ship before that executable exists.**

Prose that names a mechanism creates a referent. If the referent does not resolve, every downstream
reader — human or model — inherits a belief in a defense that is not running, and unlike a dead
script there is nothing to go inspect. See [`evidence-discipline.md`](evidence-discipline.md) §14 for
the incident and the enforcer.

Two obligations follow. **Only the second is mechanised; the first is `documented-only` and depends
on the reviewer:**

1. **Name the path.** An asserted mechanism states its executable path (`scripts/<name>.<ext>`), not
   a description of one ("the lint", "the scanner"). An unnamed mechanism is undereferenceable by
   construction — no gate can check it. Checklist row:
   [`skill-contract-card.md`](skill-contract-card.md) § Review checklist, tagged `documented-only` —
   it is the only row in that checklist whose siblings all name a real enforcing command; this one
   has none. A SKILL.md that says "the lint reliably catches structured tokens" with no path passes
   `doc-drift-gate.js` silently, because there is nothing for it to dereference.
2. **The path must resolve.** `scripts/doc-drift-gate.js`'s `script-refs` check dereferences every
   `scripts/<name>.<ext>` reference in `skills/**` and `references/*.md` and fails on any that does
   not exist. Rule 1 is what gives rule 2 something to bite on — but rule 1 itself has no enforcer of
   its own; it is upheld by review, or it is not upheld at all.
