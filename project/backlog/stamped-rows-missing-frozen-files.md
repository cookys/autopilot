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
