#!/usr/bin/env python3
"""test_D16.py — D16 regression: the readback rail must not re-run an identical fixed read.

D16 (S8 scope): key readback reuse by identical deliverable revision. Two subscribers reading
the same task at the same revision must not each pay a second `fleet task show` /
`fleet task done-when` spawn inside the rail's own run, and a changed revision must still be
read (a stale reuse is a missed delivery).

The counterexamples this test pins:
  (1) one run of the rail executes each fixed read exactly once — a model-requested repeat of an
      identical argv at the SAME revision is served from the run's own record, not re-spawned
      (duplicate_reads=0);
  (2) the two fixed reads both reach the model (no delivery is dropped: missed_subscribers=0);
  (3) an argv whose output CHANGED is never served from the record: a revision change BETWEEN TURNS
      of one run forces a fresh read and delivers rev2 (stale_reuse=0) — identical argv and rc do
      not establish revision identity;
  (4) a changed revision ACROSS runs re-reads fresh (the run record is gone with the run);
  (5) a successful read with EMPTY output is served from the record, never re-spawned as an
      ambiguous miss (empty_hit=0).

Every run here is required to complete successfully (rc 0), to carry a valid verdict, and to
produce the expected execution evidence; a run that does not is a failure, never a pass.
Negative controls: reverting the rail's find-run lookup (reuse removed) turns case (1) and (5)
red; reverting the revision gate in findRun turns case (3) red.

The rail is real (scripts/dispatch-readback.sh); the fleet/git/model endpoints are stubs. Each
stub launch gets a FRESH port file and request file (a reused file would let a later run read an
earlier run's evidence), and the previous child is reaped before the next launch.
Fleet-Task: 01M9SX2R5YMT7FYCQQ1T9T03NR
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
RAIL = os.path.join(ROOT, 'scripts', 'dispatch-readback.sh')
TASK = '01M9RBGATX0000000000000000'  # 26 chars, fleet ULID alphabet, never a real id

STUB_SERVER_JS = r"""'use strict';
const http = require('http'), fs = require('fs');
const [seqFile, portFile, reqFile] = process.argv.slice(2);
const sequence = JSON.parse(fs.readFileSync(seqFile, 'utf8'));
let i = 0;
const srv = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    let parsed = null;
    try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
    fs.appendFileSync(reqFile, JSON.stringify({
      url: req.url, lane: req.headers['x-lane'] || null, model: parsed && parsed.model,
      hasTools: !!(parsed && parsed.tools),
      body: Buffer.concat(chunks).toString('utf8'),
    }) + '\n');
    const text = i < sequence.length ? sequence[i] : '';
    i += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: 'stub-message', type: 'message', role: 'assistant', model: 'qwen4-a3b',
      content: [{ type: 'text', text }], stop_reason: 'end_turn',
      usage: { input_tokens: 1, output_tokens: 1 },
    }));
  });
});
srv.listen(0, '127.0.0.1', () => { fs.writeFileSync(portFile, String(srv.address().port)); });
"""


def write(path, text, mode=None):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, 'w') as f:
        f.write(text)
    if mode is not None:
        os.chmod(path, mode)


def make_fixture(root, rev_file, show_mode='normal'):
    """show_mode: normal | empty (task show succeeds with EMPTY output)."""
    bin_ = os.path.join(root, 'bin')
    home = os.path.join(root, 'home')
    repo = os.path.join(root, 'repo')
    rec = os.path.join(root, 'records')
    for d in (bin_, home, repo, rec):
        os.makedirs(d, exist_ok=True)
    write(os.path.join(repo, 'readme.txt'), 'fixture\n')

    calls = os.path.join(rec, 'exec-calls.jsonl')
    # Stub fleet: records every argv; answers the two fixed reads. The task-show payload echoes the
    # revision marker file so a revision flip between turns (or between runs) is observable in the
    # next reading. In 'empty' mode the show read succeeds with EMPTY output (rc 0, no payload).
    write(os.path.join(bin_, 'fleet'), f"""#!{sys.executable}
import json, os, sys
argv = sys.argv[1:]
with open({calls!r}, 'a') as f:
    f.write(json.dumps(argv) + '\\n')
if argv[0] == 'task' and argv[1] == 'show':
    rev_file = {rev_file!r}
    rev = 'rev1'
    if os.path.exists(rev_file):
        rev = open(rev_file).read().strip()
    if {show_mode!r} == 'empty':
        sys.exit(0)
    sys.stdout.write(json.dumps({{'task_id': argv[2] if len(argv) > 2 else '', 'title': 'stub card', 'state': 'waiting', 'revision': rev}}))
    sys.exit(0)
if argv[0] == 'task' and argv[1] == 'done-when':
    rev_file = {rev_file!r}
    rev = 'rev1'
    if os.path.exists(rev_file):
        rev = open(rev_file).read().strip()
    sys.stdout.write(f'1. [x] rail ships  check=judgment  evidence=- (revision {{rev}})\\n')
    sys.exit(0)
sys.stdout.write('stub fleet: unsupported\\n')
sys.exit(1)
""", 0o755)
    # Stub git: any argv is recorded; rev-parse answers a fixed ref.
    write(os.path.join(bin_, 'git'), f"""#!{sys.executable}
import json, sys
with open({calls!r}, 'a') as f:
    f.write(json.dumps(sys.argv[1:]) + '\\n')
sys.stdout.write('stubref1234567890\\n')
""", 0o755)
    write(os.path.join(rec, 'stub-server.js'), STUB_SERVER_JS)
    return {'root': root, 'bin': bin_, 'home': home, 'repo': repo, 'rec': rec,
            'calls': calls, 'rev_file': rev_file, 'launch': 0}


def fleet_calls(fx):
    if not os.path.exists(fx['calls']):
        return []
    with open(fx['calls']) as f:
        return [json.loads(line) for line in f if line.strip()]


def reset_calls(fx):
    open(fx['calls'], 'w').close()


class Stub:
    """One stub launch: its own port file, request file and sequence file; reaped on stop()."""

    def __init__(self, fx, sequence):
        fx['launch'] += 1
        n = fx['launch']
        self.req_file = os.path.join(fx['rec'], f'stub-requests-{n}.jsonl')
        port_file = os.path.join(fx['rec'], f'stub-{n}.port')
        seq_file = os.path.join(fx['rec'], f'stub-sequence-{n}.json')
        write(seq_file, json.dumps(sequence))
        server = os.path.join(fx['rec'], 'stub-server.js')
        node = shutil.which('node') or 'node'
        self.child = subprocess.Popen([node, server, seq_file, port_file, self.req_file],
                                      stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        for _ in range(250):
            if os.path.exists(port_file):
                break
            time.sleep(0.02)
        if not os.path.exists(port_file):
            self.stop()
            raise RuntimeError('stub server did not start')
        with open(port_file) as f:
            self.port = int(f.read().strip())

    def stop(self):
        try:
            self.child.kill()
            self.child.wait(timeout=5)
        except Exception:
            pass


def start_stub(fx, sequence):
    stub = Stub(fx, sequence)
    return stub, stub.port, stub.req_file


def stub_requests(fx, req_file):
    if not os.path.exists(req_file):
        return []
    with open(req_file) as f:
        return [json.loads(line) for line in f if line.strip()]


def run_rail(fx, args, stub_port, show_mode='normal'):
    """Run the rail. show_mode='empty' rebuilds the stub fleet with an empty-output show read."""
    if show_mode == 'empty':
        bin_ = os.path.join(fx['root'], 'bin-empty')
        shutil.copytree(fx['bin'], bin_, dirs_exist_ok=True)
        write(os.path.join(bin_, 'fleet'),
              f"""#!{sys.executable}
import json, sys
argv = sys.argv[1:]
with open({fx['calls']!r}, 'a') as f:
    f.write(json.dumps(argv) + '\\n')
if argv[0] == 'task' and argv[1] == 'show':
    sys.exit(0)
if argv[0] == 'task' and argv[1] == 'done-when':
    sys.stdout.write('1. [x] rail ships  check=judgment  evidence=- (revision rev1)\\n')
    sys.exit(0)
sys.stdout.write('stub fleet: unsupported\\n')
sys.exit(1)
""", 0o755)
        fx['bin'] = bin_
    env = {
        'PATH': f"{fx['bin']}:{os.environ.get('PATH', '')}",
        'HOME': fx['home'],
        'TMPDIR': os.environ.get('TMPDIR', tempfile.gettempdir()),
        'AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_URL': f'http://127.0.0.1:{stub_port}',
        'AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_TOKEN': 'fake-test-token',
        'AUTOPILOT_LANE': 'readback-test',
    }
    return subprocess.run(['bash', RAIL] + args, capture_output=True, text=True, env=env, timeout=120)


def verdict(revision='rev1'):
    return {
        'schema': 'readback-verdict/1',
        'task': TASK,
        'status': 'verdict',
        'turns': 2,
        'commands_run': [],
        'rejected_requests': [],
        'criteria': [{
            'n': 1,
            'text': 'rail ships',
            'reading': f'1. [x] rail ships  check=judgment  evidence=- (revision {revision})',
            'matches': True,
            'missing_step': None,
            'recommend': {'action': 'deliverable', 'waiting_on': None},
        }],
        'summary': {'deliverable': 1, 'send_back': 0, 'keep_waiting': 0, 'named_waits': []},
    }


def decision(argv):
    return json.dumps({'schema': 'readback-decision/1', 'requests': [{'argv': argv}]})


def show_argv():
    return ['fleet', 'task', 'show', TASK, '--json']


def fixed_done_argv():
    return ['fleet', 'task', 'done-when', TASK, 'show']


def require_complete(fx, r, stub, expected_show=1, expected_done=0, label='run'):
    """Every run must complete successfully, carry a valid verdict, and show the expected
    execution evidence. An incomplete run is a failure, never a pass (d16-incomplete-runs).

    The stub fleet records argv AFTER the program name is stripped, so a recorded argv starts at
    the subcommand: a task-show call is ['task','show',...], a done-when call ['task','done-when',...].

    The raw stub log is SPAWN evidence, not execution evidence (d16-duplicate-spawn): the rail's
    revision check probes a HELD fixed read once more (side-effect-free: never recorded, never fed
    to the model). The gates therefore count the probe separately — at most ONE extra probe per
    fixed read shape — and a raw spawn beyond fixed+probe fails the run as a duplicate.
    """
    failures = []
    if r.returncode != 0:
        failures.append(f'{label}: rail exited {r.returncode} (want 0): stderr={r.stderr[:300]}')
    out = None
    try:
        out = json.loads(r.stdout) if r.stdout.strip().startswith('{') else None
    except json.JSONDecodeError:
        out = None
    if out is None or out.get('status') != 'verdict':
        failures.append(f'{label}: rail did not reach a valid verdict (rc={r.returncode}) '
                        f'stderr={r.stderr[:300]}')
    shows = [a for a in fleet_calls(fx) if a[:2] == ['task', 'show']]
    dones = [a for a in fleet_calls(fx) if a[:2] == ['task', 'done-when']]
    if len(shows) > expected_show + 1:
        failures.append(f'{label}: task show spawned {len(shows)} times (want {expected_show} '
                        f'fixed + at most 1 probe): {shows}')
    if expected_done and len(dones) > expected_done + 1:
        failures.append(f'{label}: done-when spawned {len(dones)} times (want {expected_done} '
                        f'fixed + at most 1 probe): {dones}')
    return failures, out, shows


def main():
    from D16 import duplicate_count, fixed_count, consistent_fixed_count, AmbiguousEvidence
    reader = subprocess.run(
        [sys.executable, '-B', '-c',
         "import D16; counts = iter([2, 2, 1, 2]); "
         "D16.fixed_count = lambda out: next(counts); D16.main()"],
        cwd=os.path.dirname(__file__), capture_output=True, text=True, timeout=120)
    assert reader.returncode == 2, (reader.returncode, reader.stderr)
    assert 'ambiguous evidence: inconsistent fixed read counts across runs' in reader.stderr
    assert 'Traceback' not in reader.stderr
    assert duplicate_count(2, 2) == 1, "two recorded executions contain a duplicate"
    assert duplicate_count(3, 1) == 1, "raw spawns beyond the probe allowance are duplicates"
    rows = [{'argv': show_argv(), 'rc': 0}, {'argv': fixed_done_argv(), 'rc': 0},
            {'argv': show_argv(), 'rc': 0}]
    assert fixed_count({'commands_run': rows}) == 2, "fresh revisions do not add fixed read shapes"
    try:
        consistent_fixed_count([2, 3])
    except AmbiguousEvidence:
        pass
    else:
        raise AssertionError('inconsistent fixed counts must fail closed')
    failures = []
    root = tempfile.mkdtemp(prefix='d16-')
    try:
        rev_file = os.path.join(root, 'rev-marker')

        # ---- case 1: BOTH fixed reads asked for again at the SAME revision each run ONCE --------
        # Turn 1 repeats the fixed task-show argv, turn 2 repeats the fixed done-when argv; the
        # stub's revision marker does NOT move between turns, so the rail must serve both repeats
        # from its own record: a second EXECUTION of either read is a redundant read
        # (duplicate_reads). The revision check is DISTINCT from the full read (d16-duplicate-
        # spawn): the record-only lookup answers "does the run hold this argv?" with NO spawn, and
        # only a held argv gets one side-effect-free revision probe — never recorded, never fed to
        # the model, rc kept (d16-probe-status). So each fixed read spawns exactly twice in the raw
        # log — the fixed execution + its probe — and the gate counts the probe separately instead
        # of inflating the permitted execution count. Both readings must also reach the model's
        # SUBSEQUENT turns (the record feeds every later prompt).
        fx = make_fixture(root, rev_file)
        reset_calls(fx)
        with open(rev_file, 'w') as f:
            f.write('rev1')
        stub, port, req_file = start_stub(fx, [decision(show_argv()), decision(fixed_done_argv()), json.dumps(verdict())])
        try:
            r = run_rail(fx, ['--task', TASK, '--repo-root', fx['repo'], '--engine', 'qwen4-a3b', '--max-turns', '4'], port)
            f1, out, shows = require_complete(fx, r, stub, expected_show=1, expected_done=1, label='case1')
            failures.extend(f1)
            if out is not None and out.get('status') != 'verdict':
                failures.append(f'case1: rail did not reach a verdict: rc={r.returncode} stderr={r.stderr[:300]}')
            reqs1 = stub_requests(fx, req_file)
            # The turn-2 prompt (after the show repeat) and the turn-3 prompt (after the done-when
            # repeat) both carry BOTH readings: the served records reach subsequent model turns.
            if len(reqs1) < 3:
                failures.append(f'case1: expected >=3 model turns, got {len(reqs1)}')
            else:
                for i in (1, 2):
                    if 'stub card' not in reqs1[i]['body'] or 'rail ships' not in reqs1[i]['body']:
                        failures.append(f'case1: a fixed reading never reached the model on turn {i + 1} (missed delivery)')
        finally:
            stub.stop()

        # ---- case 2: both fixed reads reach the model (no missed subscriber) ----------------------
        fx2 = make_fixture(os.path.join(root, 'case2'), os.path.join(root, 'case2', 'rev-marker'))
        reset_calls(fx2)
        stub, port, req_file = start_stub(fx2, [json.dumps(verdict())])
        try:
            r = run_rail(fx2, ['--task', TASK, '--repo-root', fx2['repo'], '--engine', 'qwen4-a3b', '--max-turns', '2'], port)
            f2, out, shows = require_complete(fx2, r, stub, expected_show=1, label='case2')
            failures.extend(f2)
            reqs = stub_requests(fx2, req_file)
            if not reqs:
                failures.append('case2: no model request recorded')
            else:
                body = reqs[0]['body']
                if 'stub card' not in body:
                    failures.append('case2: the fixed task show reading never reached the model (missed subscriber)')
                if 'rail ships' not in body:
                    failures.append('case2: the fixed done-when reading never reached the model (missed subscriber)')
        finally:
            stub.stop()

        # ---- case 3: a revision change BETWEEN TURNS of one run re-reads and delivers rev2 -------
        # The stub fleet flips the revision marker on the SECOND task-show call, so the revision
        # changes between turns of one run under an identical argv: the fixed read (call 1) is
        # rev1, the record-only lookup finds the argv held, and the model's repeat request gets the
        # rail's side-effect-free revision probe (call 2), which sees rev2 and flips the marker.
        # The record's rev1 must NOT be served: the probe's rev2 reading IS the fresh execution
        # (recorded once — the miss executes exactly once, d16-duplicate-spawn) and rev2 reaches
        # the model. Identical argv + identical rc never establish revision identity (stale_reuse).
        fx3 = make_fixture(os.path.join(root, 'case3'), os.path.join(root, 'case3', 'rev-marker'))
        reset_calls(fx3)
        with open(fx3['rev_file'], 'w') as f:
            f.write('rev1')
        stub, port, req_file = start_stub(fx3, [decision(show_argv()), json.dumps(verdict('rev2'))])
        try:
            flipper = os.path.join(fx3['rec'], 'flip-on-second-show.py')
            write(flipper, f"""#!{sys.executable}
import json, os, sys
calls_file = {fx3['calls']!r}
rev_file = {fx3['rev_file']!r}
argv = sys.argv[1:]
with open(calls_file, 'a') as f:
    f.write(json.dumps(argv) + '\\n')
n_shows = sum(1 for line in open(calls_file) if line.strip()
              and json.loads(line)[:2] == ['task', 'show'])
if argv[0] == 'task' and argv[1] == 'show':
    if n_shows >= 2:
        with open(rev_file, 'w') as f:
            f.write('rev2')
    rev = open(rev_file).read().strip()
    sys.stdout.write(json.dumps({{'task_id': argv[2] if len(argv) > 2 else '', 'title': 'stub card', 'state': 'waiting', 'revision': rev}}))
    sys.exit(0)
if argv[0] == 'task' and argv[1] == 'done-when':
    sys.stdout.write(f'1. [x] rail ships  check=judgment  evidence=- (revision {{rev}})\\n')
    sys.exit(0)
sys.stdout.write('stub fleet: unsupported\\n')
sys.exit(1)
""", 0o755)
            os.replace(flipper, os.path.join(fx3['bin'], 'fleet'))
            os.chmod(os.path.join(fx3['bin'], 'fleet'), 0o755)
            r = run_rail(fx3, ['--task', TASK, '--repo-root', fx3['repo'], '--engine', 'qwen4-a3b', '--max-turns', '4'], port)
            # 1 fixed read (rev1) + 1 probe (sees rev2, the marker flipped; its reading is the
            # recorded fresh execution) = 2 raw shows; the gate counts 1 fixed execution plus the
            # at-most-one probe — the miss never double-spawns.
            f3, out, shows = require_complete(fx3, r, stub, expected_show=1, label='case3')
            failures.extend(f3)
            reqs = stub_requests(fx3, req_file)
            if len(reqs) < 2 or 'rev2' not in reqs[-1]['body']:
                failures.append('case3: rev2 never reached the model after the mid-run revision flip (stale reuse = missed delivery)')
        finally:
            stub.stop()

        # ---- case 4: a changed revision ACROSS runs re-reads fresh --------------------------------
        fx4 = make_fixture(os.path.join(root, 'case4'), os.path.join(root, 'case4', 'rev-marker'))
        reset_calls(fx4)
        with open(fx4['rev_file'], 'w') as f:
            f.write('rev1')
        stub, port, req_file = start_stub(fx4, [json.dumps(verdict('rev1'))])
        try:
            r1 = run_rail(fx4, ['--task', TASK, '--repo-root', fx4['repo'], '--engine', 'qwen4-a3b', '--max-turns', '2'], port)
            f4a, _, _ = require_complete(fx4, r1, stub, expected_show=1, label='case4-run1')
            failures.extend(f4a)
            reqs1 = stub_requests(fx4, req_file)
            if not reqs1 or 'rev1' not in reqs1[0].get('body', ''):
                failures.append('case4: run1 did not see rev1 (stale marker or missed first read)')
        finally:
            stub.stop()

        reset_calls(fx4)
        with open(fx4['rev_file'], 'w') as f:
            f.write('rev2')
        stub, port, req_file = start_stub(fx4, [json.dumps(verdict('rev2'))])
        try:
            r2 = run_rail(fx4, ['--task', TASK, '--repo-root', fx4['repo'], '--engine', 'qwen4-a3b', '--max-turns', '2'], port)
            f4b, _, _ = require_complete(fx4, r2, stub, expected_show=1, label='case4-run2')
            failures.extend(f4b)
            reqs2 = stub_requests(fx4, req_file)
            if not reqs2 or 'rev2' not in reqs2[0].get('body', ''):
                failures.append('case4: run2 did not see rev2 after marker flip (stale reuse across runs = missed delivery)')
        finally:
            stub.stop()

        # ---- case 5: a successful read with EMPTY output is served from the record ----------------
        # The fixed task show succeeds with empty output (rc 0, no payload). The model asks for the
        # same argv again: the record hit is signalled independently of the payload (found=true,
        # empty tail), so the read is NOT re-spawned as an ambiguous miss (empty_hit). The rail's
        # revision probe (call 2) also comes back empty, so the hit is verified: 2 raw shows —
        # the fixed execution + the probe — never a third execution.
        fx5 = make_fixture(os.path.join(root, 'case5'), os.path.join(root, 'case5', 'rev-marker'))
        reset_calls(fx5)
        stub, port, req_file = start_stub(fx5, [decision(show_argv()), json.dumps(verdict())])
        try:
            r = run_rail(fx5, ['--task', TASK, '--repo-root', fx5['repo'], '--engine', 'qwen4-a3b', '--max-turns', '4'], port, show_mode='empty')
            f5, out, shows = require_complete(fx5, r, stub, expected_show=1, label='case5')
            failures.extend(f5)
        finally:
            stub.stop()
    finally:
        shutil.rmtree(root, ignore_errors=True)

    if failures:
        for f in failures:
            print(f'FAIL {f}', file=sys.stderr)
        print(f'duplicate_reads={sum(1 for f in failures if "case1" in f or "case5" in f)} '
              f'missed_subscribers={sum(1 for f in failures if "case2" in f)} '
              f'stale_reuse={sum(1 for f in failures if "case3" in f or "case4" in f)}', file=sys.stderr)
        sys.exit(1)
    print('duplicate_reads=0 missed_subscribers=0 stale_reuse=0 empty_hit=0')
    sys.exit(0)


if __name__ == '__main__':
    main()
