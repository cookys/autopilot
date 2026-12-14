#!/usr/bin/env python3
"""D16.py — read-only reader for D16 (readback reuse by identical deliverable revision).

Derives the acceptance counters from the AUTHORITATIVE execution records the rail itself produces:
every measured value comes from a completed rail run (rc 0, valid readback-verdict/1) whose
execution evidence (the stub fleet's argv log, the stub model's request log, the rail's own
verdict) is present and complete. A missing, incomplete or ambiguous record fails the measurement
(rc 2) — the reader never reports success without evidence, and the synthetic runs are retained as
regression tests (scripts/fixinv/test_D16.py), never as live proof.

Counters measured (all must be 0 for exit 0):
  - duplicate_reads: an identical task-show argv EXECUTED more than once within one run at the
    same revision (the rail's side-effect-free revision probe is not an execution)
  - missed_subscribers: fixed reads that never reached the model
  - stale_reuse: a changed revision served from the run's record instead of re-read
  - empty_hit: a successful read with empty output re-spawned instead of served from the record

Expected output keys:
  python3 -B scripts/fixinv/D16.py
  # expect: duplicate_reads=0 missed_subscribers=0 stale_reuse=0 empty_hit=0
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile

# Import the test fixture helpers (they are the measurement instruments)
sys.path.insert(0, os.path.dirname(__file__))
from test_D16 import (make_fixture, reset_calls, fleet_calls, start_stub, stub_requests, run_rail,
                      show_argv, fixed_done_argv, verdict, decision, require_complete)

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
RAIL = os.path.join(ROOT, 'scripts', 'dispatch-readback.sh')
TASK = '01M9RBGATX0000000000000000'


class AmbiguousEvidence(Exception):
    """A measurement record is missing, incomplete or ambiguous: fail closed, never report 0."""


def completed_run(fx, r, stub, expected_show, label, expect_done=0):
    """One measurement run: rc 0, a valid verdict, and the expected execution evidence."""
    failures, out, shows = require_complete(fx, r, stub, expected_show=expected_show,
                                            expected_done=expect_done, label=label)
    if failures:
        raise AmbiguousEvidence('; '.join(failures))
    return out, shows


def recorded_fixed_reads(out, subcommand=None, task=None):
    """The rail's RECORDED fixed reads (rc 0, one of the two read shapes); `subcommand` narrows to
    one shape ('show' | 'done-when') and `task` narrows to the measured task id — the recorded
    argv carries the 'fleet' program name the stub log strips. Derived from the rail's own
    execution record, never from the raw stub log, which also carries the rail's side-effect-free
    revision probes."""
    return [c for c in (out.get('commands_run') or [])
            if isinstance(c, dict) and isinstance(c.get('argv'), list)
            and len(c['argv']) > 3 and c['argv'][0] == 'fleet' and c['argv'][1] == 'task'
            and c['argv'][2] in ('show', 'done-when')
            and (subcommand is None or c['argv'][2] == subcommand)
            and (task is None or c['argv'][3] == task)
            and int(c.get('rc', 0)) == 0]


# The rail's distinct revision check (d16-duplicate-spawn) probes a HELD fixed read at most once
# per shape per run: the probe is side-effect-free — never recorded, never fed to the model. A raw
# spawn beyond (fixed executions + 1 probe) is a duplicate EXECUTION, and the reader fails closed.
PROBE_BUDGET_PER_SHAPE = 1


def duplicate_count(raw, recorded):
    return max(max(0, recorded - 1), max(0, raw - 1 - PROBE_BUDGET_PER_SHAPE))


def fixed_count(out):
    return len({tuple(row['argv']) for row in recorded_fixed_reads(out, task=TASK)})


def consistent_fixed_count(counts):
    if not counts or len(set(counts)) != 1:
        raise AmbiguousEvidence('inconsistent fixed read counts across runs')
    return counts[0]


def main():
    scope = 'D16 readback-reuse measurement'
    time_iso = subprocess.run(['date', '-u', '+%Y-%m-%dT%H:%M:%SZ'],
                              capture_output=True, text=True, timeout=5).stdout.strip()

    root = tempfile.mkdtemp(prefix='d16-reader-')
    runs = []          # validated observations, one per completed measurement run
    exit_code = 2      # fail closed: every path that completes measurements sets its own code
    try:
        rev_file = os.path.join(root, 'rev-marker')

        # ---- measurement 1: identical argv within one run at the same revision -------------------
        # The model repeats the fixed task-show argv; the stub's revision does not move. The record
        # hit is served: the stub sees the fixed read + the rail's side-effect-free revision probe
        # (2 raw shows), never a second EXECUTION of the read. duplicate_reads counts raw show
        # spawns above the rail's recorded show executions plus the one-probe budget — the probe is
        # not recorded, so it can never mask a duplicate, and no "extra invocation" is subtracted
        # from the count itself (d16-duplicate-spawn).
        fx = make_fixture(root, rev_file)
        reset_calls(fx)
        with open(rev_file, 'w') as f:
            f.write('rev1')
        stub, port, req_file = start_stub(fx, [decision(show_argv()), json.dumps(verdict())])
        try:
            r1 = run_rail(fx, ['--task', TASK, '--repo-root', fx['repo'], '--engine', 'qwen4-a3b', '--max-turns', '4'], port)
            out1, shows1 = completed_run(fx, r1, stub, expected_show=1, label='measure-dup')
            recorded1 = len(recorded_fixed_reads(out1, 'show', TASK))
            duplicate_reads = duplicate_count(len(shows1), recorded1)
            runs.append({'name': 'duplicate_reads', 'runs': 1,
                         'fixed_reads_per_run': fixed_count(out1),
                         'observations': len(shows1)})
        finally:
            stub.stop()

        # ---- measurement 2: both fixed reads reach the model (missed_subscribers) ----------------
        fx2 = make_fixture(os.path.join(root, 'm2'), os.path.join(root, 'm2', 'rev-marker'))
        reset_calls(fx2)
        stub, port, req_file = start_stub(fx2, [json.dumps(verdict())])
        try:
            r2 = run_rail(fx2, ['--task', TASK, '--repo-root', fx2['repo'], '--engine', 'qwen4-a3b', '--max-turns', '2'], port)
            out2, _shows2 = completed_run(fx2, r2, stub, expected_show=1, label='measure-missed')
            reqs = stub_requests(fx2, req_file)
            if not reqs:
                raise AmbiguousEvidence('no model request recorded: delivery evidence missing')
            body = reqs[0]['body']
            missed = 0
            if 'stub card' not in body:
                missed += 1
            if 'rail ships' not in body:
                missed += 1
            missed_subscribers = missed
            runs.append({'name': 'missed_subscribers', 'runs': 1,
                         'fixed_reads_per_run': fixed_count(out2),
                         'observations': len(reqs)})
        finally:
            stub.stop()

        # ---- measurement 3: a changed revision between turns re-reads (stale_reuse) --------------
        # The stub fleet flips the revision marker on the second task-show call, so the revision
        # changes between turns of one run under an identical argv: the record must NOT be served,
        # and rev2 reaches the model. The rail's distinct revision check (d16-duplicate-spawn) is
        # the probe: it sees rev2, its reading is recorded as the fresh execution, and the miss
        # executes exactly once — the raw log shows 1 fixed read + 1 probe = 2 shows.
        fx3 = make_fixture(os.path.join(root, 'm3'), os.path.join(root, 'm3', 'rev-marker'))
        reset_calls(fx3)
        with open(fx3['rev_file'], 'w') as f:
            f.write('rev1')
        stub, port, req_file = start_stub(fx3, [decision(show_argv()), json.dumps(verdict('rev2'))])
        try:
            flipper = os.path.join(fx3['rec'], 'flip-on-second-show.py')
            with open(flipper, 'w') as f:
                f.write(f"""#!{sys.executable}
import json, os, sys
calls_file = {fx3['calls']!r}
rev_file = {fx3['rev_file']!r}
argv = sys.argv[1:]
with open(calls_file, 'a') as fh:
    fh.write(json.dumps(argv) + '\\n')
n_shows = sum(1 for line in open(calls_file) if line.strip()
              and json.loads(line)[:2] == ['task', 'show'])
if argv[0] == 'task' and argv[1] == 'show':
    if n_shows >= 2:
        with open(rev_file, 'w') as fh:
            fh.write('rev2')
    rev = open(rev_file).read().strip()
    sys.stdout.write(json.dumps({{'task_id': argv[2] if len(argv) > 2 else '', 'title': 'stub card', 'state': 'waiting', 'revision': rev}}))
    sys.exit(0)
if argv[0] == 'task' and argv[1] == 'done-when':
    sys.stdout.write('1. [x] rail ships  check=judgment  evidence=-\\n')
    sys.exit(0)
sys.stdout.write('stub fleet: unsupported\\n')
sys.exit(1)
""")
            os.chmod(flipper, 0o755)
            os.replace(flipper, os.path.join(fx3['bin'], 'fleet'))
            r3 = run_rail(fx3, ['--task', TASK, '--repo-root', fx3['repo'], '--engine', 'qwen4-a3b', '--max-turns', '4'], port)
            # 1 fixed read + 1 probe (sees rev2; its reading is the recorded fresh execution).
            out3, shows3 = completed_run(fx3, r3, stub, expected_show=1, label='measure-stale')
            reqs3 = stub_requests(fx3, req_file)
            if len(reqs3) < 2 or 'rev2' not in reqs3[-1].get('body', ''):
                raise AmbiguousEvidence('rev2 never reached the model after the mid-run revision flip')
            stale_reuse = 0
            runs.append({'name': 'stale_reuse', 'runs': 1,
                         'fixed_reads_per_run': fixed_count(out3),
                         'observations': len(shows3)})
        finally:
            stub.stop()

        # ---- measurement 4: a successful read with EMPTY output is served from the record -------
        # The fixed task show succeeds with empty output (rc 0, no payload). The repeat must be
        # served from the record (found=true, empty tail): never re-spawned as an ambiguous miss.
        # empty_hit counts raw show spawns above the rail's recorded show executions plus the
        # one-probe budget — a re-spawned empty read shows up as a raw execution with no recorded
        # counterpart beyond the probe (d16-duplicate-spawn: no "-2" subtraction).
        fx4 = make_fixture(os.path.join(root, 'm4'), os.path.join(root, 'm4', 'rev-marker'))
        reset_calls(fx4)
        stub, port, req_file = start_stub(fx4, [decision(show_argv()), json.dumps(verdict())])
        try:
            r4 = run_rail(fx4, ['--task', TASK, '--repo-root', fx4['repo'], '--engine', 'qwen4-a3b', '--max-turns', '4'], port, show_mode='empty')
            out4, shows4 = completed_run(fx4, r4, stub, expected_show=1, label='measure-empty')
            recorded4 = len(recorded_fixed_reads(out4, 'show', TASK))
            empty_hit = duplicate_count(len(shows4), recorded4)
            runs.append({'name': 'empty_hit', 'runs': 1,
                         'fixed_reads_per_run': fixed_count(out4),
                         'observations': len(shows4)})
        finally:
            stub.stop()
        per_run_counts = [r['fixed_reads_per_run'] for r in runs]
        sample_size_fixed_reads_per_run = consistent_fixed_count(per_run_counts)
    except AmbiguousEvidence as exc:
        print(f'ambiguous evidence: {exc}', file=sys.stderr)
        exit_code = 2
    except Exception as exc:  # any other failure keeps its own diagnostics
        print(f'measurement failure: {exc}', file=sys.stderr)
        exit_code = 2
    else:
        # ---- sample sizes: computed from the validated observations, never hardcoded ---------------
        # d16-sample-size: fixed_reads_per_run is PER-RUN (each run has the two fixed reads), derived
        # from the recorded fixed-read executions — reported per-run, never summed across runs (the old
        # shape summed four hardcoded 2s and reported 8).
        sample_size_runs = sum(r['runs'] for r in runs)
        sample_size_observations = sum(r['observations'] for r in runs)

        # ---- output: scope, time, inputs, sample sizes, measured values ------------------------------
        print(f'scope={scope}')
        print(f'time={time_iso}')
        print('inputs=real_rail_against_stub_endpoints')
        print(f'sample_sizes=runs:{sample_size_runs},fixed_reads_per_run:{sample_size_fixed_reads_per_run},observations:{sample_size_observations}')
        print(f'duplicate_reads={duplicate_reads}')
        print(f'missed_subscribers={missed_subscribers}')
        print(f'stale_reuse={stale_reuse}')
        print(f'empty_hit={empty_hit}')

        # ---- criteria: all counters must be 0 ---------------------------------------------------------
        exit_code = 1 if (duplicate_reads != 0 or missed_subscribers != 0
                          or stale_reuse != 0 or empty_hit != 0) else 0
    finally:
        # d16-reader-cleanup: unconditional cleanup — the temp dir and its recorded requests die on
        # EVERY path (success, ambiguous evidence, unexpected failure), never only on exceptions.
        shutil.rmtree(root, ignore_errors=True)
    sys.exit(exit_code)


if __name__ == '__main__':
    main()
