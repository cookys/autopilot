#!/usr/bin/env python3
"""test_D15.py -- regression for scripts/fixinv/D15.py (debt 15 / P1).

Debt 15 (debt-fix.tsv row 15, ruling fix): 依真實產能自動減少流入、補位及跨席轉派 -- throttle
intake and backfill against OBSERVED capacity and reroute excess across seats. P1 is the
capacity-advice phase (project/plans/2026-12-04-adaptive-capacity.md §2/§3): the controller
reads floor + tasks + quota, computes per-seat S_dispatchable / A_eff / F_net / P_head, and
writes the advice file -- it never calls a fleet write.

The counterexample D15 must catch (this is the failing regression, written first): a seat
whose measured startable demand S exceeds its measured active capacity A must carry advice
`fill`, and the fleet-wide excess (sum of per-seat max(0, S-A) over fresh-read seats) must
equal `over_capacity`. A reader that reports the fleet as within capacity while a fresh,
intact seat is over its own measured A_eff -- e.g. one that skips seats, treats a missing A
as zero capacity, or reads a stale report -- passes the old checks and fails this one.

Every case drives D15 with fixture files only (--tasks-json / --advice-json / --readings-json
are TEST-ONLY reads); D15 itself refuses to let a fixture-driven run satisfy a criterion
(provenance=fixture-file -> exit 1 on an --expect run), so fixtures are never live proof.
"""

import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
D15 = os.path.join(HERE, 'D15.py')

# Fixture clock is host-clock-relative: D15 computes reading ages against --now-ms (or
# the host clock when none is given), so a historical constant would date every lane
# into the future on a live host and exclude the whole sample.
NOW_MS = int(time.time() * 1000)
FRESH_MS = NOW_MS - 60_000          # one minute old: fresh
STALE_MS = NOW_MS - 3 * 3600 * 1000  # three hours old: stale (> FRESH_H=1)


def write(path, text):
    with open(path, 'w', encoding='utf-8') as fh:
        fh.write(text)


def task(task_id, state='queued', assignee=None, dispatchable=False, **extra):
    row = {'task_id': task_id, 'state': state, 'dispatchable': dispatchable,
           'created_at': '2026-12-14T00:00:00Z'}
    if assignee is not None:
        row['assignee'] = assignee
    row.update(extra)
    return row


def lane(seat, s, a_eff, f_net=0, s_age_ms=FRESH_MS):
    return {'s': s, 'a_eff': a_eff, 'f_net': f_net,
            's_at_ms': NOW_MS - (NOW_MS - s_age_ms), 'at_ms': s_age_ms}


class D15Case(unittest.TestCase):
    def setUp(self):
        self.scratch = tempfile.mkdtemp(prefix='d15-test-')
        self.addCleanup(shutil.rmtree, self.scratch, True)
        self.home = os.path.join(self.scratch, 'home')
        os.makedirs(self.home)
        # The state dir D15 reads capacity-readings.json from (test seam).
        self.state_dir = os.path.join(self.scratch, 'fleet-state')
        os.makedirs(self.state_dir)

    def env(self, **over):
        env = dict(os.environ)
        env['HOME'] = self.home
        env['TMPDIR'] = self.home
        env['AUTOPILOT_FLEET_STATE_DIR'] = self.state_dir
        env.pop('AUTOPILOT_FLEET_BIN', None)
        env.update(over)
        return env

    def write_readings(self, lanes, p_head=None, age_ms=0):
        doc = {'lanes': lanes,
               'p_head': p_head if p_head is not None else {'head_pct': 50.0, 'early': False,
                                                            'at_ms': NOW_MS - age_ms}}
        path = os.path.join(self.state_dir, 'capacity-readings.json')
        write(path, json.dumps(doc))
        return path

    def write_tasks(self, rows):
        path = os.path.join(self.scratch, 'tasks.json')
        write(path, json.dumps(rows))
        return path

    def write_advice(self, seats, age_ms=0):
        path = os.path.join(self.scratch, 'advice.json')
        write(path, json.dumps({'schema': 'autopilot.capacity-advice/1', 'mode': 'advise',
                                'observed_at': NOW_MS - age_ms, 'seats': seats}))
        return path

    def read_path(self):
        path = os.path.join(self.state_dir, 'capacity-readings.json')
        if not os.path.exists(path):
            self.write_readings({'seat-a': lane('seat-a', s=1, a_eff=5)})
            path = os.path.join(self.state_dir, 'capacity-readings.json')
        return path

    def run_d15(self, expect=('over_capacity=0', 'missed_transfers=0'), extra=(),
                tasks='empty', readings=None, now_ms=None):
        cmd = [sys.executable, '-B', D15]
        # A supplied clock is a test input, not a measurement of the host: D15 marks any
        # run with --now-ms as fixture-provenanced. Cases that must read as live (the
        # over-capacity counterexample) omit it and read the host clock instead.
        if now_ms is not None:
            cmd += ['--now-ms', str(now_ms)]
        for e in expect:
            cmd += ['--expect', e]
        # Default --tasks-json: an empty task fixture, so no case ever reaches for the
        # live courier. tasks=None omits the flag entirely (the live courier path).
        if tasks == 'empty':
            tasks = self.write_tasks([])
        if tasks is not None:
            cmd += ['--tasks-json', tasks]
        if readings is not None:
            cmd += ['--readings-json', readings]
        cmd += list(extra)
        return subprocess.run(cmd, capture_output=True, text=True, env=self.env())

    def seed_live_fleet(self, s=6, a_eff=2):
        """Establish a live baseline: an over-capacity reading in the state dir (read via
        the live path) plus a courier returning an empty task list. A live run with the
        default criterion must exit 1 on over_capacity alone."""
        # The host clock must be inside the reading's freshness window when D15 reads it
        # (no --now-ms): date the reading to the current wall clock, not the module-load
        # constant, so a test that runs minutes after import still reads fresh.
        now = int(time.time() * 1000)
        self.write_readings({'seat-a': {'s': s, 'a_eff': a_eff, 'f_net': 0,
                                        's_at_ms': now, 'at_ms': now}})
        courier = os.path.join(self.scratch, 'fleet-empty.sh')
        write(courier, '#!/bin/sh\nprintf \'[]\'\n')
        os.chmod(courier, 0o755)
        return courier

    # --- the counterexample: over capacity must be seen, not waved through ---
    def test_fresh_seat_over_capacity_is_counted(self):
        """Regression (counterexample): lane `s` is measured over its own `a_eff` on a fresh
        reading. over_capacity must count the excess; a reader that reports 0 here is the
        bug debt 15 is about."""
        self.write_readings({
            'seat-a': lane('seat-a', s=7, a_eff=2),   # excess 5
            'seat-b': lane('seat-b', s=1, a_eff=4),   # within capacity, not counted
        })
        r = self.run_d15()
        self.assertNotEqual(r.returncode, 0,
                            'over-capacity seat read as within capacity:\n%s\n%s'
                            % (r.stdout, r.stderr))
        self.assertIn('over_capacity=5', r.stdout)
        self.assertIn('measured=', r.stdout)
        self.assertIn('unmet', r.stderr)

    def test_within_capacity_reads_zero(self):
        """The positive control: every fresh lane within its measured A_eff reads 0.
        Fixture runs print the reading but never pass the criterion (fail-closed on
        provenance), so this asserts the measured values with --no-criterion."""
        self.write_readings({
            'seat-a': lane('seat-a', s=2, a_eff=5),
            'seat-b': lane('seat-b', s=4, a_eff=4),
        })
        readings_path = os.path.join(self.state_dir, 'capacity-readings.json')
        r = self.run_d15(readings=readings_path, expect=(),
                         extra=['--no-criterion'])
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn('over_capacity=0', r.stdout)
        self.assertIn('missed_transfers=0', r.stdout)
        self.assertIn('provenance=fixture-file', r.stdout)

    def test_stale_and_unknown_lanes_are_never_counted(self):
        """A stale reading (older than the fresh window) or a null s/a_eff is unknown: it
        is excluded from the sample, never counted as 0 excess and never as excess."""
        self.write_readings({
            'seat-fresh': lane('seat-fresh', s=3, a_eff=1),          # excess 2
            'seat-stale': lane('seat-stale', s=9, a_eff=0, s_age_ms=STALE_MS),
            'seat-null': {'s': None, 'a_eff': None, 'f_net': None,
                          's_at_ms': FRESH_MS, 'at_ms': FRESH_MS},
        })
        r = self.run_d15()
        self.assertNotEqual(r.returncode, 0)
        self.assertIn('over_capacity=2', r.stdout)
        self.assertIn('excluded=', r.stdout)

    def test_transfers_are_not_missed_when_capacity_exists(self):
        """missed_transfers: a seat over capacity whose excess no other seat can absorb
        (every other fresh lane is already at or above its own A_eff) is a missed transfer.
        The excess must be routed, not silently dropped."""
        self.write_readings({
            'seat-a': lane('seat-a', s=6, a_eff=2),   # excess 4, no spare anywhere
            'seat-b': lane('seat-b', s=5, a_eff=5),   # at capacity
            'seat-c': lane('seat-c', s=3, a_eff=3),   # at capacity
        })
        r = self.run_d15()
        self.assertNotEqual(r.returncode, 0)
        self.assertIn('over_capacity=4', r.stdout)
        self.assertIn('missed_transfers=4', r.stdout)
        self.assertIn('spare=0', r.stdout)

    def test_spare_capacity_absorbs_the_excess(self):
        """When another fresh seat has spare (A_eff above its measured load), the excess
        is routable there: missed_transfers stays 0 even though over_capacity is nonzero.
        This is also the negative control for the over_capacity criterion: with
        expectations disabled and the criterion on, this reading must still fail on the
        over_capacity=4 diagnostic with missed_transfers=0 -- a reader whose gate drops
        the over_capacity term would pass here and is caught."""
        self.write_readings({
            'seat-a': lane('seat-a', s=6, a_eff=2),   # excess 4
            'seat-b': lane('seat-b', s=1, a_eff=6),   # spare 5
        })
        r = self.run_d15(expect=(), extra=['--no-criterion', '--now-ms', str(NOW_MS)])
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn('over_capacity=4', r.stdout)
        self.assertIn('missed_transfers=0', r.stdout)
        self.assertIn('spare=5', r.stdout)
        # The criterion itself (expectations off): over_capacity=4 with missed_transfers=0
        # is unmet. Removing the over_capacity term from the gate turns this red.
        r = self.run_d15(expect=(), extra=['--now-ms', str(NOW_MS)])
        self.assertNotEqual(r.returncode, 0)
        self.assertIn('over_capacity=4', r.stderr)
        self.assertIn('missed_transfers=0', r.stderr)

    def test_tasks_sample_counts_dispatchable_rows(self):
        """inputs/sample_size come from the tasks read: sample_size is the dispatchable
        rows, inputs every row read. A dispatchable row on a fresh over-capacity seat is
        excess demand that must be visible."""
        tasks_path = self.write_tasks([
            task('T1', dispatchable=True, assignee='courier/seat-a'),
            task('T2', dispatchable=True, assignee='courier/seat-a'),
            task('T3', dispatchable=False, assignee='courier/seat-b'),
        ])
        readings_path = self.write_readings({'seat-a': lane('seat-a', s=2, a_eff=5)})
        r = self.run_d15(tasks=tasks_path, readings=readings_path, expect=(),
                         extra=['--no-criterion'])
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn('inputs=3', r.stdout)
        self.assertIn('sample_size=2', r.stdout)

    # --- fail nonzero on missing / incomplete / ambiguous evidence ------------
    def test_missing_readings_file_fails_nonzero(self):
        """No capacity-readings.json in the state dir: missing evidence, exit 2."""
        r = self.run_d15()
        self.assertNotEqual(r.returncode, 0)
        self.assertIn('missing', r.stderr.lower())

    def test_incomplete_lane_fails_nonzero(self):
        """A lane whose s reading is missing but whose a_eff is present cannot be
        compared: incomplete evidence, exit 2 (never silently 0)."""
        self.write_readings({'seat-a': {'s': None, 'a_eff': 3, 'f_net': 0,
                                        's_at_ms': FRESH_MS, 'at_ms': FRESH_MS}})
        r = self.run_d15()
        self.assertNotEqual(r.returncode, 0)
        self.assertIn('incomplete', r.stderr.lower())

    def test_ambiguous_duplicate_lane_fails_nonzero(self):
        """Two readings for the same seat name in one document: ambiguous, exit 2."""
        path = os.path.join(self.state_dir, 'capacity-readings.json')
        write(path, json.dumps({'lanes': {'seat-a': lane('seat-a', s=1, a_eff=2)},
                                'p_head': {'head_pct': 50.0, 'early': False,
                                           'at_ms': FRESH_MS}}))
        # Duplicate seat keys cannot survive JSON; ambiguity here is two lane names that
        # differ only by case/whitespace-normalisation -- D15 must refuse to guess.
        doc = json.load(open(path))
        doc['lanes']['Seat-A'] = lane('Seat-A', s=9, a_eff=0)
        write(path, json.dumps(doc))
        r = self.run_d15()
        self.assertNotEqual(r.returncode, 0)
        self.assertIn('ambiguous', r.stderr.lower())

    def test_stale_advice_is_not_proof(self):
        """An advice file older than the fresh window is not evidence of the current
        round: D15 refuses the criteria on it (exit nonzero), it does not read it as 0."""
        advice_path = self.write_advice(
            [{'seat': 'seat-a', 'S_dispatchable': 1, 'A_eff': 5, 'advice': 'none'}],
            age_ms=2 * 3600 * 1000)
        self.write_readings({'seat-a': lane('seat-a', s=1, a_eff=5)})
        readings_path = os.path.join(self.state_dir, 'capacity-readings.json')
        r = self.run_d15(extra=['--advice-json', advice_path], readings=readings_path)
        self.assertNotEqual(r.returncode, 0)
        self.assertIn('stale', (r.stderr + r.stdout).lower())

    def test_fixture_provenance_cannot_satisfy_a_criterion(self):
        """A run fed fixture files prints provenance=fixture-file and fails the criterion:
        fixtures are never live proof, whatever they measure."""
        self.write_readings({'seat-a': lane('seat-a', s=1, a_eff=5)})
        readings_path = os.path.join(self.state_dir, 'capacity-readings.json')
        r = self.run_d15(readings=readings_path)
        self.assertNotEqual(r.returncode, 0)
        self.assertIn('provenance=fixture-file', r.stdout + r.stderr)
        self.assertIn('not-live', r.stderr.lower())

    def test_expect_key_mismatch_is_not_a_silent_pass(self):
        """An --expect key D15 does not measure is a mismatch, not a pass."""
        self.write_readings({'seat-a': lane('seat-a', s=1, a_eff=5)})
        r = self.run_d15(expect=('over_capacityy=0',))
        self.assertNotEqual(r.returncode, 0)
        self.assertIn('mismatch', r.stderr.lower())

    # --- astra-review regressions: empty sample, future readings, envelope
    # completeness, duplicate keys, provenance inputs, per-seat advice ---
    def test_all_excluded_lanes_fail_nonzero(self):
        """Every lane stale or unknown: an empty sample measures no capacity. The reader
        must refuse (exit 2), never report zeros and pass."""
        self.write_readings({
            'seat-stale': lane('seat-stale', s=1, a_eff=5, s_age_ms=STALE_MS),
            'seat-null': {'s': None, 'a_eff': None, 'f_net': None,
                          's_at_ms': FRESH_MS, 'at_ms': FRESH_MS},
        })
        readings_path = os.path.join(self.state_dir, 'capacity-readings.json')
        r = self.run_d15(readings=readings_path, expect=(), extra=['--no-criterion',
                                                                   '--now-ms', str(NOW_MS)])
        self.assertEqual(r.returncode, 2, r.stdout + r.stderr)
        self.assertIn('incomplete', r.stderr.lower())
        self.assertNotIn('over_capacity=0', r.stdout)

    def test_future_reading_is_not_fresh(self):
        """A future-dated lane produces a negative age: outside the freshness window in
        either direction, excluded -- never fictitious spare capacity."""
        self.write_readings({
            'seat-a': lane('seat-a', s=5, a_eff=5),                    # at capacity, spare 0
            'seat-future': lane('seat-future', s=1, a_eff=99,
                                s_age_ms=NOW_MS + 3600 * 1000),        # future: spare 98
        })
        readings_path = os.path.join(self.state_dir, 'capacity-readings.json')
        r = self.run_d15(readings=readings_path, expect=(), extra=['--no-criterion',
                                                                   '--now-ms', str(NOW_MS)])
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        # The future lane is excluded; only the within-capacity seat is measured, so no
        # spare capacity is counted from it (spare stays 0).
        self.assertIn('excluded=1', r.stdout)
        self.assertIn('seats_fresh=1', r.stdout)
        self.assertIn('spare=0', r.stdout)

    def test_future_advice_is_stale(self):
        """A future-dated advice report is not evidence of the current round either:
        reported stale, never fresh."""
        advice_path = self.write_advice(
            [{'seat': 'seat-a', 'S_dispatchable': 1, 'A_eff': 5, 'advice': 'fill'}],
            age_ms=-3600 * 1000)
        self.write_readings({'seat-a': lane('seat-a', s=1, a_eff=5)})
        readings_path = os.path.join(self.state_dir, 'capacity-readings.json')
        r = self.run_d15(extra=['--advice-json', advice_path, '--no-criterion',
                                '--now-ms', str(NOW_MS)], expect=())
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn('advice_report=stale', r.stdout)

    def test_incomplete_task_envelope_fails_nonzero(self):
        """One validator for both task paths: an envelope without complete=true is
        incomplete evidence -- exit 2 on the fixture path too, never a silent sample."""
        for doc in ({'tasks': []}, {'complete': False, 'tasks': []},
                    {'complete': 'yes', 'tasks': []}):
            path = os.path.join(self.scratch, 'tasks-envelope.json')
            write(path, json.dumps(doc))
            self.write_readings({'seat-a': lane('seat-a', s=2, a_eff=5)})
            r = self.run_d15(tasks=path, expect=(), extra=['--no-criterion',
                                                           '--now-ms', str(NOW_MS)])
            self.assertEqual(r.returncode, 2, 'envelope %r: %s\n%s'
                             % (doc, r.stdout, r.stderr))
            self.assertIn('incomplete', r.stderr.lower())

    def test_complete_task_envelope_is_accepted(self):
        """The positive control for the envelope rule: complete=true is the affirmative
        flag the fixture path requires."""
        path = os.path.join(self.scratch, 'tasks-envelope.json')
        write(path, json.dumps({'complete': True,
                                'tasks': [task('T1', dispatchable=True)]}))
        readings_path = self.write_readings({'seat-a': lane('seat-a', s=2, a_eff=5)})
        r = self.run_d15(tasks=path, readings=readings_path, expect=(),
                         extra=['--no-criterion', '--now-ms', str(NOW_MS)])
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn('inputs=1', r.stdout)
        self.assertIn('sample_size=1', r.stdout)

    def test_non_object_task_row_fails_nonzero(self):
        """A row that is not an object is incomplete evidence: it is rejected, never
        silently dropped from the demand sample."""
        path = os.path.join(self.scratch, 'tasks-badrow.json')
        write(path, json.dumps([task('T1', dispatchable=True), 'T2']))
        self.write_readings({'seat-a': lane('seat-a', s=2, a_eff=5)})
        r = self.run_d15(tasks=path, expect=(), extra=['--no-criterion',
                                                       '--now-ms', str(NOW_MS)])
        self.assertEqual(r.returncode, 2, r.stdout + r.stderr)
        self.assertIn('incomplete', r.stderr.lower())

    def test_duplicate_json_keys_fail_nonzero(self):
        """Default JSON decoding keeps the last occurrence of a repeated key: two
        identical lane names could replace an over-capacity reading with a healthy one.
        Raw duplicate keys are ambiguous evidence, exit 2."""
        path = os.path.join(self.scratch, 'readings-dup.json')
        write(path, '{"lanes": {"seat-a": {"s": 9, "a_eff": 0, "s_at_ms": %d}},'
                    ' "lanes": {"seat-a": {"s": 1, "a_eff": 9, "s_at_ms": %d}}}'
              % (FRESH_MS, FRESH_MS))
        r = self.run_d15(readings=path, expect=(), extra=['--no-criterion',
                                                          '--now-ms', str(NOW_MS)])
        self.assertEqual(r.returncode, 2, r.stdout + r.stderr)
        self.assertIn('duplicate key', r.stderr.lower())

    def test_now_ms_cannot_establish_live_provenance(self):
        """A supplied --now-ms is a test clock, not a live measurement: on otherwise LIVE
        inputs (readings read from the state dir, tasks from the courier, advice from the
        live path) it alone must retain fixture provenance -- the run prints but never
        proves a criterion (exit 1 on the criterion). Negative control: removing the
        --now-ms provenance term makes this green, because every other input is live."""
        courier = self.seed_live_fleet(s=6, a_eff=2)   # over capacity: criterion unmet
        # The test clock must be >= the seeded reading's date, or the lane reads as
        # future-dated and is excluded: compute it here, not at module import.
        r = self.run_d15(tasks=None, expect=(), now_ms=int(time.time() * 1000),
                         extra=['--no-criterion', '--fleet-bin', courier])
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn('provenance=fixture-file', r.stdout)
        # Baseline: the same live inputs WITHOUT the test clock read live and reach the
        # criterion, failing only on the seeded over-capacity reading (exit 1, no
        # provenance term).
        base = self.run_d15(tasks=None, expect=(),
                            extra=['--fleet-bin', courier])
        self.assertEqual(base.returncode, 1, base.stdout + base.stderr)
        self.assertIn('provenance=live', base.stdout)
        self.assertNotIn('not-live', base.stderr)

    def test_advice_fixture_alone_is_not_live_proof(self):
        """An explicit --advice-json fixture is a fixture input even when the readings
        and tasks come from the live path: it retains fixture provenance on its own.
        Negative control: removing the advice-fixture provenance term makes this green,
        because readings, tasks and clock are all live here."""
        advice_path = self.write_advice(
            [{'seat': 'seat-a', 'S_dispatchable': 1, 'A_eff': 5, 'advice': 'fill'}])
        courier = self.seed_live_fleet(s=1, a_eff=5)   # at capacity: criterion satisfiable
        r = self.run_d15(tasks=None, expect=(),
                         extra=['--advice-json', advice_path,
                                '--no-criterion', '--fleet-bin', courier])
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn('provenance=fixture-file', r.stdout)
        # Baseline: the same live inputs WITHOUT the advice fixture read live and reach
        # the criterion (exit 0).
        base = self.run_d15(tasks=None, expect=(),
                            extra=['--no-criterion', '--fleet-bin', courier])
        self.assertEqual(base.returncode, 0, base.stdout + base.stderr)
        self.assertIn('provenance=live', base.stdout)

    def test_seat_advice_is_emitted(self):
        """The documented per-seat advice field: a fresh advice entry for a measured seat
        is printed as advice=<verdict>; a seat the report does not cover falls back to
        the documented value. A reader that only counts advice seats is caught here."""
        advice_path = self.write_advice([
            {'seat': 'seat-a', 'S_dispatchable': 7, 'A_eff': 2, 'advice': 'fill'},
            {'seat': 'seat-unmeasured', 'S_dispatchable': 1, 'A_eff': 1, 'advice': 'none'},
        ])
        self.write_readings({
            'seat-a': lane('seat-a', s=7, a_eff=2),
            'seat-b': lane('seat-b', s=1, a_eff=4),
        })
        readings_path = os.path.join(self.state_dir, 'capacity-readings.json')
        r = self.run_d15(readings=readings_path, tasks=None, expect=(),
                         extra=['--advice-json', advice_path,
                                '--no-criterion', '--now-ms', str(NOW_MS)])
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn('seat=seat-a s=7 a_eff=2 f_net=0 advice=fill', r.stdout)
        self.assertIn('seat=seat-b s=1 a_eff=4 f_net=0 advice=none', r.stdout)

    def test_multiline_advice_stays_on_one_line(self):
        """A multiline verdict is interpolated verbatim from the report: the per-seat
        contract is one line per seat, so it is collapsed onto a single line. Negative
        control: interpolating the advice without _one_line splits the record and fails
        the line-count assertion below."""
        advice_path = self.write_advice(
            [{'seat': 'seat-a', 'S_dispatchable': 7, 'A_eff': 2,
              'advice': 'over capacity\nreroute to seat-b'}])
        self.write_readings({'seat-a': lane('seat-a', s=7, a_eff=2)})
        readings_path = os.path.join(self.state_dir, 'capacity-readings.json')
        r = self.run_d15(readings=readings_path, tasks=None, expect=(),
                         extra=['--advice-json', advice_path,
                                '--no-criterion', '--now-ms', str(NOW_MS)])
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn('seat=seat-a s=7 a_eff=2 f_net=0 advice=over capacity reroute to seat-b',
                      r.stdout)
        seat_lines = [line for line in r.stdout.splitlines() if line.startswith('seat=')]
        self.assertEqual(len(seat_lines), 1, 'multiline advice split the seat record:\n%s'
                         % r.stdout)

    # --- astra d15-multiline-seat / d15-unknown-dispatchability negative controls -------
    def test_multiline_lane_name_fails_nonzero(self):
        """A lane name carrying a newline would split one seat record across two output
        lines (the one-line-per-seat contract). Ambiguous evidence: exit 2. Negative
        control: remove the newline rejection in read_capacity_lanes and the seat line
        splits into two, or the run succeeds silently (red)."""
        self.write_readings({'seat-a\nseat-b': lane('seat-a\nseat-b', s=1, a_eff=5)})
        r = self.run_d15()
        self.assertEqual(r.returncode, 2, r.stdout + r.stderr)
        self.assertIn('newline', r.stderr.lower())

    def test_task_row_missing_dispatchable_fails_nonzero(self):
        """A task row without the dispatchable field is incomplete evidence: the demand
        sample cannot be derived, exit 2 -- never silently counted. Negative control:
        remove the presence check in _task_doc and this run exits 0 with sample_size=0
        (red)."""
        tasks_path = self.write_tasks([
            {'task_id': 'T1', 'state': 'queued', 'created_at': '2026-12-14T00:00:00Z'},
        ])
        self.write_readings({'seat-a': lane('seat-a', s=1, a_eff=5)})
        readings_path = os.path.join(self.state_dir, 'capacity-readings.json')
        r = self.run_d15(tasks=tasks_path, readings=readings_path, expect=(),
                         extra=['--no-criterion'])
        self.assertEqual(r.returncode, 2, r.stdout + r.stderr)
        self.assertIn('dispatchable', r.stderr.lower())


    def test_empty_file_flags_fail_nonzero_not_live_fallback(self):
        """Negative control: `--readings-json ''` (and the tasks/advice twins) used to
        exit 0 and silently read live state because `if args.x:` treats '' as absent. Revert
        the empty-value guard in main() and this goes red."""
        self.seed_live_fleet(s=1, a_eff=5)
        for flag in ('--readings-json', '--tasks-json', '--advice-json'):
            r = self.run_d15(expect=(), extra=['--no-criterion', flag, ''])
            self.assertEqual(r.returncode, 2, flag + r.stdout + r.stderr)
            self.assertIn(flag, r.stderr)


if __name__ == '__main__':
    unittest.main(verbosity=2)