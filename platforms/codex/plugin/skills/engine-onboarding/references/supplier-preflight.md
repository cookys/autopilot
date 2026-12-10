# Step 1 of onboarding: supplier preflight

Run this before installing, smoke-testing or spending any exam on a new remote supplier (Fleet task 01M9FSMFPJ5F2G05TFPEEAAZWP):

    node scripts/lib/supplier-preflight.js --model <model id> --endpoint <label> --base-url <https url> [--lane qualification-exam]

It checks, in order: the exam lane is declared in `scripts/lib/routing-table.json`; the supplier is a row in `scripts/lib/cloud-operators.json`; the model name resolves to a known family; the data-class lane gate accepts engine + endpoint on that lane.

- Exit 0: go on to the stages below.
- Exit 3: stop. The failing step and, for an unregistered supplier, the exact registry row to add are printed on stderr. Add the row (restricted / private_lane is a PM ruling, same class as xai or grok) to both `scripts/lib/cloud-operators.json` and the codex mirror, then rerun.

`engine-qualify.js` runs the same check as its first action (rc=3), so an unregistered supplier fails there too, before any case is spent. Local endpoints are judged by `local-sandbox-endpoints.json` and skip the registry steps. No flag or env var skips the check.
