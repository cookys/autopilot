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
                        --state-dir, else the runtime-paths chain: a private TMPDIR (not the shared
                        /tmp root), else $XDG_RUNTIME_DIR/autopilot/<name>, else the existing
                        /run/user/<uid>/autopilot/<name>, else /dev/shm/autopilot-<uid>/<name>,
                        else /tmp/autopilot-<uid>/<name> — the runtime-paths.js chain, ported),
                        filtered to this repo by repo_identity (`git-common-dir:<realpath of the
                        repository's git common dir>`, the manifest identity convention of
                        src/status/task-runtime.js repoIdentity(); a manifest carrying a DIFFERENT
                        identity is another project's and is skipped, a reading whose own identity
                        cannot be resolved fails closed), to the --window-s hours old by
                        `started_at`. Attribution, first match wins: the manifest `lane`
                        when it resolves to a floor seat's short name (courier path and
                        generation suffix stripped, like every identity shape), else the
                        manifest `fleet_task` resolved through the hub row's owner
                        (assignee_addr/owner), else the task id printed in the manifest name
                        (refill dispatches). Seat identities are compared as short names (the
                        segment after the last `/`); two floor seats sharing one short name is
                        ambiguous evidence and fails the run. A manifest nobody can attribute is
                        PENDING, never dropped.
  * seat capacity      `fleet patrol floor --all --json` (AUTOPILOT_FLEET_BIN, else `fleet`):
                        `{seats:[{seat, queued, startable?, startable_tasks?, stale?, capped?}]}`,
                        the older `{couriers:[{seats}]}` envelope accepted (hooks/subagent-refill.js
                        floorSeats). A document that is an error object, an explicitly incomplete
                        envelope, a courier entry carrying its own error / complete=false, or
                        carries malformed seat/courier entries is missing evidence (exit 2),
                        never a clean zero. A seat is backlogged when it carries `capped`,
                        is `stale`, or every `startable_tasks` row is budget_capped or held by
                        another seat's live task wait / ball holder (the subagent-refill
                        isStartableTask rules). A NAMED seat carrying no capacity signal at all
                        (no `capped`, no `stale`, no `startable_tasks`, no integer `startable`)
                        has no usable capacity evidence: the run exits 2 instead of counting the
                        seat as measured and clean.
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
  assigned_backlogged=<n>          DISTINCT seats that are backlogged AND received an assignment
                                   (two assignments into one seat count once; backlogged_inflow
                                   counts the assignments)
  pending=<n>                      assignments that could not be attributed to any seat
  backlogged_inflow=<n>            assignments inside the window that backfilled into a backlogged seat
  seat=<name> run=<run_id> why=<reason>   one line per counted inflow assignment (repeatable)

Exit codes:
  0  every --expect key matched AND backlogged_inflow == 0 (the criterion)
  1  a criterion was unmet (backlogged_inflow > 0, or an --expect key did not match)
  2  missing, incomplete or ambiguous evidence, or a usage error. Fail-closed: a manifest that
     cannot be attributed stays PENDING and never counts as clean (when every assignment in the
     window is pending the criterion is unevidenced, exit 2); a floor read that cannot be parsed
     fails the run; a seat with no capacity evidence fails the run. No fixture-shaped input is
     accepted as live proof.
"""

from __future__ import annotations

import argparse
import datetime as _dt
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
# runtime-paths.js RUNS_DIR_NAME (the one place that knows where the runtime dirs live).
RUNS_DIR_NAME = 'autopilot-dispatch-runs'
# repo-identity convention: src/status/task-runtime.js repoIdentity() / scripts/lib/repo-identity.sh.
IDENTITY_PREFIX = 'git-common-dir:'
# The manifest identity convention (src/status/task-runtime.js): the git common dir of the repo,
# canonicalised. git is asked with the repository-selecting env vars dropped, like
# src/status/git-env.js cleanGitEnv(): an ambient GIT_DIR must never point the reader at another repo.
_GIT_ENV_DROP = ('GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR',
                 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES',
                 'GIT_PREFIX', 'GIT_NAMESPACE', 'GIT_IMPLICIT_WORK_TREE',
                 'GIT_INTERNAL_SUPER_PREFIX', 'GIT_NO_REPLACE_OBJECTS',
                 'GIT_REPLACE_REF_BASE')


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
    if isinstance(parsed, dict):
        if parsed.get('error'):
            raise EvidenceError('%s: incomplete task list (%s)'
                                % (what, _one_line(parsed.get('error'))))
        if parsed.get('complete') is False:
            raise EvidenceError('%s: incomplete task list (complete=false)' % what)
        if isinstance(parsed.get('tasks'), list):
            parsed = parsed['tasks']
        else:
            raise EvidenceError('%s: not an array' % what)
    if not isinstance(parsed, list):
        raise EvidenceError('%s: not an array' % what)
    return parsed


def _seat_row_ok(seat, what: str, where: str) -> bool:
    """A seat row must be an object carrying a non-empty seat name."""
    if not isinstance(seat, dict) or not _is_text(seat.get('seat')):
        raise EvidenceError('%s: %s carries a malformed seat entry (%r)' % (what, where, seat))
    return True


def read_floor_document(text: str, what: str):
    """Parse the floor document: {seats:[...]} or the older {couriers:[{seats:[...]}]}.

    Fail-closed on incomplete evidence: an error object, an explicitly incomplete envelope, or a
    malformed seat/courier entry is missing evidence (EvidenceError), never a clean zero."""
    if not text.strip():
        raise EvidenceError('%s: empty output' % what)
    try:
        parsed = json.loads(text)
    except ValueError as exc:
        raise EvidenceError('%s: unparsable json (%s)' % (what, exc))
    if not isinstance(parsed, dict):
        raise EvidenceError('%s: expected an object with seats, got %s'
                            % (what, type(parsed).__name__))
    if parsed.get('error'):
        raise EvidenceError('%s: incomplete floor document (%s)'
                            % (what, _one_line(parsed.get('error'))))
    if parsed.get('complete') is False:
        raise EvidenceError('%s: incomplete floor document (complete=false)' % what)
    seats = []
    if 'seats' in parsed:
        if not isinstance(parsed['seats'], list):
            raise EvidenceError('%s: seats is not an array' % what)
        for seat in parsed['seats']:
            _seat_row_ok(seat, what, 'seats')
            seats.append(seat)
    if 'couriers' in parsed:
        couriers = parsed['couriers']
        if not isinstance(couriers, list):
            raise EvidenceError('%s: couriers is not an array' % what)
        for courier in couriers:
            if not isinstance(courier, dict) or not isinstance(courier.get('seats'), list):
                raise EvidenceError('%s: a courier entry carries no seats array (%r)'
                                    % (what, courier))
            if courier.get('error'):
                raise EvidenceError('%s: incomplete courier entry (%s)'
                                    % (what, _one_line(courier.get('error'))))
            if courier.get('complete') is False:
                raise EvidenceError('%s: incomplete courier entry (complete=false)' % what)
            for seat in courier['seats']:
                _seat_row_ok(seat, what, 'couriers')
                seats.append(seat)
    if not seats and not parsed.get('seats') and not parsed.get('couriers'):
        raise EvidenceError('%s: no seats and no couriers array' % what)
    return seats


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
        # legacy fallback). Absent entirely -> no capacity evidence for this seat.
        startable = seat.get('startable')
        # `type(...) is int`, not isinstance: JSON booleans subclass Python int, and a
        # startable:true/false flag is NOT an integer capacity count.
        if type(startable) is int and startable <= 0:
            return True
        if type(startable) is int:
            return False
        # No capacity signal at all: the caller has already refused the run (measure() checks
        # every named seat for one); this seat simply carries none.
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


def git_common_dir(repo: str) -> str:
    """The repository's canonical git common dir, or '' when git cannot answer.

    `git rev-parse --git-common-dir` resolves from ANY directory inside the repository (a linked
    worktree, a subdirectory), which the .git-as-file case needs. The repository-selecting env
    vars are dropped first (src/status/git-env.js cleanGitEnv()): an ambient GIT_DIR must never
    point the reader at another repository. A relative answer is resolved against the repo dir.
    """
    env = {k: v for k, v in os.environ.items() if k not in _GIT_ENV_DROP}
    try:
        proc = subprocess.run(['git', 'rev-parse', '--git-common-dir'], cwd=repo,
                              capture_output=True, text=True, timeout=10, env=env)
    except (OSError, subprocess.SubprocessError):
        return ''
    if proc.returncode != 0:
        return ''
    out = _one_line(proc.stdout)
    if not out:
        return ''
    if not os.path.isabs(out):
        out = os.path.join(repo, out)
    try:
        return os.path.realpath(out)
    except OSError:
        return out


def repo_identity_of(repo: str):
    """The manifest repo_identity for `repo`: `git-common-dir:<canonical common dir>`, or None
    when the identity cannot be resolved (the caller fails closed: an unresolved identity must
    never turn repository filtering off)."""
    if not repo:
        return None
    common = git_common_dir(repo)
    if not common:
        return None
    return IDENTITY_PREFIX + common


def resolve_runs_dir(args) -> str:
    """The dispatch runs dir: --runs-dir, else AUTOPILOT_DISPATCH_RUNS_DIR, else --state-dir
    (the state dir's runtime dir), else the runtime-paths chain (runtime-paths.js runsDir,
    ported): a private TMPDIR (set and not the shared /tmp root), else
    $XDG_RUNTIME_DIR/autopilot/<name>, else the existing /run/user/<uid>/autopilot/<name>,
    else /dev/shm/autopilot-<uid>/<name>, else /tmp/autopilot-<uid>/<name>."""
    env = os.environ
    if args.runs_dir:
        return args.runs_dir
    runs = env.get('AUTOPILOT_DISPATCH_RUNS_DIR')
    if runs:
        return runs
    if args.state_dir:
        return os.path.join(args.state_dir, RUNS_DIR_NAME)
    tmp = env.get('TMPDIR') or ''
    if tmp and tmp.rstrip('/') != '/tmp':
        return os.path.join(tmp, RUNS_DIR_NAME)
    xdg = env.get('XDG_RUNTIME_DIR')
    if xdg and os.path.isabs(xdg):
        return os.path.join(xdg, 'autopilot', RUNS_DIR_NAME)
    uid = os.getuid() if hasattr(os, 'getuid') else 0
    run_user = os.path.join('/run/user', str(uid))
    if os.path.isdir(run_user):
        return os.path.join(run_user, 'autopilot', RUNS_DIR_NAME)
    if os.path.isdir('/dev/shm'):
        return os.path.join('/dev/shm', 'autopilot-%d' % uid, RUNS_DIR_NAME)
    return os.path.join('/tmp', 'autopilot-%d' % uid, RUNS_DIR_NAME)


def load_manifests(args, window_s, now, repo_identity):
    """The assignment records: one row per readable manifest, in started_at order.

    The runs dir is enumerated literally (os.scandir, not a glob: a runs dir whose NAME carries
    glob metacharacters — `runs[1]` — must still be read, and an enumeration error is missing
    evidence, never a silent zero). The window is [now - window_s, now]: a manifest stamped in
    the future is outside the observation window."""
    runs_dir = resolve_runs_dir(args)
    if not os.path.isdir(runs_dir):
        raise EvidenceError('missing evidence: runs dir %s does not exist' % runs_dir)
    if window_s < 0:
        raise EvidenceError('usage: --window-s must be >= 0 (a negative duration moves the '
                            'window cutoff into the future)')
    floor_ts = now - _dt.timedelta(seconds=window_s)
    manifests = []
    inputs = 0
    try:
        names = sorted(os.listdir(runs_dir))
    except OSError as exc:
        raise EvidenceError('missing evidence: runs dir %s unreadable: %s'
                            % (runs_dir, _one_line(exc)))
    for name in names:
        if not name.endswith('.manifest.json'):
            continue
        if name.startswith('panel-'):
            continue
        path = os.path.join(runs_dir, name)
        inputs += 1
        try:
            with open(path, encoding='utf-8') as fh:
                m = json.load(fh)
        except (OSError, ValueError) as exc:
            # An unreadable manifest is one record too few, never a silent zero.
            raise EvidenceError('missing evidence: manifest unreadable (%s): %s'
                                % (name, _one_line(exc)))
        if not isinstance(m, dict) or not _is_text(m.get('run_id')):
            raise EvidenceError('missing evidence: manifest %s carries no run_id' % name)
        ident = m.get('repo_identity')
        if repo_identity and _is_text(ident) and ident != repo_identity:
            continue  # another project's manifest: outside this reading's scope
        started = parse_started_at(m.get('started_at'))
        if started is None:
            raise EvidenceError('ambiguous evidence: manifest %s has no parsable started_at (%r)'
                                % (name, m.get('started_at')))
        if started < floor_ts or started > now:
            continue  # outside the window: not a recent assignment
        manifests.append({
            'run_id': _one_line(m.get('run_id')),
            'file': name,
            'started': started,
            'fleet_task': _one_line(m.get('fleet_task')) if _is_text(m.get('fleet_task')) else '',
            'lane': _one_line(m.get('lane')) if _is_text(m.get('lane')) else '',
            'pool': _one_line(m.get('pool')) if _is_text(m.get('pool')) else '',
        })
    return inputs, manifests, runs_dir


def _short_member(name: str) -> str:
    """The seat SHORT name a floor seat, hub owner or manifest lane resolves to: the segment
    after the last `/` (courier path) with the `@generation` suffix stripped. Every identity
    shape in a reading runs through this before comparison or recording."""
    member = name[name.rfind('/') + 1:]
    return re.sub(r'@[^/]*$', '', member)


def seat_index(seats):
    """Seat identities by SHORT name (the segment after the last `/`): the floor's `seat` may
    carry a courier path or a session generation suffix, while the manifest lane / hub owner
    carry either shape. The SHORT name is the reading's seat identity -- attribution results
    and the backlog set are keyed by it, so a full floor address and a courier-pathed hub
    owner resolve to the same seat. Two floor seats sharing one short name is ambiguous
    evidence: a collision would silently overwrite one seat with another."""
    by_member = {}
    for seat in seats:
        member = _short_member(seat['seat'].strip())
        if not member:
            raise EvidenceError('ambiguous evidence: floor seat %r has no usable short name'
                                % seat.get('seat'))
        if member in by_member:
            raise EvidenceError('ambiguous evidence: floor seats %r and %r share the short '
                                'name %r' % (by_member[member].get('seat'), seat.get('seat'),
                                             member))
        by_member[member] = seat
    return by_member


def _owner_member(tid, by_id, seats_by_member):
    """The seat short name a hub row's owner resolves to, or '' when the row, its owner, or
    its owner's short name is unknown to the floor."""
    if not tid or not TASK_ID_RE.match(tid):
        return ''
    hub = by_id.get(tid)
    if not isinstance(hub, dict):
        return ''
    owner = row_owner(hub)
    if not owner:
        return ''
    member = _short_member(owner)
    return member if member in seats_by_member else ''


def attribute(manifest, seats_by_member, by_id, task_ids_from_name):
    """Which seat did this assignment backfill into? First match wins; '' when nobody can be
    named (the caller keeps it pending). Two different seats claiming one assignment is
    ambiguous evidence and fails the run instead of guessing. Seat identities are compared as
    SHORT names: the floor's seat, the hub owner and the manifest lane each carry a different
    shape (full address / short name / lane slug), and every shape resolves to the same short
    name before comparison. The manifest's own task id is tried first, then the task id printed
    in the manifest name (the refill dispatch shape): a manifest whose fleet_task has no hub
    row is not dropped for it -- the name is the same assignment's other identity, and the
    seat named by the floor is the attribution even when the hub batch no longer carries the
    row (the hub is a live batch; a finished assignment's row can be gone)."""
    claims = []
    lane = manifest['lane']
    if lane:
        # The lane may carry a courier path or a session generation suffix (any identity shape);
        # it resolves to the same SHORT name the floor seats and hub owners resolve to, and the
        # claim records the resolved short name -- a raw lane lookup would miss the seat index,
        # leave the manifest pending and read a false zero inflow.
        member = _short_member(lane.strip())
        if member in seats_by_member:
            claims.append(member)
    for tid in (manifest['fleet_task'], task_ids_from_name):
        if not tid:
            continue
        member = _owner_member(tid, by_id, seats_by_member)
        if not member and tid == task_ids_from_name and task_ids_from_name:
            # The name id is the assignment's own identity: with no hub row to resolve it
            # through, the seat the floor names for it is the attribution (the refill
            # dispatch shape -- the name carries the task the seat was assigned).
            member = _name_id_seat(task_ids_from_name, seats_by_member)
        if member:
            claims.append(member)
            break
    distinct = sorted(set(claims))
    if len(distinct) > 1:
        raise EvidenceError('ambiguous evidence: assignment %s claims seats %s'
                            % (manifest['run_id'], ', '.join(distinct)))
    return distinct[0] if distinct else ''


def _name_id_seat(tid, seats_by_member):
    """The seat a manifest-name task id attributes to when the hub batch carries no row for
    it: the floor's seats are the only identity source left, so the seat whose short name the
    id resolves to -- none exists for a bare id, so this returns '' unless the id itself is a
    seat short name (the shape the rails write when the lane is the seat)."""
    if not tid:
        return ''
    member = re.sub(r'@[^/]*$', '', tid[tid.rfind('/') + 1:])
    return member if member in seats_by_member else ''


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

    seats_by_member = seat_index(seats)

    now = _dt.datetime.now(_dt.timezone.utc)
    repo_identity = repo_identity_of(args.repo)
    if not repo_identity:
        # Fail closed: the reading's own identity is what filters another project's manifests
        # out of a shared runs dir. Unresolved -> the filter would be silently off.
        raise EvidenceError('missing evidence: cannot resolve the repository identity of %r '
                            '(git common dir); a shared runs dir would supply another '
                            'project\'s assignments' % args.repo)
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
        # A named seat with no capacity signal at all cannot be judged: counting it as
        # "measured and clean" would fail open. Missing evidence, exit 2.
        if (seat.get('capped') is None and seat.get('stale') is None
                and not isinstance(seat.get('startable_tasks'), list)
                and type(seat.get('startable')) is not int):
            raise EvidenceError('missing evidence: floor seat %r carries no capacity evidence '
                                '(no capped, stale, startable_tasks or startable)'
                                % seat.get('seat'))
        if seat_is_backlogged(seat, by_id, member):
            backlogged.add(member)
    report['backlogged_seats'] = len(backlogged)

    pending_rows = []
    assigned_backlogged = set()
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
            assigned_backlogged.add(member)
            report['backlogged_inflow'] += 1
            report['inflow_rows'].append((
                member, manifest['run_id'],
                'seat backlogged (floor shows no startable work), assignment %s started %s'
                % (manifest['run_id'], manifest['started'].strftime('%Y-%m-%dT%H:%M:%SZ'))))
    # The output contract counts SEATS for assigned_backlogged: two assignments into one
    # blocked seat count once there, while backlogged_inflow counts the assignments.
    report['assigned_backlogged'] = len(assigned_backlogged)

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
                        help='the dispatch runs dir (default AUTOPILOT_DISPATCH_RUNS_DIR, '
                             'else --state-dir, else the runtime-paths chain)')
    parser.add_argument('--state-dir', default=None,
                        help='the state dir whose runtime dir holds the runs dir '
                             '(default AUTOPILOT_STATE_DIR; used only when no runs dir is set)')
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
    if not args.state_dir:
        args.state_dir = os.environ.get('AUTOPILOT_STATE_DIR') or None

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