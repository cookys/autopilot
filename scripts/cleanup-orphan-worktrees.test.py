#!/usr/bin/env python3
"""Negative-control tests for cleanup-orphan-worktrees.py (stdlib unittest only)."""
import importlib.util
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location(
    "cleanup_orphan_worktrees", HERE / "cleanup-orphan-worktrees.py")
mod = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(mod)


def git(repo, *args):
    subprocess.run(["git", "-C", str(repo), *args], check=True,
                   capture_output=True, text=True)


class TestSecretPatterns(unittest.TestCase):
    def test_secret_names_hit(self):
        for name in [".env", ".env.dev", "id_rsa", "x.pem",
                     ".credentials.json", "sub/.env", "keys/id_ed25519"]:
            self.assertIsNotNone(mod.SECRET_NAME.search(name), name)

    def test_secret_names_no_false_positive(self):
        self.assertIsNone(mod.SECRET_NAME.search("my.env.bak"))
        self.assertIsNone(mod.SECRET_NAME.search("normal.txt"))

    def test_secret_content_hit(self):
        for text in ['password = "secret123"', "password: 'hunter22'",
                     'api_key = "abcdefghij"',
                     "-----" + "BEGIN " + "RSA PRIVATE KEY" + "-----",
                     'aws_secret_access_key = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"']:
            self.assertIsNotNone(mod.SECRET_CONTENT.search(text), text)

    def test_short_password_no_hit(self):
        self.assertIsNone(mod.SECRET_CONTENT.search('password = "short"'))


class TestSecretScanUnscannable(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.repo = Path(self._tmp.name)
        git(self.repo, "init", "-q")
        git(self.repo, "config", "user.email", "t@example.invalid")
        git(self.repo, "config", "user.name", "t")

    def tearDown(self):
        self._tmp.cleanup()

    def test_oversize_file_is_unscannable_not_clean(self):
        p = self.repo / "big.txt"
        p.write_bytes(b'password = "secret123"' + b"x" * 2_000_001)
        result = mod.secret_scan(str(self.repo), [("??", "big.txt")])
        self.assertIn("unscannable", result, result)

    def test_clean_file_returns_empty(self):
        (self.repo / "ok.txt").write_text("hello\n")
        self.assertEqual("", mod.secret_scan(str(self.repo), [("??", "ok.txt")]))

    def test_secret_file_returns_hit(self):
        (self.repo / "a.txt").write_text('password = "secret123"\n')
        self.assertIn("secret", mod.secret_scan(str(self.repo), [("??", "a.txt")]))

    def test_dangling_symlink_is_unscannable(self):
        os.symlink(self.repo / "missing-target", self.repo / "link.log")
        result = mod.secret_scan(str(self.repo), [("??", "link.log")])
        self.assertIn("unscannable", result, result)

    def test_symlink_to_directory_is_unscannable(self):
        (self.repo / "adir").mkdir()
        os.symlink(self.repo / "adir", self.repo / "dirlink.log")
        result = mod.secret_scan(str(self.repo), [("??", "dirlink.log")])
        self.assertIn("unscannable", result, result)


class TestStatusEntriesZ(unittest.TestCase):
    def test_paths_with_space_and_non_ascii(self):
        with tempfile.TemporaryDirectory() as d:
            repo = Path(d)
            git(repo, "init", "-q")
            (repo / "my file 檔案.txt").write_text("x\n")
            entries = mod.status_entries(str(repo))
            self.assertIsNotNone(entries)
            self.assertIn(("??", "my file 檔案.txt"), entries)

    def test_non_utf8_filename_surrogateescape(self):
        # Real repo with a raw 0xff byte in the filename: strict UTF-8
        # decoding of `git status -z` would raise UnicodeDecodeError.
        with tempfile.TemporaryDirectory() as d:
            repo = Path(d)
            git(repo, "init", "-q")
            bad = os.fsencode(repo) + b"/bad\xffname.txt"
            with open(bad, "wb") as f:
                f.write(b"x\n")
            entries = mod.status_entries(str(repo))
            self.assertIsNotNone(entries)
            self.assertIn(("??", "bad\udcffname.txt"), entries)
            # Surrogate path must not crash secret_scan (unscannable/clean path).
            self.assertEqual("", mod.secret_scan(str(repo), entries))


class TestBuildOnly(unittest.TestCase):
    def test_dispatch_source_files_not_build_only(self):
        self.assertFalse(mod.is_build_only([("??", "dispatch_handler.py")]))
        self.assertFalse(mod.is_build_only([("??", "my_dispatch_notes.md")]))
        self.assertFalse(mod.is_build_only([("??", "src/hetero-thing.py")]))

    def test_real_artifacts_are_build_only(self):
        self.assertTrue(mod.is_build_only([("??", "node_modules/x")]))
        self.assertTrue(mod.is_build_only([("??", "build/out.js")]))
        self.assertTrue(mod.is_build_only([("??", "run.log")]))
        self.assertTrue(mod.is_build_only([("??", ".autopilot/plan.json")]))

    def test_tracked_modification_never_build_only(self):
        self.assertFalse(mod.is_build_only([(" M", "node_modules/x")]))
        self.assertFalse(mod.is_build_only([("??", "build/out.js"),
                                            (" M", "src/app.py")]))


class TestExcludedRemote(unittest.TestCase):
    def test_excluded_forms(self):
        for url in ["git@example.invalid:fleet.git", "git@example.invalid:hangar",
                    "https://example.com/fleet.git", "git@example.invalid:other/fleet.git",
                    "ssh://git@h.invalid/fleet.git", "https://h.invalid/hangar",
                    "https://example.com/FLEET.git"]:
            self.assertTrue(mod.is_excluded_remote(url), url)

    def test_not_excluded(self):
        for url in ["git@example.invalid:fleet2.git", "https://example.com/notfleet",
                    "https://example.com/fleet2", "git@example.invalid:hangar2.git"]:
            self.assertFalse(mod.is_excluded_remote(url), url)


class TestFreshLiveness(unittest.TestCase):
    def test_fd_map_no_300_cap(self):
        with tempfile.TemporaryDirectory() as d:
            proc_root = Path(d) / "proc"
            work = Path(d) / "work"
            work.mkdir()
            targets = []
            for i in range(350):
                p = Path(d) / f"f{i}.txt"
                p.write_text("x")
                targets.append(str(p))
            self._make_fake_pid(proc_root, 4242, work, targets)
            _procs, fd_map = mod.fresh_liveness(str(proc_root))
            self.assertIn(4242, fd_map)
            self.assertGreaterEqual(len(fd_map[4242][1]), 350)
            hits = mod.in_use(d, [], fd_map)
            self.assertTrue(hits, "fd inside worktree must hit in_use")

    @staticmethod
    def _make_fake_pid(proc_root, pid, cwd_target, fd_targets=()):
        pid_dir = Path(proc_root) / str(pid)
        (pid_dir / "fd").mkdir(parents=True)
        os.symlink(cwd_target, pid_dir / "cwd")
        (pid_dir / "cmdline").write_bytes(b"fake-cmd\x00")
        for i, target in enumerate(fd_targets):
            os.symlink(target, pid_dir / "fd" / str(i))
        return pid_dir

    def test_fake_proc_normal(self):
        with tempfile.TemporaryDirectory() as d:
            proc_root = Path(d) / "proc"
            work = Path(d) / "work"
            work.mkdir()
            held = Path(d) / "held.txt"
            held.write_text("x")
            self._make_fake_pid(proc_root, 4242, work, [held])
            procs, fd_map = mod.fresh_liveness(str(proc_root))
            self.assertEqual([(4242, os.path.realpath(str(work)), "fake-cmd")], procs)
            self.assertEqual({4242: ("fake-cmd", [os.path.realpath(str(held))])}, fd_map)
            self.assertTrue(mod.in_use(str(work), procs, fd_map))

    def test_fake_proc_cwd_unreadable_pid_present_raises(self):
        # cwd is a plain directory: os.readlink fails, pid dir still exists.
        with tempfile.TemporaryDirectory() as d:
            proc_root = Path(d) / "proc"
            pid_dir = Path(proc_root) / "4242"
            pid_dir.mkdir(parents=True)
            (pid_dir / "cwd").mkdir()
            (pid_dir / "cmdline").write_bytes(b"fake-cmd\x00")
            with self.assertRaises(RuntimeError):
                mod.fresh_liveness(str(proc_root))

    def test_fake_proc_fd_dir_missing_pid_present_raises(self):
        # No fd/ directory, but pid dir still exists: disappearance not
        # confirmed, so the scan must raise rather than silently skip.
        with tempfile.TemporaryDirectory() as d:
            proc_root = Path(d) / "proc"
            pid_dir = Path(proc_root) / "4242"
            pid_dir.mkdir(parents=True)
            os.symlink(d, pid_dir / "cwd")
            (pid_dir / "cmdline").write_bytes(b"fake-cmd\x00")
            with self.assertRaises(RuntimeError):
                mod.fresh_liveness(str(proc_root))

    def test_fake_proc_fd_readlink_permission_raises(self):
        with tempfile.TemporaryDirectory() as d:
            proc_root = Path(d) / "proc"
            self._make_fake_pid(proc_root, 4242, d, [d])
            real_readlink = os.readlink
            def fake_readlink(p):
                if "/fd/" in str(p):
                    raise PermissionError("denied")
                return real_readlink(p)
            with mock.patch.object(os, "readlink", side_effect=fake_readlink):
                with self.assertRaises(RuntimeError):
                    mod.fresh_liveness(str(proc_root))

    def test_fake_proc_fd_readlink_not_found_skips_fd(self):
        with tempfile.TemporaryDirectory() as d:
            proc_root = Path(d) / "proc"
            self._make_fake_pid(proc_root, 4242, d, [d])
            real_readlink = os.readlink
            def fake_readlink(p):
                if "/fd/" in str(p):
                    raise FileNotFoundError("fd closed")
                return real_readlink(p)
            with mock.patch.object(os, "readlink", side_effect=fake_readlink):
                procs, fd_map = mod.fresh_liveness(str(proc_root))
            self.assertEqual(1, len(procs))
            self.assertEqual({}, fd_map)

    def test_fake_proc_pid_disappears_skipped(self):
        # Simulate a pid vanishing between enumeration and read by
        # injecting FileNotFoundError on readlink plus lexists -> False
        # (pid directory gone); must skip without raising.
        with tempfile.TemporaryDirectory() as d:
            proc_root = Path(d) / "proc"
            self._make_fake_pid(proc_root, 4242, d)
            with mock.patch.object(os, "readlink",
                                   side_effect=FileNotFoundError("gone")), \
                 mock.patch.object(os.path, "lexists", return_value=False):
                procs, fd_map = mod.fresh_liveness(str(proc_root))
            self.assertEqual([], procs)
            self.assertEqual({}, fd_map)

    def test_self_pid_fd_included_but_cwd_excluded(self):
        with tempfile.TemporaryDirectory() as d:
            proc_root = Path(d) / "proc"
            work = Path(d) / "work"
            work.mkdir()
            held = Path(d) / "held.txt"
            held.write_text("x")
            self._make_fake_pid(proc_root, os.getpid(), work, [held])
            procs, fd_map = mod.fresh_liveness(str(proc_root))
            self.assertNotIn(os.getpid(), [pid for pid, _, _ in procs])
            self.assertIn(os.getpid(), fd_map)
            self.assertEqual([os.path.realpath(str(held))], fd_map[os.getpid()][1])
            self.assertTrue(mod.in_use(str(d), procs, fd_map))

    def test_fresh_liveness_cwd_hit(self):
        with tempfile.TemporaryDirectory() as d:
            proc_root = Path(d) / "proc"
            self._make_fake_pid(proc_root, 4242, d)
            procs, _fd_map = mod.fresh_liveness(str(proc_root))
            self.assertTrue(any(pid == 4242 for pid, _, _ in procs))
            self.assertTrue(mod.in_use(d, procs, _fd_map))

# `python3 -m unittest scripts/cleanup-orphan-worktrees.test.py` converts
# the path to module attr `...test`; provide it as a callable returning a suite.
def test():
    return unittest.defaultTestLoader.loadTestsFromModule(sys.modules[__name__])


if __name__ == "__main__":
    unittest.main()
