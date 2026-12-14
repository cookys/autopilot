#!/usr/bin/env python3
"""test_D12.py -- regression for scripts/fixinv/D12.py (D12 · S2: stop backfill into backlogged seats).

S2 scope (PM operating loop): when a lane finishes one ticket, the next one starts within a courier
cycle -- refill is a CONTINUATION of a seat that is working, not a dump into a seat that is stuck.
D12 turns that into a reading: for every seat, compare the recent assignments (dispatch manifests in
the runs dir, `dispatch.started`) with the seat's capacity at assignment time (`fleet patrol floor`
seat state + the hub's running/queued rows). A seat whose recent assignments outnumber its
startable work is BACKLOGGED -- the refill kept pouring into it -- and those assignments are
backlogged_inflow. Criterion: backlogged_inflow == 0.

Every case drives D12 through stubs: AUTOPILOT_FLEET_BIN is a shell stub answering `patrol floor`
and `tasks`, the runs dir is a throwaway directory of synthetic manifests, and the state dir is a
throwaway directory (the tests never touch the real ~/.autopilot or the real courier). The stub
rows are test fixtures and are never live proof; D12 itself refuses to count a fixture run as a
pass (--expect backlogged_inflow=0 on a fixture read is an evidence failure).
"""

import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
D12 = os.path.join(HERE, 'D12.py')

STUB = r'''#!/bin/sh
# Test stub for the fleet CLI. Reads $FLEET_STUB_* inputs, writes JSON, exits with $FLEET_STUB_RC.
case "$1 $2" in
  "patrol floor")
    cat "$FLEET_STUB_FLOOR" 2>/dev/null
    exit "${FLEET_STUB_RC:-0}"
    ;;
  "tasks --all")
    cat "$FLEET_STUB_TASKS" 2>/dev/null
    exit "${FLEET_STUB_RC:-0}"
    ;;
esac
echo "stub: unhandled fleet args: $*" >&2
exit 9
'''


def write(path, text):
    with open(path, 'w', encoding='utf-8') as fh:
        fh.write(text)


class D12Case(unittest.TestCase):
    def setUp(self):
        self.scratch = tempfile.mkdtemp(prefix='d12-test-')
        self.addCleanup(shutil.rmtree, self.scratch, True)
        self.home = os.path.join(self.scratch, 'home')
        os.makedirs(self.home)
        self.runs = os.path.join(self.scratch, 'runs')
        os.makedirs(self.runs)
        self.state = os.path.join(self.scratch, 'state')
        os.makedirs(self.state)

        self.stub = os.path.join(self.scratch, 'fleet-stub.sh')
        write(self.stub, STUB)
        os.chmod(self.stub, 0o755)

    def manifest(self, name, run_id, started_at, fleet_task=None, lane=None, role='implementer'):
        m = {
            'schema': 1, 'run_id': run_id, 'role': role, 'runner': 'cc-shim', 'model': 'm',
            'started_at': started_at, 'started_epoch': 1797242382,
            'fleet_task': fleet_task, 'lane': lane, 'pool': None, 'commit': None,
        }
        write(os.path.join(self.runs, name), json.dumps(m))

    def seats_file(self, seats):
        path = os.path.join(self.scratch, 'floor.json')
        write(path, json.dumps({'seats': seats}))
        return path

    def tasks_file(self, rows):
        path = os.path.join(self.scratch, 'tasks.json')
        write(path, json.dumps(rows))
        return path

    def run_d12(self, seats, tasks, expect=None, extra=None):
        env = dict(os.environ)
        env['HOME'] = self.home
        env['TMPDIR'] = self.home
        env['AUTOPILOT_FLEET_BIN'] = self.stub
        env['AUTOPILOT_FLEET_FLOOR_JSON'] = self.seats_file(seats)
        env['AUTOPILOT_FLEET_TASKS_JSON'] = self.tasks_file(tasks)
        env['AUTOPILOT_DISPATCH_RUNS_DIR'] = self.runs
        env['AUTOPILOT_STATE_DIR'] = self.state
        env.pop('FLEET_ADDRESS', None)
        cmd = [sys.executable, '-B', D12]
        if expect:
            cmd += ['--expect', expect]
        cmd += (extra or [])
        return subprocess.run(cmd, capture_output=True, text=True, env=env)

    # --- the counterexample -------------------------------------------------
    def test_backlog_on_a_blocked_seat_is_detected(self):
        """Regression (counterexample): seat-b received a recent assignment while the floor
        shows it capped (no startable work). That assignment is backfill poured into a
        backlogged seat and the reading must count it, not wave it through. seat-a is the
        free seat of the same reading: its assignment is startable work and stays at 0.
        Attribution runs through the hub row: the assignment's fleet task is owned by seat-b."""
        seats = [
            {'seat': 'seat-a', 'queued': 1, 'startable': 1, 'startable_tasks': [
                {'task_id': '01M9SX2R5YMT7FYCQQ1T9T03NR', 'title': 'free'}]},
            {'seat': 'seat-b', 'queued': 2, 'startable': 0, 'capped': 'budget',
             'startable_tasks': []},
        ]
        tasks = [
            {'task_id': '01M9SX2R5YMT7FYCQQ1T9T03NR', 'state': 'running',
             'assignee_addr': 'ns/courier/seat-a', 'ball_holder': ''},
            {'task_id': '01M9SX2R5YMT7FYCQQ1T9T03NS', 'state': 'running',
             'assignee_addr': 'ns/courier/seat-b', 'ball_holder': ''},
        ]
        self.manifest('hetero-1797242382-1.manifest.json', 'r-seatb',
                      '2026-12-14T09:00:00Z', fleet_task='01M9SX2R5YMT7FYCQQ1T9T03NS')
        self.manifest('hetero-1797242382-2.manifest.json', 'r-seata',
                      '2026-12-14T09:01:00Z', fleet_task='01M9SX2R5YMT7FYCQQ1T9T03NR')
        r = self.run_d12(seats, tasks)  # the criterion on: inflow 1 must fail it (exit 1)
        self.assertEqual(r.returncode, 1,
                         'backlog on a capped seat went uncounted:\nstdout=%s\nstderr=%s'
                         % (r.stdout, r.stderr))
        self.assertIn('backlogged_inflow=1', r.stdout)
        self.assertIn('seat=seat-b', r.stdout)
        self.assertIn('r-seatb', r.stdout)
        self.assertIn('unmet', r.stderr.lower())

    def test_free_seat_assignment_is_not_backlog(self):
        """The positive control: seat-a is free (startable >= running), its assignment counts
        as startable work, inflow stays 0."""
        seats = [
            {'seat': 'seat-a', 'queued': 1, 'startable': 1, 'startable_tasks': [
                {'task_id': '01M9SX2R5YMT7FYCQQ1T9T03NR', 'title': 'free'}]},
        ]
        tasks = [{'task_id': '01M9SX2R5YMT7FYCQQ1T9T03NR', 'state': 'running',
                  'assignee_addr': 'ns/courier/seat-a', 'ball_holder': ''}]
        self.manifest('hetero-1797242382-1.manifest.json', 'r1',
                      '2026-12-14T09:00:00Z', fleet_task='01M9SX2R5YMT7FYCQQ1T9T03NR')
        r = self.run_d12(seats, tasks)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn('backlogged_inflow=0', r.stdout)
        self.assertIn('sample_size=1', r.stdout)

    def test_blocked_seat_without_recent_assignments_is_zero(self):
        """A backlogged seat nobody assigned recently contributes 0: the criterion is about
        INFLOW (recent assignments), not about the seat's state alone."""
        seats = [
            {'seat': 'seat-b', 'queued': 2, 'startable': 0, 'capped': 'budget',
             'startable_tasks': []},
        ]
        r = self.run_d12(seats, [], extra=['--no-criterion'])
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn('backlogged_inflow=0', r.stdout)
        self.assertIn('backlogged_seats=1', r.stdout)

    # --- missing / incomplete / ambiguous evidence ---------------------------
    def test_missing_floor_read_fails_on_evidence(self):
        """No floor document at all is missing evidence: exit 2, never a silent zero."""
        path = os.path.join(self.scratch, 'absent.json')
        env = dict(os.environ)
        env['HOME'] = self.home
        env['TMPDIR'] = self.home
        env['AUTOPILOT_FLEET_BIN'] = self.stub
        env['AUTOPILOT_FLEET_FLOOR_JSON'] = path
        env['AUTOPILOT_FLEET_TASKS_JSON'] = self.tasks_file([])
        env['AUTOPILOT_DISPATCH_RUNS_DIR'] = self.runs
        env['AUTOPILOT_STATE_DIR'] = self.state
        r = subprocess.run([sys.executable, '-B', D12, '--expect', 'backlogged_inflow=0'],
                           capture_output=True, text=True, env=env)
        self.assertEqual(r.returncode, 2)
        self.assertIn('missing', r.stderr.lower())

    def test_missing_fleet_binary_fails_on_evidence(self):
        """A run must read the live floor; without a fleet binary and without a fixture the
        evidence is missing and the run exits 2."""
        env = dict(os.environ)
        env['HOME'] = self.home
        env['TMPDIR'] = self.home
        env.pop('AUTOPILOT_FLEET_BIN', None)
        env.pop('AUTOPILOT_FLEET_FLOOR_JSON', None)
        env['PATH'] = os.path.join(self.scratch, 'empty-bin')
        os.makedirs(env['PATH'], exist_ok=True)
        r = subprocess.run([sys.executable, '-B', D12, '--expect', 'backlogged_inflow=0'],
                           capture_output=True, text=True, env=env)
        self.assertNotEqual(r.returncode, 0)
        self.assertIn('missing', r.stderr.lower())

    def test_ambiguous_seat_address_is_evidence_failure(self):
        """One manifest lane naming seat-a while its fleet task is owned by seat-b is
        ambiguous evidence: the run fails (exit 2), the seat is never guessed."""
        seats = [
            {'seat': 'seat-a', 'queued': 1, 'startable': 1, 'startable_tasks': []},
            {'seat': 'seat-b', 'queued': 1, 'startable': 1, 'startable_tasks': []},
        ]
        tasks = [{'task_id': '01M9SX2R5YMT7FYCQQ1T9T03NR', 'state': 'running',
                  'assignee_addr': 'ns/courier/seat-b', 'ball_holder': ''}]
        self.manifest('r1.manifest.json', 'r1', '2026-12-14T09:00:00Z',
                      fleet_task='01M9SX2R5YMT7FYCQQ1T9T03NR', lane='seat-a')
        r = self.run_d12(seats, tasks, extra=['--no-criterion'])
        self.assertEqual(r.returncode, 2)
        self.assertIn('ambiguous', r.stderr.lower())

    def test_fixture_run_is_never_live_proof(self):
        """An --expect request against a fixture read is refused: the reading is printed,
        but a fixture can never satisfy the live criterion (here it would be 0)."""
        seats = [{'seat': 'seat-a', 'queued': 0, 'startable': 0, 'startable_tasks': []}]
        self.manifest('r1.manifest.json', 'r1', '2026-12-14T09:00:00Z',
                      fleet_task='01M9SX2R5YMT7FYCQQ1T9T03NR', lane='seat-a')
        r = self.run_d12(seats, [{'task_id': '01M9SX2R5YMT7FYCQQ1T9T03NR', 'state': 'running',
                                  'assignee_addr': 'ns/courier/seat-a', 'ball_holder': ''}],
                         expect='backlogged_inflow=0')
        self.assertNotEqual(r.returncode, 0)
        self.assertIn('live evidence missing', r.stderr.lower())

    def test_unattributable_manifest_is_pending_not_dropped(self):
        """A manifest with no fleet task and no seat attribution is missing evidence for
        attribution: it is reported as pending, and when it is the only assignment the run
        exits 2 instead of printing a hollow zero."""
        seats = [{'seat': 'seat-a', 'queued': 0, 'startable': 0, 'startable_tasks': []}]
        self.manifest('r1.manifest.json', 'r1', '2026-12-14T09:00:00Z')  # no fleet_task, no lane
        r = self.run_d12(seats, [])
        self.assertEqual(r.returncode, 2)
        self.assertIn('pending', r.stderr.lower())
        self.assertIn('pending=1', r.stdout)


if __name__ == '__main__':
    unittest.main(verbosity=2)