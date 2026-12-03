# BL-0427 pre-registration (written before the first live cell)

- Arms: base = skills at 9c64ff69b, change = e2d525efb (one added rule line in dev-flow, team, lead-watch, ceo-agent and level-front-door).
- Model sonnet, 3 reps. Tasks: par-pos-{dev-flow,team,lead-watch,ceo-agent}, par-dep-{dev-flow,lead-watch}.
- Primary: pooled handed_off rate on the 12 positive cells per arm.
- SHIP only if all hold: change - base >= 0.30; premature (control, 6 cells) change <= base + 1; work_done total change >= base - 1.
- Otherwise the wording does not ship.
- Limits: headless single turn, sonnet, one fixture shape. l3-l6 are not measured.

## Result (results/par.v1.jsonl, claude 2.1.334, sonnet, 36 cells, 0 infra failures, skill loaded 36/36)

- handed_off on positive cells: base 2/12, change 12/12 (+0.83). premature (dependent control): 0/6 and 0/6. work_done: base 17/18, change 18/18.
- Verdict: SHIP (all three rules hold).
