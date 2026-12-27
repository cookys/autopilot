#!/usr/bin/env python3
"""lane-standby.py：把待放清單的件搬進補位清單（計時器每 3 分鐘跑一輪）。

用法：lane-standby.py --config <json> [--dry-run] | --status
設定檔欄位見任務單 01MATKAC9X5G9PBB9PMWDXQ44C：pending_path / queue_path /
queue_lock_path / bad_path / results_dir / briefs_src_dir / briefs_dst_dir /
gauge_url / gauge_ids / low_water / engine_max / batch_max(預設30) /
disk_path / disk_min_gib(預設1000) / stop_path / state_path / log_path /
harvest_cmd / filler_cmd / notify_cmd / fail_ratio(預設0.3) /
fail_min_samples(預設5)。清單一列七欄空白分隔：短名 副本路徑 底版40碼
單號 引擎 級別 席位；引擎只認 a3b / glimmer / 27b / glm。
只用標準函式庫；外部命令一律 argv 清單、不經 shell；不動 git / 工作樹。"""
import argparse, glob, json, os, re, shutil, subprocess, sys, time, urllib.request

ENGINES = {"a3b", "glimmer", "27b", "glm"}
HEX40 = re.compile(r"^[0-9a-f]{40}$")
NON_TERMINAL = {"running", "in_progress", "pending", "started", "queued"}
STALE_MS = 300_000


def load_json(path, default):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return default


def read_lines(path):
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            return [ln.rstrip("\n") for ln in f if ln.strip()]
    except FileNotFoundError:
        return []


def atomic_write(path, text):
    d = os.path.dirname(os.path.abspath(path))
    os.makedirs(d, exist_ok=True)
    tmp = f"{path}.tmp.{os.getpid()}"
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(text)
    os.replace(tmp, path)


def try_lock(path, timeout=0):
    """O_EXCL 檔案鎖；dead-pid 鎖可奪回。回傳 fd 或 None。"""
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    deadline = time.time() + timeout
    while True:
        try:
            fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o644)
            os.write(fd, str(os.getpid()).encode())
            return fd
        except FileExistsError:
            try:
                pid = int(open(path, encoding="utf-8").read().strip())
                os.kill(pid, 0)
            except (ValueError, ProcessLookupError, FileNotFoundError):
                try:
                    os.unlink(path)
                    continue
                except FileNotFoundError:
                    continue
            except PermissionError:
                pass  # pid 存在但屬他人 = 活著
            if time.time() >= deadline:
                return None
            time.sleep(0.1)


def unlock(fd, path):
    if fd is not None:
        try:
            os.close(fd)
        finally:
            try:
                os.unlink(path)
            except FileNotFoundError:
                pass


def run_argv(argv, timeout=180):
    if not argv:
        return False
    try:
        r = subprocess.run(argv, capture_output=True, text=True, timeout=timeout)
        return r.returncode == 0
    except Exception:
        return False


def notify(cfg, text):
    if cfg.get("notify_cmd"):
        run_argv(list(cfg["notify_cmd"]) + [text], timeout=60)


def now_iso():
    return time.strftime("%Y-%m-%dT%H:%M:%S%z")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--config", required=True)
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--status", action="store_true")
    o = ap.parse_args()
    cfg = load_json(o.config, None)
    if not isinstance(cfg, dict):
        print("bad config"); return 2
    state_path = cfg.get("state_path") or "state.json"
    state = load_json(state_path, {})
    if not isinstance(state, dict):
        state = {}
    state.setdefault("placed", {}); state.setdefault("counted", {})
    state.setdefault("fail_streak", 0); state.setdefault("fail_buffer", [])
    state.setdefault("bad_count", 0); state.setdefault("notified", {})
    state.setdefault("last_run", None)

    if o.status:
        stopped = os.path.exists(cfg["stop_path"]) if cfg.get("stop_path") else False
        reason = None
        if stopped:
            try:
                reason = open(cfg["stop_path"], encoding="utf-8").read().strip() or None
            except OSError:
                pass
        print(json.dumps({"pending": len(read_lines(cfg["pending_path"])) if cfg.get("pending_path") else 0,
                          "stopped": stopped, "reason": reason, "last_run": state.get("last_run")}))
        return 0

    lock_fd = try_lock(state_path + ".lock")
    if lock_fd is None:
        print(json.dumps({"ok": False, "reason": "state_lock_busy"})); return 0
    try:
        return run_round(cfg, state, o.dry_run, state_path, lock_fd)
    finally:
        unlock(lock_fd, state_path + ".lock")


def run_round(cfg, state, dry, state_path, lock_fd):
    skipped, placed = [], {}
    done = fail = 0
    inflight = {}
    disk_gib = None
    log = {}

    def finish(code=0, save=True):
        state["last_run"] = now_iso()
        log.update({"time": state["last_run"], "inflight": inflight, "placed": placed,
                    "skipped": skipped, "completed": done, "failed": fail, "disk_gib": disk_gib})
        if cfg.get("log_path") and not dry:
            try:
                with open(cfg["log_path"], "a", encoding="utf-8") as f:
                    f.write(json.dumps(log, ensure_ascii=False) + "\n")
            except OSError:
                pass
        if save and not dry:
            try:
                atomic_write(state_path, json.dumps(state, ensure_ascii=False, indent=1) + "\n")
            except OSError:
                pass
        print(json.dumps(log, ensure_ascii=False))
        return code

    if cfg.get("stop_path") and os.path.exists(cfg["stop_path"]):
        return 0  # 什麼都不做

    if cfg.get("harvest_cmd") and not dry and not run_argv(cfg["harvest_cmd"]):
        skipped.append("harvest_failed")

    # 4. 失敗率：只算自己放過、未算過的件；新交件不足樣本就併入緩衝。
    for short in list(state["placed"]):
        if short in state["counted"]:
            continue
        p = os.path.join(cfg.get("results_dir", ""), short + ".impl.json")
        data = load_json(p, None)
        if not isinstance(data, dict) or not data.get("status") or data["status"] in NON_TERMINAL:
            continue
        ok = data["status"] in ("committed", "no_op")
        state["counted"][short] = ok
        state["fail_buffer"].append(ok)
        if ok:
            done += 1
        else:
            fail += 1
    if len(state["fail_buffer"]) >= cfg.get("fail_min_samples", 5):
        buf, state["fail_buffer"] = state["fail_buffer"], []
        ratio = (sum(1 for x in buf if not x) / len(buf)) if buf else 0
        if ratio > cfg.get("fail_ratio", 0.3):
            state["fail_streak"] += 1
        else:
            state["fail_streak"] = 0
        if state["fail_streak"] >= 2 and not dry:
            atomic_write(cfg["stop_path"], "fail_ratio\n"); notify(cfg, f"fail_ratio {ratio:.2f} twice")
            skipped.append("fail_ratio_stop"); return finish(save=True)
        if state["fail_streak"] >= 2:
            skipped.append("fail_ratio_stop_dry"); return finish(save=False)
    # 5. bad_path 多出自己放過的件。
    bad_lines = read_lines(cfg["bad_path"]) if cfg.get("bad_path") else []
    new_bad = bad_lines[state.get("bad_count", 0):] if len(bad_lines) > state.get("bad_count", 0) else []
    if new_bad and any((ln.split() or [""])[0] in state["placed"] for ln in new_bad) and not dry:
        atomic_write(cfg["stop_path"], "own_job_in_bad\n"); notify(cfg, "own job in bad list")
        skipped.append("bad_stop"); state["bad_count"] = len(bad_lines); return finish(save=True)
    if new_bad and any((ln.split() or [""])[0] in state["placed"] for ln in new_bad):
        skipped.append("bad_stop_dry"); return finish(save=False)
    state["bad_count"] = len(bad_lines)

    # 6. 磁碟與待放空（通知一次，解除後清除旗標）。
    disk_path = cfg.get("disk_path") or (os.path.dirname(os.path.abspath(cfg["pending_path"])) if cfg.get("pending_path") else ".")
    try:
        disk_gib = round(shutil.disk_usage(disk_path).free / (1024 ** 3), 1)
    except OSError:
        disk_gib = None
    pending = read_lines(cfg["pending_path"]) if cfg.get("pending_path") else []
    if disk_gib is not None and disk_gib < cfg.get("disk_min_gib", 1000):
        if not state["notified"].get("disk"):
            notify(cfg, f"disk low: {disk_gib} GiB"); state["notified"]["disk"] = True
        skipped.append("disk_low"); return finish()
    state["notified"].pop("disk", None)
    if not pending:
        if not state["notified"].get("empty"):
            notify(cfg, "pending empty"); state["notified"]["empty"] = True
        skipped.append("pending_empty"); return finish()
    state["notified"].pop("empty", None)

    # 7. gauge 讀數。
    try:
        req = urllib.request.Request(cfg["gauge_url"], headers={"Accept": "application/json"})
        with urllib.request.urlopen(req, timeout=10) as r:
            g = json.load(r)
        if int(time.time() * 1000) - int(g["generated_at_ms"]) > STALE_MS:
            raise ValueError("stale")
        backends = {b["id"]: b for b in g["infrastructure"]["gateway_slots"]["backends"]}
    except Exception:
        skipped.append("gauge_unavailable"); return finish()
    for eng, bid in (cfg.get("gauge_ids") or {}).items():
        if bid in backends:
            inflight[eng] = backends[bid].get("in_flight", 0)
    # 8. 依原順序挑件。
    queue_lines = read_lines(cfg["queue_path"]) if cfg.get("queue_path") else []
    q_counts, q_shorts = {}, set()
    for ln in queue_lines:
        f = ln.split()
        if len(f) >= 5:
            q_shorts.add(f[0]); q_counts[f[4]] = q_counts.get(f[4], 0) + 1
    remaining = {e: max(0, cfg.get("engine_max", {}).get(e, 0) - inflight.get(e, 0) - q_counts.get(e, 0))
                 for e in ENGINES if e in (cfg.get("low_water") or {})}
    batch_left = cfg.get("batch_max", 30)
    chosen, drop_idx, bad_idx = [], set(), []
    for i, ln in enumerate(pending):
        if batch_left <= 0:
            break
        f = ln.split()
        eng = f[4] if len(f) >= 5 else None
        bid = (cfg.get("gauge_ids") or {}).get(eng or "")
        b = backends.get(bid) if bid else None
        if not b or eng not in ENGINES or eng not in remaining or remaining[eng] <= 0:
            continue
        if not (b.get("in_flight", 0) < cfg["low_water"][eng] and b.get("queued", 0) == 0):
            continue
        if len(f) != 7 or not HEX40.match(f[2]) or not os.path.exists(os.path.join(cfg["briefs_src_dir"], f[0] + ".md")):
            bad_idx.append(i); skipped.append(f"bad_format:{f[0] if f else '?'}"); continue
        if f[0] in q_shorts or glob.glob(os.path.join(cfg.get("results_dir", ""), f[0] + ".*")):
            drop_idx.add(i); skipped.append(f"duplicate:{f[0]}"); continue
        chosen.append((i, f)); remaining[eng] -= 1; batch_left -= 1
    if bad_idx and not dry:
        with open(cfg["pending_path"] + ".bad", "a", encoding="utf-8") as bf:
            for i in bad_idx:
                bf.write(pending[i] + "\n")
        notify(cfg, "bad format rows moved to pending.bad")
    drop_idx.update(i for i, _ in chosen)
    drop_idx.update(bad_idx)
    if not chosen:
        if drop_idx and not dry:  # 只對掉重複 / 搬走格式錯誤的列，仍要改待放清單
            atomic_write(cfg["pending_path"], "".join(ln + "\n" for j, ln in enumerate(pending) if j not in drop_idx))
        skipped.append("nothing_to_place"); return finish()
    if dry:
        print(json.dumps({"dry_run": True, "would_place": [[f[0], f[4]] for _, f in chosen]}))
        return finish(save=False)
    # 10. queue 鎖 → 複製任務書 → 寫補位清單 → 改待放清單。
    qfd = try_lock(cfg["queue_lock_path"], timeout=60) if cfg.get("queue_lock_path") else None
    if cfg.get("queue_lock_path") and qfd is None:
        skipped.append("queue_lock_busy"); return finish()
    try:
        for _, f in chosen:
            shutil.copyfile(os.path.join(cfg["briefs_src_dir"], f[0] + ".md"),
                            os.path.join(cfg["briefs_dst_dir"], f[0] + ".md"))
        atomic_write(cfg["queue_path"], "\n".join(queue_lines + [pending[i] for i, _ in chosen]) + "\n")
        atomic_write(cfg["pending_path"], "".join(ln + "\n" for j, ln in enumerate(pending) if j not in drop_idx))
    finally:
        if qfd is not None:
            unlock(qfd, cfg["queue_lock_path"])
    for _, f in chosen:
        state["placed"][f[0]] = f[4]; placed[f[4]] = placed.get(f[4], 0) + 1
    if cfg.get("filler_cmd"):
        run_argv(cfg["filler_cmd"])
    return finish()


if __name__ == "__main__":
    sys.exit(main())
