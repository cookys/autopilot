import json, os, subprocess, sys, tempfile, time, unittest
HERE = os.path.dirname(os.path.abspath(__file__)); T = "01MATM9N9QED9CK59VGQ7T1CK0"
ENV = {**os.environ, "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_CONFIG_NOSYSTEM": "1"}
def git(*a): return subprocess.run(["git", "-c", "user.name=a", "-c", "user.email=a@example.invalid", *a], check=True, capture_output=True, text=True, env=ENV).stdout.strip()

class Refill(unittest.TestCase):
    def setUp(self):
        t = tempfile.TemporaryDirectory(); self.addCleanup(t.cleanup); r = self.r = t.name
        for d in ("runs", "clones", "briefs"): os.mkdir(f"{r}/{d}")
        for n in ("review", "fix"):
            with open(f"{HERE}/lane-refill-{n}.md") as f, open(f"{r}/lane-refill-{n}.md", "w") as o: o.write(f.read())
        with open(f"{HERE}/lane-refill.py") as f, open(f"{r}/lane-refill.py", "w") as o: o.write(f.read())
        git("init", "-q", "-b", "develop", f"{r}/up"); os.mkdir(f"{r}/up/scripts")
        for f in ("scripts/dispatch-hetero.sh", "a.test.sh"): open(f"{r}/up/{f}", "w").write("1\n")
        git("-C", f"{r}/up", "add", "-A"); git("-C", f"{r}/up", "commit", "-qm", "x"); self.c = f"{r}/clones/clone-p1-autopilot"; git("clone", "-q", f"{r}/up", self.c)
        self.dev = git("-C", self.c, "rev-parse", "HEAD"); open(f"{r}/q", "w").close(); open(f"{r}/q.sent", "w").close()
        with open(f"{r}/say", "w") as f: f.write(f"#!/bin/sh\necho \"$@\" >>{r}/sent\n")
        os.chmod(f"{r}/say", 0o755)
        self.cfg = dict(task_id=T, seat="s--claude", queue=f"{r}/q", runs=f"{r}/runs", clones=f"{r}/clones", briefs=f"{r}/briefs", repos={"autopilot": "clone-p1-autopilot"}, ledger=f"{r}/led", off_file=f"{r}/off",
                        mount=r, min_free_gib=0, min_free_compile_gib=0, max_load_write=1e9, max_put=40, since_h=30, not_before=0, skip="bk\\d{4}", max_clones_day=60, notify_cmd=[f"{r}/say"])
    def lane(self, s, base, path="a.test.sh", text="2\n", eng="a3b", done=True, commit=True, clone=None, model=None):
        """派出去一件；commit 就有成果分支。回成果提交。"""
        c = clone or self.c; open(f"{self.r}/q.sent", "a").write(f"{time.time() - 60} {s} {eng} sent {s} {c} {base} {T} {eng} S s--claude\n")
        with open(f"{self.r}/runs/{s}.impl.json", "w") as f: f.write(json.dumps({"model": model or eng}) if done else "")
        if not commit: return ""
        git("-C", c, "checkout", "-q", "-B", f"lane/{s}", base); os.makedirs(os.path.dirname(f"{c}/{path}") or c, exist_ok=True); open(f"{c}/{path}", "w").write(text + s + "\n")
        git("-C", c, "add", "-A"); git("-C", c, "commit", "-qm", s); return git("-C", c, "rev-parse", "HEAD")
    def review(self, s, tip, v, eng="glimmer", **k): return self.lane(s, tip, f"project/backlog/review-1227/{s}.tsv", f"VERDICT\t{v}\t理由\nTEST\tx\t0\tok\nFINDING\ta.test.sh:1\t2\t壞__TIP__掉\n", eng, **k)
    def go(self, rc=0):
        with open(f"{self.r}/cfg", "w") as f: json.dump(self.cfg, f)
        p = subprocess.run([sys.executable, "-I", f"{self.r}/lane-refill.py", f"{self.r}/cfg"], capture_output=True, text=True, env=ENV); self.assertEqual(p.returncode, rc, p.stderr)
        return [l.split() for l in open(f"{self.r}/q") if l.strip()]
    def led(self): return [json.loads(l) for l in open(f"{self.r}/led")] if os.path.exists(f"{self.r}/led") else []
    def stop(self): return self.led()[-1]["stop"]

    def test_unreviewed_gets_other_family(self):
        t = self.lane("aa-1227", self.dev, eng="a3b"); q = self.go(); self.assertEqual(len(q), 1); self.assertTrue(q[0][0].startswith("rv-aa-r2-")); self.assertEqual(q[0][2], t); self.assertIn(q[0][4], ("glimmer", "glm")); self.assertNotEqual(q[0][1], self.c)
        b = open(f"{self.r}/briefs/{q[0][0]}.md").read(); self.assertIn(f"review-1227/{q[0][0]}.tsv", b); self.assertNotIn("__", b.replace("__init__", "")); git("-C", q[0][1], "cat-file", "-e", t)
        self.assertFalse(os.path.exists(f"{q[0][1]}/.git/objects/info/alternates"))
    def test_rejected_gets_fix_with_notes(self):
        t = self.lane("aa-1227", self.dev); self.review("rv-aa-1227", t, "FIX"); q = self.go(); self.assertEqual([x[2] for x in q], [t]); self.assertTrue(q[0][0].startswith("aa-r2-"))
        self.assertIn("壞__TIP__掉", open(f"{self.r}/briefs/{q[0][0]}.md").read())
    def test_ship_and_drop_done(self):
        for i, v in enumerate(("SHIP", "DROP")): self.review(f"rv-a{i}-1227", self.lane(f"a{i}-1227", self.dev), v)
        self.assertEqual(self.go(), [])
    def test_second_rejection_stops(self):
        t = self.lane("aa-1227", self.dev); self.review("rv-aa-1227", t, "FIX"); u = self.lane("aa-r2-1227", t); self.review("rv-aa-r2-1227", u, "FIX"); self.assertEqual(self.go(), []); self.assertIn("第二次再被退回", self.stop()["aa-r2-1227"])
    def test_running_not_repeated(self):
        t = self.lane("aa-1227", self.dev); self.lane("rv-aa-1227", t, done=False, commit=False); u = self.lane("bb-1227", self.dev); self.review("rv-bb-1227", u, "FIX"); self.lane("bb-r2-1227", u, done=False, commit=False); self.assertEqual(self.go(), [])
    def test_queued_not_repeated(self):
        t = self.lane("aa-1227", self.dev); open(f"{self.r}/q", "w").write(f"rv-aa-9 {self.c} {t} {T} glm S s--claude\n"); self.assertEqual(len(self.go()), 1)
    def test_two_empty_reviews_stop(self):
        t = self.lane("aa-1227", self.dev); [self.lane(f"rv-aa-{i}", t, commit=False) for i in (1, 2)]; self.assertEqual(self.go(), []); self.assertIn("兩次", self.stop()["aa-1227"])
    def test_hands_off_paths(self):
        self.lane("aa-1227", self.dev, path="hooks/x.js"); self.lane("bb-1227", self.dev, path="scripts/token-x.js"); self.lane("cc-1227", self.dev, path="hooks/tests/x.test.sh"); q = self.go(); self.assertEqual([x[0][:5] for x in q], ["rv-cc"]); self.assertEqual(sorted(self.stop()), ["aa-1227", "bb-1227"])
    def test_ticket_clone_ignored(self):
        c = f"{self.r}/clones/clone-tk-1"; git("clone", "-q", f"{self.r}/up", c); self.lane("aa-1227", self.dev, clone=c); self.assertEqual(self.go(), [])
    def test_already_in_develop(self):
        self.lane("aa-1227", self.dev); git("-C", f"{self.r}/up", "fetch", "-q", self.c, "lane/aa-1227"); git("-C", f"{self.r}/up", "merge", "-q", "--ff-only", "FETCH_HEAD"); self.assertEqual(self.go(), []); self.assertIn("已經在開發分支裡", self.stop()["aa-1227"])
    def test_enough_queue_does_nothing(self):
        self.lane("aa-1227", self.dev); open(f"{self.r}/q", "w").write("".join(f"x{i} c {self.dev} {T} a3b S s\n" for i in range(40))); self.assertEqual(len(self.go()), 40); self.assertEqual(self.led(), [])
    def test_blocked_compile_rows_do_not_count(self):
        self.lane("aa-1227", self.dev); self.cfg["min_free_compile_gib"] = 1 << 40; open(f"{self.r}/q", "w").write("".join(f"x{i} c {self.dev} {T} a3b S_compile s\n" for i in range(40))); self.assertEqual(len(self.go()), 41)
    def test_low_disk_and_off_file(self):
        self.lane("aa-1227", self.dev); self.cfg["min_free_gib"] = 1 << 40; self.assertEqual(self.go(), []); self.cfg["min_free_gib"] = 0; open(f"{self.r}/off", "w").close(); self.assertEqual(self.go(), [])
    def test_high_load_only_reviews(self):
        t = self.lane("aa-1227", self.dev); self.review("rv-aa-1227", t, "FIX"); self.lane("bb-1227", self.dev); self.cfg["max_load_write"] = -1; self.assertEqual([x[0][:5] for x in self.go()], ["rv-bb"])
    def test_parked_engine_skipped(self):
        open(f"{self.r}/hold-glimmer.txt", "w").close(); self.lane("aa-1227", self.dev, eng="a3b"); self.assertEqual(self.go()[0][4], "glm")
    def test_says_so_when_nothing_left(self): self.go(); self.assertIn("已經排完", open(f"{self.r}/sent").read()); self.assertEqual(self.led()[-1]["put"], 0)
    def test_two_failures_turn_itself_off(self):
        self.lane("aa-1227", self.dev); self.cfg["repos"] = {"autopilot": "clone-nope"}; self.go(1); self.assertFalse(os.path.exists(f"{self.r}/off")); self.go(0)
        s = json.load(open(f"{self.r}/led.state")); s["put"] = 0; json.dump(s, open(f"{self.r}/led.state", "w")); self.go(1); self.assertTrue(os.path.exists(f"{self.r}/off")); self.assertIn("已自己停用", open(f"{self.r}/sent").read())
    def test_result_still_running_not_reviewed(self): self.lane("aa-1227", self.dev, done=False); self.assertEqual(self.go(), [])
    def test_same_commit_reviewed_once(self):
        t = self.lane("aa-1227", self.dev); git("-C", self.c, "branch", "lane/ab-1227", t); open(f"{self.r}/q.sent", "a").write(f"{time.time() - 50} ab-1227 a3b sent ab-1227 {self.c} {self.dev} {T} a3b S s--claude\n"); open(f"{self.r}/runs/ab-1227.impl.json", "w").write('{"model": "a3b"}'); self.assertEqual(len(self.go()), 1)
    def test_same_short_name_in_one_round(self):
        a = "a" * 40; self.lane(a + "x-1227", self.dev); self.lane(a + "y-1227", self.dev); q = self.go(); self.assertEqual(len({x[0] for x in q}), 2)
    def test_actual_model_wins_over_requested(self): self.lane("aa-1227", self.dev, eng="a3b", model="Glimmer-1"); self.assertNotEqual(self.go()[0][4], "glimmer")
    def test_unknown_model_stops(self): self.lane("aa-1227", self.dev, model="mystery"); self.assertEqual(self.go(), []); self.assertIn("看不出", self.stop()["aa-1227"])
    def test_review_by_same_family_does_not_count(self):
        t = self.lane("aa-1227", self.dev, eng="a3b"); self.review("rv-aa-1227", t, "SHIP", eng="27b"); q = self.go(); self.assertEqual([x[2] for x in q], [t]); self.assertIn(q[0][4], ("glimmer", "glm"))
    def test_incomplete_review_does_not_count(self):
        t = self.lane("aa-1227", self.dev); self.lane("rv-aa-1227", t, "project/backlog/review-1227/rv-aa-1227.tsv", "VERDICT\tSHIP\tok\n", "glimmer"); self.assertEqual(len(self.go()), 1)
    def test_odd_file_name_cannot_hide(self): self.lane("aa-1227", self.dev, path="hooks/a\nb.js"); self.assertEqual(self.go(), []); self.assertIn("只能由人排", self.stop()["aa-1227"])
    def test_mirror_of_guard_is_hands_off(self):
        os.makedirs(f"{self.c}/platforms/codex/hooks"); open(f"{self.c}/platforms/codex/hooks/g.js", "w").write("x"); self.lane("aa-1227", self.dev); self.assertEqual(self.go(), []); self.assertIn("platforms/codex/hooks/g.js", self.stop()["aa-1227"])
    def test_linked_and_missing_clone(self):
        real = f"{self.r}/clones/clone-tk-1"; git("clone", "-q", f"{self.r}/up", real); os.symlink(real, f"{self.r}/clones/clone-nice"); self.lane("aa-1227", self.dev, clone=f"{self.r}/clones/clone-nice")
        self.lane("bb-1227", self.dev); s = open(f"{self.r}/q.sent").read(); open(f"{self.r}/q.sent", "w").write(s.replace(f"bb-1227 {self.c}", f"bb-1227 {self.r}/clones/clone-gone")); self.assertEqual(self.go(), []); self.assertIn("連結", self.stop()["aa-1227"]); self.assertIn("不見", self.stop()["bb-1227"]); self.assertIn("讀不到 2 件", open(f"{self.r}/sent").read())
    def test_before_start_and_skipped(self):
        self.lane("apbk0001-1227", self.dev); self.lane("aa-1227", self.dev); self.cfg["not_before"] = time.time() + 9; self.assertEqual(self.go(), []); self.cfg["not_before"] = 0; q = self.go(); self.assertEqual([x[0][:5] for x in q], ["rv-aa"])
    def test_broken_state_stops_and_tells(self):
        self.lane("aa-1227", self.dev); open(f"{self.r}/led.state", "w").write("{bad"); self.go(1); self.assertTrue(os.path.exists(f"{self.r}/off")); self.assertIn("停用", open(f"{self.r}/sent").read()); self.assertTrue([f for f in os.listdir(self.r) if ".bad-" in f]); self.assertEqual(os.listdir(f"{self.r}/clones"), ["clone-p1-autopilot"])
    def test_broken_config_tells_once(self):
        ENV["LANE_REFILL_FLEET"] = f"{self.r}/say"
        for _ in (1, 2):
            open(f"{self.r}/cfg", "w").write("{bad"); p = subprocess.run([sys.executable, "-I", f"{self.r}/lane-refill.py", f"{self.r}/cfg"], capture_output=True, env=ENV); self.assertNotEqual(p.returncode, 0)
        self.assertEqual(open(f"{self.r}/sent").read().count("設定讀不到"), 1)
    def test_daily_clone_limit(self): self.lane("aa-1227", self.dev); self.cfg["max_clones_day"] = 0; self.go(1); self.assertEqual(os.listdir(f"{self.r}/clones"), ["clone-p1-autopilot"])
    def test_killed_mid_way_waits_before_next_clone(self):
        self.lane("aa-1227", self.dev); self.cfg["repos"] = {"autopilot": "clone-nope"}; self.go(1); self.assertGreater(json.load(open(f"{self.r}/led.state"))["put"], time.time() - 60)
    def test_stuck_lock_is_reported(self):
        import fcntl
        l = open(f"{self.r}/led.lock", "a"); fcntl.flock(l, fcntl.LOCK_EX); self.assertEqual(self.go(), []); os.utime(f"{self.r}/led.lock", (1, 1)); self.go(1); self.assertIn("鎖被占住", open(f"{self.r}/sent").read()); l.close()
    def test_rename_cannot_hide_hands_off(self):
        git("-C", self.c, "checkout", "-q", "develop"); open(f"{self.c}/hooks/x.js", "w").write("guard\n") if os.path.isdir(f"{self.c}/hooks") else (os.makedirs(f"{self.c}/hooks"), open(f"{self.c}/hooks/x.js", "w").write("guard\n"))
        git("-C", self.c, "add", "-A"); git("-C", self.c, "commit", "-qm", "guard base"); base = git("-C", self.c, "rev-parse", "HEAD")
        open(f"{self.r}/q.sent", "a").write(f"{time.time() - 60} aa-1227 a3b sent aa-1227 {self.c} {base} {T} a3b S s--claude\n")
        with open(f"{self.r}/runs/aa-1227.impl.json", "w") as f: f.write(json.dumps({"model": "a3b"}))
        git("-C", self.c, "checkout", "-q", "-B", "lane/aa-1227", base); git("-C", self.c, "mv", "hooks/x.js", "safe.js"); git("-C", self.c, "commit", "-qm", "rename")
        self.assertEqual(self.go(), []); self.assertIn("只能由人排", self.stop()["aa-1227"])
    def test_half_written_impl_not_finished(self):
        self.lane("aa-1227", self.dev); open(f"{self.r}/runs/aa-1227.impl.json", "w").write("{bad")
        self.assertEqual(self.go(), [])
    def test_already_in_develop_opens_no_clone(self):
        self.lane("aa-1227", self.dev); git("-C", f"{self.r}/up", "fetch", "-q", self.c, "lane/aa-1227"); git("-C", f"{self.r}/up", "merge", "-q", "--ff-only", "FETCH_HEAD")
        self.assertEqual(self.go(), []); self.assertEqual(os.listdir(f"{self.r}/clones"), ["clone-p1-autopilot"]); self.assertIn("已經在開發分支裡", self.stop()["aa-1227"])
    def test_queue_lock_bounded(self):
        import fcntl
        self.lane("aa-1227", self.dev); lk = open(f"{self.r}/q.lock", "a"); fcntl.flock(lk, fcntl.LOCK_EX)
        try: self.go(1)
        finally: lk.close()
        self.assertEqual(open(f"{self.r}/q").read(), "")
    def test_orphan_brief_reaped(self):
        import datetime
        self.lane("aa-1227", self.dev)
        for m in (0, 1, 2):
            s = (datetime.datetime.now() + datetime.timedelta(minutes=m)).strftime("%m%d")
            open(f"{self.r}/briefs/rv-aa-r2-{s}.md", "w").write("orphan")
        q = self.go(); self.assertEqual(len(q), 1); self.assertTrue(q[0][0].startswith("rv-aa-r2-"))
        self.assertNotIn("orphan", open(f"{self.r}/briefs/{q[0][0]}.md").read())
    def test_low_disk_notifies(self):
        self.lane("aa-1227", self.dev); self.cfg["min_free_gib"] = 1 << 40
        self.assertEqual(self.go(), []); self.assertIn("磁碟", open(f"{self.r}/sent").read())
    def test_git_read_failure_not_silent(self):
        self.lane("aa-1227", self.dev); git("-C", self.c, "update-ref", "-d", "refs/heads/lane/aa-1227")
        self.assertEqual(self.go(), []); self.assertIn("讀不到", self.stop()["aa-1227"])
    def test_array_state_stops_and_tells(self):
        self.lane("aa-1227", self.dev); open(f"{self.r}/led.state", "w").write("[]")
        self.go(1); self.assertTrue(os.path.exists(f"{self.r}/off")); self.assertIn("停用", open(f"{self.r}/sent").read())
        self.assertTrue([f for f in os.listdir(self.r) if ".bad-" in f])
    def test_invalid_impl_old_row_not_finished(self):
        self.lane("aa-1227", self.dev); open(f"{self.r}/runs/aa-1227.impl.json", "w").write("{bad")
        s = open(f"{self.r}/q.sent").read()
        lines = s.splitlines(); p = lines[0].split(); p[0] = str(time.time() - 4 * 3600); open(f"{self.r}/q.sent", "w").write(" ".join(p) + "\n")
        self.assertEqual(self.go(), [])
    def test_develop_advanced_after_merge_no_clone(self):
        self.lane("aa-1227", self.dev); git("-C", f"{self.r}/up", "fetch", "-q", self.c, "lane/aa-1227"); git("-C", f"{self.r}/up", "merge", "-q", "--ff-only", "FETCH_HEAD")
        open(f"{self.r}/up/later.txt", "w").write("later\n"); git("-C", f"{self.r}/up", "add", "-A"); git("-C", f"{self.r}/up", "commit", "-qm", "later")
        self.assertEqual(self.go(), []); self.assertEqual(os.listdir(f"{self.r}/clones"), ["clone-p1-autopilot"]); self.assertIn("已經在開發分支裡", self.stop()["aa-1227"])
    def test_impl_json_directory_old_row_not_finished(self):
        self.lane("aa-1227", self.dev); os.remove(f"{self.r}/runs/aa-1227.impl.json"); os.mkdir(f"{self.r}/runs/aa-1227.impl.json")
        s = open(f"{self.r}/q.sent").read(); p = s.splitlines()[0].split(); p[0] = str(time.time() - 4 * 3600); open(f"{self.r}/q.sent", "w").write(" ".join(p) + "\n")
        self.assertEqual(self.go(), [])
    def test_orphan_uppercase_name_reaped(self):
        self.lane("aa-1227", self.dev); open(f"{self.r}/briefs/Feature_work-r2-{time.strftime('%m%d')}.md", "w").write("orphan")
        self.go(); self.assertEqual([f for f in os.listdir(f"{self.r}/briefs") if f.startswith("Feature_work")], [])
    def test_impl_json_dangling_symlink_old_row_not_finished(self):
        self.lane("aa-1227", self.dev); os.remove(f"{self.r}/runs/aa-1227.impl.json"); os.symlink("nope", f"{self.r}/runs/aa-1227.impl.json")
        s = open(f"{self.r}/q.sent").read(); p = s.splitlines()[0].split(); p[0] = str(time.time() - 4 * 3600); open(f"{self.r}/q.sent", "w").write(" ".join(p) + "\n")
        self.assertEqual(self.go(), [])
    def test_relative_origin_resolved_against_src(self):
        git("clone", "-q", f"{self.r}/up", f"{self.r}/clones/clone-src-autopilot"); git("-C", f"{self.r}/clones/clone-src-autopilot", "remote", "set-url", "origin", "../../up")
        self.cfg["repos"] = {"autopilot": "clone-src-autopilot"}
        self.lane("aa-1227", self.dev); git("-C", f"{self.r}/up", "fetch", "-q", self.c, "lane/aa-1227"); git("-C", f"{self.r}/up", "merge", "-q", "--ff-only", "FETCH_HEAD")
        open(f"{self.r}/up/later.txt", "w").write("later\n"); git("-C", f"{self.r}/up", "add", "-A"); git("-C", f"{self.r}/up", "commit", "-qm", "later")
        self.assertEqual(self.go(), []); self.assertEqual(sorted(os.listdir(f"{self.r}/clones")), ["clone-p1-autopilot", "clone-src-autopilot"]); self.assertIn("已經在開發分支裡", self.stop()["aa-1227"])
    def test_dry_run_does_not_fetch_into_lane_clone(self):
        self.lane("aa-1227", self.dev); git("-C", f"{self.r}/up", "fetch", "-q", self.c, "lane/aa-1227"); git("-C", f"{self.r}/up", "merge", "-q", "--ff-only", "FETCH_HEAD")
        open(f"{self.r}/up/later.txt", "w").write("later\n"); git("-C", f"{self.r}/up", "add", "-A"); git("-C", f"{self.r}/up", "commit", "-qm", "later")
        if os.path.exists(f"{self.c}/.git/FETCH_HEAD"): os.remove(f"{self.c}/.git/FETCH_HEAD")
        with open(f"{self.r}/cfg", "w") as f: json.dump(self.cfg, f)
        p = subprocess.run([sys.executable, "-I", f"{self.r}/lane-refill.py", f"{self.r}/cfg", "--dry"], capture_output=True, text=True, env=ENV); self.assertEqual(p.returncode, 0, p.stderr)
        self.assertFalse(os.path.exists(f"{self.c}/.git/FETCH_HEAD"))
    def test_dry_writes_nothing(self):
        self.lane("aa-1227", self.dev); b = sorted(os.listdir(self.r))
        with open(f"{self.r}/cfg", "w") as f: json.dump(self.cfg, f)
        p = subprocess.run([sys.executable, "-I", f"{self.r}/lane-refill.py", f"{self.r}/cfg", "--dry"], capture_output=True, text=True, env=ENV); self.assertIn("這輪排 1", p.stdout); self.assertEqual(sorted(set(os.listdir(self.r)) - {"cfg"}), b); self.assertEqual(open(f"{self.r}/q").read(), "")
if __name__ == "__main__": unittest.main()
