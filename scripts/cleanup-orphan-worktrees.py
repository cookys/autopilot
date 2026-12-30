#!/usr/bin/env python3
"""Cleanup orphan git worktrees across all local repos (except fleet/hangar).

Dry-run by default. --apply deletes per task rules:
 - never delete main checkout, $TMPDIR/01MB2027/**, fleet/hangar repos
 - clean (no non-ignored changes) + no live process cwd/fd inside + HEAD
   reachable from a branch/remote -> git worktree remove (no --force)
 - only build/test/dispatch-record dirt (untracked, allowlisted paths) ->
   git clean -fd, then remove
 - real code dirt on a branch, no secret-looking files/content -> commit
   "wip: 清工作樹前保存" locally (no push), then remove
 - detached-unreachable, secret-looking, process-in-use, main, protected ->
   keep and report
Registered-but-missing worktrees: git worktree prune in --apply.
Whole clones (main checkouts) are only listed, never deleted.
Fleet-Task: 01MB2A36QBZNCD34NX3BHRS4GZ
"""
import argparse, json, os, re, stat, subprocess, sys
from collections import Counter
from pathlib import Path

EXCLUDE_BASENAMES = {"fleet", "hangar"}
PROTECTED_PREFIXES = []  # filled with $TMPDIR/01MB2027

SECRET_NAME = re.compile(r"(^|/)(\.env($|\.)|\.credentials\.json$|.*\.(pem|key|p12|pfx)$|id_rsa|id_ed25519|private[_-]?key)", re.I)
SECRET_CONTENT = re.compile(r"(BEGIN [A-Z ]*PRIVATE KEY|aws_secret_access_key|api[_-]?key\s*[:=]\s*['\"][^'\"]{8,}|password\s*[:=]\s*['\"][^'\"]{6,})", re.I)
BUILD_DIR = re.compile(r"(^|/)(node_modules|dist|build|target|__pycache__|\.pytest_cache|\.cache|coverage|\.next|\.autopilot|vendor)(/|$)")
BUILD_FILE = re.compile(r"\.(log|pyc|pyo|tmp|bak)$|(^|/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$", re.I)

def run(args, errors="strict", **kw):
    return subprocess.run(args, capture_output=True, text=True, errors=errors, timeout=kw.pop("timeout", 60), **kw)

def is_excluded_remote(url):
    """True iff the URL's final segment (split on '/' or ':') is fleet/hangar,
    optionally suffixed .git, case-insensitive. Covers SCP-like
    git@example.invalid:fleet.git and ssh:// / https:// forms."""
    if not url:
        return False
    last = re.split(r"[/:]", url.strip().rstrip("/"))[-1]
    if last.lower().endswith(".git"):
        last = last[:-4]
    return last.lower() in EXCLUDE_BASENAMES


def is_excluded_main(top, common):
    parts = Path(top).parts
    if any(p in EXCLUDE_BASENAMES for p in parts):
        return True
    try:
        if Path(top).resolve().name in EXCLUDE_BASENAMES:
            return True
    except Exception:
        pass
    # fleet-co / hangar-clone etc.: decide by remote origin, not directory name
    r = run(["git", "-C", top, "remote", "get-url", "origin"])
    if r.returncode == 0 and is_excluded_remote(r.stdout.strip()):
        return True
    return False

def discover_mains(roots):
    """roots: 'path' or 'path:depth'. Default scope is ~/projects (depth 3)
    plus top-level clones only (depth 1) under /fast/seats-twgame and
    /fast/ccache-team-dev, so test-fixture clones under tmp/seat-tmp/dclone
    are never treated as real repos."""
    mains = {}
    for spec in roots:
        root, _, depth_s = spec.partition(":")
        max_depth = int(depth_s) if depth_s.isdigit() else 6
        if not root or not os.path.isdir(root):
            continue
        for dp, dn, fn in os.walk(root):
            dn[:] = [d for d in dn if d not in ("node_modules", "vendor", "__pycache__", ".git")]
            depth = dp[len(root):].count(os.sep)
            if depth > max_depth:
                dn[:] = []
                continue
            gitp = os.path.join(dp, ".git")
            if os.path.isdir(gitp):  # main checkout only (linked worktrees have .git file)
                r = run(["git", "-C", dp, "rev-parse", "--show-toplevel", "--git-common-dir"])
                if r.returncode == 0:
                    top = r.stdout.splitlines()[0].strip()
                    common = r.stdout.splitlines()[1].strip()
                    if not os.path.isabs(common):
                        common = os.path.join(dp, common)
                    mains[os.path.realpath(top)] = (top, os.path.realpath(common))
                dn[:] = []  # worktrees under this repo are found via `git worktree list`
    return mains

def fresh_liveness(proc_root="/proc"):
    """Fresh snapshot: (procs, fd_map) from a complete /proc enumeration.

    procs: [(pid, realpath(cwd), cmdline)]; fd_map: pid -> (cmd, [realpath]).
    Enumerates ALL descriptors (no cap). Raises RuntimeError if /proc
    cannot be enumerated, so callers treat it as 'cannot confirm safe'.

    Liveness contract: only a process/descriptor confirmed to have
    disappeared is skipped. If a pid's cwd/cmdline read or fd listing
    fails but the pid directory still exists (e.g. PermissionError for
    another user's process), or an individual fd readlink fails for any
    reason other than FileNotFoundError (fd already closed), the scan
    is incomplete and RuntimeError is raised so callers keep the
    worktree. A FileNotFoundError on an individual fd skips just that
    descriptor; disappearance of the pid directory itself skips the pid.
    """
    try:
        pids = os.listdir(proc_root)
    except Exception as e:
        raise RuntimeError(f"cannot enumerate {proc_root}: {e}") from e

    def pid_still_there(pid):
        return os.path.lexists(f"{proc_root}/{pid}")

    procs, fd_map = [], {}
    for pid in pids:
        if not pid.isdigit():
            continue
        # Own PID: exclude its cwd from procs (caller's own cwd must not
        # block cleanup), but still scan its fds into fd_map -- inherited
        # open descriptors must not be invisible to --apply.
        is_self = int(pid) == os.getpid()
        try:
            cwd = os.readlink(f"{proc_root}/{pid}/cwd")
            cmd = Path(f"{proc_root}/{pid}/cmdline").read_bytes().split(b"\0")[0].decode(errors="ignore")
        except Exception as e:
            if not pid_still_there(pid):
                continue  # confirmed gone between enumeration and read
            if is_self:
                cwd, cmd = None, ""
            else:
                raise RuntimeError(f"incomplete liveness scan: pid {pid} still present but cwd/cmdline unreadable: {e}") from e
        try:
            fds = os.listdir(f"{proc_root}/{pid}/fd")
        except Exception as e:
            if not pid_still_there(pid):
                continue  # confirmed gone between enumeration and fd listing
            raise RuntimeError(f"incomplete liveness scan: pid {pid} still present but fd directory unreadable: {e}") from e
        tgts = []
        for fd in fds:
            try:
                t = os.readlink(f"{proc_root}/{pid}/fd/{fd}")
            except FileNotFoundError:
                continue  # fd already closed
            except Exception as e:
                raise RuntimeError(f"incomplete liveness scan: pid {pid} fd {fd} unreadable: {e}") from e
            if t.startswith("/"):
                tgts.append(os.path.realpath(t))
        if not is_self:
            procs.append((int(pid), os.path.realpath(cwd), cmd))
        if tgts:
            fd_map[int(pid)] = (cmd, tgts)
    return procs, fd_map


def live_pids_by_cwd(proc_root="/proc"):
    """Map canonical dir -> [pids] for processes whose cwd is inside it (checked per path later)."""
    return fresh_liveness(proc_root)[0]


def build_fd_map(proc_root="/proc"):
    """One pass: pid -> list of realpaths it has open (built once, not per worktree)."""
    return fresh_liveness(proc_root)[1]

def in_use(path, procs, fd_map=None):
    rp = os.path.realpath(path)
    hits = []
    for pid, cwd, cmd in procs:
        if cwd == rp or cwd.startswith(rp + os.sep):
            hits.append((pid, cmd))
    if fd_map:
        for pid, (cmd, tgts) in fd_map.items():
            if any(t == rp or t.startswith(rp + os.sep) for t in tgts):
                hits.append((pid, cmd + " (open fd)"))
    return hits

def parse_worktree_list(repo):
    r = run(["git", "-C", repo, "worktree", "list", "--porcelain"])
    if r.returncode != 0:
        return []
    out, cur = [], None
    for line in r.stdout.splitlines() + [""]:
        if line == "":
            if cur: out.append(cur)
            cur = None
        elif line.startswith("worktree "):
            cur = {"path": line[9:].strip(), "head": "", "branch": "", "detached": False, "bare": False}
        elif cur is not None and line.startswith("HEAD "):
            cur["head"] = line[5:].strip()
        elif cur is not None and line.startswith("branch "):
            cur["branch"] = line[7:].strip()
        elif line == "detached":
            cur["detached"] = True
        elif line == "bare":
            cur["bare"] = True
    return out

def reachable(repo, head):
    if not head:
        return False
    r = run(["git", "-C", repo, "for-each-ref", "--format=%(refname)", "--points-at", head, "refs/heads", "refs/remotes"])
    return bool(r.stdout.strip())

def status_entries(path):
    # -z: NUL-delimited, paths are literal (no quoting/escaping). A rename
    # emits two NUL records (new path, then source path); skip the source.
    # surrogateescape: non-UTF-8 filename bytes survive as surrogates
    # instead of raising UnicodeDecodeError and crashing the cleanup.
    r = run(["git", "-C", path, "status", "--porcelain=v1", "-z", "-uall"],
            errors="surrogateescape")
    if r.returncode != 0:
        return None
    entries = []
    parts = r.stdout.split("\0")
    i = 0
    while i < len(parts):
        rec = parts[i]
        i += 1
        if len(rec) < 4:
            continue
        entries.append((rec[:2], rec[3:]))
        if rec[0] in "RC":
            i += 1  # consume source-path record
    return entries

def is_build_only(entries):
    if not entries:
        return True
    for code, p in entries:
        if code != "??":  # any tracked modification => real dirt
            return False
        if not (BUILD_DIR.search(p) or BUILD_FILE.search(p) or p.startswith(".autopilot/")):
            return False
    return True

def secret_scan(path, entries):
    for code, p in entries:
        if SECRET_NAME.search(p):
            return f"secret-looking filename {p}"
        full = os.path.join(path, p)
        try:
            st = os.stat(full)
        except OSError:
            return f"unscannable: too large or unreadable: {p}"
        if not stat.S_ISREG(st.st_mode):
            return f"unscannable: too large or unreadable: {p}"
        try:
            if st.st_size >= 2_000_000:
                return f"unscannable: too large or unreadable: {p}"
            text = Path(full).read_bytes().decode("utf-8")
        except Exception:
            return f"unscannable: too large or unreadable: {p}"
        if SECRET_CONTENT.search(text):
            return f"secret-looking content in {p}"
    # tracked modifications content
    try:
        r = subprocess.run(["git", "-C", path, "diff", "--no-color", "--no-textconv"],
                           capture_output=True, timeout=30)
    except Exception:
        return "unscannable: too large or unreadable: tracked diff"
    if r.returncode != 0 or len(r.stdout) > 2_000_000:
        return "unscannable: too large or unreadable: tracked diff"
    try:
        diff_text = r.stdout.decode("utf-8")
    except Exception:
        return "unscannable: too large or unreadable: tracked diff"
    if SECRET_CONTENT.search(diff_text):
        return "secret-looking content in tracked diff"
    return ""

def source_class(path):
    if "hetero-" in path: return "hetero 派工沙箱"
    if "/.claude/worktrees/" in path: return ".claude/worktrees 派工"
    if "autopilot-sbx" in path: return "autopilot-sbx 拷貝"
    if "/lane/" in path or "/lanes/" in path: return "lane 工作樹"
    if "/fast/ccache" in path: return "ccache 派工"
    if os.environ.get("TMPDIR") and path.startswith(os.environ["TMPDIR"]): return "$TMPDIR 暫存"
    return "其他"

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--apply", action="store_true")
    ap.add_argument("--roots", nargs="*", default=None)
    ap.add_argument("--report", default=None, help="write JSON report here")
    args = ap.parse_args()
    global PROTECTED_PREFIXES
    tmpdir = os.environ.get("TMPDIR", "/tmp")
    PROTECTED_PREFIXES = [os.path.realpath(os.path.join(tmpdir, "01MB2027"))]
    roots = args.roots or [os.path.expanduser("~/projects:3"), "/fast/seats-twgame:1", "/fast/ccache-team-dev:1"]
    mains = discover_mains(roots)
    try:
        procs, fd_map = fresh_liveness()
        liveness_error = None
    except Exception as e:
        procs, fd_map, liveness_error = [], {}, str(e)
    report = {"before": 0, "removed": 0, "kept": [], "removed_list": [], "clones": [], "sources": Counter(), "pruned_mains": []}
    for real_top, (top, common) in sorted(mains.items()):
        if is_excluded_main(top, common):
            continue
        # clone inventory (never delete)
        unpushed = "?"
        r = run(["git", "-C", top, "rev-list", "--count", "HEAD", "--not", "--remotes"])
        if r.returncode == 0: unpushed = r.stdout.strip()
        try:
            du = run(["du", "-sh", top], timeout=30).stdout.split()[0]
        except Exception:
            du = "?"
        report["clones"].append({"path": top, "size": du, "unpushed_commits_vs_remotes": unpushed})
        wts = parse_worktree_list(top)
        for idx, wt in enumerate(wts):
            path = wt["path"]
            if idx == 0 or wt.get("bare"):
                continue  # main checkout: never delete
            report["before"] += 1
            report["sources"][source_class(path)] += 1
            def keep(reason, **extra):
                report["kept"].append({"repo": top, "path": path, "head": wt["head"], "branch": wt["branch"] or "(detached)", **extra, "reason": reason})
            if any(path == p or path.startswith(p + os.sep) for p in PROTECTED_PREFIXES):
                keep("protected: $TMPDIR/01MB2027（本席在跑）"); continue
            if not os.path.isdir(path):
                keep("registered but missing; prune only")
                if args.apply:
                    run(["git", "-C", top, "worktree", "prune"]); report["pruned_mains"].append(top)
                continue
            if liveness_error is not None:
                keep(f"liveness scan failed; cannot confirm safe: {liveness_error}"); continue
            hits = in_use(path, procs, fd_map)
            if hits:
                keep(f"process in use: {hits[:3]}"); continue
            if wt["detached"] and not reachable(path, wt["head"]):
                keep(f"detached and HEAD not pointed to by any branch/remote: {wt['head']}"); continue
            entries = status_entries(path)
            if entries is None:
                keep("git status failed"); continue
            action = "remove-clean"
            if entries:
                if is_build_only(entries):
                    action = "clean-then-remove"
                else:
                    if wt["detached"]:
                        keep("dirty on detached HEAD; cannot wip-commit safely"); continue
                    bad = secret_scan(path, entries)
                    if bad:
                        keep(f"dirty with real changes, secret scan blocked wip commit: {bad}"); continue
                    action = "wip-commit-then-remove"
            if not args.apply:
                report["removed_list"].append({"repo": top, "path": path, "head": wt["head"], "branch": wt["branch"] or "(detached)", "action": action})
                report["removed"] += 1
                continue
            # apply: re-check liveness right before removal (fresh scan,
            # never the startup snapshot)
            try:
                fresh_procs, fresh_fd_map = fresh_liveness()
            except Exception as e:
                keep(f"liveness rescan failed; cannot confirm safe: {e}"); continue
            if in_use(path, fresh_procs, fresh_fd_map):
                keep("process appeared before removal"); continue
            if action == "clean-then-remove":
                run(["git", "-C", path, "clean", "-fd"])
                if status_entries(path):
                    keep("still dirty after git clean -fd"); continue
            elif action == "wip-commit-then-remove":
                run(["git", "-C", path, "add", "-A"])
                msg = "wip: 清工作樹前保存\n\nFleet-Task: 01MB2A36QBZNCD34NX3BHRS4GZ"
                r = run(["git", "-C", path, "commit", "-m", msg])
                if r.returncode != 0:
                    keep(f"wip commit failed: {r.stderr.strip()[:200]}"); continue
            r = run(["git", "-C", top, "worktree", "remove", path])
            if r.returncode == 0:
                report["removed"] += 1
                report["removed_list"].append({"repo": top, "path": path, "head": wt["head"], "branch": wt["branch"] or "(detached)", "action": action})
            else:
                keep(f"git worktree remove failed (no --force): {r.stderr.strip()[:300]}")
    report["after"] = report["before"] - report["removed"] + len([k for k in report["kept"] if k["reason"].startswith("registered but missing")]) - len([k for k in report["kept"] if k["reason"].startswith("registered but missing") and args.apply]) if False else report["before"] - report["removed"]
    # kept non-missing are still present; missing ones are not directories. after = existing dirs remaining
    report["after"] = len(report["kept"]) - len([k for k in report["kept"] if k["reason"].startswith("registered but missing") and args.apply]) + (0 if args.apply else 0)
    # simpler accurate: in dry-run removed are hypothetical; report remaining = kept count (existing) + missing-prune note
    report["remaining_existing"] = len([k for k in report["kept"] if os.path.isdir(k["path"])])
    report["sources"] = dict(report["sources"].most_common())
    if args.report:
        Path(args.report).write_text(json.dumps(report, ensure_ascii=False, indent=1))
    print(f"mode={'APPLY' if args.apply else 'DRY-RUN'} before={report['before']} removed={'(would remove) ' if not args.apply else ''}{report['removed']} kept={len(report['kept'])} remaining_existing={report['remaining_existing']} clones_listed={len(report['clones'])}")
    print("sources:", json.dumps(report["sources"], ensure_ascii=False))
    for k in report["kept"]:
        print("KEEP", k["path"], "|", k["head"], k["branch"], "|", k["reason"])
    return 0

# Support `python3 -m unittest scripts/cleanup-orphan-worktrees.test.py`:
# unittest converts that path to this module's `test` attribute. Load the
# sibling test file on demand and return its suite; normal CLI use never
# touches this.
def test():
    import importlib.util
    import unittest
    spec = importlib.util.spec_from_file_location(
        "cleanup_orphan_worktrees_test",
        os.path.join(os.path.dirname(os.path.abspath(__file__)),
                     "cleanup-orphan-worktrees.test.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return unittest.defaultTestLoader.loadTestsFromModule(mod)


if __name__ == "__main__":
    sys.exit(main())
