#!/usr/bin/env python3
"""test_D22.py — regression for scripts/fixinv/D22.py (Fleet-Task 01M9SX2R5YMT7FYCQQ1T9T03NR).

D22 (debt 22, S8): 驗收不過沿用原單並累計失敗，達門檻換引擎或換做法. The reader measures the
two halves of that rule against the live dispatch run manifests:

  replacement_ids — work continued under a SECOND fleet-task id on a branch an earlier task
    already carried (the ladder rule is 沿用原單: round 2 re-dispatches on the SAME branch
    under the SAME task id, scripts/ticket-run.sh AUTOPILOT_HETERO_REUSE_BRANCH=1; a distinct
    second id on one branch is a replacement, not reuse).
  missed_switches — a task whose consecutive-failure streak (scripts/lib/dispatch-strike.js
    definition: status in {no_op, failure, boundary_rejected} or commit===null with status
    != committed; fleet_readonly manifests skipped) reaches the threshold of 2 while EVERY
    run of the streak sat on the same runner+model seat. Crossing without a seat change is
    the rule violated: 同一件事失敗兩次，就換方法或換引擎 (root CLAUDE.md).

Every fixture is a test input under a test-only --runs-dir seam: the fixture readings print
but can never satisfy the criterion (provenance=fixture-file -> --expect run exits 2), and
the bare command on an empty sample stays pending (exit 2), never a green 0.

Counterexamples pinned here:
  1. two failures on one seat, then a seat change  -> missed_switches=1  (the violation)
  2. two failures on DIFFERENT seats               -> missed_switches=0  (the rule held)
  3. a second fleet-task id on the first's branch  -> replacement_ids=1 (not 沿用原單)
  4. reviewer-role manifests never count           -> 0/0 even with failures on the branch
  5. fleet_readonly manifests never count          -> streak broken silently, no crossing
  6. missing / unparsable runs dir                 -> exit 2, never a silent 0
"""

import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
D22 = os.path.join(HERE, 'D22.py')

TASK_A = '01M9AAAAAAAAAAAAAAAAAAAAAA'  # 26 chars, fleet ULID alphabet, never a real id
TASK_B = '01M9BBBBBBBBBBBBBBBBBBBBBB'
TASK_C = '01M9CCCCCCCCCCCCCCCCCCCCCC'


def write_manifest(dirpath, run_id, fleet_task, role, runner, model, status,
                   started_at, commit=None, branch=None, fleet_readonly=False):
    m = {
        'run_id': run_id,
        'fleet_task': fleet_task,
        'role': role,
        'runner': runner,
        'model': model,
        'final_status': status,
        'started_at': started_at,
        'commit': commit,
        'branch': branch,
        'fleet_readonly': fleet_readonly,
    }
    with open(os.path.join(dirpath, run_id + '.manifest.json'), 'w', encoding='utf-8') as fh:
        json.dump(m, fh)


class D22Case(unittest.TestCase):
    def setUp(self):
        self.scratch = tempfile.mkdtemp(prefix='d22-test-')
        self.addCleanup(shutil.rmtree, self.scratch, True)
        self.home = os.path.join(self.scratch, 'home')
        os.makedirs(self.home)
        self.runs = os.path.join(self.scratch, 'runs')
        os.makedirs(self.runs)

    def run_d22(self, expect=None, extra=None):
        env = dict(os.environ)
        env['HOME'] = self.home
        env['TMPDIR'] = self.home
        env.pop('AUTOPILOT_DISPATCH_RUNS_DIR', None)
        cmd = [sys.executable, '-B', D22, '--runs-dir', self.runs, '--min-tasks', '0']
        for e in (expect or []):
            cmd += ['--expect', e]
        cmd += (extra or [])
        return subprocess.run(cmd, capture_output=True, text=True, env=env)

    # --- the counterexample: threshold crossed without switching seat -------
    def test_same_seat_streak_is_a_missed_switch(self):
        """Regression (counterexample): two consecutive failures on the SAME runner+model
        cross the threshold without 換引擎或換做法 -- the reader must count it."""
        write_manifest(self.runs, 'r1', TASK_A, 'implementer', 'grok', 'grok-4.7',
                       'boundary_rejected', '2026-12-10T11:37:07Z', branch='fix/x1')
        write_manifest(self.runs, 'r2', TASK_A, 'implementer', 'grok', 'grok-4.7',
                       'boundary_rejected', '2026-12-10T12:00:00Z', branch='fix/x1')
        r = self.run_d22(extra=['--no-criterion'])
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn('missed_switches=1', r.stdout)
        self.assertIn(TASK_A, r.stdout)

    def test_seat_change_at_threshold_is_not_missed(self):
        """The positive control: the streak crosses on the second engine and the rule held."""
        write_manifest(self.runs, 'r1', TASK_A, 'implementer', 'grok', 'grok-4.7',
                       'verify_failed', '2026-12-10T11:00:00Z', branch='fix/x2')
        write_manifest(self.runs, 'r2', TASK_A, 'implementer', 'cc-shim', 'Qwen4-35B-A3B',
                       'verify_failed', '2026-12-10T13:00:00Z', branch='fix/x2')
        r = self.run_d22(extra=['--no-criterion'])
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn('missed_switches=0', r.stdout)

    def test_clean_board_is_zero(self):
        """One failure, then a committed run: nothing crossed, nothing replaced."""
        write_manifest(self.runs, 'r1', TASK_A, 'implementer', 'local', 'qwen4-a3b',
                       'verify_failed', '2026-12-10T11:00:00Z', branch='fix/x3')
        write_manifest(self.runs, 'r2', TASK_A, 'implementer', 'local', 'qwen4-a3b',
                       'committed', '2026-12-10T14:00:00Z',
                       commit='a' * 40, branch='fix/x3')
        r = self.run_d22(extra=['--no-criterion'])
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn('missed_switches=0', r.stdout)
        self.assertIn('replacement_ids=0', r.stdout)

    # --- 沿用原單: a second id on the first's branch is a replacement --------
    def test_second_task_id_on_same_branch_is_replacement(self):
        write_manifest(self.runs, 'r1', TASK_A, 'implementer', 'local', 'qwen4-a3b',
                       'committed', '2026-12-11T10:00:00Z', commit='a' * 40,
                       branch='impl/shared')
        write_manifest(self.runs, 'r2', TASK_B, 'implementer', 'local', 'qwen4-a3b',
                       'no_op', '2026-12-14T05:00:00Z', branch='impl/shared')
        r = self.run_d22(extra=['--no-criterion'])
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn('replacement_ids=1', r.stdout)
        self.assertIn('impl/shared', r.stdout)

    def test_same_task_on_two_branches_is_not_replacement(self):
        """沿用原單 across branches is normal (one ticket, several deliveries): not a
        replacement. Only a second TASK ID on one branch counts."""
        write_manifest(self.runs, 'r1', TASK_A, 'implementer', 'local', 'qwen4-a3b',
                       'committed', '2026-12-11T10:00:00Z', commit='a' * 40,
                       branch='feat/one')
        write_manifest(self.runs, 'r2', TASK_A, 'implementer', 'local', 'qwen4-a3b',
                       'committed', '2026-12-12T10:00:00Z', commit='b' * 40,
                       branch='feat/two')
        r = self.run_d22(extra=['--no-criterion'])
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn('replacement_ids=0', r.stdout)

    # --- scope guards -------------------------------------------------------
    def test_reviewer_manifests_never_count(self):
        """Review dispatches (role=reviewer) are not implementer failures: the review
        seat failing must not be read as a missed implementer switch."""
        write_manifest(self.runs, 'r1', TASK_A, 'reviewer', 'agy', 'gpt-6.1-terra',
                       'no_op', '2026-12-10T11:00:00Z', branch='fix/x4')
        write_manifest(self.runs, 'r2', TASK_A, 'reviewer', 'agy', 'gpt-6.1-terra',
                       'no_op', '2026-12-10T12:00:00Z', branch='fix/x4')
        r = self.run_d22(extra=['--no-criterion'])
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn('missed_switches=0', r.stdout)

    def test_fleet_readonly_manifests_never_count(self):
        """dispatch-strike skips fleet_readonly manifests entirely; D22 must too."""
        write_manifest(self.runs, 'r1', TASK_A, 'implementer', 'local', 'qwen4-a3b',
                       'no_op', '2026-12-10T11:00:00Z',
                       branch='fix/x5', fleet_readonly=True)
        write_manifest(self.runs, 'r2', TASK_A, 'implementer', 'local', 'qwen4-a3b',
                       'no_op', '2026-12-10T12:00:00Z',
                       branch='fix/x5', fleet_readonly=True)
        r = self.run_d22(extra=['--no-criterion'])
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn('missed_switches=0', r.stdout)

    def test_failure_then_committed_breaks_the_streak(self):
        """dispatch-strike counts the TRAILING streak; a failure followed by success
        followed by one failure is a single-failure run, never a crossing."""
        write_manifest(self.runs, 'r1', TASK_A, 'implementer', 'local', 'qwen4-a3b',
                       'verify_failed', '2026-12-10T11:00:00Z', branch='fix/x6')
        write_manifest(self.runs, 'r2', TASK_A, 'implementer', 'local', 'qwen4-a3b',
                       'committed', '2026-12-10T13:00:00Z', commit='a' * 40,
                       branch='fix/x6')
        write_manifest(self.runs, 'r3', TASK_A, 'implementer', 'local', 'qwen4-a3b',
                       'verify_failed', '2026-12-10T15:00:00Z', branch='fix/x6')
        r = self.run_d22(extra=['--no-criterion'])
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn('missed_switches=0', r.stdout)

    # --- fail nonzero on missing / incomplete / ambiguous evidence -----------
    def test_missing_runs_dir_fails_nonzero(self):
        """No runs dir at all is missing evidence -- never a silent zero."""
        r = subprocess.run(
            [sys.executable, '-B', D22, '--runs-dir', os.path.join(self.scratch, 'nope')],
            capture_output=True, text=True)
        self.assertEqual(r.returncode, 2, r.stdout + r.stderr)
        self.assertIn('missing', r.stderr.lower())

    def test_unparsable_manifest_is_ambiguous(self):
        """A manifest that is not JSON cannot be read: ambiguous evidence, exit 2.
        The readings still print (what was observable), but the criterion is refused."""
        with open(os.path.join(self.runs, 'broken.manifest.json'), 'w') as fh:
            fh.write('{not json')
        r = self.run_d22(extra=['--no-criterion'])
        self.assertEqual(r.returncode, 2, r.stdout + r.stderr)
        self.assertIn('unreadable=1', r.stdout)
        self.assertIn('ambiguous', r.stderr.lower())

    def test_empty_sample_stays_pending(self):
        """An empty runs dir has no observations: pending (exit 2), never a green 0.
        A bare run that read nothing and exited 0 would be a fixture-shaped pass."""
        r = self.run_d22(extra=['--expect', 'replacement_ids=0'])
        self.assertEqual(r.returncode, 2, r.stdout + r.stderr)

    def test_fixture_run_never_satisfies_the_criterion(self):
        """The fixture readings print, but a criterion run on fixture provenance is
        refused: --expect must not be satisfiable from a test file."""
        write_manifest(self.runs, 'r1', TASK_A, 'implementer', 'local', 'qwen4-a3b',
                       'committed', '2026-12-11T10:00:00Z', commit='a' * 40,
                       branch='fix/x7')
        r = self.run_d22(expect=['replacement_ids=0', 'missed_switches=0'])
        self.assertEqual(r.returncode, 2, r.stdout + r.stderr)
        self.assertIn('provenance=fixture', r.stdout)


if __name__ == '__main__':
    unittest.main(verbosity=2)