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
  7. a sample manifest missing a required field    -> exit 2, never a fabricated reading
  8. an absent commit is NOT an explicit null      -> exit 2 (incomplete evidence)
  9. 11:00:00.100Z sorts AFTER 11:00:00Z           -> chronological, not lexicographic
 10. a criterion run with zero observed tasks      -> exit 2 even with --min-tasks 0
 11. a second id carried only by a REVIEWER        -> replacement_ids=0 (implementer scope)
 12. attributed run with an ABSENT role             -> exit 2, never dropped by the
     role filter before the required-field check (missing-role-bypass)
 13. an invalid manifest never enters the sample    -> one error per manifest, and
     failed candidates cannot fabricate a streak (invalid-evidence-reuse)
 14. 11:00:00.9999999Z truncates to 11:00:00Z       -> rounding cannot move a run
     into the next second and mis-order the streak (fraction-rounding)
 15. attributed non-implementer missing commit      -> skipped before the measurement-
     field validation (reviewers are out of scope); absent/null role stays exit 2
     (out-of-scope-validation)
 16. a second id carried only by a manifest rejected -> replacement_ids=0: the branch
     map is built from the timestamp-validated sample (invalid-evidence-reuse)
 17. an attributed non-implementer run carrying a branch but no role -> exit 2:
     branch absence is not reviewer evidence; only a known role classifies scope
     out (branchless-role-bypass, astra FXD22D)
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

RUNS_DIR_NAME = 'autopilot-dispatch-runs'


def write_manifest(dirpath, run_id, fleet_task, role, runner, model, status,
                   started_at, commit=None, branch=None, fleet_readonly=False,
                   omit=(), role_null=False):
    """Write one manifest. `omit` drops the listed keys entirely, so a test can
    tell an ABSENT field from a field explicitly present as null. `role_null`
    writes role as an explicit JSON null (present but null), distinct from
    omitting the key."""
    m = {
        'run_id': run_id,
        'fleet_task': fleet_task,
        'role': None if role_null else role,
        'runner': runner,
        'model': model,
        'final_status': status,
        'started_at': started_at,
        'commit': commit,
        'branch': branch,
        'fleet_readonly': fleet_readonly,
    }
    for key in omit:
        m.pop(key, None)
    with open(os.path.join(dirpath, run_id + '.manifest.json'), 'w', encoding='utf-8') as fh:
        json.dump(m, fh)


def isolated_env(home, runs_root=None):
    """A throwaway runtime dir: HOME and TMPDIR both point inside the scratch, and
    AUTOPILOT_DISPATCH_RUNS_DIR is unset so the reader resolves its own default
    (runtime-paths order: TMPDIR is set and not /tmp -> $TMPDIR/<runs dir>)."""
    env = dict(os.environ)
    env['HOME'] = home
    env['TMPDIR'] = home
    env.pop('AUTOPILOT_DISPATCH_RUNS_DIR', None)
    env.pop('XDG_RUNTIME_DIR', None)
    return env


def default_runs_dir(home):
    return os.path.join(home, RUNS_DIR_NAME)


class D22Case(unittest.TestCase):
    def setUp(self):
        self.scratch = tempfile.mkdtemp(prefix='d22-test-')
        self.addCleanup(shutil.rmtree, self.scratch, True)
        self.home = os.path.join(self.scratch, 'home')
        os.makedirs(self.home)
        self.runs = os.path.join(self.scratch, 'runs')
        os.makedirs(self.runs)

    def run_d22(self, expect=None, extra=None):
        env = isolated_env(self.home)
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

    def test_mixed_role_distinct_ids_are_not_a_replacement(self):
        """Regression (counterexample, reviewer-replacement): the branch mapping is built
        from the implementer sample only. A reviewer task and an implementer task carrying
        the SAME branch with DISTINCT ids is normal seat handoff, not 沿用原單 broken --
        replacement_ids must stay 0. Removing the role filter makes this red (1)."""
        write_manifest(self.runs, 'r1', TASK_A, 'implementer', 'local', 'qwen4-a3b',
                       'committed', '2026-12-11T10:00:00Z', commit='a' * 40,
                       branch='impl/handoff')
        write_manifest(self.runs, 'r2', TASK_B, 'reviewer', 'agy', 'gpt-6.1-terra',
                       'no_op', '2026-12-11T12:00:00Z', branch='impl/handoff')
        r = self.run_d22(extra=['--no-criterion'])
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn('replacement_ids=0', r.stdout)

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

    def test_subsecond_timestamp_orders_after_the_second(self):
        """Regression (counterexample, timestamp-order): lexicographic sorting puts
        '11:00:00.100Z' BEFORE '11:00:00Z', so a commit at 11:00:00Z followed by failures
        at .100Z and 11:00:01Z would hide the threshold crossing. Chronologically the
        commit is FIRST and the trailing streak is 2 -- the reader must count it.
        Removing chronological parsing makes this red (missed_switches=0)."""
        write_manifest(self.runs, 'r1', TASK_A, 'implementer', 'local', 'qwen4-a3b',
                       'no_op', '2026-12-10T11:00:00.100Z', branch='fix/x8')
        write_manifest(self.runs, 'r2', TASK_A, 'implementer', 'local', 'qwen4-a3b',
                       'committed', '2026-12-10T11:00:00Z', commit='a' * 40,
                       branch='fix/x8')
        write_manifest(self.runs, 'r3', TASK_A, 'implementer', 'local', 'qwen4-a3b',
                       'no_op', '2026-12-10T11:00:01Z', branch='fix/x8')
        r = self.run_d22(extra=['--no-criterion'])
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn('missed_switches=1', r.stdout)
        self.assertIn(TASK_A, r.stdout)

    def test_unusable_timestamp_is_incomplete_evidence(self):
        """A sample manifest whose started_at cannot be parsed into a chronological
        value is incomplete evidence (exit 2), not a silently mis-ordered streak."""
        write_manifest(self.runs, 'r1', TASK_A, 'implementer', 'local', 'qwen4-a3b',
                       'no_op', '2026-12-10T11:00:00Z', branch='fix/x9')
        write_manifest(self.runs, 'r2', TASK_A, 'implementer', 'local', 'qwen4-a3b',
                       'no_op', 'not-a-timestamp', branch='fix/x9')
        r = self.run_d22(extra=['--no-criterion'])
        self.assertEqual(r.returncode, 2, r.stdout + r.stderr)
        self.assertIn('r2', r.stderr)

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

    def test_bare_empty_runs_dir_is_pending_without_overrides(self):
        """Regression (counterexample, empty-sample-bypass): the BARE pending path --
        no --expect, no --min-tasks override, no --no-criterion -- on an empty sample
        must stay exit 2. The previous test could pass on fixture provenance alone;
        this one exercises the pending floor itself (the default --min-tasks 1).
        Removing the floor makes it red (a bare 0/0 green)."""
        env = isolated_env(self.home)
        cmd = [sys.executable, '-B', D22, '--runs-dir', self.runs]
        r = subprocess.run(cmd, capture_output=True, text=True, env=env)
        self.assertEqual(r.returncode, 2, r.stdout + r.stderr)
        self.assertIn('pending', r.stderr.lower())

    def test_criterion_run_rejects_empty_sample_despite_min_tasks_zero(self):
        """Regression (counterexample, empty-sample-bypass): a criterion run
        (--expect, i.e. the acceptance gate) needs at least one observed task even
        when --min-tasks 0 disables the pending floor. An empty dir must never
        satisfy 'replacement_ids=0 missed_switches=0' vacuously. Removing the
        floor on the criterion path makes this red (exit 0)."""
        r = self.run_d22(expect=['replacement_ids=0', 'missed_switches=0'])
        self.assertEqual(r.returncode, 2, r.stdout + r.stderr)
        self.assertIn('pending', r.stderr.lower())

    # --- incomplete sample manifests are incomplete evidence ------------------
    def test_sample_manifest_missing_required_field_is_exit_2(self):
        """Regression (counterexample, incomplete-manifest-pass): an implementer
        manifest that lacks a field the measurement needs (here: no runner/model)
        cannot produce a seat reading. A fabricated '?|?' seat would turn a missing
        field into a fake same-seat streak. Incomplete evidence is exit 2, naming
        the manifest. Removing the field validation makes this red (exit 0)."""
        write_manifest(self.runs, 'r1', TASK_A, 'implementer', 'local', 'qwen4-a3b',
                       'no_op', '2026-12-10T11:00:00Z', branch='fix/x10',
                       omit=('runner',))
        write_manifest(self.runs, 'r2', TASK_A, 'implementer', 'local', 'qwen4-a3b',
                       'no_op', '2026-12-10T12:00:00Z', branch='fix/x10',
                       omit=('runner',))
        r = self.run_d22(extra=['--no-criterion'])
        self.assertEqual(r.returncode, 2, r.stdout + r.stderr)
        self.assertIn('r1', r.stderr)
        self.assertIn('r2', r.stderr)

    def test_sample_manifest_missing_fleet_task_is_scope_not_violation(self):
        """The writer emits fleet_task=null for unattributed dispatches (probe runs,
        panel checks). Those are OUT of the streak sample by the dispatch-strike
        scope -- not incomplete evidence -- so a reading-only run over such a
        manifest stays exit 0 and simply does not measure it. Removing the scope
        exclusion (or turning it into an evidence error) makes this red."""
        write_manifest(self.runs, 'r1', None, 'implementer', 'local', 'qwen4-a3b',
                       'committed', '2026-12-10T11:00:00Z', commit='a' * 40,
                       branch='fix/x11')
        r = self.run_d22(extra=['--no-criterion'])
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn('sample_size=0', r.stdout)

    def test_absent_commit_is_not_an_explicit_null(self):
        """Regression (counterexample, incomplete-manifest-pass): dispatch-strike
        reads commit === null; a manifest that simply LACKS the key is a different
        fact. An implementer sample manifest without a 'commit' key is incomplete
        evidence (exit 2), never treated as the explicit null that fails the run.
        Removing the distinction makes this red (exit 0 with a fabricated failure)."""
        write_manifest(self.runs, 'r1', TASK_A, 'implementer', 'local', 'qwen4-a3b',
                       'engine_unavailable', '2026-12-10T11:00:00Z',
                       branch='fix/x12', omit=('commit',))
        r = self.run_d22(extra=['--no-criterion'])
        self.assertEqual(r.returncode, 2, r.stdout + r.stderr)
        self.assertIn('r1', r.stderr)

    def test_explicit_null_commit_is_a_complete_failure_reading(self):
        """The positive control for the line above: an EXPLICIT commit null on a
        non-committed status is dispatch-strike's failure definition and stays
        measurable -- exit 0 under --no-criterion, the streak counted."""
        write_manifest(self.runs, 'r1', TASK_A, 'implementer', 'local', 'qwen4-a3b',
                       'no_op', '2026-12-10T11:00:00Z', commit=None, branch='fix/x13')
        write_manifest(self.runs, 'r2', TASK_A, 'implementer', 'local', 'qwen4-a3b',
                       'no_op', '2026-12-10T12:00:00Z', commit=None, branch='fix/x13')
        r = self.run_d22(extra=['--no-criterion'])
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn('missed_switches=1', r.stdout)

    def test_unattributable_run_still_maps_its_branch(self):
        """A committed implementer run with no fleet_task (the writer emits an
        explicit null for unattributed dispatches) is out of the STREAK sample by
        scope, but branch ownership is still observable: a replacement carried on
        that branch must still be caught. The reading stays exit 0
        (--no-criterion) with replacement_ids=1."""
        write_manifest(self.runs, 'r1', TASK_A, 'implementer', 'local', 'qwen4-a3b',
                       'committed', '2026-12-11T10:00:00Z', commit='a' * 40,
                       branch='feat/shared2')
        write_manifest(self.runs, 'r2', TASK_B, 'implementer', 'local', 'qwen4-a3b',
                       'committed', '2026-12-12T10:00:00Z', commit='b' * 40,
                       branch='feat/shared2')
        write_manifest(self.runs, 'r3', None, 'implementer', 'local', 'qwen4-a3b',
                       'committed', '2026-12-13T10:00:00Z', commit='c' * 40,
                       branch='feat/shared2')
        r = self.run_d22(extra=['--no-criterion'])
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn('replacement_ids=1', r.stdout)

    def test_fixture_run_never_satisfies_the_criterion(self):
        """The fixture readings print, but a criterion run on fixture provenance is
        refused: --expect must not be satisfiable from a test file."""
        write_manifest(self.runs, 'r1', TASK_A, 'implementer', 'local', 'qwen4-a3b',
                       'committed', '2026-12-11T10:00:00Z', commit='a' * 40,
                       branch='fix/x7')
        r = self.run_d22(expect=['replacement_ids=0', 'missed_switches=0'])
        self.assertEqual(r.returncode, 2, r.stdout + r.stderr)
        self.assertIn('provenance=fixture', r.stdout)

    # --- round-3 MUST-FIX controls (astra findings FXD22B) --------------------
    def test_attributed_run_with_absent_role_is_incomplete_evidence(self):
        """Regression (counterexample, d22-missing-role): a valid implementer task A
        plus a second attributed task B on the SAME branch whose manifest has NO role
        must not quietly pass 0/0. The role filters (streak candidate, branch map)
        discard a role-less manifest BEFORE the required-field check, so B's id never
        reaches replacement_ids. An attributed, non-readonly manifest with an absent
        role is incomplete evidence (exit 2) -- the required-field check must run
        before any role-based filtering. Removing the pre-filter validation makes
        this red (exit 0 with replacement_ids=0)."""
        write_manifest(self.runs, 'r1', TASK_A, 'implementer', 'local', 'qwen4-a3b',
                       'committed', '2026-12-11T10:00:00Z', commit='a' * 40,
                       branch='impl/roleless')
        write_manifest(self.runs, 'r2', TASK_B, 'implementer', 'local', 'qwen4-a3b',
                       'no_op', '2026-12-12T10:00:00Z', branch='impl/roleless',
                       omit=('role',))
        r = self.run_d22(extra=['--no-criterion'])
        self.assertEqual(r.returncode, 2, r.stdout + r.stderr)
        self.assertIn('r2', r.stderr)

    def test_attributed_run_with_null_role_is_incomplete_evidence(self):
        """Companion to the absent-role control: an EXPLICIT role null on an
        attributed manifest is equally unattributable to the role filters -- same
        exit 2. Distinguishes 'no role recorded' from the writer's deliberate
        unattributed scope exclusion, which is fleet_task=null, not role."""
        write_manifest(self.runs, 'r1', TASK_A, 'implementer', 'local', 'qwen4-a3b',
                       'committed', '2026-12-11T10:00:00Z', commit='a' * 40,
                       branch='impl/roleless2')
        write_manifest(self.runs, 'r2', TASK_B, 'implementer', 'local', 'qwen4-a3b',
                       'no_op', '2026-12-12T10:00:00Z', branch='impl/roleless2',
                       role_null=True)
        r = self.run_d22(extra=['--no-criterion'])
        self.assertEqual(r.returncode, 2, r.stdout + r.stderr)
        self.assertIn('r2', r.stderr)

    # --- round-4 MUST-FIX controls (astra findings FXD22C) --------------------
    def test_non_implementer_missing_commit_stays_out_of_scope(self):
        """Regression (counterexample, d22-reviewer-validation): an attributed,
        non-readonly manifest with a KNOWN non-implementer role (reviewer) is
        outside the measurement scope, so a measurement field it does not need
        (here: an absent commit) must not raise. A valid implementer task A plus
        reviewer task B on the same branch reads exit 0, replacement_ids=0,
        sample_size=1: B is skipped before the required-field check, not
        validated against implementer fields. Removing the role-based skip makes
        this red (exit 2 with an incomplete-evidence line naming r2)."""
        write_manifest(self.runs, 'r1', TASK_A, 'implementer', 'local', 'qwen4-a3b',
                       'committed', '2026-12-11T10:00:00Z', commit='a' * 40,
                       branch='impl/rev-nocommit')
        write_manifest(self.runs, 'r2', TASK_B, 'reviewer', 'agy', 'gpt-6.1-terra',
                       'no_op', '2026-12-12T10:00:00Z', branch='impl/rev-nocommit',
                       omit=('commit',))
        r = self.run_d22(extra=['--no-criterion'])
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn('replacement_ids=0', r.stdout)
        self.assertIn('sample_size=1', r.stdout)
        self.assertNotIn('r2', r.stderr)

    def test_roleless_nonimplementer_with_branch_is_incomplete_evidence(self):
        """Regression (counterexample, d22-branchless-role-bypass): an attributed,
        non-readonly manifest with a branch and an EXPLICIT role null must stay
        unclassifiable -- the run exits 2 and names the manifest. Branch absence
        cannot establish reviewer status: the previous shape let a second
        same-runner+model attributed implementer-shaped run (no role, no branch)
        disappear silently, so --no-criterion returned 0 instead of exit 2 on
        incomplete evidence. Only a KNOWN role classifies a manifest out of scope
        (the non-implementer skip above); the null-role error is not conditional
        on the branch. Removing the unconditional attributed null-role check makes
        this red (exit 0)."""
        write_manifest(self.runs, 'r1', TASK_A, 'implementer', 'local', 'qwen4-a3b',
                       'committed', '2026-12-11T10:00:00Z', commit='a' * 40,
                       branch='impl/rev-nullrole')
        write_manifest(self.runs, 'r2', TASK_B, None, 'agy', 'gpt-6.1-terra',
                       'no_op', '2026-12-12T10:00:00Z', role_null=True,
                       omit=('commit', 'branch'))
        r = self.run_d22(extra=['--no-criterion'])
        self.assertEqual(r.returncode, 2, r.stdout + r.stderr)
        self.assertIn('r2', r.stderr)

    def test_second_id_from_invalid_timestamp_is_not_a_replacement(self):
        """Regression (counterexample, d22-invalid-time-branch): two implementer
        tasks on ONE branch, the second carrying an unusable started_at. The
        timestamp rejection correctly excludes r2 from the streak sample, but the
        branch map must be built from that SAME validated sample: r2's id never
        reaches the map, replacement_ids stays 0 (the reading is still exit 2 --
        the unusable timestamp is incomplete evidence -- but it fabricates no
        replacement). Building the map from raw candidates makes this red
        (replacement_ids=1)."""
        write_manifest(self.runs, 'r1', TASK_A, 'implementer', 'local', 'qwen4-a3b',
                       'committed', '2026-12-11T10:00:00Z', commit='a' * 40,
                       branch='impl/invalid-ts')
        write_manifest(self.runs, 'r2', TASK_B, 'implementer', 'local', 'qwen4-a3b',
                       'no_op', 'invalid', branch='impl/invalid-ts')
        r = self.run_d22(extra=['--no-criterion'])
        self.assertEqual(r.returncode, 2, r.stdout + r.stderr)
        self.assertIn('replacement_ids=0', r.stdout)
        self.assertIn('r2', r.stderr)

    def test_unattributed_roleless_run_stays_out_of_scope(self):
        """Positive control for the two above: fleet_task null is the writer's
        deliberate scope exclusion (unattributed dispatch), so its missing role is
        NOT incomplete evidence -- the reading stays exit 0 and does not measure
        the manifest. Turning every role-less manifest into an error would make
        this red."""
        write_manifest(self.runs, 'r1', TASK_A, 'implementer', 'local', 'qwen4-a3b',
                       'committed', '2026-12-11T10:00:00Z', commit='a' * 40,
                       branch='impl/unattributed')
        write_manifest(self.runs, 'r2', None, 'implementer', 'local', 'qwen4-a3b',
                       'committed', '2026-12-12T10:00:00Z', commit='b' * 40,
                       branch='impl/unattributed', omit=('role',))
        r = self.run_d22(extra=['--no-criterion'])
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)

    def test_invalid_manifest_is_excluded_and_reported_once(self):
        """Regression (counterexample, d22-invalid-sample-reuse): two same-seat
        engine_unavailable manifests missing commit used to be validated once
        (error recorded) and then MEASURED anyway -- the sample loop re-admitted
        them, fabricating missed_switches=1 alongside the exit 2. A manifest that
        fails validation is reported once and excluded from every measurement
        collection: exactly one error line naming it, and sample_size=0 even
        though the streak would be a crossing without the exclusion. Removing the
        exclusion makes this red (a second r1 error line / sample_size=2)."""
        write_manifest(self.runs, 'r1', TASK_A, 'implementer', 'local', 'qwen4-a3b',
                       'engine_unavailable', '2026-12-10T11:00:00Z',
                       branch='fix/x14', omit=('commit',))
        write_manifest(self.runs, 'r2', TASK_A, 'implementer', 'local', 'qwen4-a3b',
                       'engine_unavailable', '2026-12-10T12:00:00Z',
                       branch='fix/x14', omit=('commit',))
        r = self.run_d22(extra=['--no-criterion'])
        self.assertEqual(r.returncode, 2, r.stdout + r.stderr)
        self.assertEqual(len([l for l in r.stderr.splitlines() if 'r1' in l]), 1)
        self.assertEqual(len([l for l in r.stderr.splitlines() if 'r2' in l]), 1)
        self.assertIn('sample_size=0', r.stdout)

    def test_manifest_missing_started_at_reports_one_error(self):
        """Regression (counterexample, d22-invalid-sample-reuse): a manifest
        missing started_at used to be counted twice -- once by the required-field
        validation and again by the sample loop's timestamp check on the same
        manifest. Each candidate is validated once; one error line per manifest."""
        write_manifest(self.runs, 'r1', TASK_A, 'implementer', 'local', 'qwen4-a3b',
                       'no_op', '2026-12-10T11:00:00Z', branch='fix/x15',
                       omit=('started_at',))
        r = self.run_d22(extra=['--no-criterion'])
        self.assertEqual(r.returncode, 2, r.stdout + r.stderr)
        self.assertEqual(len([l for l in r.stderr.splitlines() if 'r1' in l]), 1)

    def test_invalid_manifest_cannot_fabricate_a_streak(self):
        """The measurement half of d22-invalid-sample-reuse: a VALID manifest
        (committed) plus an INVALID sibling (no commit key) on the same task must
        not produce missed_switches=1 -- the invalid sibling is excluded from the
        sample, so the trailing streak is 0. Exit 2 still fires (incomplete
        evidence) and the printed reading must say missed_switches=0."""
        write_manifest(self.runs, 'r1', TASK_A, 'implementer', 'local', 'qwen4-a3b',
                       'committed', '2026-12-10T11:00:00Z', commit='a' * 40,
                       branch='fix/x16')
        write_manifest(self.runs, 'r2', TASK_A, 'implementer', 'local', 'qwen4-a3b',
                       'engine_unavailable', '2026-12-10T12:00:00Z',
                       branch='fix/x16', omit=('commit',))
        r = self.run_d22(extra=['--no-criterion'])
        self.assertEqual(r.returncode, 2, r.stdout + r.stderr)
        self.assertIn('missed_switches=0', r.stdout)

    def test_fractional_timestamp_truncates_not_rounds(self):
        """Regression (counterexample, d22-fraction-rounding): the ordering key
        must carry no precision the fleet's timestamp format does not have --
        dispatch-strike's Date.parse keeps milliseconds, so digits past the
        third are truncated, never rounded up. Pinned shape (astra's): r1 no_op
        at 11:00:01Z, r2 committed at 11:00:00.9999999Z, r3 no_op at 11:00:02Z.
        Truncated, r2 (…00.999) precedes both failures: the trailing streak is
        r2's commit-then-r1-then-r3 tail -> r1,r3 = 2 same-seat failures ->
        missed_switches=1. Rounded, r2 jumps to 11:00:01.000, sorts AFTER r1
        (filename tie-break cannot save it: 11:00:01.000 > 11:00:01.000 tie ->
        r1 < r2 by name, so r1 first, then r2 commit, then r3: trailing streak 1)
        and the crossing is hidden. Removing truncation (round instead) makes
        this red (missed_switches=0)."""
        write_manifest(self.runs, 'r1', TASK_A, 'implementer', 'local', 'qwen4-a3b',
                       'no_op', '2026-12-10T11:00:01Z', branch='fix/x17')
        write_manifest(self.runs, 'r2', TASK_A, 'implementer', 'local', 'qwen4-a3b',
                       'committed', '2026-12-10T11:00:00.9999999Z', commit='a' * 40,
                       branch='fix/x17')
        write_manifest(self.runs, 'r3', TASK_A, 'implementer', 'local', 'qwen4-a3b',
                       'no_op', '2026-12-10T11:00:02Z', branch='fix/x17')
        r = self.run_d22(extra=['--no-criterion'])
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn('missed_switches=1', r.stdout)
        self.assertIn(TASK_A, r.stdout)


class D22LivePathCase(unittest.TestCase):
    """Regression (counterexample, criterion-negative-control): every other case reads
    fixtures through the --runs-dir seam, so removing the criterion enforcement or the
    expectation comparison would leave the suite green. These cases exercise the
    DEFAULT reader -- no --runs-dir, no --min-tasks override, no --no-criterion --
    against an isolated throwaway runtime dir (HOME and TMPDIR inside the scratch,
    runs resolved through the TMPDIR branch of runtime-paths), and assert the exit
    code of the criterion itself: 1 per violation, 1 per mismatched expectation,
    0 for matching clean evidence."""

    def setUp(self):
        self.scratch = tempfile.mkdtemp(prefix='d22-live-')
        self.addCleanup(shutil.rmtree, self.scratch, True)
        self.home = os.path.join(self.scratch, 'home')
        os.makedirs(self.home)
        self.runs = default_runs_dir(self.home)
        os.makedirs(self.runs)
        self.env = isolated_env(self.home)

    def run_default(self, expect=None, extra=None):
        cmd = [sys.executable, '-B', D22]
        for e in (expect or []):
            cmd += ['--expect', e]
        cmd += (extra or [])
        return subprocess.run(cmd, capture_output=True, text=True, env=self.env)

    def test_clean_evidence_passes_the_default_criterion(self):
        """Positive control: one task, failure then committed, one branch one id.
        The default reader on this isolated runtime dir must exit 0."""
        write_manifest(self.runs, 'r1', TASK_A, 'implementer', 'local', 'qwen4-a3b',
                       'verify_failed', '2026-12-10T11:00:00Z', branch='feat/clean')
        write_manifest(self.runs, 'r2', TASK_A, 'implementer', 'local', 'qwen4-a3b',
                       'committed', '2026-12-10T14:00:00Z', commit='a' * 40,
                       branch='feat/clean')
        r = self.run_default()
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn('provenance=live', r.stdout)

    def test_same_seat_violation_exits_1_on_the_default_path(self):
        """Negative control: two same-seat failures cross the threshold. Removing the
        criterion enforcement makes this red (exit 0)."""
        write_manifest(self.runs, 'r1', TASK_A, 'implementer', 'grok', 'grok-4.7',
                       'boundary_rejected', '2026-12-10T11:00:00Z', branch='fix/live1')
        write_manifest(self.runs, 'r2', TASK_A, 'implementer', 'grok', 'grok-4.7',
                       'boundary_rejected', '2026-12-10T12:00:00Z', branch='fix/live1')
        r = self.run_default()
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn('missed_switches=1', r.stdout)
        self.assertIn('unmet', r.stderr.lower())

    def test_replacement_violation_exits_1_on_the_default_path(self):
        """Negative control: a second fleet-task id on the first's branch. Removing
        the criterion enforcement makes this red (exit 0)."""
        write_manifest(self.runs, 'r1', TASK_A, 'implementer', 'local', 'qwen4-a3b',
                       'committed', '2026-12-11T10:00:00Z', commit='a' * 40,
                       branch='feat/shared')
        write_manifest(self.runs, 'r2', TASK_B, 'implementer', 'local', 'qwen4-a3b',
                       'no_op', '2026-12-14T05:00:00Z', branch='feat/shared')
        r = self.run_default()
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn('replacement_ids=1', r.stdout)
        self.assertIn('unmet', r.stderr.lower())

    def test_mismatched_expectation_exits_1_on_the_default_path(self):
        """Negative control: the board is clean but --expect asks for a value the
        measurement does not have. Removing the expectation comparison makes this
        red (exit 0)."""
        write_manifest(self.runs, 'r1', TASK_A, 'implementer', 'local', 'qwen4-a3b',
                       'committed', '2026-12-11T10:00:00Z', commit='a' * 40,
                       branch='feat/clean2')
        r = self.run_default(expect=['tasks=2'])
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn('mismatch', r.stderr.lower())

    def test_matching_expectation_exits_0_on_the_default_path(self):
        """The expectation comparison's positive control: a matching --expect on
        clean evidence exits 0, so the mismatch case above is not green-by-default."""
        write_manifest(self.runs, 'r1', TASK_A, 'implementer', 'local', 'qwen4-a3b',
                       'committed', '2026-12-11T10:00:00Z', commit='a' * 40,
                       branch='feat/clean3')
        r = self.run_default(expect=['tasks=1', 'replacement_ids=0', 'missed_switches=0'])
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)


if __name__ == '__main__':
    unittest.main(verbosity=2)