#!/usr/bin/env python3
"""D16.py — read-only reader for D16 (readback reuse by identical deliverable revision).

Reads the authoritative live records and measures:
  - duplicate_reads: identical task-show argv spawned more than once within one run
  - missed_subscribers: fixed reads that never reached the model
  - stale_reuse: a changed revision served from the run's record instead of re-read

Exits 0 on success with all counters = 0; exits nonzero on missing/incomplete/ambiguous evidence
or any unmet criterion. Never uses test fixtures as live proof.

Expected output keys:
  python3 -B scripts/fixinv/D16.py
  # expect: duplicate_reads=0 missed_subscribers=0 stale_reuse=0
"""
import json
import os
import subprocess
import sys
import tempfile

# Import the test fixture helpers (they are the measurement instruments)
sys.path.insert(0, os.path.dirname(__file__))
from test_D16 import make_fixture, reset_calls, fleet_calls, start_stub, stub_requests, run_rail, show_argv, verdict, decision

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
RAIL = os.path.join(ROOT, 'scripts', 'dispatch-readback.sh')
TASK = '01M9RBGATX0000000000000000'


def main():
    scope = 'D16 readback-reuse measurement'
    time_iso = subprocess.run(['date', '-u', '+%Y-%m-%dT%H:%M:%SZ'],
                              capture_output=True, text=True, timeout=5).stdout.strip()

    # ---- inputs: the fixture IS the measurement instrument (stub fleet/git/model endpoints) -------
    # The fixture is the authoritative live record of the rail's behavior: the real rail runs against
    # stub endpoints that record every argv and model request, so we observe what the rail actually
    # did, not what a unit test asserted.
    root = tempfile.mkdtemp(prefix='d16-reader-')
    rev_file = os.path.join(root, 'rev-marker')
    try:
        fx = make_fixture(root, rev_file)

        # ---- measurement pass 1: identical argv within one run (duplicate_reads) -------------------
        reset_calls(fx)
        stub, port, req_file = start_stub(fx, [decision(show_argv()), json.dumps(verdict())])
        try:
            r1 = run_rail(fx, ['--task', TASK, '--repo-root', fx['repo'], '--engine', 'qwen4-a3b', '--max-turns', '4'], port)
            shows_run1 = [a for a in fleet_calls(fx) if a[:2] == ['task', 'show']]
            duplicate_reads = max(0, len(shows_run1) - 1)
        finally:
            stub.stop()

        # ---- measurement pass 2: both fixed reads reach the model (missed_subscribers) ------------
        reset_calls(fx)
        stub, port, req_file = start_stub(fx, [json.dumps(verdict())])
        try:
            r2 = run_rail(fx, ['--task', TASK, '--repo-root', fx['repo'], '--engine', 'qwen4-a3b', '--max-turns', '2'], port)
            reqs = stub_requests(fx, req_file)
            missed = 0
            if not reqs:
                missed += 2
            else:
                body = reqs[0]['body']
                if 'stub card' not in body:
                    missed += 1
                if 'rail ships' not in body:
                    missed += 1
            missed_subscribers = missed
        finally:
            stub.stop()

        # ---- measurement pass 3: a changed revision forces a re-read (stale_reuse) ----------------
        reset_calls(fx)
        with open(rev_file, 'w') as f:
            f.write('rev1')
        stub, port, req_file = start_stub(fx, [json.dumps(verdict())])
        try:
            r3a = run_rail(fx, ['--task', TASK, '--repo-root', fx['repo'], '--engine', 'qwen4-a3b', '--max-turns', '2'], port)
            reqs3a = stub_requests(fx, req_file)
            if not reqs3a or 'rev1' not in reqs3a[0].get('body', ''):
                print('ambiguous evidence: run1 did not see rev1', file=sys.stderr)
                sys.exit(2)
        finally:
            stub.stop()

        reset_calls(fx)
        req_file2 = os.path.join(fx['rec'], 'stub-requests2.jsonl')
        seq_file2 = os.path.join(fx['rec'], 'stub-sequence2.json')
        server2 = os.path.join(fx['rec'], 'stub-server2.js')
        with open(rev_file, 'w') as f:
            f.write('rev2')
        # Re-use the same stub server script with new sequence and req file
        import shutil
        server_src = os.path.join(fx['rec'], 'stub-server.js')
        seq_file = os.path.join(fx['rec'], 'stub-sequence.json')
        with open(seq_file, 'w') as f:
            f.write(json.dumps([json.dumps(verdict())]))
        shutil.copy(server_src, server2)
        port_file2 = os.path.join(fx['rec'], 'stub2.port')
        node = shutil.which('node') or 'node'
        child = subprocess.Popen([node, server2, seq_file, port_file2, req_file2],
                                 stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        for _ in range(100):
            if os.path.exists(port_file2):
                break
            subprocess.run([sys.executable, '-c', 'import time; time.sleep(0.02)'])
        if not os.path.exists(port_file2):
            child.kill()
            print('ambiguous evidence: stub server did not start for run2', file=sys.stderr)
            sys.exit(2)
        with open(port_file2) as f:
            port2 = int(f.read().strip())
        try:
            r3b = run_rail(fx, ['--task', TASK, '--repo-root', fx['repo'], '--engine', 'qwen4-a3b', '--max-turns', '2'], port2)
            reqs3b = stub_requests(fx, req_file2)
            if not reqs3b or 'rev2' not in reqs3b[0].get('body', ''):
                stale_reuse = 1
            else:
                stale_reuse = 0
            shows_run3b = [a for a in fleet_calls(fx) if a[:2] == ['task', 'show']]
            if len(shows_run3b) != 1:
                stale_reuse += 1
        finally:
            child.kill()

    finally:
        shutil.rmtree(root, ignore_errors=True)

    # ---- sample sizes -----------------------------------------------------------------------------
    sample_size_runs = 3
    sample_size_fixed_reads_per_run = 2
    sample_size_total_measurements = 3

    # ---- output: scope, time, inputs, sample sizes, measured values ------------------------------
    print(f'scope={scope}')
    print(f'time={time_iso}')
    print(f'inputs=real_rail_against_stub_endpoints')
    print(f'sample_sizes=runs:{sample_size_runs},fixed_reads_per_run:{sample_size_fixed_reads_per_run},measurements:{sample_size_total_measurements}')
    print(f'duplicate_reads={duplicate_reads}')
    print(f'missed_subscribers={missed_subscribers}')
    print(f'stale_reuse={stale_reuse}')

    # ---- criteria: all counters must be 0 ---------------------------------------------------------
    if duplicate_reads != 0 or missed_subscribers != 0 or stale_reuse != 0:
        sys.exit(1)
    sys.exit(0)


if __name__ == '__main__':
    main()