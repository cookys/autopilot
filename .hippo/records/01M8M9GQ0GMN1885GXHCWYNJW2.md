---
id: 01M8M9GQ0GMN1885GXHCWYNJW2
kind: issue
created: 2026-11-29T18:36:43.408Z
---
- **Since**: 2026-11-29
- **Report**: 01M8M9G4JX6WDGHW5B22JSH665
- **Reply**: 2026-11-30 01M8M9G4JX6WDGHW5B22JSH665
- **Problem**: run-swe-personal.py 要求本機 grader 指紋有 verifier-calibration receipt；grader 的 python 套件（openai 3.60→3.57）一變，指紋就變，既有 receipt 失效，harness 拒跑，只能用 --no-verifier-calibration 讓紀錄變成 official_score_eligible=false。
- **Impact**: 每次套件漂移都擋正式或重跑的評測；繞過後紀錄不能算正式分。
- **Trigger**: next harness run on cookys-aimax395 that hits the no-verifier-calibration-receipt refusal, or the next grader dependency bump
- **Source**: PM ruling on task 01M8M617PB (GLM-5.4 rerun), 2026-11-30
- **Pointer**: none
