# Stamped eval rows may have lost files from their frozen set

BL-0310. Rough starting point from the fbstamp closure-scan, 2026-10-26. Files a row reads but does not freeze:

- `bpack`: `lib-gdorm/gdorm-markers.sh`, `lib/dcard-markers.sh`, `lib/dcard-v3-markers.sh`, `lib/transcript-query.js`
- `gdorm`: `lib/transcript-query.js`
- `dcard-v3`: `lib-r2/p1w-markers.sh`, `lib/p1w-markers.sh`, `lib/transcript-query.js`, `run-skill-onoff-matrix.sh`
- `qs-v3`: `prereg/qs-v3.json`, `run-skill-onoff-eval.sh`, `run-skill-onoff-matrix.sh`

Past batch evidence must not be edited. What to check is whether any of these files changed after the stamp; if one did, that row's result can no longer be re-derived from the original files. `transcript-query.js` has not changed since 10/4.

## Read-only check, 2026-12-03

Compared each listed file's blob at the row's latest `prereg/FROZEN.json` stamp with `origin/develop` (88755074e), and listed commits after the row's first stamp.

- `bpack`, `gdorm`, `dcard-v3`: every listed file (and `lib-bpack/dcard-markers.sh`) is unchanged, with no commits after the first stamp.
- `qs-v3` (stamp 885ed876d, 2026-10-16): `prereg/qs-v3.json` and `run-skill-onoff-matrix.sh` unchanged. `run-skill-onoff-eval.sh` changed after the stamp (061cc11c7, b476bdf00, 60354af8e).

So re-deriving the `qs-v3` row needs `run-skill-onoff-eval.sh` as of 885ed876d (`git show 885ed876d:evals/skill-onoff/run-skill-onoff-eval.sh`); the develop copy is not the original. Whether the later edits change `qs-v3` scoring was not checked. No batch evidence was edited.

## Read-only check, 2027-01-01

Compared Git blob IDs of each file listed above at the original row stamp or its last original re-stamp against the working tree at `f5fede543b951ecfa675b2429f8c4422c44e608a`. Paths below are relative to `evals/skill-onoff/`. The row records are keyed by name in `prereg/FROZEN.json`; its `files` entries use SHA-256. Commit `87beeb8ca` later changed all four records, including the `dcard-v3` freeze date, so that later version is not the baseline for the original results.

| Row | Original baseline | Result for the listed files |
| --- | --- | --- |
| bpack | `4296896c9` | All four blobs match. |
| gdorm | `03d75aeb0` | `lib/transcript-query.js` matches. |
| dcard-v3 | `60354af8e` | All four blobs match. |
| qs-v3 | `885ed876d` | `run-skill-onoff-matrix.sh` matches; the following two blobs differ. |

| qs-v3 file | Original Git blob | Working-tree Git blob |
| --- | --- | --- |
| `prereg/qs-v3.json` | `db4aaad391a63cf04a347ab5d02809e99f1f231e` | `2a304fb1a116fe0050b8a1a411b98e7326eee80d` |
| `run-skill-onoff-eval.sh` | `768bec587f5e5cbba40918f3cf2c9209d66deae5` | `2cd2f8832de988f3a3b0a28e412383213191ebed` |

The 2026-12-03 observation about the prereg applied to that comparison point; the current file differs. Re-derivation from the original files requires the versions at `885ed876d`. This check does not establish whether either change affects scoring, and does not alter results or stamps.
