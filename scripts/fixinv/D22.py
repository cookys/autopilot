#!/usr/bin/env python3
"""D22.py -- read-only reader: 驗收不過沿用原單並累計失敗，達門檻換引擎或換做法 (debt 22, S8).

The rule (root CLAUDE.md): 同一件事失敗兩次，就換方法或換引擎. The ladder (scripts/ticket-run.sh,
second-round ladder): a failed acceptance re-dispatches on the SAME branch under the SAME fleet
task (AUTOPILOT_HETERO_REUSE_BRANCH=1) on the NEXT engine (resolve_next_engine excludes the
round-1 seat), two rounds at most, then escalated. D22 measures whether the live dispatch
records actually show that behaviour, from the run manifests only:

  replacement_ids  -- work continued under a SECOND fleet-task id on a branch an earlier task
                      already carried. The ladder reuses the task id (沿用原單); a distinct
                      second id on one branch is a replacement, not reuse. One id per branch
                      across any number of branches is normal and never counts.
  missed_switches  -- a task whose TRAILING consecutive-failure streak (the run dispatch-
                      strike.js would count from the last finished run backwards) reaches
                      the threshold of 2 with EVERY run of the streak on the same
                      runner+model seat. The failure definition is dispatch-strike verbatim:
                      final_status in {no_op, failure, boundary_rejected}, or commit === null
                      with final_status != "committed". fleet_readonly manifests are skipped
                      (dispatch-strike isFleetReadonly); role must be "implementer" -- review
                      dispatches (role=reviewer) are not implementer failures. A streak that
                      ended in a committed dispatch has a trailing streak of 0 and crossed
                      nothing; a streak spanning seats (the second run already moved
                      engines) is the rule HELD and is not counted. Each task counts at most
                      once per key.

Usage:
  python3 -B scripts/fixinv/D22.py [--runs-dir <dir>] [--expect K=V]... [--no-criterion]
                                    [--min-tasks <n>]

The runs dir resolves like scripts/lib/runtime-paths.js runsDir: --runs-dir, else
$AUTOPILOT_DISPATCH_RUNS_DIR, else $TMPDIR/autopilot-dispatch-runs when TMPDIR is set and is
not /tmp, else the XDG chain (XDG_RUNTIME_DIR/autopilot/..., /run/user/<uid>/autopilot/...,
/dev/shm/autopilot-<uid>/..., /tmp/autopilot-<uid>/...).

Output -- every field is derived from those observations, nothing is assumed:
  scope=runs-dir@<path>
  time=<iso8601>              when this reading was taken
  inputs=<n>                  manifests read
  sample_size=<n>             implementer-role manifests with a fleet_task (the measured sample)
  tasks=<n>                   distinct fleet tasks observed
  thresholds_crossed=<n>      tasks whose trailing streak reached >= 2 (dispatch-strike)
  replacement_ids=<n>         branches carried by more than one fleet-task id
  missed_switches=<n>         tasks with a same-seat failure streak of length >= 2
  measured=<n>                manifests actually measured
  provenance=live|fixture-dir
  id=<task|branch> reason=<why>   one line per counted violation (repeatable)

Exit codes:
  0  every --expect key matched AND replacement_ids == 0 AND missed_switches == 0
  1  a criterion was unmet, or an --expect key did not match
  2  missing, incomplete or ambiguous evidence, pending sample, or a usage error.
     Fail-closed: a manifest that cannot be parsed is ambiguous evidence (exit 2), never
     skipped silently; an empty sample stays pending; a measured-sample manifest missing
     a field the measurement needs -- or carrying an unusable timestamp -- is incomplete
     evidence (exit 2), and an absent commit is NOT the explicit null that fails a run;
     a criterion run (--expect) requires at least one observed task even when
     --min-tasks is 0, so an empty directory can never satisfy 0/0 vacuously; and a
     fixture-shaped runs dir (--runs-dir pointing at a directory that is not the
     resolved live dir) prints its readings but is refused as live proof when a
     criterion --expect is requested.
"""

from __future__ import annotations

import argparse
import datetime as _dt
import json
import os
import re
import sys

EXIT_OK = 0
EXIT_UNMET = 1
EXIT_EVIDENCE = 2

RUNS_DIR_NAME = 'autopilot-dispatch-runs'
FAILURE_STATUSES = ('no_op', 'failure', 'boundary_rejected')
THRESHOLD = 2

# Fields every measured-sample manifest must carry, because a measurement is computed
# FROM them: role classifies the seat scope (an attributed manifest with no role cannot
# be filtered into implementer or reviewer scope -- it is validated BEFORE any role
# filter), runner+model form the seat, final_status+commit feed the failure reading,
# branch feeds the replacement reading, started_at orders the streak. A missing one
# fabricates a reading (a '?|?' seat, a fabricated failure, a dropped task id) and is
# incomplete evidence, exit 2 -- never skipped silently. fleet_task is deliberately
# NOT here: the writer emits an explicit null for unattributed dispatches (they are out
# of the streak sample by the dispatch-strike scope), so an absent/null fleet_task is a
# scope exclusion, not incomplete evidence.
REQUIRED_SAMPLE_FIELDS = ('role', 'runner', 'model', 'final_status',
                          'commit', 'branch', 'started_at')

# ISO-8601 as the fleet writes it: 'YYYY-MM-DDThh:mm:ss[.fff...]Z' (the writer's
# date -u +%FT%TZ shape). Parsed into a chronological value, not compared as text:
# lexicographically '11:00:00.100Z' sorts BEFORE '11:00:00Z', which would hide a
# threshold crossing behind a mis-ordered streak. The fraction is TRUNCATED to
# millisecond precision (dispatch-strike's Date.parse keeps no finer digits), so
# '…00.9999999Z' can never round up into the next second and mis-order the streak.
_TS_RE = re.compile(r'^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(\.\d+)?[Zz]$')


class EvidenceError(Exception):
    pass


def _is_fleet_readonly(manifest) -> bool:
    """dispatch-strike.js isFleetReadonly, verbatim."""
    return manifest is not None and isinstance(manifest, dict) \
        and manifest.get('fleet_readonly') is True


def _is_failure(manifest) -> bool:
    """dispatch-strike.js failure definition, verbatim (commit === null semantics).
    Only ever called on validated sample manifests, where 'commit' in the manifest
    means the key is present: an explicit null, the JS `commit ?? null` reading."""
    status = manifest.get('final_status')
    commit = manifest.get('commit')
    return status in FAILURE_STATUSES or (commit is None and status != 'committed')


def _seat(manifest) -> str:
    return '%s|%s' % (manifest.get('runner') or '?', manifest.get('model') or '?')


def _has_seat_evidence(manifest) -> bool:
    """Scope test for the role-absent check: a role-less attributed manifest is
    unclassifiable implementer evidence only when it carries a branch -- the
    replacement reading's ownership key, the one measurement a role-less manifest
    would silently corrupt. A role-less manifest without a branch (even with a
    seat) is an out-of-scope readback: no reading is computed from it."""
    return bool(manifest.get('branch'))


def _validate_sample_manifest(manifest):
    """Every field a measurement is computed from must be PRESENT and USABLE.
    Absence or null is incomplete evidence (the caller turns this into exit 2):
    a missing runner/model would fabricate a '?|?' seat, a missing commit must not
    be read as the explicit null that fails a run, and a missing branch cannot
    carry a replacement reading. `role` is validated HERE, before any role-based
    filtering: an attributed, non-readonly manifest whose role is absent or null
    cannot be classified as implementer or reviewer scope, and letting the role
    filters discard it first would silently drop a second task id from the
    replacement reading (a missing-role bypass). fleet_task is NOT in this list:
    the writer emits an explicit null for unattributed dispatches, which are out
    of the streak sample by scope (the dispatch-strike definition) -- see the
    sample filter in measure(). Raises once per manifest; the caller records the
    error and excludes the manifest from EVERY measurement collection."""
    missing = [k for k in REQUIRED_SAMPLE_FIELDS if k not in manifest]
    if missing:
        raise EvidenceError(
            'incomplete evidence: %s is missing required field(s) %s'
            % (manifest.get('_name', '?'), ', '.join(missing)))
    if manifest.get('role') is None:
        raise EvidenceError(
            'incomplete evidence: %s has a null role; an attributed manifest must '
            'say which seat scope it belongs to' % manifest.get('_name', '?'))


def _time_key(manifest):
    """dispatch-strike orders by started_at then manifest name -- but into a
    CHRONOLOGICAL value (Date.parse in strike.js), never raw text. Returns
    (epoch-microseconds, filename); an unusable timestamp raises EvidenceError so
    the caller can exit 2 instead of ordering the streak on garbage."""
    raw = manifest.get('started_at')
    if not isinstance(raw, str):
        raise EvidenceError('incomplete evidence: %s has an unusable started_at %r'
                            % (manifest.get('_name', '?'), raw))
    mt = _TS_RE.match(raw)
    if not mt:
        raise EvidenceError('incomplete evidence: %s has an unusable started_at %r'
                            % (manifest.get('_name', '?'), raw))
    year, month, day, hour, minute, second, frac = mt.groups()
    try:
        base = _dt.datetime(int(year), int(month), int(day), int(hour), int(minute),
                            int(second), tzinfo=_dt.timezone.utc)
    except ValueError as exc:
        raise EvidenceError('incomplete evidence: %s has an unusable started_at %r (%s)'
                            % (manifest.get('_name', '?'), raw, exc))
    micros = 0
    if frac:
        # Truncate the fraction to MILLISECOND precision -- dispatch-strike orders
        # with Date.parse, which cannot represent digits past the third. Rounding
        # '…00.9999999Z' up moves the run into the next second and can sort it past
        # a run at that second, hiding (or fabricating) a threshold crossing.
        micros = int(frac[1:4].ljust(3, '0')) * 1000
    epoch_us = int(base.timestamp()) * 1_000_000 + micros
    return epoch_us, manifest.get('_name') or ''


def runs_dir_default() -> str:
    """Mirrors scripts/lib/runtime-paths.js runsDir() resolution order."""
    env = os.environ
    explicit = env.get('AUTOPILOT_DISPATCH_RUNS_DIR')
    if explicit:
        return explicit
    t = env.get('TMPDIR')
    if t and t.rstrip('/') != '/tmp':
        return os.path.join(t, RUNS_DIR_NAME)
    xdg = env.get('XDG_RUNTIME_DIR')
    if xdg and os.path.isabs(xdg):
        return os.path.join(xdg, 'autopilot', RUNS_DIR_NAME)
    try:
        uid = os.getuid()
    except AttributeError:  # pragma: no cover - POSIX only
        uid = None
    if uid is not None:
        run_user = os.path.join('/run/user', str(uid))
        if os.path.isdir(run_user):
            return os.path.join(run_user, 'autopilot', RUNS_DIR_NAME)
        if os.path.isdir('/dev/shm'):
            return os.path.join('/dev/shm', 'autopilot-%d' % uid, RUNS_DIR_NAME)
    return os.path.join('/tmp', 'autopilot-%s' % (uid if uid is not None else 'unknown'),
                        RUNS_DIR_NAME)


def read_manifests(dirpath: str):
    """Every *.manifest.json in dirpath. Unparsable files are reported, not skipped:
    a manifest that cannot be read is ambiguous evidence the reader must name."""
    if not os.path.isdir(dirpath):
        raise EvidenceError('missing evidence: runs dir does not exist: %s' % dirpath)
    names = sorted(n for n in os.listdir(dirpath) if n.endswith('.manifest.json'))
    manifests = []
    unreadable = []
    for name in names:
        path = os.path.join(dirpath, name)
        try:
            with open(path, encoding='utf-8') as fh:
                parsed = json.load(fh)
        except (OSError, ValueError) as exc:
            unreadable.append(name)
            continue
        if not isinstance(parsed, dict):
            unreadable.append(name)
            continue
        parsed['_name'] = name
        manifests.append(parsed)
    return manifests, unreadable


def measure(args, dirpath: str, live_default: bool):
    manifests, unreadable = read_manifests(dirpath)

    # Every manifest is classified BEFORE any filtering, and each candidate is
    # validated exactly ONCE:
    #  - only the IMPLEMENTER seat scope is measured. A manifest whose role is a
    #    known non-implementer (reviewer, ...) is out of scope by the
    #    dispatch-strike definition, so its fields are NEVER validated against
    #    measurement requirements: a reviewer manifest missing commit is not
    #    incomplete evidence, it is a skipped readback. Skipping happens before
    #    the required-field check, not after (out-of-scope-validation).
    #  - a role-less manifest (absent or null) on an attributed IMPLEMENTER run
    #    is incomplete evidence, exit 2: it cannot be classified into the
    #    measured seat scope, and letting the role filters discard it first would
    #    drop a second task id from the replacement reading before the
    #    required-field check ever saw it (missing-role bypass). Role absence is
    #    judged against the implementer scope only -- an attributed reviewer with
    #    a null role is still a non-implementer readback.
    #  - unattributed runs (fleet_task null) are out of scope by the dispatch-strike
    #    definition, so their missing role is a scope exclusion, not an error.
    #  - a manifest that fails validation is recorded once and excluded from EVERY
    #    measurement collection (sample, streak, branch map): measuring it anyway
    #    would fabricate a reading from evidence the reader already called unusable.
    candidates = []
    incomplete = []
    for m in manifests:
        if _is_fleet_readonly(m):
            continue  # dispatch-strike skips readonly readbacks entirely
        if m.get('role') is None:
            if m.get('fleet_task') and _has_seat_evidence(m):
                incomplete.append(EvidenceError(
                    'incomplete evidence: %s has no role; cannot classify scope '
                    'for an attributed manifest' % m.get('_name', '?')))
            continue
        if m.get('role') != 'implementer':
            continue  # non-implementer seat: out of measurement scope, never validated
        if m.get('fleet_task') is None:
            continue  # unattributed: out of the streak sample by scope
        try:
            _validate_sample_manifest(m)
        except EvidenceError as exc:
            incomplete.append(exc)
            continue
        candidates.append(m)

    # The measured sample: validated implementer-role candidates carrying a fleet
    # task. Reviewer dispatches and readonly readbacks are out of scope by the
    # dispatch-strike definition. A measured candidate carrying an unusable
    # started_at is incomplete evidence, exit 2: the streak order would be a guess,
    # and silently dropping it would shrink the sample under the reading's claim of
    # completeness -- but the failed candidate is excluded here and never
    # re-measured, and its error is reported once (not a second time below).
    sample = []
    for m in candidates:
        if m.get('role') != 'implementer' or not m.get('fleet_task'):
            continue
        try:
            _time_key(m)
        except EvidenceError as exc:
            incomplete.append(exc)
            continue
        sample.append(m)

    by_task = {}
    for m in sample:
        by_task.setdefault(m['fleet_task'], []).append(m)
    for lst in by_task.values():
        # dispatch-strike order: started_at then manifest name -- parsed into
        # chronological values, never compared as text. Unmeasured candidates were
        # already excluded; a parsable timestamp is guaranteed here.
        lst.sort(key=_time_key)

    violations = []

    # missed_switches: any consecutive failure run of length >= 2 entirely on one seat.
    # The streak is the trailing one dispatch-strike would count: when the task is still
    # open on failures, that is the whole tail; a run that ended in a committed dispatch
    # has a trailing streak of 0 and crossed nothing.
    missed = []
    for task, lst in sorted(by_task.items()):
        tail = []
        for m in reversed(lst):
            if _is_failure(m):
                tail.append(m)
            else:
                break
        tail.reverse()
        if len(tail) >= THRESHOLD and len({_seat(x) for x in tail}) == 1:
            missed.append(task)
            violations.append((task, 'missed_switch: trailing failure streak reached %d '
                               'on one seat (%s)' % (THRESHOLD, _seat(tail[-1]))))

    # thresholds_crossed: the trailing streak (dispatch-strike strikes) reached >= 2.
    crossed = 0
    for task, lst in sorted(by_task.items()):
        count = 0
        for m in reversed(lst):
            if _is_failure(m):
                count += 1
            else:
                break
        if count >= THRESHOLD:
            crossed += 1

    # replacement_ids: a branch carried by more than one fleet-task id. The map is
    # built from the timestamp-validated SAMPLE only -- the ladder reuses the
    # task id on the implementer branch, so a second IMPLEMENTER id is a
    # replacement, while a reviewer task sharing the branch (review seat handoff)
    # is not implementer work and never counts. A candidate rejected for an
    # unusable timestamp is excluded from the map too: its id was never measured,
    # and keeping it would fabricate a replacement from evidence the reader
    # already called unusable (invalid-evidence-reuse). An unattributed run
    # (fleet_task null) carries no id, so it contributes nothing to the map but
    # does not break it either.
    by_branch = {}
    for m in sample:
        branch = m.get('branch')
        task = m.get('fleet_task')
        if branch and task:
            by_branch.setdefault(branch, set()).add(task)
    replaced = sorted(b for b, ids in by_branch.items() if len(ids) > 1)
    for branch in replaced:
        violations.append((branch, 'replacement: branch carried by %d fleet-task ids (%s)'
                           % (len(by_branch[branch]), ', '.join(sorted(by_branch[branch])))))

    return {
        'scope': 'runs-dir@%s' % dirpath,
        'provenance': 'live' if live_default else 'fixture-dir',
        'inputs': len(manifests),
        'unreadable': unreadable,
        'incomplete': incomplete,
        'sample_size': len(sample),
        'tasks': len(by_task),
        'thresholds_crossed': crossed,
        'replacement_ids': len(replaced),
        'missed_switches': len(missed),
        'measured': len(sample),
        'violations': violations,
    }


def check_expectations(report, expects):
    """--expect K=V is read off the measured line, never guessed from a default."""
    problems = []
    for spec in expects:
        if '=' not in spec:
            problems.append('usage: --expect needs KEY=VALUE, got %r' % spec)
            continue
        key, want = spec.split('=', 1)
        key, want = key.strip(), want.strip()
        if key not in ('inputs', 'sample_size', 'tasks', 'thresholds_crossed',
                       'replacement_ids', 'missed_switches', 'measured'):
            problems.append('mismatch: --expect key %r is not a measured value' % key)
            continue
        got = report[key]
        if str(got) != want:
            problems.append('mismatch: %s expected %s, measured %s' % (key, want, got))
    return problems


def criterion_unmet(report) -> bool:
    """The D22 criterion itself: no replacement ids, no missed switches."""
    return report['replacement_ids'] != 0 or report['missed_switches'] != 0


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(add_help=True, description=__doc__.splitlines()[0])
    parser.add_argument('--runs-dir', default=None,
                        help='test seam: read manifests from this directory instead of the '
                             'resolved live runs dir')
    parser.add_argument('--expect', action='append', default=[],
                        help='KEY=VALUE that must hold; repeatable')
    parser.add_argument('--min-tasks', type=int, default=1,
                        help='minimum tasks observed before the reading is not pending '
                             '(default 1)')
    parser.add_argument('--no-criterion', action='store_true',
                        help='print the reading only; do not apply the 0/0 criterion')
    args = parser.parse_args(argv)

    default_dir = runs_dir_default()
    dirpath = args.runs_dir or default_dir
    # Provenance is about the SOURCE, not the seam: a fixture read through --runs-dir is
    # fixture provenance even when --runs-dir happens to equal the resolved live dir.
    live_default = args.runs_dir is None

    try:
        report = measure(args, dirpath, live_default)
    except EvidenceError as exc:
        sys.stderr.write('D22: %s\n' % exc)
        return EXIT_EVIDENCE

    now = _dt.datetime.now(_dt.timezone.utc).replace(microsecond=0).isoformat()
    print('scope=%s' % report['scope'])
    print('time=%s' % now)
    print('inputs=%d' % report['inputs'])
    if report['unreadable']:
        print('unreadable=%d' % len(report['unreadable']))
        for name in report['unreadable']:
            print('id=%s reason=ambiguous-evidence-manifest' % name)
    for exc in report['incomplete']:
        print('id=%s reason=incomplete-evidence-manifest' % exc)
    print('sample_size=%d' % report['sample_size'])
    print('tasks=%d' % report['tasks'])
    print('thresholds_crossed=%d' % report['thresholds_crossed'])
    print('measured=%d' % report['measured'])
    print('replacement_ids=%d' % report['replacement_ids'])
    print('missed_switches=%d' % report['missed_switches'])
    print('provenance=%s' % report['provenance'])
    for ident, why in report['violations']:
        print('id=%s reason=%s' % (ident, why))

    # Incomplete evidence: a measured-sample manifest missing a field the reading is
    # computed from (or carrying an unusable timestamp). The readings print, but no
    # criterion may be satisfied from a sample with an incomplete member.
    if report['incomplete']:
        for exc in report['incomplete']:
            sys.stderr.write('D22: %s\n' % exc)
        sys.stderr.write('D22: incomplete evidence: %d manifest(s) lack a field the '
                         'measurement needs\n' % len(report['incomplete']))
        return EXIT_EVIDENCE

    # Pending: no observations yet. A bare run that read nothing must never be a green 0.
    if report['tasks'] < args.min_tasks:
        sys.stderr.write('D22: pending — tasks_observed=%d < min=%d; no implementer '
                         'dispatches with a fleet task in %s\n'
                         % (report['tasks'], args.min_tasks, dirpath))
        return EXIT_EVIDENCE

    # A criterion run (--expect, the acceptance gate) needs at least one observed
    # task even when --min-tasks 0 disables the pending floor: an empty sample must
    # never satisfy 'replacement_ids=0 missed_switches=0' vacuously.
    if args.expect and report['tasks'] == 0:
        sys.stderr.write('D22: pending — a criterion run needs at least one observed '
                         'task; sample is empty in %s\n' % dirpath)
        return EXIT_EVIDENCE

    # A fixture-shaped runs dir is not a measurement of the live board: it prints its
    # readings, but an --expect run (the criterion) is refused.
    if report['provenance'] != 'live' and args.expect:
        sys.stderr.write('D22: live evidence missing: the manifests came from %s, '
                         'not the resolved live runs dir\n' % report['provenance'])
        return EXIT_EVIDENCE

    # Ambiguous evidence: a manifest that cannot be read means the board itself is not
    # fully observable. The readings print, but no criterion may be satisfied from a
    # sample with an unreadable member.
    if report['unreadable']:
        sys.stderr.write('D22: ambiguous evidence: %d manifest(s) unreadable; the '
                         'reading is incomplete\n' % len(report['unreadable']))
        return EXIT_EVIDENCE

    problems = check_expectations(report, args.expect)
    if not args.no_criterion and criterion_unmet(report):
        problems.append('unmet: replacement_ids=%d missed_switches=%d, criterion is 0/0'
                        % (report['replacement_ids'], report['missed_switches']))
    if problems:
        for problem in problems:
            sys.stderr.write('D22: %s\n' % problem)
        return EXIT_UNMET
    return EXIT_OK


if __name__ == '__main__':
    sys.exit(main())