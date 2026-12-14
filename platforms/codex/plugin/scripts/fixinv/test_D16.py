#!/usr/bin/env python3
"""test_D16.py — D16 regression: the readback rail must not re-run an identical fixed read.

D16 (S8 scope): key readback reuse by identical deliverable revision. Two subscribers reading
the same task at the same revision must not each pay a second `fleet task show` /
`fleet task done-when` spawn inside the rail's own run, and a changed revision must still be
read (a stale reuse is a missed delivery).

The counterexample this test pins:
  (1) one run of the rail executes each fixed read exactly once — a model-requested repeat of an
      identical argv is served from the run's own record, not re-spawned (duplicate_reads=0);
  (2) the two fixed reads both reach the model (no delivery is dropped: missed_subscribers=0);
  (3) an argv whose output CHANGED is never served from the record (a changed revision re-reads).

The rail is real (scripts/dispatch-readback.sh); the fleet/git/model endpoints are stubs.
Fleet-Task: 01M9SX2R5YMT7FYCQQ1T9T03NR
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
RAIL = os.path.join(ROOT, 'scripts', 'dispatch-readback.sh')
TASK = '01M9RBGATX0000000000000000'  # 26 chars, fleet ULID alphabet, never a real id


def write(path, text, mode=None):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, 'w') as f:
        f.write(text)
    if mode is not None:
        os.chmod(path, mode)


def make_fixture(root, rev_file):
    bin_ = os.path.join(root, 'bin')
    home = os.path.join(root, 'home')
    repo = os.path.join(root, 'repo')
    rec = os.path.join(root, 'records')
    for d in (bin_, home, repo, rec):
        os.makedirs(d, exist_ok=True)
    write(os.path.join(repo, 'readme.txt'), 'fixture\n')

    calls = os.path.join(rec, 'exec-calls.jsonl')
    # Stub fleet: records every argv; answers the two fixed reads. The task-show payload echoes the
    # revision marker file so an operator-visible flip is observable in the next run's reading.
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
    sys.stdout.write(json.dumps({{'task_id': argv[2] if len(argv) > 2 else '', 'title': 'stub card', 'state': 'waiting', 'revision': rev}}))
    sys.exit(0)
if argv[0] == 'task' and argv[1] == 'done-when':
    sys.stdout.write('1. [x] rail ships  check=judgment  evidence=-\\n')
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
    return {'root': root, 'bin': bin_, 'home': home, 'repo': repo, 'rec': rec, 'calls': calls, 'rev_file': rev_file}


def fleet_calls(fx):
    if not os.path.exists(fx['calls']):
        return []
    with open(fx['calls']) as f:
        return [json.loads(line) for line in f if line.strip()]


def start_stub(fx, sequence):
    """A stub /v1/messages server answering from a fixed sequence, run out-of-process."""
    port_file = os.path.join(fx['rec'], 'stub.port')
    req_file = os.path.join(fx['rec'], 'stub-requests.jsonl')
    seq_file = os.path.join(fx['rec'], 'stub-sequence.json')
    write(seq_file, json.dumps(sequence))
    server = os.path.join(fx['rec'], 'stub-server.js')
    write(server, """'use strict';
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
    }) + '\\n');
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
""")
    node = shutil.which('node') or 'node'
    child = subprocess.Popen([node, server, seq_file, port_file, req_file],
                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    for _ in range(100):
        if os.path.exists(port_file):
            break
        subprocess.run([sys.executable, '-c', 'import time; time.sleep(0.02)'])
    if not os.path.exists(port_file):
        child.kill()
        raise RuntimeError('stub server did not start')
    with open(port_file) as f:
        port = int(f.read().strip())

    class Stub:
        def stop(self):
            try:
                child.kill()
            except Exception:
                pass

    return Stub(), port, req_file


def stub_requests(fx, req_file):
    if not os.path.exists(req_file):
        return []
    with open(req_file) as f:
        return [json.loads(line) for line in f if line.strip()]


def run_rail(fx, args, stub_port):
    env = {
        'PATH': f"{fx['bin']}:{os.environ.get('PATH', '')}",
        'HOME': fx['home'],
        'TMPDIR': os.environ.get('TMPDIR', tempfile.gettempdir()),
        'AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_URL': f'http://127.0.0.1:{stub_port}',
        'AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_TOKEN': 'fake-test-token',
        'AUTOPILOT_LANE': 'readback-test',
    }
    return subprocess.run(['bash', RAIL] + args, capture_output=True, text=True, env=env, timeout=120)


def verdict():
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
            'reading': '1. [x] rail ships  check=judgment  evidence=-',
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


def reset_calls(fx):
    open(fx['calls'], 'w').close()


def main():
    failures = []
    root = tempfile.mkdtemp(prefix='d16-')
    try:
        rev_file = os.path.join(root, 'rev-marker')
        fx = make_fixture(root, rev_file)

        # ---- case 1: an identical fixed read asked for twice runs ONCE ----------------------------
        # Turn 1 asks for the same task-show argv the fixed reads already ran (the deliverable
        # revision has not changed). The rail must serve it from its own record: a second spawn is
        # a redundant read (duplicate_reads).
        reset_calls(fx)
        stub, port, req_file = start_stub(fx, [decision(show_argv()), json.dumps(verdict())])
        try:
            r = run_rail(fx, ['--task', TASK, '--repo-root', fx['repo'], '--engine', 'qwen4-a3b', '--max-turns', '4'], port)
            out = json.loads(r.stdout) if r.stdout.strip().startswith('{') else None
            shows = [a for a in fleet_calls(fx) if a[:2] == ['task', 'show']]
            if len(shows) != 1:
                failures.append(f'case1: task show ran {len(shows)} times (want 1): {shows}')
            if out is None or out.get('status') != 'verdict':
                failures.append(f'case1: rail did not reach a verdict (rc={r.status}) stderr={r.stderr[:300]}')
        finally:
            stub.stop()

        # ---- case 2: both fixed reads reach the model (no missed subscriber) ----------------------
        reset_calls(fx)
        stub, port, req_file = start_stub(fx, [json.dumps(verdict())])
        try:
            r = run_rail(fx, ['--task', TASK, '--repo-root', fx['repo'], '--engine', 'qwen4-a3b', '--max-turns', '2'], port)
            reqs = stub_requests(fx, req_file)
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

        # ---- case 3: a CHANGED revision is never served from the record ----------------------------
        # The same task-show argv is read twice in two consecutive runs. Between runs the stub's
        # revision marker flips, so the second run must see a DIFFERENT reading. Within one run the
        # identical argv is served from the record (case 1 proves that); across runs the record is
        # gone and the read is fresh. A stale reuse here would be a missed delivery.
        reset_calls(fx)
        with open(rev_file, 'w') as f:
            f.write('rev1')
        stub, port, req_file = start_stub(fx, [json.dumps(verdict())])
        try:
            r1 = run_rail(fx, ['--task', TASK, '--repo-root', fx['repo'], '--engine', 'qwen4-a3b', '--max-turns', '2'], port)
            reqs1 = stub_requests(fx, req_file)
            if not reqs1 or 'rev1' not in reqs1[0].get('body', ''):
                failures.append('case3: run1 did not see rev1 (stale marker or missed first read)')
        finally:
            stub.stop()

        reset_calls(fx)
        req_file2 = os.path.join(fx['rec'], 'stub-requests2.jsonl')
        # Rewrite stub server to use a different req file for the second run
        seq_file2 = os.path.join(fx['rec'], 'stub-sequence2.json')
        server2 = os.path.join(fx['rec'], 'stub-server2.js')
        write(seq_file2, json.dumps([json.dumps(verdict())]))
        write(server2, open(os.path.join(fx['rec'], 'stub-server.js')).read())
        with open(rev_file, 'w') as f:
            f.write('rev2')
        port_file2 = os.path.join(fx['rec'], 'stub2.port')
        node = shutil.which('node') or 'node'
        child = subprocess.Popen([node, server2, seq_file2, port_file2, req_file2],
                                 stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        for _ in range(100):
            if os.path.exists(port_file2):
                break
            subprocess.run([sys.executable, '-c', 'import time; time.sleep(0.02)'])
        if not os.path.exists(port_file2):
            child.kill()
            failures.append('case3: stub server did not start for run2')
        else:
            with open(port_file2) as f:
                port2 = int(f.read().strip())
            try:
                r2 = run_rail(fx, ['--task', TASK, '--repo-root', fx['repo'], '--engine', 'qwen4-a3b', '--max-turns', '2'], port2)
                reqs2 = stub_requests(fx, req_file2)
                if not reqs2 or 'rev2' not in reqs2[0].get('body', ''):
                    failures.append('case3: run2 did not see rev2 after marker flip (stale reuse across runs = missed delivery)')
                shows = [a for a in fleet_calls(fx) if a[:2] == ['task', 'show']]
                if len(shows) != 1:
                    failures.append(f'case3: task show ran {len(shows)} times in run2 (want 1 fresh read): {shows}')
            finally:
                child.kill()
    finally:
        shutil.rmtree(root, ignore_errors=True)

    if failures:
        for f in failures:
            print(f'FAIL {f}', file=sys.stderr)
        print(f'redundant_reads={sum(1 for f in failures if "case1" in f)} '
              f'missed_subscribers={sum(1 for f in failures if "case2" in f)} '
              f'stale_reuse={sum(1 for f in failures if "case3" in f)}', file=sys.stderr)
        sys.exit(1)
    print('duplicate_reads=0 missed_subscribers=0 stale_reuse=0')
    sys.exit(0)


if __name__ == '__main__':
    main()