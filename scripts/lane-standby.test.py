#!/usr/bin/env python3
"""lane-standby.test.py：臨時資料夾 + 假 gauge HTTP 伺服器，不連外網。"""
import http.server, json, os, subprocess, sys, tempfile, threading, time, unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
SCRIPT = HERE / "lane-standby.py"
BASE = "a" * 40

GAUGE = {"in_flight": {}, "queued": {}, "stale": False}


def _handler(cls):
    class H(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            if GAUGE["stale"]:
                ts = int(time.time() * 1000) - 600_000
            else:
                ts = int(time.time() * 1000)
            backends = [{"id": f"be-{e}", "in_flight": GAUGE["in_flight"].get(e, 0),
                         "queued": GAUGE["queued"].get(e, 0)} for e in ("a3b", "glimmer", "27b", "glm")]
            body = json.dumps({"generated_at_ms": ts, "infrastructure": {"gateway_slots": {"backends": backends}}}).encode()
            self.send_response(200); self.send_header("Content-Type", "application/json"); self.end_headers()
            self.wfile.write(body)
        def log_message(self, *a): pass
    return H


class Env:
    def __init__(self, t):
        self.d = Path(tempfile.mkdtemp(prefix="standby-"))
        for n in ("pending", "results", "src", "dst"):
            (self.d / n).mkdir()
        self.notify_log = self.d / "notify.log"; self.filler_log = self.d / "filler.log"
        cmd = "import sys,pathlib; pathlib.Path(sys.argv[1]).open('a').write(sys.argv[2] if len(sys.argv)>2 else 'x'+chr(10))"
        self.cfg = {
            "pending_path": str(self.d / "pending.txt"), "queue_path": str(self.d / "queue.txt"),
            "queue_lock_path": str(self.d / "queue.lock"), "bad_path": str(self.d / "bad.txt"),
            "results_dir": str(self.d / "results"), "briefs_src_dir": str(self.d / "src"),
            "briefs_dst_dir": str(self.d / "dst"), "gauge_url": f"http://127.0.0.1:{PORT}/gauge",
            "gauge_ids": {e: f"be-{e}" for e in ("a3b", "glimmer", "27b", "glm")},
            "low_water": {"a3b": 2, "glimmer": 2, "27b": 2, "glm": 2},
            "engine_max": {"a3b": 3, "glimmer": 3, "27b": 3, "glm": 3},
            "batch_max": 30, "disk_path": str(self.d), "disk_min_gib": 0,
            "stop_path": str(self.d / "stop"), "state_path": str(self.d / "state.json"),
            "log_path": str(self.d / "log.jsonl"),
            "filler_cmd": [sys.executable, "-c", cmd, str(self.filler_log)],
            "notify_cmd": [sys.executable, "-c", cmd, str(self.notify_log)],
            "fail_ratio": 0.3, "fail_min_samples": 5}
        self.write_cfg()

    def write_cfg(self):
        (self.d / "cfg.json").write_text(json.dumps(self.cfg), encoding="utf-8")

    def row(self, short, engine="a3b", base=BASE):
        return f"{short} /copy/{short} {base} 01MATKAC9X5G9PBB9PMWDXQ44C {engine} M seat1"

    def add_pending(self, rows):
        (self.d / "pending.txt").write_text("\n".join(rows) + "\n", encoding="utf-8")

    def brief(self, short):
        (self.d / "src" / f"{short}.md").write_text(f"# {short}\n", encoding="utf-8")

    def run(self, *args):
        return subprocess.run([sys.executable, str(SCRIPT), "--config", str(self.d / "cfg.json"), *args],
                              capture_output=True, text=True, timeout=60)

    def queue(self):
        p = self.d / "queue.txt"
        return p.read_text(encoding="utf-8").splitlines() if p.exists() else []

    def pending(self):
        return (self.d / "pending.txt").read_text(encoding="utf-8").splitlines()

    def state(self):
        p = self.d / "state.json"
        return json.loads(p.read_text()) if p.exists() else {}

    def seed_placed(self, shorts, results):
        st = {"placed": {s: "a3b" for s in shorts}, "counted": {}, "fail_streak": 0,
              "fail_buffer": [], "bad_count": 0, "notified": {}, "last_run": None}
        (self.d / "state.json").write_text(json.dumps(st))
        for s, status in results.items():
            (self.d / "results" / f"{s}.impl.json").write_text(json.dumps({"status": status}))


class StandbyTest(unittest.TestCase):
    def setUp(self):
        GAUGE.update(in_flight={}, queued={}, stale=False)
        self.env = Env(self)

    def test_low_water_only(self):
        e = self.env
        for s in ("j1", "j2"): e.brief(s)
        e.add_pending([e.row("j1"), e.row("j2")])
        self.assertEqual(len(e.run().stdout and e.queue()), 2)
        GAUGE["in_flight"] = {"a3b": 2}  # 到低水位，不補
        e.add_pending([e.row("j3")]); e.brief("j3")
        e.run(); self.assertEqual(len(e.queue()), 2)

    def test_engine_max_stops(self):
        e = self.env; e.cfg["engine_max"]["a3b"] = 1; e.write_cfg()
        for s in ("j1", "j2", "j3"): e.brief(s)
        e.add_pending([e.row("j1"), e.row("j2"), e.row("j3")]); e.run()
        self.assertEqual([q.split()[0] for q in e.queue()], ["j1"])

    def test_batch_max(self):
        e = self.env; e.cfg["batch_max"] = 2; e.write_cfg()
        for s, eng in (("j1", "a3b"), ("j2", "glimmer"), ("j3", "27b")): e.brief(s)
        e.add_pending([e.row("j1", "a3b"), e.row("j2", "glimmer"), e.row("j3", "27b")]); e.run()
        self.assertEqual(len(e.queue()), 2)

    def test_queued_blocks(self):
        GAUGE["queued"] = {"a3b": 1}
        e = self.env; e.brief("j1"); e.add_pending([e.row("j1")]); e.run()
        self.assertEqual(e.queue(), [])

    def test_stale_gauge_blocks(self):
        GAUGE["stale"] = True
        e = self.env; e.brief("j1"); e.add_pending([e.row("j1")]); e.run()
        self.assertEqual(e.queue(), [])

    def test_disk_low_notify_once_and_recover(self):
        e = self.env; e.brief("j1"); e.add_pending([e.row("j1")])
        e.cfg["disk_min_gib"] = 10 ** 9; e.write_cfg(); e.run(); e.run()
        self.assertEqual(e.queue(), [])
        self.assertEqual(len(e.notify_log.read_text().splitlines()), 1)
        e.cfg["disk_min_gib"] = 0; e.write_cfg(); e.run()
        self.assertEqual(len(e.queue()), 1)

    def test_empty_pending_notify_once(self):
        e = self.env; e.add_pending([]); e.run(); e.run()
        self.assertEqual(len(e.notify_log.read_text().splitlines()), 1)

    def test_stop_file_noop(self):
        e = self.env; e.brief("j1"); e.add_pending([e.row("j1")])
        (e.d / "stop").write_text("human\n")
        before = (e.d / "pending.txt").read_bytes()
        r = e.run(); self.assertEqual(r.returncode, 0)
        self.assertEqual((e.d / "pending.txt").read_bytes(), before)
        self.assertFalse((e.d / "state.json").exists())

    def test_fail_ratio_two_rounds_stop(self):
        e = self.env
        e.seed_placed([f"f{i}" for i in range(5)],
                      {f"f{i}": "failed" for i in range(4)} | {"f4": "committed"})
        e.run(); self.assertFalse((e.d / "stop").exists())  # 只有一輪不止
        e.seed_placed([f"f{i}" for i in range(5)] + [f"g{i}" for i in range(5)],
                      {f"f{i}": "failed" for i in range(4)} | {"f4": "committed",
                      **{f"g{i}": "failed" for i in range(4)}, "g4": "committed"})
        # counted 已被上一輪算過的 f* 需重置：直接重寫 counted 為空、保留 placed
        st = e.state(); st["fail_streak"] = 1  # 上一輪留下的連續超標計數
        (e.d / "state.json").write_text(json.dumps(st))
        e.run(); self.assertTrue((e.d / "stop").exists())

    def test_fail_min_samples_merges(self):
        e = self.env
        e.seed_placed(["a1", "a2", "a3"], {"a1": "failed", "a2": "failed", "a3": "failed"})
        e.run()
        self.assertEqual(e.state()["fail_streak"], 0)
        self.assertEqual(len(e.state()["fail_buffer"]), 3)
        # 補兩件達樣本 5，失敗率 5/5 > 0.3 計一輪，不止
        st = e.state(); st["placed"].update({"a4": "a3b", "a5": "a3b"})
        (e.d / "state.json").write_text(json.dumps(st))
        for s in ("a4", "a5"):
            (e.d / "results" / f"{s}.impl.json").write_text(json.dumps({"status": "failed"}))
        e.run()
        self.assertEqual(e.state()["fail_streak"], 1)
        self.assertFalse((e.d / "stop").exists())

    def test_bad_own_stops_other_not(self):
        e = self.env
        e.seed_placed(["own1"], {})
        (e.d / "bad.txt").write_text("other1 /c x 01M x a3b M s\n")
        e.run(); self.assertFalse((e.d / "stop").exists())
        with open(e.d / "bad.txt", "a") as f: f.write("own1 /c x 01M x a3b M s\n")
        e.run(); self.assertTrue((e.d / "stop").exists())

    def test_duplicate_dropped(self):
        e = self.env; e.brief("j1"); e.add_pending([e.row("j1")])
        (e.d / "queue.txt").write_text(e.row("j1") + "\n"); e.run()
        self.assertEqual(e.pending(), [])
        self.assertEqual(len(e.queue()), 1)

    def test_concurrent_only_one(self):
        e = self.env; e.brief("j1"); e.brief("j2")
        e.add_pending([e.row("j1"), e.row("j2")])
        (e.d / "state.json.lock").write_text(str(os.getpid()))  # 活著的持有者
        r = e.run(); self.assertEqual(r.returncode, 0)
        self.assertIn("state_lock_busy", r.stdout); self.assertEqual(e.queue(), [])

    def test_dry_run_no_changes(self):
        e = self.env; e.brief("j1"); e.add_pending([e.row("j1")])
        snap = {str(p.relative_to(e.d)): (p.read_bytes(), p.stat().st_mtime_ns)
                for p in e.d.rglob("*") if p.is_file()}
        r = e.run("--dry-run")
        self.assertEqual(r.returncode, 0)
        after = {str(p.relative_to(e.d)): (p.read_bytes(), p.stat().st_mtime_ns)
                 for p in e.d.rglob("*") if p.is_file()}
        self.assertEqual(after, snap)
        self.assertIn("j1", r.stdout)

    def test_crash_after_queue_no_replay(self):
        e = self.env; e.brief("j1")
        e.add_pending([e.row("j1")])
        (e.d / "queue.txt").write_text(e.row("j1") + "\n")  # 補位清單已寫、待放未改
        e.run()
        self.assertEqual(len(e.queue()), 1)
        self.assertEqual(e.pending(), [])

    def test_bad_format_moved(self):
        e = self.env; e.brief("bad1"); e.add_pending(["bad1 /c short 01M a3b M s"])
        e.run()
        self.assertEqual(e.pending(), [])
        self.assertEqual(len((e.d / "pending.txt.bad").read_text().splitlines()), 1)

    def test_status(self):
        e = self.env; e.brief("j1"); e.add_pending([e.row("j1")])
        out = json.loads(e.run("--status").stdout)
        self.assertEqual(out["pending"], 1); self.assertFalse(out["stopped"])


if __name__ == "__main__":
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _handler(None))
    PORT = srv.server_address[1]
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    unittest.main(verbosity=2)
