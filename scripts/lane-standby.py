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
import argparse, datetime, fcntl, glob, hashlib, json, os, re, shutil, subprocess, sys, time, urllib.request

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
        f.flush(); os.fsync(f.fileno())
    os.replace(tmp, path)
    # 換檔後 fsync 目錄，讓 rename 本身落盤（崩潰後 queue/pending 不消失）。
    try:
        dfd = os.open(d, os.O_DIRECTORY)
        try: os.fsync(dfd)
        finally: os.close(dfd)
    except OSError:
        pass


def try_lock(path, timeout=0):
    """fcntl.flock 排他鎖；鎖檔建好後永不刪除、永不被 os.replace 換走，
    故 flock 始終作用在同一 inode。回傳 fd 或 None。

    queue 寫入協定：本 repo 唯一 queue 寫入者是 lane-standby 本身，
    一律先取 queue_lock_path 穩定鎖檔再讀寫 queue；任何外部寫入者
    也必須走同一 queue_lock_path，不得直接改 queue 檔。"""
    try:
        os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
        fd = os.open(path, os.O_CREAT | os.O_RDWR, 0o644)
    except OSError:
        return None
    deadline = time.time() + timeout
    while True:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return fd
        except OSError:
            if time.time() >= deadline:
                os.close(fd); return None
            time.sleep(0.1)


def unlock(fd, path=None):
    if fd is not None:
        try: fcntl.flock(fd, fcntl.LOCK_UN)
        except OSError: pass
        try: os.close(fd)
        except OSError: pass


def run_argv(argv, timeout=180):
    """回傳 (rc, 錯誤最後一行或 None)。"""
    if not argv:
        return (None, None)
    try:
        r = subprocess.run(argv, capture_output=True, text=True, timeout=timeout)
        err = (r.stderr or r.stdout or "").strip().splitlines()
        return (r.returncode, err[-1] if err else None)
    except Exception as e:
        return (None, str(e))


def notify(cfg, text):
    if cfg.get("notify_cmd"):
        return run_argv(list(cfg["notify_cmd"]) + [text], timeout=60)
    return (0, None)


def parse_iso(s):
    if not isinstance(s, str):
        return None
    try:
        dt = datetime.datetime.fromisoformat(s.replace("Z", "+00:00"))
    except ValueError:
        return None
    return dt if dt.tzinfo is not None else None


def pause_windows(cfg, eng):
    """回傳 (windows, invalid)；windows=[(start,end)]。"""
    raw = (cfg.get("engine_paused") or {}).get(eng)
    if raw is None:
        return ([], False)
    if not isinstance(raw, list):
        return ([], True)
    wins = []
    for w in raw:
        if not isinstance(w, (list, tuple)) or len(w) != 2:
            return ([], True)
        a, b = parse_iso(w[0]), parse_iso(w[1])
        if not a or not b or b <= a:
            return ([], True)
        wins.append((a, b))
    return (wins, False)


def pause_info(cfg, eng, now_dt, backends):
    """(paused, until_iso_or_None, invalid, reason)。"""
    wins, invalid = pause_windows(cfg, eng)
    if invalid:
        return (True, None, True, f"pause_invalid:{eng}")
    if True:
        bid = (cfg.get("gauge_ids") or {}).get(eng)
        b = backends.get(bid) if bid else None
        if not b:
            return (True, None, False, f"paused:{eng}:backend_missing")
        if b.get("state", "up") != "up":
            return (True, None, False, f"paused:{eng}:backend_not_up")
    lead = datetime.timedelta(minutes=cfg.get("pause_lead_min", 15))
    for a, b in wins:
        if a - lead <= now_dt < b:
            return (True, b.isoformat(), False, f"停收到 {b.isoformat()}")
    return (False, None, False, None)


def is_paused_during(cfg, eng, placed_at_s, end_dt):
    if not placed_at_s:
        return False
    placed = parse_iso(placed_at_s)
    if not placed or not end_dt:
        return False
    wins, invalid = pause_windows(cfg, eng)
    return not invalid and any(placed < a and a <= end_dt < b for a, b in wins)


def now_iso():
    return time.strftime("%Y-%m-%dT%H:%M:%S%z")


def reconcile_intents(state, state_path, pending_path=None):
    """崩潰補登：只以 state 的持久化意圖清單補登 placed，絕不以 queue
    現有列推論擁有權（queue 列可能已被消費者移除、或屬其他 producer）。
    意圖清單空時完全不碰任何檔案。回傳是否寫了 state。

    queue/pending 寫入間崩潰補登：對每個意圖短名同時從 pending 移除
    對應列（atomic_write）；寫不下時（OSError）保留 pending 列、意圖
    保留待下次補登，不得宣告完成——故 pending 寫回在存 state 前完成，
    失敗直接拋出、不動 state。補登完成（pending 已清＋state 已存）後
    意圖清單才清空。"""
    intents = state.get("intents") or []
    if not intents:
        return False
    shorts = {it["short"] for it in intents if isinstance(it, dict) and it.get("short")}
    if pending_path and shorts:
        lines = read_lines(pending_path)
        remaining = [ln for ln in lines if (ln.split() or [""])[0] not in shorts]
        if len(remaining) != len(lines):
            atomic_write(pending_path, "".join(ln + "\n" for ln in remaining))
    for it in intents:
        if isinstance(it, dict) and it.get("short") and it["short"] not in state.setdefault("placed", {}):
            state["placed"][it["short"]] = {"engine": it.get("engine"), "placed_at": it.get("placed_at") or now_iso()}
    state["intents"] = []
    atomic_write(state_path, json.dumps(state, ensure_ascii=False, indent=1) + "\n")
    return True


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
    state.setdefault("intents", []); state.setdefault("last_run", None)

    if o.status:
        stopped = os.path.exists(cfg["stop_path"]) if cfg.get("stop_path") else False
        reason = None
        if stopped:
            try:
                reason = open(cfg["stop_path"], encoding="utf-8").read().strip() or None
            except OSError:
                pass
        now_dt = datetime.datetime.now(datetime.timezone.utc).astimezone()
        backends = {}
        if cfg.get("gauge_url"):
            try:
                req = urllib.request.Request(cfg["gauge_url"], headers={"Accept": "application/json"})
                with urllib.request.urlopen(req, timeout=10) as r:
                    g = json.load(r)
                backends = {b["id"]: b for b in g["infrastructure"]["gateway_slots"]["backends"]}
            except Exception:
                pass
        paused = {}
        for eng in sorted(set(ENGINES) & set((cfg.get("gauge_ids") or {})) | set(cfg.get("engine_paused") or {})):
            p, until, inv, _rsn = pause_info(cfg, eng, now_dt, backends)
            paused[eng] = {"paused": p, "until": until, "invalid": inv}
        print(json.dumps({"pending": len(read_lines(cfg["pending_path"])) if cfg.get("pending_path") else 0,
                          "stopped": stopped, "reason": reason, "last_run": state.get("last_run"),
                          "paused": paused}, ensure_ascii=False))
        return 0

    if o.dry_run:
        return run_round(cfg, state, True, state_path, None)
    # 零副作用快退：停止檔存在或 pending 空時，不建鎖檔/狀態/日誌、不跑 harvest。
    # 例外：有未補登意圖時在 state 鎖內補登——先取鎖、鎖內重新讀 state
    # 再補登、鎖內存檔並釋鎖；取不到鎖時不補登直接退出。禁止用鎖外舊
    # state 快照覆寫。補登路徑不跑 harvest、不建 queue 鎖。
    fast_exit = (cfg.get("stop_path") and os.path.exists(cfg["stop_path"])) or \
        (cfg.get("pending_path") and not read_lines(cfg["pending_path"]))
    if fast_exit:
        if not state.get("intents"):
            return 0
        lock_fd = try_lock(state_path + ".lock")
        if lock_fd is None:
            return 0
        try:
            fresh = load_json(state_path, {})
            if not isinstance(fresh, dict):
                fresh = {}
            fresh.setdefault("placed", {}); fresh.setdefault("counted", {})
            fresh.setdefault("fail_streak", 0); fresh.setdefault("fail_buffer", [])
            fresh.setdefault("bad_count", 0); fresh.setdefault("notified", {})
            fresh.setdefault("intents", []); fresh.setdefault("last_run", None)
            if fresh.get("intents"):
                try:
                    reconcile_intents(fresh, state_path, pending_path=cfg.get("pending_path"))
                except OSError:
                    return 1
            return 0
        finally:
            unlock(lock_fd, state_path + ".lock")
    lock_fd = try_lock(state_path + ".lock")
    if lock_fd is None:
        print(json.dumps({"ok": False, "reason": "state_lock_busy"})); return 0
    try:
        # 鎖內重新讀 state：補登與後續寫入不得用鎖外舊快照覆寫。
        fresh = load_json(state_path, {})
        if isinstance(fresh, dict):
            for k, dflt in (("placed", {}), ("counted", {}), ("fail_streak", 0),
                            ("fail_buffer", []), ("bad_count", 0), ("notified", {}),
                            ("intents", []), ("last_run", None)):
                fresh.setdefault(k, dflt)
            state = fresh
        return run_round(cfg, state, o.dry_run, state_path, lock_fd)
    finally:
        unlock(lock_fd, state_path + ".lock")


def run_round(cfg, state, dry, state_path, lock_fd):
    skipped, placed = [], {}
    done = fail = 0
    inflight = {}
    disk_gib = None
    log = {}
    errors = []
    now_dt = datetime.datetime.now(datetime.timezone.utc).astimezone()

    # 崩潰補登：只以持久化意圖清單補登 placed（放件前已落盤），
    # 絕不以 queue 現有列推論擁有權。
    pending_emptied_by_reconcile = False
    if not dry:
        state.setdefault("intents", [])
        pending_before = read_lines(cfg["pending_path"]) if cfg.get("pending_path") else []
        try:
            reconcile_intents(state, state_path, pending_path=cfg.get("pending_path"))
        except OSError as e:
            errors.append({"cmd": "intent_reconcile", "rc": None, "error": str(e)})
            return finish(save=False)
        # 補登可能已移除 pending 列；重讀後若有移除且已空，不得跑完整輪。
        if pending_before and cfg.get("pending_path"):
            pending_after = read_lines(cfg["pending_path"])
            pending_emptied_by_reconcile = len(pending_after) < len(pending_before) and not pending_after

    def persist_flag(key):
        """通知去重旗標先落盤再通知；寫入失敗回 False，呼叫端不得通知/宣告成功。"""
        state["notified"][key] = True
        try:
            atomic_write(state_path, json.dumps(state, ensure_ascii=False, indent=1) + "\n")
        except OSError as e:
            errors.append({"cmd": "state_save", "rc": None, "error": str(e)})
            return False
        return True

    def record(cmd_name, res):
        rc, err = res
        if rc != 0:
            errors.append({"cmd": cmd_name, "rc": rc, "error": err})

    def do_notify(text):
        if dry:
            return
        record("notify_cmd", notify(cfg, text))

    def check_low(remaining_lines):
        if dry:
            return
        thr = cfg.get("pending_low", cfg.get("batch_max", 30))
        n = len(remaining_lines)
        if n >= thr or n == 0:
            state["notified"].pop("pending_low", None); return
        if state["notified"].get("pending_low"):
            return
        if not persist_flag("pending_low"):
            return
        counts = {}
        for ln in remaining_lines:
            f = ln.split()
            if len(f) >= 5:
                counts[f[4]] = counts.get(f[4], 0) + 1
        detail = ", ".join(f"{e}:{counts.get(e, 0)}" for e in ENGINES if e in (cfg.get("gauge_ids") or {}) or e in counts)
        do_notify(f"待放剩 {n} 件 {detail}".rstrip())

    def finish(code=0, save=True):
        state["last_run"] = now_iso()
        log.update({"time": state["last_run"], "inflight": inflight, "placed": placed,
                    "skipped": skipped, "completed": done, "failed": fail, "disk_gib": disk_gib,
                    "errors": errors})
        if cfg.get("log_path") and not dry:
            try:
                with open(cfg["log_path"], "a", encoding="utf-8") as f:
                    f.write(json.dumps(log, ensure_ascii=False) + "\n")
            except OSError:
                pass
        if save and not dry:
            try:
                atomic_write(state_path, json.dumps(state, ensure_ascii=False, indent=1) + "\n")
            except OSError as e:
                # 狀態（含通知去重旗標）沒存下：不得靜默宣告成功。
                log["errors"] = errors + [{"cmd": "state_save", "rc": None, "error": str(e)}]
                print(json.dumps(log, ensure_ascii=False))
                return 1
        print(json.dumps(log, ensure_ascii=False))
        return code

    if pending_emptied_by_reconcile:
        return finish()

    if cfg.get("stop_path") and os.path.exists(cfg["stop_path"]):
        return 0  # 什麼都不做

    if cfg.get("harvest_cmd") and not dry:
        res = run_argv(cfg["harvest_cmd"])
        record("harvest_cmd", res)
        if res[0] != 0:
            skipped.append("harvest_failed")

    # 4. 失敗率：只算自己放過、未算過的件；新交件不足樣本就併入緩衝。
    for short in list(state["placed"]):
        if short in state["counted"]:
            continue
        pv = state["placed"].get(short)
        peng = pv.get("engine") if isinstance(pv, dict) else pv
        pplaced = pv.get("placed_at") if isinstance(pv, dict) else None
        p = os.path.join(cfg.get("results_dir", ""), short + ".impl.json")
        data = load_json(p, None)
        if not isinstance(data, dict) or not data.get("status") or data["status"] in NON_TERMINAL:
            continue
        ok = data["status"] in ("committed", "no_op")
        if not ok and peng in (cfg.get("engine_paused") or {}) and pplaced:
            end_dt = None
            for k in ("ended_at", "finish_at", "finished_at", "end_time", "completed_at", "time", "timestamp"):
                end_dt = parse_iso(data.get(k))
                if end_dt: break
            if not end_dt:
                try: end_dt = datetime.datetime.fromtimestamp(os.path.getmtime(p), tz=datetime.timezone.utc)
                except OSError: end_dt = None
            if is_paused_during(cfg, peng, pplaced, end_dt):
                state["counted"][short] = "replay"
                if not dry and cfg.get("pending_path"):
                    rp = cfg["pending_path"] + ".replay"
                    existing = read_lines(rp)
                    if short not in existing:
                        with open(rp, "a", encoding="utf-8") as rf: rf.write(short + "\n")
                continue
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
            atomic_write(cfg["stop_path"], "fail_ratio\n"); do_notify(f"fail_ratio {ratio:.2f} twice")
            skipped.append("fail_ratio_stop"); return finish(save=True)
        if state["fail_streak"] >= 2:
            skipped.append("fail_ratio_stop_dry"); return finish(save=False)
    # 5. bad_path 多出自己放過的件。
    bad_lines = read_lines(cfg["bad_path"]) if cfg.get("bad_path") else []
    new_bad = bad_lines[state.get("bad_count", 0):] if len(bad_lines) > state.get("bad_count", 0) else []
    if new_bad and any((ln.split() or [""])[0] in state["placed"] for ln in new_bad) and not dry:
        atomic_write(cfg["stop_path"], "own_job_in_bad\n"); do_notify("own job in bad list")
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
    if disk_gib is None:
        skipped.append("disk_unreadable"); return finish()
    pending = read_lines(cfg["pending_path"]) if cfg.get("pending_path") else []
    if disk_gib < cfg.get("disk_min_gib", 1000):
        if not state["notified"].get("disk") and persist_flag("disk"):
            do_notify(f"disk low: {disk_gib} GiB")
        skipped.append("disk_low"); return finish()
    state["notified"].pop("disk", None)
    if not pending:
        if not state["notified"].get("empty") and persist_flag("empty"):
            do_notify("pending empty")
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
    def select(pend, qlines):
        q_counts, q_shorts = {}, set()
        for ln in qlines:
            f = ln.split()
            if len(f) >= 5:
                q_shorts.add(f[0]); q_counts[f[4]] = q_counts.get(f[4], 0) + 1
        remaining = {e: max(0, cfg.get("engine_max", {}).get(e, 0) - inflight.get(e, 0) - q_counts.get(e, 0))
                     for e in ENGINES if e in (cfg.get("low_water") or {})}
        batch_left = cfg.get("batch_max", 30)
        chosen, drop_idx, bad_idx = [], set(), []
        chosen_shorts = set()
        seen_pause = set()
        for i, ln in enumerate(pend):
            if batch_left <= 0:
                break
            f = ln.split()
            eng = f[4] if len(f) >= 5 else None
            if len(f) != 7 or eng not in ENGINES or not HEX40.match(f[2] or "") \
               or not os.path.exists(os.path.join(cfg["briefs_src_dir"], (f[0] if f else "") + ".md")):
                bad_idx.append(i); skipped.append(f"bad_format:{f[0] if f else '?'}"); continue
            if f[0] in q_shorts or f[0] in chosen_shorts or glob.glob(os.path.join(cfg.get("results_dir", ""), f[0] + ".*")):
                drop_idx.add(i); skipped.append(f"duplicate:{f[0]}"); continue
            paused, until, invalid, reason = pause_info(cfg, eng, now_dt, backends)
            if paused:
                if reason not in seen_pause:
                    seen_pause.add(reason); skipped.append(reason)
                if invalid and not dry and not state["notified"].get(f"pause_bad:{eng}"):
                    if persist_flag(f"pause_bad:{eng}"):
                        do_notify(f"engine_paused invalid for {eng}")
                elif not invalid:
                    state["notified"].pop(f"pause_bad:{eng}", None)
                continue
            bid = (cfg.get("gauge_ids") or {}).get(eng or "")
            b = backends.get(bid) if bid else None
            if not b or eng not in remaining or remaining[eng] <= 0:
                continue
            if not (b.get("in_flight", 0) < cfg["low_water"][eng] and b.get("queued", 0) == 0):
                continue
            chosen.append((i, f)); chosen_shorts.add(f[0]); remaining[eng] -= 1; batch_left -= 1
        return chosen, drop_idx, bad_idx

    # 8. 拿 queue 鎖後重新讀 pending/queue 再挑件（dry-run 不建鎖檔）。
    qfd = None
    if not dry and cfg.get("queue_lock_path"):
        qfd = try_lock(cfg["queue_lock_path"], timeout=cfg.get("queue_lock_timeout", 60))
        if qfd is None:
            skipped.append("queue_lock_busy"); return finish()
    try:
        pend = read_lines(cfg["pending_path"]) if not dry and cfg.get("pending_path") else pending
        qlines = read_lines(cfg["queue_path"]) if not dry and cfg.get("queue_path") else []
        if dry:
            qlines = read_lines(cfg["queue_path"]) if cfg.get("queue_path") else []
        chosen, drop_idx, bad_idx = select(pend, qlines)
        bad_retained = False
        if bad_idx and not dry:
            # 可回復搬移：先 append 到 .bad 並 fsync，再存去重旗標；
            # 旗標存失敗時不得移除 pending 列（pending 移除只在下方
            # pending 寫回路徑，且 .bad append 成功後才算數）。
            # 重跑時以 .bad 內容比對：已在 .bad 中的列不重複 append/通知，
            # 旗標（批次內容雜湊）只作加速提示，不單獨抑制。
            bad_rows = [pend[i] for i in bad_idx]
            seen_bad = set(read_lines(cfg["pending_path"] + ".bad"))
            fresh = []
            for r in bad_rows:
                if r not in seen_bad:
                    fresh.append(r); seen_bad.add(r)  # 批次內相同列只 append 一次
            bkey = "bad_moved:" + hashlib.sha256("\n".join(bad_rows).encode()).hexdigest()
            if fresh:
                try:
                    with open(cfg["pending_path"] + ".bad", "a", encoding="utf-8") as bf:
                        for row in fresh: bf.write(row + "\n")
                        bf.flush(); os.fsync(bf.fileno())
                except OSError as e:
                    errors.append({"cmd": "bad_append", "rc": None, "error": str(e)})
                    bad_retained = True  # append 失敗：保留 pending 列
                else:
                    if persist_flag(bkey):
                        do_notify("bad format rows moved to pending.bad")
                    else:
                        bad_retained = True  # 旗標存失敗：不得移除 pending 列
            elif not state["notified"].get(bkey):
                # 已在 .bad 中：不重複 append/通知，旗標僅補記；旗標存
                # 失敗時不得移除 pending 列（errors 已由 persist_flag 記錄）。
                if not persist_flag(bkey):
                    bad_retained = True
        drop_idx.update(i for i, _ in chosen)
        if not bad_retained:
            drop_idx.update(bad_idx)
        remaining_lines = [ln for j, ln in enumerate(pend) if j not in drop_idx]
        if not chosen:
            if drop_idx and not dry:
                atomic_write(cfg["pending_path"], "".join(ln + "\n" for ln in remaining_lines))
            skipped.append("nothing_to_place"); check_low(remaining_lines); return finish()
        if dry:
            print(json.dumps({"dry_run": True, "would_place": [[f[0], f[4]] for _, f in chosen]}))
            return finish(save=False)
        # 放件前先把意圖（短名、引擎）以 atomic_write 寫入 state；寫不下
        # 不得放件。queue/pending 落盤後再把意圖轉 placed 並存檔。
        state["intents"] = [{"short": f[0], "engine": f[4], "placed_at": now_iso()}
                             for _, f in chosen]
        try:
            atomic_write(state_path, json.dumps(state, ensure_ascii=False, indent=1) + "\n")
        except OSError as e:
            errors.append({"cmd": "intent_save", "rc": None, "error": str(e)})
            state["intents"] = []  # 意圖未落盤：不留未放件的意圖
            return finish()
        for _, f in chosen:
            shutil.copyfile(os.path.join(cfg["briefs_src_dir"], f[0] + ".md"),
                            os.path.join(cfg["briefs_dst_dir"], f[0] + ".md"))
        atomic_write(cfg["queue_path"], "\n".join(qlines + [pend[i] for i, _ in chosen]) + "\n")
        atomic_write(cfg["pending_path"], "".join(ln + "\n" for ln in remaining_lines))
        # 僅測試用停頓點：queue/pending 已落盤、placed 未存時停住，
        # 供 SIGKILL 崩潰窗口 probe 抓取。LANE_STANDBY_PAUSE_AFTER_QUEUE=秒數
        if os.environ.get("LANE_STANDBY_PAUSE_AFTER_QUEUE"):
            try: time.sleep(float(os.environ["LANE_STANDBY_PAUSE_AFTER_QUEUE"]))
            except ValueError: pass
        for _, f in chosen:
            state["placed"][f[0]] = {"engine": f[4], "placed_at": now_iso()}
        state["intents"] = []
        try:
            atomic_write(state_path, json.dumps(state, ensure_ascii=False, indent=1) + "\n")
        except OSError as e:
            errors.append({"cmd": "state_save", "rc": None, "error": str(e)})
    finally:
        if qfd is not None:
            unlock(qfd, cfg["queue_lock_path"])
    for _, f in chosen:
        placed[f[4]] = placed.get(f[4], 0) + 1
    if cfg.get("filler_cmd"):
        record("filler_cmd", run_argv(cfg["filler_cmd"]))
    check_low(remaining_lines)
    return finish()


if __name__ == "__main__":
    sys.exit(main())
