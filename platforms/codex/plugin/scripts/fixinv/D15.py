#!/usr/bin/env python3
"""D15.py -- read-only reader: is intake throttled to observed capacity, and is every
unit of excess demand rerouted? (debt 15, P1 capacity-advice phase)

Debt 15 (debt-fix.tsv row 15, ruling fix): 依真實產能自動減少流入、補位及跨席轉派 -- throttle
intake and backfill against observed capacity, reroute the excess across seats. P1 is the
advice phase of project/plans/2026-12-04-adaptive-capacity.md §2/§3: `scripts/capacity-tick.js`
reads floor + tasks + quota per seat (S_dispatchable, A_eff, F_net, P_head) and writes the
advice report; it never calls a fleet write. D15 reads those observations back and answers
the two questions the debt is about, from measured values only:

  over_capacity    units of demand above measured active capacity: sum over fresh-read
                   seats of max(0, S - A_eff). 0 means intake is not running ahead of
                   observed capacity anywhere.
  missed_transfers units of over-capacity demand that no fresh seat with spare capacity
                   (A_eff above its own measured load) could absorb. 0 means every unit
                   of excess was reroutable; a positive value is excess demand sitting
                   on a seat while the fleet had nowhere to send it.

Both counts are summed over seats whose capacity reading is FRESH (age <= --fresh-h,
default 1 h) and complete (s and a_eff are integers). A stale or unknown lane is excluded
from the sample and reported in `excluded=`; it is never counted as 0 excess and never as
excess. `spare=` is the total absorbable capacity across fresh seats with A_eff above
their own load.

Usage:
  python3 -B scripts/fixinv/D15.py [--expect K=V]... [--now-ms <epoch ms>]
                                   [--tasks-json <file>] [--advice-json <file>]
                                   [--readings-json <file>] [--fleet-state-dir <dir>]
                                   [--fresh-h <hours>] [--timeout <secs>] [--no-criterion]

Inputs (all read-only; this script never writes a fleet task, never merges, never pushes):
  * per-lane readings  <fleet state dir>/capacity-readings.json (schema-free: lanes map
                       with s, a_eff, f_net and *_at_ms epoch-ms fields). Fleet state dir:
                       --fleet-state-dir, else $AUTOPILOT_FLEET_STATE_DIR, else
                       $XDG_STATE_HOME/fleet, else ~/.local/state/fleet.
  * task rows          `fleet tasks --json` (AUTOPILOT_FLEET_BIN, else `fleet`); the
                       sample of dispatchable rows.
  * advice report      the controller's autopilot.capacity-advice/1 file when one exists
                       (default: <live dir>/capacity/advice.json under $HOME); cross-check
                       only, an absent or stale report is reported, never fatal.
  * clock              --now-ms when given (tests), else the host clock, printed as time=.

Output -- every field is derived from those observations, nothing is assumed:
  scope=<fleet state dir>       where the capacity readings were read from
  time=<iso8601>                when this reading was taken
  inputs=<n>                    task rows the tasks read returned
  sample_size=<n>               dispatchable task rows (the demand sample)
  seats_fresh=<n>               lanes with a fresh, complete capacity reading; a run
                                where every lane is excluded is incomplete evidence
                                (exit 2), never an empty sample
  excluded=<n>                  lanes excluded (stale, unknown or future-dated reading)
  over_capacity=<n>             sum over fresh seats of max(0, S - A_eff)
  spare=<n>                     sum over fresh seats of max(0, A_eff - S)
  missed_transfers=<n>          max(0, over_capacity - spare)
  measured=<n>                  fresh seats actually measured
  provenance=<live|fixture-file>  whether the readings came from the live state dir
  seat=<name> s=<n> a_eff=<n> f_net=<n> advice=<a|->   one line per fresh seat; advice
                                is the report's verdict for that seat, or `none` when
                                the report carries no entry (documented fallback)

Exit codes:
  0  every --expect key matched AND over_capacity == 0 AND missed_transfers == 0
  1  a criterion was unmet (either count above 0, or an --expect key did not match),
     or a fixture-driven run was asked to prove a criterion (provenance=not-live)
  2  missing, incomplete or ambiguous evidence, or a usage error. Fail-closed: a lane
     that cannot be read is never counted as within capacity.
"""

from __future__ import annotations

import argparse
import datetime as _dt
import json
import os
import re
import shutil
import subprocess
import sys
import time

EXIT_OK = 0
EXIT_UNMET = 1
EXIT_EVIDENCE = 2

MEASURED_KEYS = ('over_capacity', 'missed_transfers', 'inputs', 'sample_size',
                 'seats_fresh', 'excluded', 'spare', 'measured')
DEFAULT_FRESH_H = 1.0


class EvidenceError(Exception):
    """Missing, incomplete or ambiguous evidence: always exit 2."""


def _one_line(value) -> str:
    return re.sub(r'\s+', ' ', '' if value is None else str(value)).strip()


def _int_or_none(value):
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    return None


def _is_num(value) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _no_dup_keys(pairs):
    """Reject repeated JSON keys: a document that names the same key twice is ambiguous
    evidence (default decoding would silently keep the last occurrence), never a sample."""
    seen = set()
    for key, _ in pairs:
        if key in seen:
            raise ValueError('duplicate key %r' % key)
        seen.add(key)
    return dict(pairs)


def read_json_file(path: str, what: str):
    try:
        with open(path, encoding='utf-8') as fh:
            return json.load(fh, object_pairs_hook=_no_dup_keys)
    except OSError as exc:
        raise EvidenceError('missing evidence: %s unreadable (%s): %s'
                            % (what, path, _one_line(exc)))
    except ValueError as exc:
        raise EvidenceError('incomplete evidence: %s is not valid JSON (%s): %s'
                            % (what, path, _one_line(exc)))


def fleet_state_dir(args) -> str:
    override = args.fleet_state_dir or os.environ.get('AUTOPILOT_FLEET_STATE_DIR')
    if override:
        return override
    home = os.environ.get('HOME') or os.path.expanduser('~')
    xdg = os.environ.get('XDG_STATE_HOME') or os.path.join(home, '.local', 'state')
    return os.path.join(xdg, 'fleet')


def default_readings_path(args) -> str:
    return os.path.join(fleet_state_dir(args), 'capacity-readings.json')


def default_advice_path(args) -> str:
    return os.path.join(os.environ.get('HOME') or os.path.expanduser('~'),
                        '.autopilot', 'capacity', 'advice.json')


def read_capacity_lanes(args, now_ms: int):
    """Per-lane observed capacity. Returns (fresh list, excluded count, provenance).

    A lane is fresh when its `s` reading age (s_at_ms, else at_ms) is <= fresh window.
    A fresh lane with an incomplete comparison basis (s present but a_eff missing, or
    vice versa) is INCOMPLETE evidence: exit 2. A stale lane, or a lane with no reading
    at all, is excluded and counted -- never assumed within capacity.
    """
    if args.readings_json:
        doc = read_json_file(args.readings_json, '--readings-json')
        provenance = 'fixture-file'
    else:
        path = default_readings_path(args)
        if not os.path.isfile(path):
            raise EvidenceError('missing evidence: no capacity readings at %s' % path)
        doc = read_json_file(path, 'capacity-readings.json')
        provenance = 'live'

    lanes = doc.get('lanes') if isinstance(doc, dict) else None
    if not isinstance(lanes, dict) or not lanes:
        raise EvidenceError('incomplete evidence: capacity readings carry no lanes map')

    fresh_h = float(args.fresh_h)
    if fresh_h <= 0:
        raise EvidenceError('usage: --fresh-h must be positive')
    fresh_ms = int(fresh_h * 3600 * 1000)

    # Ambiguity: two lane names that normalise to the same seat key (case/whitespace)
    # would double-count one seat. Refuse to guess which reading is the seat's.
    seen = {}
    for name in lanes:
        if not isinstance(name, str) or not name.strip():
            raise EvidenceError('ambiguous evidence: a lane name is not a non-empty string')
        # astra d15-multiline-seat: reject lane names containing newlines.
        # A newline would split one seat record across multiple output lines.
        if '\n' in name or '\r' in name:
            raise EvidenceError('ambiguous evidence: a lane name contains a newline')
        key = re.sub(r'\s+', '', name).lower()
        if key in seen:
            raise EvidenceError('ambiguous evidence: lanes %r and %r name the same seat'
                                % (seen[key], name))
        seen[key] = name

    fresh = []
    excluded = 0
    for name, lane in lanes.items():
        if not isinstance(lane, dict):
            raise EvidenceError('incomplete evidence: lane %r is not an object' % name)
        s = _int_or_none(lane.get('s'))
        a_eff = _int_or_none(lane.get('a_eff'))
        age_ms = None
        for field in ('s_at_ms', 'at_ms'):
            value = _int_or_none(lane.get(field))
            if value is not None:
                age_ms = now_ms - value
                break
        if age_ms is None or not 0 <= age_ms <= fresh_ms:
            # age < 0 means a future-dated reading: invalid window, excluded, never fresh.
            excluded += 1
            continue
        if s is None and a_eff is None:
            # No reading at all on a "fresh" timestamp: unknown, excluded, never 0.
            excluded += 1
            continue
        if s is None or a_eff is None:
            raise EvidenceError('incomplete evidence: lane %r has s=%r a_eff=%r on a fresh '
                                'reading; the comparison basis is missing'
                                % (name, s, a_eff))
        fresh.append({'seat': name, 's': s, 'a_eff': a_eff,
                      'f_net': _int_or_none(lane.get('f_net'))})
    if not fresh:
        # Every lane stale/unknown/future-dated: an empty sample measures no capacity.
        # Reporting it as a pass would wave the fleet through on zero evidence.
        raise EvidenceError('incomplete evidence: no fresh complete lane to measure '
                            '(all %d excluded)' % excluded)
    return fresh, excluded, provenance


def _task_doc(doc, what: str):
    """One validator for every task read (fixture file or live courier).

    A bare array is the row list. A document must affirm completeness (complete=true):
    an absent or false flag is incomplete evidence, never a sample. Non-object rows are
    rejected, never silently dropped from the demand sample.
    """
    if isinstance(doc, list):
        rows = doc
    elif isinstance(doc, dict):
        if doc.get('complete') is not True:
            raise EvidenceError('incomplete evidence: %s envelope does not affirm '
                                'complete=true' % what)
        rows = doc.get('tasks', doc.get('rows'))
        if not isinstance(rows, list):
            raise EvidenceError('incomplete evidence: %s carries no task rows list' % what)
    else:
        raise EvidenceError('incomplete evidence: %s is neither an array nor an object'
                            % what)
    for row in rows:
        if not isinstance(row, dict):
            raise EvidenceError('incomplete evidence: a %s row is not an object' % what)
        # astra d15-unknown-dispatchability: require dispatchable field to be present.
        # A missing field is incomplete evidence, not a valid row.
        if 'dispatchable' not in row:
            raise EvidenceError('incomplete evidence: a %s row is missing dispatchable field' % what)
    return rows


def read_task_rows(args, timeout: int):
    """Task rows for the demand sample. Returns (rows, provenance).

    Provenance is fixture-file when ANY input came from a --*-json fixture: a mixed run
    (fixture readings + live tasks, or the reverse) is not a live measurement either.
    """
    if args.tasks_json:
        doc = read_json_file(args.tasks_json, '--tasks-json')
        doc = _task_doc(doc, 'tasks fixture')
        provenance = 'fixture-file'
    else:
        bin_path = args.fleet_bin or os.environ.get('AUTOPILOT_FLEET_BIN') or 'fleet'
        if not shutil.which(bin_path) and not os.path.isfile(bin_path):
            raise EvidenceError('missing evidence: no fleet binary (%s) to read tasks with'
                                % bin_path)
        try:
            proc = subprocess.run([bin_path, 'tasks', '--json'], capture_output=True,
                                  text=True, timeout=timeout)
        except FileNotFoundError:
            raise EvidenceError('missing evidence: fleet binary %s not found' % bin_path)
        except subprocess.SubprocessError as exc:
            raise EvidenceError('fleet tasks read failed: %s' % _one_line(exc))
        if proc.returncode not in (0, 3, 4):
            raise EvidenceError('fleet tasks exited %d: %s'
                                % (proc.returncode, _one_line(proc.stderr)))
        # A fleet tasks document is complete only when its envelope says so (or it is a
        # bare array). An incomplete envelope is incomplete evidence, never a sample.
        # Same validator as the fixture path: one rule for every task read.
        text = proc.stdout
        try:
            doc = json.loads(text, object_pairs_hook=_no_dup_keys)
        except ValueError as exc:
            raise EvidenceError('incomplete evidence: fleet tasks output is not JSON: %s'
                                % _one_line(exc))
        doc = _task_doc(doc, 'fleet tasks envelope')
        provenance = 'live'
    return doc, provenance


def read_advice_crosscheck(args, now_ms: int):
    """The controller's advice report, when present. Cross-check only: an absent,
    stale or unreadable report is reported in the output, never fatal, and never
    counted as evidence of the current round."""
    path = args.advice_json or default_advice_path(args)
    if not os.path.isfile(path):
        return {'present': False, 'age_ms': None, 'seats': None, 'path': path}
    try:
        doc = read_json_file(path, 'advice report')
    except EvidenceError:
        return {'present': True, 'age_ms': None, 'seats': None, 'path': path,
                'unreadable': True}
    if not isinstance(doc, dict) or doc.get('schema') != 'autopilot.capacity-advice/1':
        return {'present': True, 'age_ms': None, 'seats': None, 'path': path,
                'bad_schema': True}
    observed = _int_or_none(doc.get('observed_at'))
    age_ms = (now_ms - observed) if observed is not None else None
    seats = doc.get('seats') if isinstance(doc.get('seats'), list) else None
    return {'present': True, 'age_ms': age_ms, 'seats': seats, 'path': path}


def measure(args, now_ms: int):
    fresh, excluded, readings_prov = read_capacity_lanes(args, now_ms)
    tasks, tasks_prov = read_task_rows(args, args.timeout)
    advice = read_advice_crosscheck(args, now_ms)
    # Any fixture input makes the whole run fixture-provenanced: a mixed run (fixture
    # readings + live tasks, or the reverse) is not a live measurement either. A live
    # --advice-json fixture is likewise not live proof, and a supplied --now-ms is a test
    # clock, not a measurement of the host: neither can establish a live run alone.
    inputs = [readings_prov, tasks_prov]
    if args.advice_json:
        inputs.append('fixture-file')
    if args.now_ms is not None:
        inputs.append('fixture-file')
    provenance = 'fixture-file' if 'fixture-file' in inputs else readings_prov

    dispatchable = [row for row in tasks
                    if isinstance(row, dict) and row.get('dispatchable') is True]

    over_capacity = 0
    spare = 0
    for lane in fresh:
        excess = lane['s'] - lane['a_eff']
        if excess > 0:
            over_capacity += excess
        elif excess < 0:
            spare += -excess

    report = {
        'scope': fleet_state_dir(args) if not args.readings_json else args.readings_json,
        'inputs': len(tasks),
        'sample_size': len(dispatchable),
        'seats_fresh': len(fresh),
        'excluded': excluded,
        'over_capacity': over_capacity,
        'spare': spare,
        # Excess no fresh seat with spare capacity could absorb: demand sitting above
        # measured capacity while the fleet had nowhere measured to send it.
        'missed_transfers': max(0, over_capacity - spare),
        'measured': len(fresh),
        'provenance': provenance,
        'fresh': fresh,
        'advice': advice,
    }
    return report


def check_expectations(report, expects):
    """--expect K=V is read off the measured line, never guessed from a default."""
    problems = []
    for spec in expects:
        if '=' not in spec:
            problems.append('usage: --expect needs KEY=VALUE, got %r' % spec)
            continue
        key, want = spec.split('=', 1)
        key, want = key.strip(), want.strip()
        if key not in MEASURED_KEYS:
            problems.append('mismatch: --expect key %r is not a measured value' % key)
            continue
        got = report[key]
        if str(got) != want:
            problems.append('mismatch: %s expected %s, measured %s' % (key, want, got))
    return problems


def criterion_unmet(report) -> bool:
    """The debt-15 criteria themselves: over_capacity == 0 and missed_transfers == 0."""
    return report['over_capacity'] != 0 or report['missed_transfers'] != 0


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(add_help=True, description=__doc__.splitlines()[0])
    parser.add_argument('--expect', action='append', default=[],
                        help='KEY=VALUE that must hold; repeatable')
    parser.add_argument('--now-ms', type=int, default=None,
                        help='epoch ms for reading ages (default: the host clock)')
    parser.add_argument('--tasks-json', default=None,
                        help='TEST ONLY: read task rows from this file, never the courier')
    parser.add_argument('--advice-json', default=None,
                        help='read the advice report from this file (default: the live path)')
    parser.add_argument('--readings-json', default=None,
                        help='TEST ONLY: read capacity lanes from this file, never the state dir')
    parser.add_argument('--fleet-state-dir', default=None,
                        help='fleet state dir (default: $AUTOPILOT_FLEET_STATE_DIR, '
                             'else $XDG_STATE_HOME/fleet, else ~/.local/state/fleet)')
    parser.add_argument('--fleet-bin', default=None)
    parser.add_argument('--fresh-h', type=float, default=DEFAULT_FRESH_H,
                        help='a capacity reading older than this many hours is excluded '
                             '(default 1)')
    parser.add_argument('--timeout', type=int, default=20)
    parser.add_argument('--no-criterion', action='store_true',
                        help='print the reading only; do not apply the two criteria')
    args = parser.parse_args(argv)

    # A file flag that is given but empty must not fall through to the live state
    # (`if args.x:` treats '' as absent): refuse instead of silently reading live.
    for flag, val in (('--readings-json', args.readings_json),
                      ('--tasks-json', args.tasks_json),
                      ('--advice-json', args.advice_json)):
        if val is not None and val == '':
            sys.stderr.write('D15: %s was given but is empty; pass a file path or omit '
                             'the flag (an empty value would silently read live state)\n'
                             % flag)
            return EXIT_EVIDENCE

    now_ms = args.now_ms if args.now_ms is not None else int(time.time() * 1000)

    try:
        report = measure(args, now_ms)
    except EvidenceError as exc:
        sys.stderr.write('D15: %s\n' % exc)
        return EXIT_EVIDENCE

    now_iso = _dt.datetime.fromtimestamp(now_ms / 1000.0, _dt.timezone.utc).replace(
        microsecond=0).isoformat()
    print('scope=%s' % report['scope'])
    print('time=%s' % now_iso)
    print('inputs=%d' % report['inputs'])
    print('sample_size=%d' % report['sample_size'])
    print('seats_fresh=%d' % report['seats_fresh'])
    print('excluded=%d' % report['excluded'])
    print('over_capacity=%d' % report['over_capacity'])
    print('spare=%d' % report['spare'])
    print('missed_transfers=%d' % report['missed_transfers'])
    print('measured=%d' % report['measured'])
    print('provenance=%s' % report['provenance'])
    # Per-seat advice: the advice report's own verdict for a measured seat, matched by
    # name; the documented fallback when the report carries no entry for that seat.
    advice_by_seat = {}
    advice_seats = report['advice'].get('seats')
    if isinstance(advice_seats, list):
        for entry in advice_seats:
            if isinstance(entry, dict) and isinstance(entry.get('seat'), str):
                advice_by_seat[entry['seat']] = entry.get('advice')
    for lane in report['fresh']:
        # Advice is interpolated verbatim from the report: a multiline verdict would
        # split one seat record across lines, breaking the one-line-per-seat contract.
        advice_value = _one_line(advice_by_seat.get(lane['seat'], 'none'))
        print('seat=%s s=%d a_eff=%d f_net=%s advice=%s' % (
            lane['seat'], lane['s'], lane['a_eff'],
            '-' if lane['f_net'] is None else lane['f_net'], advice_value))
    advice = report['advice']
    if not advice['present']:
        print('advice_report=absent (%s)' % advice['path'])
    elif advice.get('unreadable') or advice.get('bad_schema'):
        print('advice_report=unreadable (%s)' % advice['path'])
    elif advice['age_ms'] is None:
        print('advice_report=stale no_observed_at (%s)' % advice['path'])
    elif not 0 <= advice['age_ms'] <= int(float(args.fresh_h) * 3600 * 1000):
        # Outside the freshness window in either direction: a future-dated report is not
        # evidence of the current round either.
        print('advice_report=stale age_ms=%d (%s)' % (advice['age_ms'], advice['path']))
    else:
        print('advice_report=fresh seats=%s (%s)' % (
            '-' if advice['seats'] is None else len(advice['seats']), advice['path']))

    problems = check_expectations(report, args.expect)
    # A fixture-driven read is not a measurement of the live board: it may print, but it
    # can never satisfy a criterion or an --expect request. The measured values and the
    # key mismatches are still reported (they are the observation), then the run fails
    # closed on provenance.
    if report['provenance'] != 'live' and (args.expect or not args.no_criterion):
        problems.append('provenance=not-live: the readings came from %s, not the live '
                        'state dir; fixtures are never live proof' % report['provenance'])
    if not args.no_criterion and criterion_unmet(report):
        problems.append('unmet: over_capacity=%d missed_transfers=%d, '
                        'criteria are 0 and 0' % (report['over_capacity'],
                                                  report['missed_transfers']))
    if problems:
        for problem in problems:
            sys.stderr.write('D15: %s\n' % problem)
        return EXIT_UNMET
    return EXIT_OK


if __name__ == '__main__':
    sys.exit(main())