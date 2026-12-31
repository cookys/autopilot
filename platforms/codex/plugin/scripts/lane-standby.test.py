#!/usr/bin/env python3
"""lane-standby.test.py：臨時資料夾 + 假 gauge HTTP 伺服器，不連外網。"""
import atexit, http.server, json, os, pwd, shutil, signal, stat, subprocess, sys, tempfile, threading, time, unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

# Temp isolation (Python twin of scripts/lib/test-tmp.js isolateTmp): when the
# caller's TMPDIR is the system /tmp (or unset), scratch moves under
# /fast/<account>/autopilot-tmp when that account dir is ours and writable, so
# the test leaves nothing in /tmp. Everything this process and its children
# allocate (os.environ['TMPDIR'], tempfile.tempdir) lands in one mkdtemp dir
# that atexit removes on exit, on a raise, and on SIGTERM/SIGHUP.
_tmp_env = os.environ.get("TMPDIR", "")
_base = _tmp_env
if _base in ("", "/tmp", "/tmp/"):
    _base = None
    try:
        _home = os.path.join("/fast", pwd.getpwuid(os.getuid()).pw_name)
        _st = os.lstat(_home)
        if (stat.S_ISDIR(_st.st_mode) and _st.st_uid == os.getuid()
                and not _st.st_mode & 0o022 and os.access(_home, os.W_OK | os.X_OK)):
            _base = os.path.join(_home, "autopilot-tmp")
            os.makedirs(_base, mode=0o700, exist_ok=True)
            os.chmod(_base, 0o700)
    except OSError:
        _base = None
    if _base is None:
        _base = tempfile.gettempdir()
_SB_TMP = tempfile.mkdtemp(prefix="sb-", dir=_base)
os.environ["TMPDIR"] = _SB_TMP
tempfile.tempdir = _SB_TMP


def _remove_sb_tmp():
    shutil.rmtree(_SB_TMP, ignore_errors=True)


atexit.register(_remove_sb_tmp)


def _standby_signal(signum, _frame):
    sys.exit(128 + signum)


signal.signal(signal.SIGTERM, _standby_signal)
signal.signal(signal.SIGHUP, _standby_signal)

HERE = Path(__file__).resolve().parent
SCRIPT = HERE / "lane-standby.py"
BASE = "a" * 40

GAUGE = {"in_flight": {}, "queued": {}, "stale": False, "missing": set(), "state": {}}


def _handler(cls):
    class H(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            if GAUGE["stale"]:
                ts = int(time.time() * 1000) - 600_000
            else:
                ts = int(time.time() * 1000)
            backends = [{"id": f"be-{e}", "in_flight": GAUGE["in_flight"].get(e, 0),
                         "queued": GAUGE["queued"].get(e, 0), "state": GAUGE["state"].get(e, "up")}
                        for e in ("a3b", "glimmer", "27b", "glm") if e not in GAUGE["missing"]]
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

    def run(self, *args, env=None):
        import os as _os
        e = dict(_os.environ)
        if env: e.update(env)
        return subprocess.run([sys.executable, str(SCRIPT), "--config", str(self.d / "cfg.json"), *args],
                              capture_output=True, text=True, timeout=60, env=e)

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
              "fail_buffer": [], "bad_count": 0, "notified": {}, "intents": [], "last_run": None}
        (self.d / "state.json").write_text(json.dumps(st))
        for s, status in results.items():
            (self.d / "results" / f"{s}.impl.json").write_text(json.dumps({"status": status}))


class StandbyTest(unittest.TestCase):
    def setUp(self):
        GAUGE.update(in_flight={}, queued={}, stale=False, missing=set(), state={})
        self.env = Env(self)

    def set_pause(self, eng, start_off, end_off, lead=None):
        now = datetime.now(timezone.utc)
        self.env.cfg["engine_paused"] = {eng: [[(now + timedelta(minutes=start_off)).isoformat(),
                                                (now + timedelta(minutes=end_off)).isoformat()]]}
        if lead is not None:
            self.env.cfg["pause_lead_min"] = lead
        self.env.write_cfg()
        return self.env.cfg["engine_paused"][eng][0][1]

    def lock_holder(self, path, seconds):
        code = ("import fcntl,time,sys; f=open(sys.argv[1],'a+'); fcntl.flock(f,fcntl.LOCK_EX); "
                f"time.sleep(float(sys.argv[2])); fcntl.flock(f,fcntl.LOCK_UN)")
        return subprocess.Popen([sys.executable, "-c", code, str(path), str(seconds)],
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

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
        # 修訂（必修5）：空 pending 零副作用，不再通知。
        e = self.env; e.add_pending([]); e.run(); e.run()
        self.assertFalse(e.notify_log.exists())
        self.assertFalse((e.d / "state.json").exists())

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
        e.brief("pend1"); e.add_pending([e.row("pend1")])
        e.run(); self.assertFalse((e.d / "stop").exists())  # 只有一輪不止
        e.seed_placed([f"f{i}" for i in range(5)] + [f"g{i}" for i in range(5)],
                      {f"f{i}": "failed" for i in range(4)} | {"f4": "committed",
                      **{f"g{i}": "failed" for i in range(4)}, "g4": "committed"})
        # counted 已被上一輪算過的 f* 需重置：直接重寫 counted 為空、保留 placed
        st = e.state(); st["fail_streak"] = 1  # 上一輪留下的連續超標計數
        (e.d / "state.json").write_text(json.dumps(st))
        e.brief("pend2"); e.add_pending([e.row("pend2")])
        e.run(); self.assertTrue((e.d / "stop").exists())

    def test_fail_min_samples_merges(self):
        e = self.env
        e.seed_placed(["a1", "a2", "a3"], {"a1": "failed", "a2": "failed", "a3": "failed"})
        e.brief("pend1"); e.add_pending([e.row("pend1")])
        e.run()
        self.assertEqual(e.state()["fail_streak"], 0)
        self.assertEqual(len(e.state()["fail_buffer"]), 3)
        # 補兩件達樣本 5，失敗率 5/5 > 0.3 計一輪，不止
        st = e.state(); st["placed"].update({"a4": "a3b", "a5": "a3b"})
        (e.d / "state.json").write_text(json.dumps(st))
        for s in ("a4", "a5"):
            (e.d / "results" / f"{s}.impl.json").write_text(json.dumps({"status": "failed"}))
        e.brief("pend2"); e.add_pending([e.row("pend2")])
        e.run()
        self.assertEqual(e.state()["fail_streak"], 1)
        self.assertFalse((e.d / "stop").exists())

    def test_bad_own_stops_other_not(self):
        e = self.env
        e.seed_placed(["own1"], {})
        e.brief("pend1"); e.add_pending([e.row("pend1")])
        (e.d / "bad.txt").write_text("other1 /c x 01M x a3b M s\n")
        e.run(); self.assertFalse((e.d / "stop").exists())
        with open(e.d / "bad.txt", "a") as f: f.write("own1 /c x 01M x a3b M s\n")
        e.brief("pend2"); e.add_pending([e.row("pend2")])
        e.run(); self.assertTrue((e.d / "stop").exists())

    def test_duplicate_dropped(self):
        e = self.env; e.brief("j1"); e.add_pending([e.row("j1")])
        (e.d / "queue.txt").write_text(e.row("j1") + "\n"); e.run()
        self.assertEqual(e.pending(), [])
        self.assertEqual(len(e.queue()), 1)

    def test_concurrent_only_one(self):
        e = self.env; e.brief("j1"); e.brief("j2")
        e.add_pending([e.row("j1"), e.row("j2")])
        lock = e.d / "state.json.lock"; lock.write_text("")  # 空鎖檔常態存在
        holder = self.lock_holder(lock, 5)
        try:
            time.sleep(0.4)
            r = e.run()
            self.assertIn("state_lock_busy", r.stdout); self.assertEqual(e.queue(), [])
            self.assertTrue(lock.exists())
        finally:
            holder.terminate(); holder.wait()

    def test_queue_lock_empty_file_acquires(self):
        e = self.env; e.brief("j1"); e.add_pending([e.row("j1")])
        (e.d / "queue.lock").write_text("")
        e.run(); self.assertEqual(len(e.queue()), 1); self.assertTrue((e.d / "queue.lock").exists())

    def test_queue_reread_under_lock_keeps_inserted(self):
        e = self.env; e.brief("j1"); e.brief("j2"); e.add_pending([e.row("j1")])
        e.cfg["queue_lock_timeout"] = 5; e.write_cfg()
        holder = self.lock_holder(e.d / "queue.lock", 1.5)
        try:
            p = subprocess.Popen([sys.executable, str(SCRIPT), "--config", str(e.d / "cfg.json")],
                                 stdout=subprocess.PIPE, text=True)
            time.sleep(0.6)
            with open(e.d / "pending.txt", "a") as f: f.write(e.row("j2") + "\n")
            p.wait(timeout=20)
        finally:
            holder.wait()
        self.assertEqual(sorted(q.split()[0] for q in e.queue()), ["j1", "j2"])

    def test_dry_run_no_notify_or_lock_files(self):
        e = self.env; e.brief("j1"); e.add_pending([e.row("j1")])
        e.cfg["disk_min_gib"] = 10 ** 9; e.write_cfg()
        e.run("--dry-run")
        self.assertFalse(e.notify_log.exists())
        self.assertFalse((e.d / "state.json.lock").exists())
        self.assertFalse((e.d / "queue.lock").exists())

    def test_unknown_engine_and_bad_fields_to_bad_when_busy(self):
        GAUGE["in_flight"] = {"a3b": 99}
        e = self.env
        for s in ("good", "unk", "short"): e.brief(s)
        e.add_pending([e.row("unk", "nope"), "short /c x 01M a3b M s", e.row("good")])
        e.run()
        bad = (e.d / "pending.txt.bad").read_text().splitlines()
        self.assertEqual(len(bad), 2); self.assertEqual(e.pending(), [e.row("good")])

    def test_command_failures_recorded(self):
        e = self.env; e.brief("j1"); e.add_pending([e.row("j1")])
        fail = lambda msg, rc: [sys.executable, "-c",
                                f"import sys; print({msg!r}, file=sys.stderr); sys.exit({rc})"]
        e.cfg["harvest_cmd"] = fail("boom harvest", 3)
        e.cfg["filler_cmd"] = fail("boom filler", 2)
        e.write_cfg()
        out = json.loads(e.run().stdout)
        by = {x["cmd"]: x for x in out["errors"]}
        self.assertEqual((by["harvest_cmd"]["rc"], by["harvest_cmd"]["error"]), (3, "boom harvest"))
        self.assertEqual((by["filler_cmd"]["rc"], by["filler_cmd"]["error"]), (2, "boom filler"))

    def test_pending_low_notify_once_and_recover(self):
        e = self.env; e.cfg.update(batch_max=1, pending_low=2); e.write_cfg()
        for s in ("j1", "j2", "j3"): e.brief(s)
        e.add_pending([e.row(s) for s in ("j1", "j2", "j3")])
        e.run()  # 剩 2，不低於門檻
        self.assertFalse(e.notify_log.exists())
        e.run()  # 剩 1，通知一次
        self.assertIn("待放剩 1 件", e.notify_log.read_text())
        e.run()  # 剩 0，解除旗標、不再通知
        self.assertEqual(e.notify_log.read_text().count("待放剩"), 1)
        e.brief("k1"); e.brief("k2"); e.add_pending([e.row("k1", "glimmer"), e.row("k2", "27b")])
        e.run()  # 剩 1，再通知
        self.assertEqual(e.notify_log.read_text().count("待放剩"), 2)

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

    def test_pause_inside_blocks_and_other_engine_places(self):
        e = self.env; until = self.set_pause("a3b", -30, 60)
        e.brief("j1"); e.brief("j2")
        e.add_pending([e.row("j1", "a3b"), e.row("j2", "glimmer")]); r = e.run()
        self.assertEqual([q.split()[0] for q in e.queue()], ["j2"])
        self.assertIn(f"停收到 {until}", r.stdout)

    def test_pause_lead_blocks(self):
        e = self.env; self.set_pause("a3b", 10, 120)
        e.brief("j1"); e.add_pending([e.row("j1")]); e.run()
        self.assertEqual(e.queue(), [])

    def test_pause_after_resumes(self):
        e = self.env; self.set_pause("a3b", -120, -10)
        e.brief("j1"); e.add_pending([e.row("j1")]); e.run()
        self.assertEqual(len(e.queue()), 1)

    def test_pause_cross_midnight(self):
        e = self.env
        now = datetime.now(timezone.utc)
        start = now.replace(hour=23, minute=0, second=0, microsecond=0)
        if start < now: start += timedelta(days=1)
        e.cfg["engine_paused"] = {"a3b": [[start.isoformat(), (start + timedelta(hours=2)).isoformat()]]}
        e.cfg["pause_lead_min"] = 2000; e.write_cfg()
        e.brief("j1"); e.add_pending([e.row("j1")]); e.run()
        self.assertEqual(e.queue(), [])

    def test_pause_invalid_blocks_and_notifies_once(self):
        e = self.env; e.cfg["engine_paused"] = {"a3b": [["bad", "2026-01-01T00:00:00+00:00"]]}; e.write_cfg()
        e.brief("j1"); e.brief("j2"); e.add_pending([e.row("j1", "a3b"), e.row("j2", "glimmer")])
        e.run(); e.run()
        self.assertEqual([q.split()[0] for q in e.queue()], ["j2"])
        self.assertEqual(len(e.notify_log.read_text().splitlines()), 1)

    def test_pause_backend_missing_blocks_other_places(self):
        GAUGE["missing"] = {"a3b"}
        e = self.env; e.brief("j1"); e.brief("j2")
        e.add_pending([e.row("j1", "a3b"), e.row("j2", "glimmer")]); e.run()
        self.assertEqual([q.split()[0] for q in e.queue()], ["j2"])

    def test_pause_backend_not_up_blocks(self):
        GAUGE["state"] = {"a3b": "down"}
        e = self.env; e.brief("j1"); e.add_pending([e.row("j1")]); e.run()
        self.assertEqual(e.queue(), [])

    def test_pause_failure_goes_to_replay_not_fail_ratio(self):
        e = self.env
        now = datetime.now(timezone.utc)
        start, end = now - timedelta(hours=2), now + timedelta(hours=1)
        e.cfg["engine_paused"] = {"a3b": [[start.isoformat(), end.isoformat()]]}; e.write_cfg()
        st = {"placed": {"old1": {"engine": "a3b", "placed_at": (start - timedelta(hours=1)).isoformat()}},
              "counted": {}, "fail_streak": 0, "fail_buffer": [], "bad_count": 0, "notified": {}, "last_run": None}
        (e.d / "state.json").write_text(json.dumps(st))
        (e.d / "results" / "old1.impl.json").write_text(
            json.dumps({"status": "failed", "ended_at": (start + timedelta(minutes=30)).isoformat()}))
        e.brief("pend1"); e.add_pending([e.row("pend1")])
        e.run(); e.run()
        self.assertEqual((e.d / "pending.txt.replay").read_text().splitlines(), ["old1"])
        self.assertEqual(e.state()["fail_buffer"], [])
        self.assertFalse((e.d / "stop").exists())

    def test_crash_after_queue_reconciles_placed_from_intents(self):
        # 1: queue 已寫、placed 未存但意圖已落盤時，重跑只以意圖補登 placed。
        e = self.env; e.brief("j1")
        e.add_pending([e.row("j1")])
        (e.d / "queue.txt").write_text(e.row("j1") + "\n")
        (e.d / "state.json").write_text(json.dumps(
            {"placed": {}, "counted": {}, "fail_streak": 0, "fail_buffer": [], "bad_count": 0,
             "notified": {}, "last_run": None,
             "intents": [{"short": "j1", "engine": "a3b", "placed_at": "2026-12-30T00:00:00+00:00"}]}))
        e.run()
        self.assertEqual(e.state().get("placed", {}).get("j1", {}).get("engine"), "a3b")
        self.assertEqual(e.state().get("intents"), [])
        self.assertEqual(len(e.queue()), 1)

    def test_queue_row_without_intent_not_owned(self):
        # 1: queue 有列但無意圖（屬其他 producer）不得被推論為自家 placed。
        e = self.env
        (e.d / "queue.txt").write_text(e.row("foreign1") + "\n")
        e.add_pending([])
        e.run()
        self.assertNotIn("foreign1", e.state().get("placed", {}))

    def test_intent_reconcile_empty_pending_no_harvest(self):
        # 2: pending 空但有未補登意圖：只存 state 補登，不跑 harvest、不建 queue 鎖。
        e = self.env; e.add_pending([])
        e.cfg["harvest_cmd"] = [sys.executable, "-c",
                                "import pathlib,sys; pathlib.Path(sys.argv[1]).write_text('x')", str(e.d / "harvest.ran")]
        e.write_cfg()
        (e.d / "state.json").write_text(json.dumps(
            {"placed": {}, "counted": {}, "fail_streak": 0, "fail_buffer": [], "bad_count": 0,
             "notified": {}, "last_run": None,
             "intents": [{"short": "j9", "engine": "glm", "placed_at": "2026-12-30T00:00:00+00:00"}]}))
        e.run()
        self.assertEqual(e.state()["placed"]["j9"]["engine"], "glm")
        self.assertFalse((e.d / "harvest.ran").exists())
        self.assertFalse((e.d / "queue.lock").exists())
        self.assertFalse((e.d / "log.jsonl").exists())

    def test_sigkill_after_queue_reconciles_intent_no_duplicate(self):
        # 6: 子行程在 queue 落盤後 placed 存檔前 SIGKILL，重跑補登且不重複放件。
        import signal
        e = self.env; e.brief("j1"); e.add_pending([e.row("j1")])
        import os as _os
        env = dict(_os.environ); env["LANE_STANDBY_PAUSE_AFTER_QUEUE"] = "30"
        p = subprocess.Popen([sys.executable, str(SCRIPT), "--config", str(e.d / "cfg.json")],
                             stdout=subprocess.PIPE, text=True, env=env)
        deadline = time.time() + 20
        while time.time() < deadline and not (e.d / "queue.txt").exists():
            time.sleep(0.1)
        self.assertTrue((e.d / "queue.txt").exists(), "queue 未在停頓點前落盤")
        time.sleep(0.3)  # 確保已進入 placed 存檔前的停頓點
        p.send_signal(signal.SIGKILL); p.wait(timeout=10)
        self.assertEqual(len(e.queue()), 1)
        self.assertTrue(e.state().get("intents"), "崩潰時意圖應仍在 state")
        self.assertNotIn("j1", e.state().get("placed", {}))
        e.run()  # pending 空：只做意圖補登
        self.assertEqual(e.state()["placed"]["j1"]["engine"], "a3b")
        self.assertEqual(len(e.queue()), 1)
        e.brief("j2"); e.add_pending([e.row("j2")]); e.run()
        self.assertEqual(sorted(q.split()[0] for q in e.queue()), ["j1", "j2"])

    def test_intent_save_failure_no_place(self):
        # 1: 意圖寫不下時不得放件。
        e = self.env; e.brief("j1"); e.add_pending([e.row("j1")])
        (e.d / "state.json").mkdir()
        r = e.run()
        self.assertNotEqual(r.returncode, 0)
        self.assertFalse((e.d / "queue.txt").exists())

    def test_queue_lock_second_try_fails_inode_stable(self):
        # 4: 持有鎖期間第二次 try_lock 失敗；queue 換檔後 queue_lock_path inode 不變。
        e = self.env; e.brief("j1"); e.add_pending([e.row("j1")])
        holder = self.lock_holder(e.d / "queue.lock", 3)
        try:
            time.sleep(0.4)
            code = ("import fcntl,sys; f=open(sys.argv[1],'a+'); "
                    "fcntl.flock(f,fcntl.LOCK_EX|fcntl.LOCK_NB)")
            r = subprocess.run([sys.executable, "-c", code, str(e.d / "queue.lock")],
                               capture_output=True, text=True, timeout=10)
            self.assertNotEqual(r.returncode, 0)  # 第二次取得失敗
        finally:
            holder.terminate(); holder.wait()
        before = (e.d / "queue.lock").stat().st_ino
        e.run()
        self.assertEqual((e.d / "queue.lock").stat().st_ino, before)
        self.assertEqual(len(e.queue()), 1)

    def test_same_batch_duplicate_short_placed_once(self):
        # 2: 同批兩列同短名只放一次。
        e = self.env; e.brief("j1")
        e.add_pending([e.row("j1"), e.row("j1")])
        e.run()
        self.assertEqual(len(e.queue()), 1)
        self.assertEqual(e.pending(), [])

    def test_queue_lock_inode_stable(self):
        # 3: 鎖檔不隨 queue 換檔失效（inode 不變）。
        e = self.env; e.brief("j1"); e.add_pending([e.row("j1")])
        (e.d / "queue.lock").write_text("")
        before = (e.d / "queue.lock").stat().st_ino
        e.run()
        self.assertEqual((e.d / "queue.lock").stat().st_ino, before)
        self.assertEqual(len(e.queue()), 1)

    def test_disk_unreadable_refuses(self):
        # 4: disk_usage 失敗不得放件。
        e = self.env; e.brief("j1"); e.add_pending([e.row("j1")])
        e.cfg["disk_path"] = str(e.d / "no-such-dir"); e.write_cfg()
        out = json.loads(e.run().stdout)
        self.assertIn("disk_unreadable", out["skipped"]); self.assertEqual(e.queue(), [])

    def test_empty_pending_zero_side_effects(self):
        # 5: 空 pending 不執行 harvest、不建 state/日誌/鎖檔、不通知。
        e = self.env; e.add_pending([])
        e.cfg["harvest_cmd"] = [sys.executable, "-c", "import pathlib,sys; pathlib.Path(sys.argv[1]).write_text('x')", str(e.d / "harvest.ran")]
        e.write_cfg()
        r = e.run(); self.assertEqual(r.returncode, 0)
        for n in ("state.json", "state.json.lock", "queue.lock", "log.jsonl", "harvest.ran", "notify.log", "queue.txt"):
            self.assertFalse((e.d / n).exists(), n)

    def test_stop_zero_side_effects_no_lock(self):
        # 5: 停止檔存在時不建鎖檔。
        e = self.env; e.brief("j1"); e.add_pending([e.row("j1")])
        (e.d / "stop").write_text("human\n")
        self.assertEqual(e.run().returncode, 0)
        self.assertFalse((e.d / "state.json.lock").exists())
        self.assertFalse((e.d / "queue.lock").exists())

    def test_bad_move_dedup_survives_crash_marker(self):
        # 6: .bad 已追加但狀態未存的崩潰重跑，不得重複追加/通知。
        import hashlib
        e = self.env; e.brief("bad1")
        bad_row = "bad1 /c short 01M a3b M s"
        e.add_pending([bad_row])
        (e.d / "pending.txt.bad").write_text(bad_row + "\n")
        key = "bad_moved:" + hashlib.sha256(bad_row.encode()).hexdigest()
        (e.d / "state.json").write_text(json.dumps({"placed": {}, "counted": {}, "fail_streak": 0, "fail_buffer": [], "bad_count": 0, "notified": {key: True}, "last_run": None}))
        e.run()
        self.assertEqual(len((e.d / "pending.txt.bad").read_text().splitlines()), 1)
        self.assertFalse(e.notify_log.exists())

    def test_bad_move_flag_save_failure_keeps_pending(self):
        # 3: append 先行，旗標存失敗時 .bad 已有列、pending 列保留、不通知、回非零。
        e = self.env; e.brief("bad1")
        bad_row = "bad1 /c short 01M a3b M s"
        e.add_pending([bad_row])
        (e.d / "state.json").mkdir()  # atomic_write(state) 必然失敗
        r = e.run()
        self.assertNotEqual(r.returncode, 0)
        self.assertEqual((e.d / "pending.txt.bad").read_text().splitlines(), [bad_row])
        self.assertEqual(e.pending(), [bad_row])
        self.assertFalse(e.notify_log.exists())

    def test_bad_already_in_bad_content_no_duplicate(self):
        # 3: 列已在 .bad（無旗標）重跑：以內容比對不重複 append/通知，pending 清掉。
        e = self.env; e.brief("bad1")
        bad_row = "bad1 /c short 01M a3b M s"
        e.add_pending([bad_row])
        (e.d / "pending.txt.bad").write_text(bad_row + "\n")
        e.run()
        self.assertEqual(len((e.d / "pending.txt.bad").read_text().splitlines()), 1)
        self.assertEqual(e.pending(), [])
        self.assertFalse(e.notify_log.exists())

    def test_state_save_failure_no_notify(self):
        # 5: state 存失敗不得通知（旗標先存再通知）。
        e = self.env; e.brief("j1"); e.add_pending([e.row("j1")])
        e.cfg["disk_min_gib"] = 10 ** 9; e.write_cfg()
        (e.d / "state.json").mkdir()
        r = e.run()
        self.assertNotEqual(r.returncode, 0)
        self.assertFalse(e.notify_log.exists())

    def test_intent_reconcile_fast_exit_lock_busy_no_write(self):
        # 1: 空 pending 有意圖但 state 鎖被佔：不補登、state 不被鎖外快照覆寫。
        e = self.env; e.add_pending([])
        (e.d / "state.json").write_text(json.dumps(
            {"placed": {}, "counted": {}, "fail_streak": 0, "fail_buffer": [], "bad_count": 0,
             "notified": {}, "last_run": None,
             "intents": [{"short": "j9", "engine": "glm", "placed_at": "2026-12-30T00:00:00+00:00"}]}))
        holder = self.lock_holder(e.d / "state.json.lock", 5)
        try:
            time.sleep(0.4)
            r = e.run()
            self.assertEqual(r.returncode, 0)
            self.assertEqual(e.state()["placed"], {})
            self.assertTrue(e.state()["intents"])
            self.assertFalse((e.d / "queue.lock").exists())
        finally:
            holder.terminate(); holder.wait()

    def test_reconcile_removes_pending_for_placed_intent(self):
        # 4: 停止檔快退補登：意圖補登 placed 時同步從 pending 移除對應列。
        e = self.env; e.brief("j1")
        (e.d / "stop").write_text("human\n")
        e.add_pending([e.row("j1")])
        (e.d / "queue.txt").write_text(e.row("j1") + "\n")
        (e.d / "state.json").write_text(json.dumps(
            {"placed": {}, "counted": {}, "fail_streak": 0, "fail_buffer": [], "bad_count": 0,
             "notified": {}, "last_run": None,
             "intents": [{"short": "j1", "engine": "a3b", "placed_at": "2026-12-30T00:00:00+00:00"}]}))
        r = e.run()
        self.assertEqual(r.returncode, 0)
        self.assertEqual(e.state()["placed"]["j1"]["engine"], "a3b")
        self.assertEqual(e.state()["intents"], [])
        self.assertEqual(e.pending(), [])
        self.assertEqual(len(e.queue()), 1)

    def test_reconcile_empties_pending_skips_harvest_and_queue_lock(self):
        # 補登移除最後一列 pending 後不得繼續跑完整輪：不跑 harvest、不建 queue 鎖、不選件。
        e = self.env; e.brief("j1"); e.add_pending([e.row("j1")])
        e.cfg["harvest_cmd"] = [sys.executable, "-c",
                                "import pathlib,sys; pathlib.Path(sys.argv[1]).write_text('x')", str(e.d / "harvest.ran")]
        e.write_cfg()
        (e.d / "state.json").write_text(json.dumps(
            {"placed": {}, "counted": {}, "fail_streak": 0, "fail_buffer": [], "bad_count": 0,
             "notified": {}, "last_run": None,
             "intents": [{"short": "j1", "engine": "a3b", "placed_at": "2026-12-30T00:00:00+00:00"}]}))
        r = e.run()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(e.state()["placed"]["j1"]["engine"], "a3b")
        self.assertEqual(e.pending(), [])
        self.assertFalse((e.d / "harvest.ran").exists())
        self.assertFalse((e.d / "queue.lock").exists())
        self.assertEqual(e.queue(), [])

    def test_bad_already_in_bad_flag_save_failure_keeps_pending(self):
        # 2: .bad 已存在分支旗標存失敗：保留 pending 列、回非零、不通知。
        e = self.env; e.brief("bad1")
        bad_row = "bad1 /c short 01M a3b M s"
        e.add_pending([bad_row])
        (e.d / "pending.txt.bad").write_text(bad_row + "\n")
        (e.d / "state.json").mkdir()  # atomic_write(state) 必然失敗
        r = e.run()
        self.assertNotEqual(r.returncode, 0)
        self.assertEqual((e.d / "pending.txt.bad").read_text().splitlines(), [bad_row])
        self.assertEqual(e.pending(), [bad_row])
        self.assertFalse(e.notify_log.exists())

    def test_bad_batch_duplicate_rows_appended_once(self):
        # 3: 同一 pending 批次內相同壞列只 append 到 .bad 一次。
        e = self.env; e.brief("bad1")
        bad_row = "bad1 /c short 01M a3b M s"
        e.add_pending([bad_row, bad_row])
        e.run()
        self.assertEqual((e.d / "pending.txt.bad").read_text().splitlines(), [bad_row])
        self.assertEqual(e.pending(), [])

    def test_status_shows_pause(self):
        e = self.env; until = self.set_pause("a3b", -30, 60)
        out = json.loads(e.run("--status").stdout)
        self.assertTrue(out["paused"]["a3b"]["paused"]); self.assertEqual(out["paused"]["a3b"]["until"], until)

    def test_status(self):
        e = self.env; e.brief("j1"); e.add_pending([e.row("j1")])
        out = json.loads(e.run("--status").stdout)
        self.assertEqual(out["pending"], 1); self.assertFalse(out["stopped"])


if __name__ == "__main__":
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _handler(None))
    PORT = srv.server_address[1]
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    unittest.main(verbosity=2)
