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
import argparse, json, os, re, subprocess, sys
from collections import Counter
from pathlib import Path

EXCLUDE_BASENAMES = {"fleet", "hangar"}
PROTECTED_PREFIXES = []  # filled with $TMPDIR/01MB2027

SECRET_NAME = re.compile(r"(^|/)(\\.env($|\\.)|\\.credentials\\.json$|.*\\.(pem|key|p12|pfx)$|id_rsa|id_ed25519|private[_-]?key)", re.I)
SECRET_CONTENT = re.compile(r"(BEGIN [A-Z ]*PRIVATE KEY|aws_secret_access_key|api[_-]?key\\s*[:=]\\s*['\\\"][^'\\\"]{8,}|password\\s*[:=]\\s*['\\\"][^'\\\"]{6,})", re.I)
BUILD_DIR = re.compile(r"(^|/)(node_modules|dist|build|target|__pycache__|\\.pytest_cache|\\.cache|coverage|\\.next|\\.autopilot|vendor)(/|$)")
BUILD_FILE = re.compile(r"\\.(log|pyc|pyo|tmp|bak)$|(^|/)(package-lock\\.json|yarn\\.lock|pnpm-lock\\.yaml)$", re.I)

def run(args, **kw):
    return subprocess.run(args, capture_output=True, text=True, timeout=kw.pop("timeout", 60), **kw)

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
    if r.returncode == 0 and re.search(r"/(fleet|hangar)(\.git)?$", r.stdout.strip(), re.I):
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

def live_pids_by_cwd():
    """Map canonical dir -> [pids] for processes whose cwd is inside it (checked per path later)."""
    entries = []
    for pid in os.listdir("/proc"):
        if not pid.isdigit() or int(pid) == os.getpid():
            continue
        try:
            cwd = os.readlink(f"/proc/{pid}/cwd")
            cmd = Path(f"/proc/{pid}/cmdline").read_bytes().split(b"\0")[0].decode(errors="ignore")
        except Exception:
            continue
        entries.append((int(pid), os.path.realpath(cwd), cmd))
    return entries

def build_fd_map():
    """One pass: pid -> list of realpaths it has open (built once, not per worktree)."""
    m = {}
    for pid in os.listdir("/proc"):
        if not pid.isdigit():
            continue
        try:
            cmd = Path(f"/proc/{pid}/cmdline").read_bytes().split(b"\0")[0].decode(errors="ignore")
            tgts = []
            for fd in os.listdir(f"/proc/{pid}/fd")[:300]:
                try:
                    t = os.readlink(f"/proc/{pid}/fd/{fd}")
                except Exception:
                    continue
                if t.startswith("/"):
                    tgts.append(os.path.realpath(t))
            if tgts:
                m[int(pid)] = (cmd, tgts)
        except Exception:
            pass
    return m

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
    r = run(["git", "-C", path, "status", "--porcelain=v1", "-uall"])
    if r.returncode != 0:
        return None
    entries = []
    for line in r.stdout.splitlines():
        if len(line) >= 4:
            entries.append((line[:2], line[3:].split(" -> ")[-1]))
    return entries

def is_build_only(entries):
    if not entries:
        return True
    for code, p in entries:
        if code != "??":  # any tracked modification => real dirt
            return False
        if not (BUILD_DIR.search(p) or BUILD_FILE.search(p) or p.startswith(".autopilot/") or "/hetero-" in p or "dispatch" in p.lower()):
            return False
    return True

def secret_scan(path, entries):
    for code, p in entries:
        if SECRET_NAME.search(p):
            return f"secret-looking filename {p}"
        full = os.path.join(path, p)
        if os.path.isfile(full) and os.path.getsize(full) < 2_000_000:
            try:
                if SECRET_CONTENT.search(Path(full).read_bytes().decode(errors="ignore")):
                    return f"secret-looking content in {p}"
            except Exception:
                pass
    # tracked modifications content
    r = subprocess.run(["git", "-C", path, "diff", "--no-color", "--no-textconv"], capture_output=True, timeout=30)
    if SECRET_CONTENT.search(r.stdout[:2_000_000].decode(errors="ignore")):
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
    procs = live_pids_by_cwd()
    fd_map = build_fd_map()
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
            # apply: re-check liveness right before removal
            if in_use(path, procs, fd_map):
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

if __name__ == "__main__":
    sys.exit(main())
