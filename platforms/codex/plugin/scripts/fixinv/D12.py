#!/usr/bin/env python3
"""D12.py -- read-only reader: how many recent dispatch assignments backfilled into backlogged seats.

D12 · S2 scope (PM operating loop, 自動接續): refill is a CONTINUATION of a seat that is working --
when one ticket finishes the next starts within a courier cycle. It is NOT a dump into a seat that
is stuck: a seat whose floor state shows no startable work (capped, or every startable row held)
is BACKLOGGED, and assignments that keep arriving there are backlogged_inflow. This reader measures
that inflow from live records and nothing else.

Observations (all read-only; this script never writes a fleet task, never dispatches):
  * recent assignments  `<runsDir>/*.manifest.json` (the dispatch manifests the events contract
                        reads for `dispatch.started`; dir from AUTOPILOT_DISPATCH_RUNS_DIR, else
                        the runtime-paths chain's private dir), filtered to this repo by
                        repo_identity when the manifest carries one, to the --window-s hours
                        old by `started_at`. Attribution, first match wins: the manifest `lane`
                        when it equals a floor seat's short name, else the manifest `fleet_task`
                        resolved through the hub row's owner (assignee_addr/owner), else the
                        task id printed in the manifest name (refill dispatches). A manifest
                        nobody can attribute is PENDING, never dropped.
  * seat capacity      `fleet patrol floor --all --json` (AUTOPILOT_FLEET_BIN, else `fleet`):
                        `{seats:[{seat, queued, startable?, startable_tasks?, stale?, capped?}]}`,
                        the older `{couriers:[{seats}]}` envelope accepted (hooks/subagent-refill.js
                        floorSeats). A seat is backlogged when it carries `capped`, is `stale`, or
                        every `startable_tasks` row is budget_capped or held by another seat's
                        live task wait / ball holder (the subagent-refill isStartableTask rules).
  * hub rows           `fleet tasks --all --json` -- the running/queued rows that say who owns a
                        task (assignee_addr/owner) and whether a wait holds it.
  * clock              the host clock, one reading, printed as `time=`.

Usage:
  python3 -B scripts/fixinv/D12.py [--expect K=V]... [--window-s N] [--fleet-bin <path>]
                                   [--fleet-json <file>] [--tasks-json <file>]
                                   [--runs-dir <dir>] [--state-dir <dir>] [--timeout <secs>]
                                   [--no-criterion]

Test-only reads: --fleet-json / AUTOPILOT_FLEET_FLOOR_JSON supply the floor document, --tasks-json /
AUTOPILOT_FLEET_TASKS_JSON the hub rows; a run using them prints `provenance=fixture-file` and an
--expect backlogged_inflow=0 request is refused (a fixture is never live proof).

Output -- every field is derived from those observations, nothing is assumed:
  scope=<host>                     the observation host (os hostname)
  time=<iso8601>                   when this reading was taken
  inputs=<n>                       manifests read in the runs dir
  sample_size=<n>                  assignments in the window that were attributed to a seat
  measured=<n>                     attributed assignments actually compared with seat capacity
  seats=<n>                        floor seats read
  backlogged_seats=<n>             seats whose floor state shows no startable work
  assigned_backlogged=<n>          seats that are backlogged AND received an assignment
  pending=<n>                      assignments that could not be attributed to any seat
  backlogged_inflow=<n>            assignments inside the window that backfilled into a backlogged seat
  seat=<name> run=<run_id> why=<reason>   one line per counted inflow assignment (repeatable)

Exit codes:
  0  every --expect key matched AND backlogged_inflow == 0 (the criterion)
  1  a criterion was unmet (backlogged_inflow > 0, or an --expect key did not match)
  2  missing, incomplete or ambiguous evidence, or a usage error. Fail-closed: a manifest that
     cannot be attributed stays PENDING and never counts as clean (when every assignment in the
     window is pending the criterion is unevidenced, exit 2); a floor read that cannot be parsed
     fails the run. No fixture-shaped input is accepted as live proof.
"""

from __future__ import annotations

import argparse
import datetime as _dt
import glob
import json
import os
import re
import subprocess
import sys

EXIT_OK = 0
EXIT_UNMET = 1
EXIT_EVIDENCE = 2

TASK_ID_RE = re.compile(r'^[0-9A-HJKMNP-TV-Z]{26}$')
TASK_WAIT_RE = re.compile(r'^task:([A-Za-z0-9]{20,32})(?:@merged)?$', re.I)
ENDED_STATES = {'done', 'accepted', 'cancelled', 'canceled', 'rejected', 'failed',
                'declined', 'closed', 'result_reported', 'dropped'}
# The runs-dir name shapes the rails write: hetero-<ts>-<pid>-<rand>, review-..., author-...
NAME_TASK_RE = re.compile(r'(0[0-9A-HJKMNP-TV-Z]{25})')
DEFAULT_WINDOW_S = 24 * 3600


def _one_line(value) -> str:
    return re.sub(r'\s+', ' ', '' if value is None else str(value)).strip()


def _is_text(value) -> bool:
    return isinstance(value, str) and value.strip() != ''


class EvidenceError(Exception):
    pass


def read_json_document(text: str, what: str):
    """Parse a fleet JSON document: a bare array, or a {tasks:[...]} envelope."""
    if not text.strip():
        raise EvidenceError('%s: empty output' % what)
    try:
        parsed = json.loads(text)
    except ValueError as exc:
        raise EvidenceError('%s: unparsable json (%s)' % (what, exc))
    if isinstance(parsed, dict) and isinstance(parsed.get('tasks'), list):
        if parsed.get('complete') is False or parsed.get('error'):
            raise EvidenceError('%s: incomplete task list (%s)'
                                % (what, _one_line(parsed.get('error')) or 'complete=false'))
        parsed = parsed['tasks']
    if not isinstance(parsed, list):
        raise EvidenceError('%s: not an array' % what)
    return parsed


def read_floor_document(text: str, what: str):
    """Parse the floor document: {seats:[...]} or the older {couriers:[{seats:[...]}]}."""
    if not text.strip():
        raise EvidenceError('%s: empty output' % what)
    try:
        parsed = json.loads(text)
    except ValueError as exc:
        raise EvidenceError('%s: unparsable json (%s)' % (what, exc))
    if not isinstance(parsed, dict):
        raise EvidenceError('%s: expected an object with seats, got %s'
                            % (what, type(parsed).__name__))
    seats = []
    if isinstance(parsed.get('seats'), list):
        seats.extend(parsed['seats'])
    if isinstance(parsed.get('couriers'), list):
        for courier in parsed['couriers']:
            if isinstance(courier, dict) and isinstance(courier.get('seats'), list):
                seats.extend(courier['seats'])
    named = [s for s in seats if isinstance(s, dict) and _is_text(s.get('seat'))]
    if len(named) != len(seats):
        raise EvidenceError('%s: a seat row carries no seat name' % what)
    return named


def run_fleet(args, argv, timeout: int):
    try:
        proc = subprocess.run([args.fleet_bin] + argv, capture_output=True,
                              text=True, timeout=timeout)
    except FileNotFoundError:
        raise EvidenceError('missing fleet binary: %s' % args.fleet_bin)
    except subprocess.SubprocessError as exc:
        raise EvidenceError('fleet read failed: %s' % _one_line(exc))
    if proc.returncode != 0:
        raise EvidenceError('fleet %s exited %d: %s'
                            % (' '.join(argv[:2]), proc.returncode,
                               _one_line(proc.stderr) or _one_line(proc.stdout)))
    return proc.stdout


def floor_doc(args, timeout: int):
    """The floor document: test-only env/file fixture, else the live `patrol floor` read."""
    path = args.fleet_json or os.environ.get('AUTOPILOT_FLEET_FLOOR_JSON') or ''
    if path:
        try:
            with open(path, encoding='utf-8') as fh:
                return read_floor_document(fh.read(), 'floor fixture %s' % path), 'fixture-file'
        except OSError as exc:
            raise EvidenceError('missing evidence: floor fixture unreadable: %s' % _one_line(exc))
    text = run_fleet(args, ['patrol', 'floor', '--all', '--json'], timeout)
    return read_floor_document(text, 'fleet patrol floor --all --json'), 'live'


def tasks_doc(args, timeout: int):
    """The hub rows: test-only env/file fixture, else the live `tasks --all` read."""
    path = args.tasks_json or os.environ.get('AUTOPILOT_FLEET_TASKS_JSON') or ''
    if path:
        try:
            with open(path, encoding='utf-8') as fh:
                return read_json_document(fh.read(), 'tasks fixture %s' % path), 'fixture-file'
        except OSError as exc:
            raise EvidenceError('missing evidence: tasks fixture unreadable: %s' % _one_line(exc))
    text = run_fleet(args, ['tasks', '--all', '--json'], timeout)
    return read_json_document(text, 'fleet tasks --all --json'), 'live'


def task_id_of(row) -> str:
    if not isinstance(row, dict):
        return ''
    tid = row.get('task_id') if _is_text(row.get('task_id')) else row.get('id')
    return _one_line(tid or '')


def task_state(row) -> str:
    if not isinstance(row, dict):
        return ''
    return str((row.get('state') or row.get('status') or '')).lower()


def row_owner(row) -> str:
    if not isinstance(row, dict):
        return ''
    owner = row.get('assignee_addr') or row.get('owner') or ''
    return _one_line(owner)


def row_waiting_on(row) -> str:
    if not isinstance(row, dict):
        return ''
    w = row.get('waiting_on')
    return _one_line(w) if isinstance(w, str) else ''


def same_seat(owner: str, member: str) -> bool:
    """hooks/subagent-refill.js sameSeat: equal, equal without a session generation suffix,
    or equal member names when at least one side carries no courier path."""
    if not owner or not member:
        return False
    if owner == member:
        return True
    owner = re.sub(r'@[^/]*$', '', owner)
    member = re.sub(r'@[^/]*$', '', member)
    if owner == member:
        return True
    om = owner[owner.rfind('/') + 1:]
    mm = member[member.rfind('/') + 1:]
    return om == mm and ('/' not in owner or '/' not in member)


def ball_holds_elsewhere(row, member: str) -> bool:
    """hubHolds: another seat holds the ball (or the legacy ball != 'self')."""
    holder = row.get('ball_holder')
    if isinstance(holder, str) and holder.strip():
        holder = holder.strip()
        if '/' in holder:
            return not same_seat(holder, member)
        return False
    ball = row.get('ball')
    if isinstance(ball, str) and ball.strip():
        return ball.strip() != 'self'
    return False


def foreign_live_wait(row, by_id, member: str) -> bool:
    """foreignLiveWait: a task:<id> wait whose target is another seat's live (non-waiting,
    non-ended) row. Any other wait (own task, ended target, external:) stays startable."""
    m = TASK_WAIT_RE.match(row_waiting_on(row).strip())
    if not m:
        return False
    target = by_id.get(m.group(1))
    if not isinstance(target, dict):
        return False
    st = task_state(target)
    if not st or st == 'waiting' or st in ENDED_STATES:
        return False
    owner = row_owner(target)
    if not owner or same_seat(owner, member):
        return False
    return True


def is_startable_row(row, by_id, member: str) -> bool:
    """The subagent-refill isStartableTask rules for one hub row, seen from seat `member`."""
    st = task_state(row)
    if st != 'running' and st != 'queued':
        return False
    if ball_holds_elsewhere(row, member):
        return False
    if foreign_live_wait(row, by_id, member):
        return False
    return True


def seat_is_backlogged(seat, by_id, member: str) -> bool:
    """A seat is backlogged when its floor state shows no startable work: the courier says it
    is capped, or stale, or every startable row is budget_capped or held by another seat."""
    if seat.get('capped') is not None:
        return True
    if seat.get('stale') is True:
        return True
    rows = seat.get('startable_tasks')
    if not isinstance(rows, list):
        # No list: the floor's integer `startable` is the only capacity signal (the hook's
        # legacy fallback). Absent entirely -> no capacity evidence for this seat -> backlogged
        # is not claimed; the seat simply is not counted as backlogged.
        startable = seat.get('startable')
        if isinstance(startable, int) and startable <= 0:
            return True
        return False
    for row in rows:
        if not isinstance(row, dict):
            continue
        if row.get('budget_capped') is True:
            continue
        tid = _one_line(row.get('task_id'))
        hub = by_id.get(tid)
        if isinstance(hub, dict):
            # The full hub row decides: held by another seat, or not really startable.
            if is_startable_row(hub, by_id, member):
                return False
            continue
        # The floor row alone: a listed row with no hub counterpart counts as startable
        # (the hook fail-opens on an unreadable hub; this reader must not read backlog into it).
        return False
    return True


def parse_started_at(value):
    """The manifest started_at instant: RFC3339 with Z or an offset; None when unparseable."""
    if not _is_text(value):
        return None
    text = value.strip()
    m = re.match(r'^(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2})(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?$', text)
    if not m:
        return None
    try:
        dt = _dt.datetime.strptime(m.group(1), '%Y-%m-%dT%H:%M:%S')
    except ValueError:
        try:
            dt = _dt.datetime.strptime(m.group(1).replace(' ', 'T'), '%Y-%m-%dT%H:%M:%S')
        except ValueError:
            return None
    if m.group(2) in ('Z', 'z'):
        return dt.replace(tzinfo=_dt.timezone.utc)
    if m.group(2):
        off = m.group(2).replace(':', '')
        sign = 1 if off[0] == '+' else -1
        try:
            delta = _dt.timedelta(hours=int(off[1:3]), minutes=int(off[3:5]))
        except ValueError:
            return None
        return dt.replace(tzinfo=_dt.timezone.utc) - sign * delta
    # No offset: a naive local stamp. The rails write Z; treat it as UTC rather than guess.
    return dt.replace(tzinfo=_dt.timezone.utc)


def load_manifests(args, window_s, now, repo_identity):
    """The assignment records: one row per readable manifest, in started_at order."""
    runs_dir = args.runs_dir or os.environ.get('AUTOPILOT_DISPATCH_RUNS_DIR') or ''
    if not runs_dir:
        raise EvidenceError('missing evidence: no runs dir (AUTOPILOT_DISPATCH_RUNS_DIR / --runs-dir '
                            'and no runtime-paths default resolved here)')
    if not os.path.isdir(runs_dir):
        raise EvidenceError('missing evidence: runs dir %s does not exist' % runs_dir)
    floor_ts = now - _dt.timedelta(seconds=window_s)
    manifests = []
    inputs = 0
    for path in sorted(glob.glob(os.path.join(runs_dir, '*.manifest.json'))):
        if os.path.basename(path).startswith('panel-'):
            continue
        inputs += 1
        try:
            with open(path, encoding='utf-8') as fh:
                m = json.load(fh)
        except (OSError, ValueError) as exc:
            # An unreadable manifest is one record too few, never a silent zero.
            raise EvidenceError('missing evidence: manifest unreadable (%s): %s'
                                % (os.path.basename(path), _one_line(exc)))
        if not isinstance(m, dict) or not _is_text(m.get('run_id')):
            raise EvidenceError('missing evidence: manifest %s carries no run_id'
                                % os.path.basename(path))
        ident = m.get('repo_identity')
        if repo_identity and _is_text(ident) and ident != repo_identity:
            continue  # another project's manifest: outside this reading's scope
        started = parse_started_at(m.get('started_at'))
        if started is None:
            raise EvidenceError('ambiguous evidence: manifest %s has no parsable started_at (%r)'
                                % (os.path.basename(path), m.get('started_at')))
        if started < floor_ts:
            continue  # outside the window: not a recent assignment
        manifests.append({
            'run_id': _one_line(m.get('run_id')),
            'file': os.path.basename(path),
            'started': started,
            'fleet_task': _one_line(m.get('fleet_task')) if _is_text(m.get('fleet_task')) else '',
            'lane': _one_line(m.get('lane')) if _is_text(m.get('lane')) else '',
            'pool': _one_line(m.get('pool')) if _is_text(m.get('pool')) else '',
        })
    return inputs, manifests, runs_dir


def attribute(manifest, seats_by_member, by_id, task_ids_from_name):
    """Which seat did this assignment backfill into? First match wins; '' when nobody can be
    named (the caller keeps it pending). Two different seats claiming one assignment is
    ambiguous evidence and fails the run instead of guessing."""
    claims = []
    lane = manifest['lane']
    if lane:
        seat = seats_by_member.get(lane)
        if seat:
            claims.append(seat['seat'].strip())
    tid = manifest['fleet_task']
    if not tid and task_ids_from_name:
        tid = task_ids_from_name
    if tid and TASK_ID_RE.match(tid):
        hub = by_id.get(tid)
        if isinstance(hub, dict):
            owner = row_owner(hub)
            if owner:
                member = owner[owner.rfind('/') + 1:]
                seat = seats_by_member.get(member)
                if seat:
                    claims.append(seat['seat'].strip())
    distinct = sorted(set(claims))
    if len(distinct) > 1:
        raise EvidenceError('ambiguous evidence: assignment %s claims seats %s'
                            % (manifest['run_id'], ', '.join(distinct)))
    return distinct[0] if distinct else ''


def measure(args, timeout: int):
    seats, floor_provenance = floor_doc(args, timeout)
    tasks, tasks_provenance = tasks_doc(args, timeout)
    provenance = 'live' if (floor_provenance == 'live' and tasks_provenance == 'live') \
        else 'fixture-file'

    by_id = {}
    for row in tasks:
        tid = task_id_of(row)
        if tid:
            by_id[tid] = row

    seats_by_member = {}
    for seat in seats:
        member = seat['seat'].strip()
        member = member[member.rfind('/') + 1:]
        seats_by_member[member] = seat

    now = _dt.datetime.now(_dt.timezone.utc)
    repo_identity = None
    common = os.path.abspath(os.path.join(args.repo, '.git')) if args.repo else ''
    if common and os.path.isdir(common):
        repo_identity = common
    window_s = args.window_s
    inputs, manifests, runs_dir = load_manifests(args, window_s, now, repo_identity)

    report = {
        'scope': os.uname().nodename,
        'provenance': provenance,
        'inputs': inputs,
        'runs_dir': runs_dir,
        'seats': len(seats),
        'backlogged_seats': 0,
        'assigned_backlogged': 0,
        'pending': 0,
        'measured': 0,
        'sample_size': 0,
        'backlogged_inflow': 0,
        'inflow_rows': [],
    }

    backlogged = set()
    for member, seat in seats_by_member.items():
        if seat_is_backlogged(seat, by_id, member):
            backlogged.add(member)
    report['backlogged_seats'] = len(backlogged)

    pending_rows = []
    for manifest in manifests:
        name_tid = ''
        m = NAME_TASK_RE.search(manifest['file'])
        if m:
            name_tid = m.group(1)
        try:
            member = attribute(manifest, seats_by_member, by_id, name_tid)
        except EvidenceError:
            # Ambiguity fails the whole reading: two seats cannot both own one assignment.
            raise
        if not member:
            report['pending'] += 1
            pending_rows.append(manifest['run_id'])
            continue
        report['measured'] += 1
        report['sample_size'] += 1
        if member in backlogged:
            report['assigned_backlogged'] += 1
            report['backlogged_inflow'] += 1
            report['inflow_rows'].append((
                member, manifest['run_id'],
                'seat backlogged (floor shows no startable work), assignment %s started %s'
                % (manifest['run_id'], manifest['started'].strftime('%Y-%m-%dT%H:%M:%SZ'))))

    report['pending_rows'] = pending_rows
    return report


def check_expectations(report, expects):
    """--expect K=V is read off the measured line, never guessed from a default."""
    keys = ('inputs', 'sample_size', 'measured', 'seats', 'backlogged_seats',
            'assigned_backlogged', 'pending', 'backlogged_inflow')
    problems = []
    for spec in expects:
        if '=' not in spec:
            problems.append('usage: --expect needs KEY=VALUE, got %r' % spec)
            continue
        key, want = spec.split('=', 1)
        key, want = key.strip(), want.strip()
        if key not in keys:
            problems.append('mismatch: --expect key %r is not a measured value' % key)
            continue
        got = report[key]
        if str(got) != want:
            problems.append('mismatch: %s expected %s, measured %s' % (key, want, got))
    return problems


def criterion_unmet(report) -> bool:
    """The D12 criterion itself: backlogged_inflow == 0."""
    return report['backlogged_inflow'] != 0


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(add_help=True, description=__doc__.splitlines()[0])
    parser.add_argument('--repo', default=os.getcwd(),
                        help='the project whose assignments are read (default cwd)')
    parser.add_argument('--runs-dir', default=None,
                        help='the dispatch runs dir (default AUTOPILOT_DISPATCH_RUNS_DIR)')
    parser.add_argument('--window-s', type=int, default=DEFAULT_WINDOW_S,
                        help='how old a manifest still counts as a recent assignment (default %d)'
                             % DEFAULT_WINDOW_S)
    parser.add_argument('--expect', action='append', default=[],
                        help='KEY=VALUE that must hold; repeatable')
    parser.add_argument('--fleet-bin', default=None)
    parser.add_argument('--fleet-json', default=None,
                        help='TEST ONLY: read the floor document from this file, never the courier')
    parser.add_argument('--tasks-json', default=None,
                        help='TEST ONLY: read the hub rows from this file')
    parser.add_argument('--timeout', type=int, default=20)
    parser.add_argument('--no-criterion', action='store_true',
                        help='print the reading only; do not apply the backlogged_inflow=0 criterion')
    args = parser.parse_args(argv)

    args.fleet_bin = args.fleet_bin or os.environ.get('AUTOPILOT_FLEET_BIN') or 'fleet'

    try:
        report = measure(args, args.timeout)
    except EvidenceError as exc:
        sys.stderr.write('D12: %s\n' % exc)
        return EXIT_EVIDENCE

    now = _dt.datetime.now(_dt.timezone.utc).replace(microsecond=0).isoformat()
    print('scope=%s' % report['scope'])
    print('time=%s' % now)
    print('inputs=%d' % report['inputs'])
    print('sample_size=%d' % report['sample_size'])
    print('measured=%d' % report['measured'])
    print('seats=%d' % report['seats'])
    print('backlogged_seats=%d' % report['backlogged_seats'])
    print('assigned_backlogged=%d' % report['assigned_backlogged'])
    print('pending=%d' % report['pending'])
    print('backlogged_inflow=%d' % report['backlogged_inflow'])
    print('provenance=%s' % report['provenance'])
    for member, run_id, why in report['inflow_rows']:
        print('seat=%s run=%s why=%s' % (member, run_id, why))

    # A fixture-driven read is not a measurement of the live board: an --expect request is a
    # statement about the live reading, and a fixture run can never satisfy it.
    if report['provenance'] != 'live' and args.expect:
        sys.stderr.write('D12: live evidence missing: the floor and hub rows came from %s, '
                         'not a fleet read\n' % report['provenance'])
        return EXIT_EVIDENCE

    problems = check_expectations(report, args.expect)

    # Every assignment pending: the criterion has no evidence to stand on. Missing events stay
    # pending -- they are reported, never counted as clean. This holds on any run, fixture or
    # live: a reading whose every input is unattributable has measured nothing.
    if report['measured'] == 0 and report['pending'] > 0:
        problems.append('missing: %d assignment(s) could not be attributed to a seat '
                        '(pending: %s)'
                        % (report['pending'], ', '.join(report['pending_rows'])))
    if not args.no_criterion and criterion_unmet(report):
        problems.append('unmet: backlogged_inflow=%d, criterion is 0' % report['backlogged_inflow'])
    if problems:
        for problem in problems:
            sys.stderr.write('D12: %s\n' % problem)
        # Evidence problems (missing / ambiguous) fail closed with exit 2; a plain unmet
        # criterion or a mismatch is exit 1.
        return EXIT_EVIDENCE if any(p.startswith(('missing:', 'ambiguous'))
                                    for p in problems) else EXIT_UNMET
    return EXIT_OK


if __name__ == '__main__':
    sys.exit(main())