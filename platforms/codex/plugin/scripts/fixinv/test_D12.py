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
and `tasks` from $FLEET_STUB_FLOOR / $FLEET_STUB_TASKS, the runs dir is a throwaway directory of
synthetic manifests stamped RELATIVE TO THE TEST CLOCK (a fixed calendar stamp expires against the
rolling window and would fail the reading independently of the implementation), and the state dir
is a throwaway directory (the tests never touch the real ~/.autopilot or the real courier). The
stub rows are test fixtures and are never live proof; D12 itself refuses to count a fixture run as
a pass (--expect backlogged_inflow=0 on a fixture read is an evidence failure), so the measurement
controls supply the stub inputs and keep the fixture overrides clear, and only the provenance test
explicitly asks for fixture mode.
"""

import datetime as _dt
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


def stamp(offset_s):
    """An RFC3339 UTC manifest stamp `offset_s` seconds before NOW, relative to the test clock:
    the window filter is rolling, so a fixed calendar stamp expires and the control fails on its
    own schedule. offset_s must be >= 0 (the window upper bound is the captured observation
    time); seconds are truncated so the stamp is never in the future."""
    return (_dt.datetime.now(_dt.timezone.utc)
            - _dt.timedelta(seconds=offset_s)).replace(microsecond=0).strftime('%Y-%m-%dT%H:%M:%SZ')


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

        # The reading's repository: a real git repo, so repo_identity resolves (the manifest
        # identity convention is `git-common-dir:<canonical common dir>`). Without it D12 fails
        # closed on an unresolved identity -- a shared runs dir must never supply another
        # project's assignments.
        self.repo = os.path.join(self.scratch, 'repo')
        os.makedirs(self.repo)
        for cmd in (['git', 'init', '-q', self.repo],
                    ['git', '-C', self.repo, 'config', 'user.email', 't@example.invalid'],
                    ['git', '-C', self.repo, 'config', 'user.name', 't']):
            subprocess.run(cmd, capture_output=True, check=True)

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

    def run_d12(self, seats, tasks, expect=None, extra=None, fixture=False):
        """Run D12. The DEFAULT (fixture=False) supplies the rows through the fleet stub
        (FLEET_STUB_FLOOR / FLEET_STUB_TASKS) with the fixture overrides cleared, so every
        measurement control exercises the live stub read: with both overrides set the fleet
        stub is bypassed entirely and a broken live read would leave the controls green.
        fixture=True routes the same rows through the file fixtures (provenance=fixture-file)
        and is reserved for the provenance test, which asks for fixture mode explicitly."""
        env = dict(os.environ)
        env['HOME'] = self.home
        env['TMPDIR'] = self.home
        env['AUTOPILOT_FLEET_BIN'] = self.stub
        if fixture:
            env['AUTOPILOT_FLEET_FLOOR_JSON'] = self.seats_file(seats)
            env['AUTOPILOT_FLEET_TASKS_JSON'] = self.tasks_file(tasks)
        else:
            env['AUTOPILOT_FLEET_FLOOR_JSON'] = ''
            env['AUTOPILOT_FLEET_TASKS_JSON'] = ''
            write(os.path.join(self.scratch, 'stub-floor.json'), json.dumps({'seats': seats}))
            write(os.path.join(self.scratch, 'stub-tasks.json'), json.dumps(tasks))
            env['FLEET_STUB_FLOOR'] = os.path.join(self.scratch, 'stub-floor.json')
            env['FLEET_STUB_TASKS'] = os.path.join(self.scratch, 'stub-tasks.json')
        env['AUTOPILOT_DISPATCH_RUNS_DIR'] = self.runs
        env['AUTOPILOT_STATE_DIR'] = self.state
        env.pop('FLEET_ADDRESS', None)
        cmd = [sys.executable, '-B', D12, '--repo', self.repo]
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
        Attribution runs through the hub row: the assignment's fleet task is owned by seat-b.

        Negative control: seat-b's startable_tasks is NON-EMPTY here, so removing the capped
        check would leave the seat startable (the listed row has no hub counterpart and counts
        as startable) and this counterexample would go green. An empty startable_tasks list
        would mask the guard: backlog would be read from the empty list alone, whatever the
        capped flag says."""
        seats = [
            {'seat': 'seat-a', 'queued': 1, 'startable': 1, 'startable_tasks': [
                {'task_id': '01M9SX2R5YMT7FYCQQ1T9T03NR', 'title': 'free'}]},
            {'seat': 'seat-b', 'queued': 2, 'startable': 0, 'capped': 'budget',
             'startable_tasks': [{'task_id': '01M9SX2R5YMT7FYCQQ1T9T03NT', 'title': 'held'}]},
        ]
        tasks = [
            {'task_id': '01M9SX2R5YMT7FYCQQ1T9T03NR', 'state': 'running',
             'assignee_addr': 'ns/courier/seat-a', 'ball_holder': ''},
            {'task_id': '01M9SX2R5YMT7FYCQQ1T9T03NS', 'state': 'running',
             'assignee_addr': 'ns/courier/seat-b', 'ball_holder': ''},
            {'task_id': '01M9SX2R5YMT7FYCQQ1T9T03NT', 'state': 'running',
             'assignee_addr': 'ns/courier/seat-b', 'ball_holder': ''},
        ]
        self.manifest('hetero-01M9SX2R5YMT7FYCQQ1T9T03NS-1.manifest.json', 'r-seatb',
                      stamp(120), fleet_task='01M9SX2R5YMT7FYCQQ1T9T03NS')
        self.manifest('hetero-01M9SX2R5YMT7FYCQQ1T9T03NS-2.manifest.json', 'r-seata',
                      stamp(60), fleet_task='01M9SX2R5YMT7FYCQQ1T9T03NR')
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
        self.manifest('hetero-01M9SX2R5YMT7FYCQQ1T9T03NS-1.manifest.json', 'r1',
                      stamp(120), fleet_task='01M9SX2R5YMT7FYCQQ1T9T03NR')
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

    def test_duplicate_assignment_to_one_seat_counts_one_assigned_seat(self):
        """assigned_backlogged counts SEATS, backlogged_inflow counts ASSIGNMENTS: two
        assignments into the same blocked seat report assigned_backlogged=1 and
        backlogged_inflow=2 (the output contract's unit per field)."""
        seats = [
            {'seat': 'seat-b', 'queued': 2, 'startable': 0, 'capped': 'budget',
             'startable_tasks': []},
        ]
        tasks = [
            {'task_id': '01M9SX2R5YMT7FYCQQ1T9T03NS', 'state': 'running',
             'assignee_addr': 'ns/courier/seat-b', 'ball_holder': ''},
        ]
        self.manifest('hetero-01M9SX2R5YMT7FYCQQ1T9T03NS-1.manifest.json', 'r1', stamp(120),
                      fleet_task='01M9SX2R5YMT7FYCQQ1T9T03NS')
        self.manifest('hetero-01M9SX2R5YMT7FYCQQ1T9T03NS-2.manifest.json', 'r2', stamp(60),
                      fleet_task='01M9SX2R5YMT7FYCQQ1T9T03NS')
        r = self.run_d12(seats, tasks, extra=['--no-criterion'])
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn('assigned_backlogged=1', r.stdout)
        self.assertIn('backlogged_inflow=2', r.stdout)

    def test_short_seat_names_resolve_through_full_addresses(self):
        """The backlog set holds SHORT names while attribution arrives as full floor addresses
        and courier-pathed hub owners: `ns/courier/seat-b` assigned through seat-b must be
        measured with its real inflow, not zero. A generation-suffixed owner
        (ns/courier/seat-b@gen) resolves to the same seat."""
        seats = [
            {'seat': 'ns/courier/seat-b', 'queued': 2, 'startable': 0, 'capped': 'budget',
             'startable_tasks': []},
        ]
        tasks = [
            {'task_id': '01M9SX2R5YMT7FYCQQ1T9T03NS', 'state': 'running',
             'assignee_addr': 'ns/courier/seat-b@gen9', 'ball_holder': ''},
        ]
        self.manifest('hetero-01M9SX2R5YMT7FYCQQ1T9T03NS-1.manifest.json', 'r1', stamp(120),
                      fleet_task='01M9SX2R5YMT7FYCQQ1T9T03NS')
        r = self.run_d12(seats, tasks)
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn('backlogged_inflow=1', r.stdout)
        self.assertIn('seat=seat-b', r.stdout)

    def test_pathed_lane_with_generation_suffix_resolves_to_its_seat(self):
        """Regression (negative control for lane normalization): a manifest whose lane is a
        courier-pathed, generation-suffixed address (`ns/courier/seat-b@gen9`) and whose fleet
        task has NO hub row must still attribute to seat-b: the lane lookup and the recorded
        claim run through the same path/generation normalization the floor seats and hub owners
        get, resolving to the seat's SHORT name. Without it the raw lane misses the seat index,
        the manifest stays pending, and alongside a measured clean assignment the reading prints
        a FALSE ZERO inflow (exit 0 instead of the criterion failure)."""
        seats = [
            {'seat': 'seat-a', 'queued': 1, 'startable': 1, 'startable_tasks': [
                {'task_id': '01M9SX2R5YMT7FYCQQ1T9T03NR', 'title': 'free'}]},
            {'seat': 'seat-b', 'queued': 2, 'startable': 0, 'capped': 'budget',
             'startable_tasks': []},
        ]
        self.manifest('hetero-01M9SX2R5YMT7FYCQQ1T9T03NS-1.manifest.json', 'r-pathed',
                      stamp(120), lane='ns/courier/seat-b@gen9')  # no fleet_task, no hub row
        self.manifest('hetero-01M9SX2R5YMT7FYCQQ1T9T03NR-1.manifest.json', 'r-clean',
                      stamp(60), lane='seat-a')
        r = self.run_d12(seats, [])
        self.assertEqual(r.returncode, 1,
                         'pathed lane went unattributed and the inflow read as a false zero:\n'
                         'stdout=%s\nstderr=%s' % (r.stdout, r.stderr))
        self.assertIn('backlogged_inflow=1', r.stdout)
        self.assertIn('seat=seat-b', r.stdout)
        self.assertIn('r-pathed', r.stdout)
        self.assertIn('pending=0', r.stdout)

    def test_duplicate_short_names_are_ambiguous_evidence(self):
        """Two floor seats sharing one short name (different couriers, same member) cannot be
        told apart: the collision is ambiguous evidence (exit 2), never a silent overwrite."""
        seats = [
            {'seat': 'ns1/courier/seat-b', 'queued': 1, 'startable': 1, 'startable_tasks': []},
            {'seat': 'ns2/courier/seat-b', 'queued': 1, 'startable': 1, 'startable_tasks': []},
        ]
        r = self.run_d12(seats, [], extra=['--no-criterion'])
        self.assertEqual(r.returncode, 2)
        self.assertIn('ambiguous', r.stderr.lower())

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
        r = subprocess.run([sys.executable, '-B', D12, '--repo', self.repo,
                            '--expect', 'backlogged_inflow=0'],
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
        r = subprocess.run([sys.executable, '-B', D12, '--repo', self.repo,
                            '--expect', 'backlogged_inflow=0'],
                           capture_output=True, text=True, env=env)
        self.assertNotEqual(r.returncode, 0)
        self.assertIn('missing', r.stderr.lower())

    def test_error_object_floor_is_incomplete_evidence(self):
        """A floor document that is an error object (or an explicitly incomplete envelope) is
        incomplete evidence: exit 2, never a clean zero reading."""
        for doc in ('{"error": "courier unavailable"}',
                    '{"seats": [], "complete": false}',
                    '{"error": "partial", "seats": [{"seat": "seat-a", "startable": 1}]}'):
            with self.subTest(doc=doc):
                path = os.path.join(self.scratch, 'bad-floor.json')
                write(path, doc)
                env = dict(os.environ)
                env['HOME'] = self.home
                env['TMPDIR'] = self.home
                env['AUTOPILOT_FLEET_BIN'] = self.stub
                env['AUTOPILOT_FLEET_FLOOR_JSON'] = path
                env['AUTOPILOT_FLEET_TASKS_JSON'] = self.tasks_file([])
                env['AUTOPILOT_DISPATCH_RUNS_DIR'] = self.runs
                env['AUTOPILOT_STATE_DIR'] = self.state
                r = subprocess.run([sys.executable, '-B', D12, '--repo', self.repo,
                                    '--expect', 'backlogged_inflow=0'],
                                   capture_output=True, text=True, env=env)
                self.assertEqual(r.returncode, 2, 'accepted incomplete floor %s:\n%s' % (doc, r.stderr))
                self.assertIn('incomplete', r.stderr.lower())

    def test_malformed_courier_entry_is_incomplete_evidence(self):
        """The older {couriers:[{seats}]} envelope with a malformed entry (no seats array, a
        seat row without a name) is incomplete evidence: exit 2."""
        for doc in ('{"couriers": [{"seats": "not-a-list"}]}',
                    '{"couriers": [{"seats": [{"seat": ""}]}]}',
                    '{"couriers": [{"courier": "c"}]}'):
            with self.subTest(doc=doc):
                path = os.path.join(self.scratch, 'bad-floor.json')
                write(path, doc)
                env = dict(os.environ)
                env['HOME'] = self.home
                env['TMPDIR'] = self.home
                env['AUTOPILOT_FLEET_BIN'] = self.stub
                env['AUTOPILOT_FLEET_FLOOR_JSON'] = path
                env['AUTOPILOT_FLEET_TASKS_JSON'] = self.tasks_file([])
                env['AUTOPILOT_DISPATCH_RUNS_DIR'] = self.runs
                env['AUTOPILOT_STATE_DIR'] = self.state
                r = subprocess.run([sys.executable, '-B', D12, '--repo', self.repo,
                                    '--expect', 'backlogged_inflow=0'],
                                   capture_output=True, text=True, env=env)
                self.assertEqual(r.returncode, 2, 'accepted malformed floor %s:\n%s' % (doc, r.stderr))

    def test_incomplete_courier_entry_is_incomplete_evidence(self):
        """Regression (negative control for courier completeness): a legacy {couriers:[...]}
        entry that ITSELF carries complete:false or error:"partial" alongside a valid seats
        array is incomplete floor evidence: the run exits 2 before consuming its seats.
        --no-criterion keeps the fixture-provenance --expect refusal out of the picture, so
        exit 2 can only come from the courier check (before the fix this read completes clean
        and exits 0)."""
        for doc in ('{"couriers": [{"complete": false, "seats": [{"seat": "seat-a", "startable": 1}]}]}',
                    '{"couriers": [{"error": "partial", "seats": [{"seat": "seat-a", "startable": 1}]}]}'):
            with self.subTest(doc=doc):
                path = os.path.join(self.scratch, 'bad-courier-floor.json')
                write(path, doc)
                env = dict(os.environ)
                env['HOME'] = self.home
                env['TMPDIR'] = self.home
                env['AUTOPILOT_FLEET_BIN'] = self.stub
                env['AUTOPILOT_FLEET_FLOOR_JSON'] = path
                env['AUTOPILOT_FLEET_TASKS_JSON'] = self.tasks_file([])
                env['AUTOPILOT_DISPATCH_RUNS_DIR'] = self.runs
                env['AUTOPILOT_STATE_DIR'] = self.state
                r = subprocess.run([sys.executable, '-B', D12, '--repo', self.repo,
                                    '--no-criterion'],
                                   capture_output=True, text=True, env=env)
                self.assertEqual(r.returncode, 2,
                                 'accepted incomplete courier %s:\nstdout=%s\nstderr=%s'
                                 % (doc, r.stdout, r.stderr))
                self.assertIn('incomplete', r.stderr.lower())

    def test_seat_without_capacity_signal_fails_on_evidence(self):
        """A named seat carrying no capacity signal at all (no capped, stale, startable_tasks
        or startable) cannot be judged: counting it as measured and clean would fail open.
        Exit 2, naming the seat."""
        seats = [{'seat': 'seat-a', 'queued': 3}]
        self.manifest('hetero-01M9SX2R5YMT7FYCQQ1T9T03NS-1.manifest.json', 'r1', stamp(120), lane='seat-a')
        r = self.run_d12(seats, [])
        self.assertEqual(r.returncode, 2, r.stdout + r.stderr)
        self.assertIn('capacity evidence', r.stderr.lower())

    def test_boolean_startable_is_not_capacity_evidence(self):
        """Regression (negative control for boolean-as-count): JSON `startable:true` is a
        BOOLEAN, not an integer capacity count -- Python booleans subclass int, so an
        isinstance check accepts it and the seat's assignment counts as measured and clean
        despite missing integer capacity evidence. The seat carries no capacity signal: exit 2.
        Before the fix this read passes validation, judges the seat clean, and exits 0."""
        seats = [{'seat': 'seat-a', 'queued': 1, 'startable': True}]
        self.manifest('hetero-01M9SX2R5YMT7FYCQQ1T9T03NS-1.manifest.json', 'r1', stamp(120),
                      lane='seat-a')
        r = self.run_d12(seats, [])
        self.assertEqual(r.returncode, 2,
                         'boolean startable passed as capacity evidence:\n'
                         'stdout=%s\nstderr=%s' % (r.stdout, r.stderr))
        self.assertIn('capacity evidence', r.stderr.lower())

    def test_ambiguous_seat_address_is_evidence_failure(self):
        """One manifest lane naming seat-a while its fleet task is owned by seat-b is
        ambiguous evidence: the run fails (exit 2), the seat is never guessed."""
        seats = [
            {'seat': 'seat-a', 'queued': 1, 'startable': 1, 'startable_tasks': []},
            {'seat': 'seat-b', 'queued': 1, 'startable': 1, 'startable_tasks': []},
        ]
        tasks = [{'task_id': '01M9SX2R5YMT7FYCQQ1T9T03NR', 'state': 'running',
                  'assignee_addr': 'ns/courier/seat-b', 'ball_holder': ''}]
        self.manifest('r1.manifest.json', 'r1', stamp(120),
                      fleet_task='01M9SX2R5YMT7FYCQQ1T9T03NR', lane='seat-a')
        r = self.run_d12(seats, tasks, extra=['--no-criterion'])
        self.assertEqual(r.returncode, 2)
        self.assertIn('ambiguous', r.stderr.lower())

    def test_fixture_run_is_never_live_proof(self):
        """An --expect request against a fixture read is refused: the reading is printed,
        but a fixture can never satisfy the live criterion (here it would be 0). The seat
        carries a genuinely clean reading (startable work, not backlog) so the refusal is the
        ONLY thing standing between this case and a pass -- a masked negative control would
        let the criterion fail for the wrong reason."""
        seats = [{'seat': 'seat-a', 'queued': 1, 'startable': 1, 'startable_tasks': [
            {'task_id': '01M9SX2R5YMT7FYCQQ1T9T03NR', 'title': 'free'}]}]
        self.manifest('r1.manifest.json', 'r1', stamp(120),
                      fleet_task='01M9SX2R5YMT7FYCQQ1T9T03NR', lane='seat-a')
        r = self.run_d12(seats, [{'task_id': '01M9SX2R5YMT7FYCQQ1T9T03NR', 'state': 'running',
                                  'assignee_addr': 'ns/courier/seat-a', 'ball_holder': ''}],
                         expect='backlogged_inflow=0', fixture=True)
        self.assertNotEqual(r.returncode, 0)
        self.assertIn('live evidence missing', r.stderr.lower())

    def test_unattributable_manifest_is_pending_not_dropped(self):
        """A manifest with no fleet task and no seat attribution is missing evidence for
        attribution: it is reported as pending, and when it is the only assignment the run
        exits 2 instead of printing a hollow zero."""
        seats = [{'seat': 'seat-a', 'queued': 0, 'startable': 0, 'startable_tasks': []}]
        self.manifest('r1.manifest.json', 'r1', stamp(120))  # no fleet_task, no lane
        r = self.run_d12(seats, [])
        self.assertEqual(r.returncode, 2)
        self.assertIn('pending', r.stderr.lower())
        self.assertIn('pending=1', r.stdout)

    def test_future_manifest_is_outside_the_window(self):
        """A manifest stamped after the observation time is not a recent assignment: the
        window is [now - window_s, now], and a future stamp never counts as inflow."""
        seats = [
            {'seat': 'seat-b', 'queued': 2, 'startable': 0, 'capped': 'budget',
             'startable_tasks': []},
        ]
        future = (_dt.datetime.now(_dt.timezone.utc)
                  + _dt.timedelta(seconds=120)).strftime('%Y-%m-%dT%H:%M:%SZ')
        self.manifest('hetero-01M9SX2R5YMT7FYCQQ1T9T03NS-1.manifest.json', 'r-future', future,
                      fleet_task='01M9SX2R5YMT7FYCQQ1T9T03NS')
        r = self.run_d12(seats, [], extra=['--no-criterion'])
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn('backlogged_inflow=0', r.stdout)
        self.assertIn('inputs=1', r.stdout)

    def test_negative_window_is_a_usage_error(self):
        """--window-s < 0 moves the cutoff into the future and would let existing backlog
        produce a clean zero: a negative duration is refused (exit 2), never silently used."""
        seats = [
            {'seat': 'seat-b', 'queued': 2, 'startable': 0, 'capped': 'budget',
             'startable_tasks': []},
        ]
        r = self.run_d12(seats, [], extra=['--window-s', '-5'])
        self.assertEqual(r.returncode, 2)
        self.assertIn('window-s', r.stderr.lower())

    def test_shared_runs_dir_filters_other_projects_by_identity(self):
        """A shared runs dir can hold another project's manifests. The reader filters them by
        the manifest identity convention (repo_identity = git-common-dir:<canonical common
        dir>): the foreign manifest is skipped (inputs counts it, the window does not), and
        a blocked-seat reading of THIS repo stays 0. When the reading's own identity cannot
        be resolved (no git repo at --repo) the run fails closed instead of letting the
        foreign assignments through."""
        seats = [
            {'seat': 'seat-b', 'queued': 2, 'startable': 0, 'capped': 'budget',
             'startable_tasks': []},
        ]
        foreign = os.path.join(self.scratch, 'foreign-repo')
        os.makedirs(foreign)
        subprocess.run(['git', 'init', '-q', foreign], capture_output=True, check=True)
        ident = subprocess.run(['git', '-C', foreign, 'rev-parse', '--git-common-dir'],
                               capture_output=True, text=True, check=True).stdout.strip()
        m = {'schema': 1, 'run_id': 'r-foreign', 'role': 'implementer', 'runner': 'cc-shim',
             'model': 'm', 'started_at': stamp(120), 'started_epoch': 1797242382,
             'fleet_task': None, 'lane': 'seat-b', 'pool': None, 'commit': None,
             'repo_identity': 'git-common-dir:%s' % os.path.realpath(ident)}
        write(os.path.join(self.runs, 'hetero-01M9SX2R5YMT7FYCQQ1T9T03NT-1.manifest.json'), json.dumps(m))
        r = self.run_d12(seats, [], extra=['--no-criterion'])
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn('backlogged_inflow=0', r.stdout)
        self.assertIn('inputs=1', r.stdout)
        self.assertIn('pending=0', r.stdout)
        # Fail closed: an unresolvable identity must never turn the filter off. The probe runs
        # against the SAME shared dir that still holds the foreign manifest: with the filter
        # off that assignment attributes to seat-b and the reading would be inflow 1, so a
        # clean 0 here would prove the filter silently switched off. The identity is made
        # unresolvable with GIT_CEILING_DIRECTORIES at the scratch root: git discovery stops
        # there and the scratch dir resolves to no repository, wherever it sits.
        env = dict(os.environ)
        env['HOME'] = self.home
        env['TMPDIR'] = self.home
        env['AUTOPILOT_FLEET_BIN'] = self.stub
        env['AUTOPILOT_FLEET_FLOOR_JSON'] = self.seats_file(seats)
        env['AUTOPILOT_FLEET_TASKS_JSON'] = self.tasks_file([])
        env['AUTOPILOT_DISPATCH_RUNS_DIR'] = self.runs
        env['AUTOPILOT_STATE_DIR'] = self.state
        env['GIT_CEILING_DIRECTORIES'] = self.scratch
        probe = os.path.join(self.scratch, 'probe')
        os.makedirs(probe, exist_ok=True)
        outside = subprocess.run(['git', 'rev-parse', '--git-common-dir'],
                                 capture_output=True, text=True, cwd=probe, env=env)
        self.assertNotEqual(outside.returncode, 0,
                            'GIT_CEILING_DIRECTORIES did not stop git discovery; the '
                            'fail-closed probe cannot use it')
        r = subprocess.run([sys.executable, '-B', D12, '--repo', probe, '--no-criterion'],
                           capture_output=True, text=True, env=env)
        self.assertEqual(r.returncode, 2)
        self.assertIn('identity', r.stderr.lower())

    def test_glob_metacharacters_in_runs_dir_are_literal(self):
        """A runs dir whose NAME carries glob metacharacters (runs[1]) is enumerated literally
        (os.scandir/os.listdir, not a glob pattern): a blocked assignment inside it is still
        read and counted, never dropped by pattern expansion. The same runs dir with the plain
        name reads identically -- the metacharacters change nothing but the name."""
        seats = [
            {'seat': 'seat-b', 'queued': 2, 'startable': 0, 'capped': 'budget',
             'startable_tasks': []},
        ]
        tasks = [{'task_id': '01M9SX2R5YMT7FYCQQ1T9T03NS', 'state': 'running',
                  'assignee_addr': 'ns/courier/seat-b', 'ball_holder': ''}]
        bracket = os.path.join(self.scratch, 'runs[1]')
        os.makedirs(bracket)
        self.manifest('hetero-01M9SX2R5YMT7FYCQQ1T9T03NS-1.manifest.json', 'r1', stamp(120),
                      fleet_task='01M9SX2R5YMT7FYCQQ1T9T03NS')
        shutil.copy(os.path.join(self.runs, 'hetero-01M9SX2R5YMT7FYCQQ1T9T03NS-1.manifest.json'),
                    os.path.join(bracket, 'hetero-01M9SX2R5YMT7FYCQQ1T9T03NS-1.manifest.json'))
        env = dict(os.environ)
        env['HOME'] = self.home
        env['TMPDIR'] = self.home
        env['AUTOPILOT_FLEET_BIN'] = self.stub
        env['AUTOPILOT_FLEET_FLOOR_JSON'] = self.seats_file(seats)
        env['AUTOPILOT_FLEET_TASKS_JSON'] = self.tasks_file(tasks)
        env['AUTOPILOT_STATE_DIR'] = self.state
        for runs_dir in (self.runs, bracket):
            env['AUTOPILOT_DISPATCH_RUNS_DIR'] = runs_dir
            r = subprocess.run([sys.executable, '-B', D12, '--repo', self.repo,
                                '--no-criterion'], capture_output=True, text=True, env=env)
            self.assertEqual(r.returncode, 0,
                             'runs dir %r: %s\n%s' % (runs_dir, r.stdout, r.stderr))
            self.assertIn('backlogged_inflow=1', r.stdout)
            self.assertIn('inputs=1', r.stdout)

    def test_state_dir_supplies_the_runs_dir_default(self):
        """The documented --state-dir argument resolves the runs dir under the state dir
        (<state-dir>/autopilot-dispatch-runs) when no runs dir is set: a reading without
        AUTOPILOT_DISPATCH_RUNS_DIR still finds the manifests instead of exiting 2."""
        seats = [
            {'seat': 'seat-b', 'queued': 2, 'startable': 0, 'capped': 'budget',
             'startable_tasks': []},
        ]
        tasks = [{'task_id': '01M9SX2R5YMT7FYCQQ1T9T03NS', 'state': 'running',
                  'assignee_addr': 'ns/courier/seat-b', 'ball_holder': ''}]
        state_runs = os.path.join(self.state, 'autopilot-dispatch-runs')
        os.makedirs(state_runs)
        self.manifest('hetero-01M9SX2R5YMT7FYCQQ1T9T03NS-1.manifest.json', 'r1', stamp(120),
                      fleet_task='01M9SX2R5YMT7FYCQQ1T9T03NS')
        shutil.copy(os.path.join(self.runs, 'hetero-01M9SX2R5YMT7FYCQQ1T9T03NS-1.manifest.json'),
                    os.path.join(state_runs, 'hetero-01M9SX2R5YMT7FYCQQ1T9T03NS-1.manifest.json'))
        env = dict(os.environ)
        env['HOME'] = self.home
        env['TMPDIR'] = self.home
        env['AUTOPILOT_FLEET_BIN'] = self.stub
        env['AUTOPILOT_FLEET_FLOOR_JSON'] = self.seats_file(seats)
        env['AUTOPILOT_FLEET_TASKS_JSON'] = self.tasks_file(tasks)
        env['AUTOPILOT_STATE_DIR'] = self.state
        env.pop('AUTOPILOT_DISPATCH_RUNS_DIR', None)
        r = subprocess.run([sys.executable, '-B', D12, '--repo', self.repo, '--no-criterion'],
                           capture_output=True, text=True, env=env)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn('backlogged_inflow=1', r.stdout)


if __name__ == '__main__':
    unittest.main(verbosity=2)