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
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
D15 = os.path.join(HERE, 'D15.py')

NOW_MS = 1_797_000_000_000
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
                tasks='empty', readings=None):
        cmd = [sys.executable, '-B', D15, '--now-ms', str(NOW_MS)]
        for e in expect:
            cmd += ['--expect', e]
        # Fixture inputs are test-only reads: the reader is told where they are, and
        # reports provenance=fixture-file so a fixture run can never satisfy a criterion.
        # Default: an empty task fixture, so no case ever reaches for the live courier.
        if tasks == 'empty':
            tasks = self.write_tasks([])
        if tasks is not None:
            cmd += ['--tasks-json', tasks]
        if readings is not None:
            cmd += ['--readings-json', readings]
        cmd += list(extra)
        return subprocess.run(cmd, capture_output=True, text=True, env=self.env())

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
        is routable there: missed_transfers stays 0 even though over_capacity is nonzero."""
        self.write_readings({
            'seat-a': lane('seat-a', s=6, a_eff=2),   # excess 4
            'seat-b': lane('seat-b', s=1, a_eff=6),   # spare 5
        })
        r = self.run_d15()
        self.assertNotEqual(r.returncode, 0)
        self.assertIn('over_capacity=4', r.stdout)
        self.assertIn('missed_transfers=0', r.stdout)
        self.assertIn('spare=5', r.stdout)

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


if __name__ == '__main__':
    unittest.main(verbosity=2)