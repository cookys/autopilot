#!/usr/bin/env python3
"""lane-refill.py：每 3 分鐘跑一次。補位清單剩不到約 30 分鐘的量，就自動排兩種件，不經過任何席位的主線：
  一、做好了、還沒有別家審過的，排初審；二、初審退回要修的，排重修。
只認經補位程式派出去的件（.sent 裡有列）。同一件第二次再被退、審了兩次都沒結論、改了兩次都沒交，就停，把原因記進 ledger。
不排：守門產品碼、root 工具、登入和換池相關的檔，還有單的內容、遊戲倉庫。不刪任何東西、不推送、不執行件裡的東西。
用法：lane-refill.py 設定檔 [--dry]。--dry 只印會排什麼。
"""
import collections
import fcntl
import glob
import json
import os
import re
import shutil
import subprocess
import sys
import time

NAME = re.compile(r"^[a-z0-9][a-z0-9-]{1,60}$")
HEX = re.compile(r"^[0-9a-f]{40}$")
MARK = {"autopilot": "scripts/dispatch-hetero.sh", "hangar": "bin/root-helpers", "fleet": "courier/Cargo.toml"}
NOISE = re.compile(r"^platforms/|/(review|triage)-\d+/")
# 這些檔只由人排，不自動派
HANDS_OFF = re.compile(r"^hooks/(?!tests/)(?!.*\.test\.)|root-help|hangar-root|sudoers|credential|login|token|switch-pool|seat-switch|\.githooks/|leak-guard", re.I)
FAMILY = (("glimmer", "glimmer"), ("glm", "glm"), ("a3b", "qwen"), ("27b", "qwen"), ("qwen", "qwen"))
ENGINES = {"glimmer": "glimmer", "a3b": "qwen", "27b": "qwen", "glm": "glm"}
NOTIFY = [os.environ.get("LANE_REFILL_FLEET", shutil.which("fleet") or "fleet"), "send", "cookys/cookys-ctl/pm--claude"]
SHARE = {"a3b": 30, "glimmer": 39, "glm": 14, "27b": 8}  # 各引擎路數，照比例分


def family(text):
    """模型名稱對到哪一家。認不得或對到兩家都回空字串，不猜。"""
    hit = {f for k, f in FAMILY if k in (text or "").lower()}
    return hit.pop() if len(hit) == 1 else ""


def git_rc(c, *a):
    """回 (returncode, stdout)；讀失敗由呼叫端記 lost，不當空結果略過。"""
    r = subprocess.run(["git", "--no-optional-locks", "-C", c, *a], capture_output=True, text=True, errors="replace",
                       stdin=subprocess.DEVNULL, timeout=600)
    return r.returncode, r.stdout.strip() if r.returncode == 0 else ""


def git(c, *a, ok=False):
    r = subprocess.run(["git", "--no-optional-locks", "-C", c, *a], capture_output=True, text=True, errors="replace",
                       stdin=subprocess.DEVNULL, timeout=600)
    if ok and r.returncode:
        raise RuntimeError(f"git {a[0]} 失敗：{r.stderr.strip()[-200:]}")
    return r.stdout.strip() if r.returncode == 0 else ""


def read_rows(cfg):
    """派過的和排隊中的：{短名: {clone, base, eng, at, live}}。"""
    out = {}
    for path, live in ((cfg["queue"] + ".sent", False), (cfg["queue"], True)):
        if not os.path.exists(path):
            continue
        with open(path, errors="replace") as f:
            for line in f:
                p = line.split()
                k = next((i for i, x in enumerate(p) if HEX.match(x)), 0)
                if k < 2 or not NAME.match(p[k - 2]):
                    continue
                eng = p[k + 2] if live else p[2]
                out[p[k - 2]] = dict(clone=p[k - 1], base=p[k], eng=eng, at=time.time() if live else float(p[0]), live=live)
    return out


def finished(cfg, s, row, now):
    """這件有沒有跑完。還在跑或排隊回 False；超過三小時沒結果當作沒了。"""
    if row["live"]:
        return False
    path = f"{cfg['runs']}/{s}.impl.json"
    if not os.path.lexists(path):  # 斷鏈 symlink 也算有檔，不走年齡放行
        return now - row["at"] > 3 * 3600  # 沒結果檔才用年齡；有檔但壞/不可讀不算完成
    try:
        with open(path) as f:
            return isinstance(json.load(f), dict)
    except (OSError, ValueError):
        return False


def author(cfg, s, row):
    """實際做的是哪一家。結果檔寫了模型就只認它；寫的認不得就回空字串（停派），沒寫才用派出去的引擎。"""
    try:
        with open(f"{cfg['runs']}/{s}.impl.json") as f:
            d = json.load(f)
    except (OSError, ValueError):
        d = {}
    real = next((str(d[k]) for k in ("effective_model", "served_model", "actual_model", "model") if d.get(k)), "")
    return family(real or row["eng"])


def verdict_ok(v):
    """審查檔要完整才算數：結論、測試列，退回要有問題列，可併要測試結束碼 0。"""
    if len(v) < 2 or v[0][0] != "VERDICT" or len(v[0]) < 2 or v[1][0] != "TEST" or len(v[1]) < 3 or not v[1][2].strip().isdigit():
        return False
    return {"SHIP": v[1][2].strip() == "0", "FIX": any(r[0] == "FINDING" and len(r) >= 4 for r in v[2:]), "DROP": True}.get(v[0][1], False)


def load_items(cfg, rows, now):
    """讀每一件跑完的成果分支。只讀。回 (成果, 倉庫不見的)。"""
    items, lost = {}, {}
    for s, r in rows.items():
        c = r["clone"]
        if now - r["at"] > cfg["since_h"] * 3600 or re.search(r"/clone-(tk|twg|rp)", c) or os.path.dirname(c) != cfg["clones"] or not finished(cfg, s, r, now):
            continue
        if not os.path.isdir(c + "/.git"):
            lost[s] = "倉庫不見了 " + os.path.basename(c)
            continue
        if os.path.realpath(c) != os.path.join(os.path.realpath(cfg["clones"]), os.path.basename(c)):
            lost[s] = "倉庫是連結，不讀 " + os.path.basename(c)
            continue
        rc, tip = git_rc(c, "rev-parse", "-q", "--verify", f"refs/heads/lane/{s}")
        if rc:
            lost[s] = "讀不到成果分支 " + os.path.basename(c)
            continue
        if tip == r["base"]:
            continue
        rc, raw = git_rc(c, "diff", "-z", "-M", "--name-status", r["base"], tip)
        if rc:
            lost[s] = "讀不到差異 " + os.path.basename(c)
            continue
        fields = raw.split("\0")
        files = []
        i = 0
        while i < len(fields):
            st, i = fields[i], i + 1
            if not st:
                continue
            if st[0] in "RC" and i + 1 < len(fields):  # 改名/複製：舊名新名都查守門
                files += [fields[i], fields[i + 1]]; i += 2
            elif i < len(fields):
                files.append(fields[i]); i += 1
        x = dict(s=s, clone=c, base=r["base"], tip=tip, files=files, fam=author(cfg, s, r))
        if s.startswith("rv-"):
            f = [y for y in files if "/review-" in y and y.endswith((".tsv", ".txt"))]
            v = [l.split("\t") for l in git(c, "show", f"{tip}:{f[0]}")[:9000].split("\n") if l.strip()][:12] if f else []
            x["review"] = v if verdict_ok(v) else []
        items[s] = x
    return items, lost


def decide(cfg, rows, items, now):
    """純判斷，回 (要排的, 停掉的原因)。要排的：(種類, 原件, 退回意見, 不能用的引擎家)。"""
    verdict, tried = {}, collections.defaultdict(list)
    by_tip = {x["tip"]: x for s, x in items.items() if not s.startswith("rv-")}
    for s, r in rows.items():
        tried[r["base"], s.startswith("rv-")].append(s)
        v = items.get(s, {}).get("review")
        w = by_tip.get(r["base"])
        if v and w and (not items[s]["fam"] or items[s]["fam"] == w["fam"]):
            continue  # 同一家審自己的，或看不出誰審的，不算數
        if v and (r["base"] not in verdict or verdict[r["base"]][0] < r["at"]):
            verdict[r["base"]] = (r["at"], v)
    todo, stop, done = [], {}, set()
    for s, x in items.items():
        real = [f for f in x["files"] if not NOISE.search(f)]
        if s.startswith("rv-") or not real or rows[s]["at"] < cfg["not_before"] or re.search(cfg["skip"], s):
            continue
        bad = next((f for f in x["files"] if HANDS_OFF.search(re.sub(r"^platforms/[^/]+/", "", f)) or "\n" in f), "")
        if bad:
            stop[s] = f"碰到只能由人排的檔 {bad!r}"
            continue
        v = verdict.get(x["tip"])
        kind = "審" if not v else "修" if v[1][0][1] == "FIX" else ""
        if not kind:
            continue
        names = tried[x["tip"], kind == "審"]
        if any(not finished(cfg, n, rows[n], now) for n in names):
            continue  # 正在審或正在改
        if kind == "修" and any(n in items for n in names):
            continue  # 已經有改好的下一版，由那一版接著走
        if len(names) >= 2:
            stop[s] = "審了兩次都沒有結論" if kind == "審" else "改了兩次都沒有交出成果"
            continue
        if kind == "修":
            n, y = 0, x
            while y:
                w = verdict.get(y["tip"])
                n += bool(w and w[1][0][1] == "FIX")
                y = by_tip.get(y["base"])
            if n >= 2:
                stop[s] = "第二次再被退回：" + (v[1][0][2] if len(v[1][0]) > 2 else "")[:120]
                continue
        if not x["fam"]:
            stop[s] = "看不出是哪家做的，不能配審查"
            continue
        if x["tip"] in done:
            continue  # 兩件交出同一個提交，只排一次
        done.add(x["tip"])
        todo.append((kind, x, v[1] if v else [], x["fam"] if kind == "審" else ""))
    def order(t):
        return t[0] != "審", rows[t[1]["s"]]["at"]
    todo = sorted(todo, key=order)
    return todo, stop


def pick(used, ban, parked):
    """照各引擎路數的比例分，避開作者那一家和停放中的引擎。"""
    c = [e for e in ENGINES if ENGINES[e] != ban and e not in parked]
    return min(c, key=lambda e: (used[e] + 1) / SHARE[e]) if c else ""


def need(rows, now):
    """30 分鐘的量：最近 30 分鐘派出幾件，最少 40、最多 90。"""
    return max(40, min(90, sum(1 for r in rows.values() if not r["live"] and now - r["at"] < 1800)))


def make_clone(cfg, repo, src, stamp):
    """開新倉庫，不借物件；在跑的倉庫一律不動。"""
    c = f"{cfg['clones']}/clone-rf{stamp}-{repo}"
    subprocess.run(["git", "clone", "-q", "--no-checkout", "--dissociate", src, c], check=True, stdin=subprocess.DEVNULL, timeout=900)
    git(c, "remote", "set-url", "origin", git(src, "remote", "get-url", "origin", ok=True), ok=True)
    git(c, "fetch", "-q", "origin", "develop", ok=True)
    dev = git(c, "rev-parse", "FETCH_HEAD", ok=True)
    git(c, "update-ref", "refs/remotes/origin/develop", dev, ok=True)
    git(c, "checkout", "-q", "--detach", dev, ok=True)
    return c, dev


def tell(cfg, state, msg, now):
    if now - state.get("told", 0) < 1800:
        return
    try:
        if subprocess.run([*cfg["notify_cmd"], msg], stdin=subprocess.DEVNULL, capture_output=True, timeout=60).returncode == 0:
            state["told"] = now
    except (OSError, subprocess.TimeoutExpired):
        pass


def save(cfg, state):
    tmp = cfg["ledger"] + ".state.new"
    with open(tmp, "w") as f:
        json.dump(state, f, ensure_ascii=False)
    os.replace(tmp, cfg["ledger"] + ".state")


def load_state(cfg):
    """沒有檔才算第一次；檔壞了就丟例外，由 failed 停用並通知，不當成空的。"""
    try:
        with open(cfg["ledger"] + ".state") as f:
            d = json.load(f)
    except FileNotFoundError:
        return {}
    if not isinstance(d, dict):
        raise ValueError("狀態檔不是物件")
    return d


def main(cfg):
    dry, now = "--dry" in sys.argv, time.time()
    if os.path.exists(cfg["off_file"]) and not dry:
        return
    if not dry:
        lock = open(cfg["ledger"] + ".lock", "a+")
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            if now - os.path.getmtime(lock.name) > 2700:  # 一輪最多 30 分鐘；更久就是卡住
                raise RuntimeError("鎖被占住超過 45 分鐘，補件沒有在跑")
            return
        os.utime(lock.name)
    state = load_state(cfg)
    free = shutil.disk_usage(cfg["mount"]).free >> 30
    rows = read_rows(cfg)
    if not dry:
        # 任務書寫好、清單還沒 append 就被停的孤兒：只清本程式產生的命名，不動其他檔
        for fn in os.listdir(cfg["briefs"]):
            stem = fn[:-3] if fn.endswith(".md") else ""
            if stem and stem not in rows and re.fullmatch(r"(?:rv-)?[A-Za-z0-9_][A-Za-z0-9_-]*-r[2-9]-\d{4}", stem):
                try:
                    os.remove(f"{cfg['briefs']}/{fn}")
                except OSError:
                    pass
    with open(cfg["queue"], errors="replace") as f:  # 磁碟不夠編譯時，編譯件派不出去，不算存量
        wait = sum(1 for x in f if x.strip() and not (free < cfg["min_free_compile_gib"] and "_compile" in x))
    want = need(rows, now)
    if not dry and free < cfg["min_free_gib"]:
        tell(cfg, state, f"[補件] 磁碟剩餘 {free} GiB，不到下限 {cfg['min_free_gib']} GiB，這輪不排", now)
        save(cfg, state)
        return
    if not dry and (wait >= want or now - state.get("put", 0) < 600):
        return
    items, lost = load_items(cfg, rows, now)
    todo, stop = decide(cfg, rows, items, now)
    stop.update((s, w) for s, w in lost.items() if rows[s]["at"] >= cfg["not_before"])
    if os.getloadavg()[0] > cfg["max_load_write"]:
        todo = [t for t in todo if t[0] == "審"]
    d = os.path.dirname(cfg["queue"])
    parked = {e for e in ENGINES if os.path.exists(f"{d}/hold-{e}.txt")}
    stamp, made, used, new = time.strftime("%m%d%H%M"), {}, collections.Counter(), []
    if not dry and todo:
        if len(glob.glob(f"{cfg['clones']}/clone-rf{stamp[:4]}*")) >= cfg["max_clones_day"]:
            raise RuntimeError(f"今天開的新倉庫已到 {cfg['max_clones_day']} 個")
        state["put"] = now  # 先記再開倉庫：中途被停也要隔 10 分鐘，不會一直開
        save(cfg, state)
    here = os.path.dirname(os.path.abspath(__file__))
    tpl = {}
    for k, n in (("審", "review.md"), ("修", "fix.md")):
        with open(f"{here}/lane-refill-{n}") as f:
            tpl[k] = f.read()
    for kind, x, notes, ban in todo:
        if len(new) >= cfg["max_put"]:
            break
        eng = pick(used, ban, parked)
        repo = next((r for r, m in MARK.items() if git(x["clone"], "ls-tree", "--name-only", x["tip"], m)), "")
        if not eng or repo not in cfg["repos"]:
            continue
        src = f"{cfg['clones']}/{cfg['repos'][repo]}"
        r = subprocess.run(["git", "-C", src, "ls-remote", "origin", "refs/heads/develop"], capture_output=True, text=True, errors="replace", stdin=subprocess.DEVNULL, timeout=60)
        dev_sha = r.stdout.split()[0] if r.returncode == 0 and r.stdout.split() else ""
        def _ancestor(ref):
            return subprocess.run(["git", "--no-optional-locks", "-C", x["clone"], "merge-base", "--is-ancestor", x["tip"], ref], capture_output=True, stdin=subprocess.DEVNULL, timeout=60).returncode == 0
        in_dev = bool(dev_sha) and _ancestor(dev_sha)
        if not in_dev and dev_sha and not dry:
            # lane clone 可能沒有 develop 後續提交的物件：只取物件到 FETCH_HEAD 再判，不動分支與工作樹
            url = git(src, "remote", "get-url", "origin")
            if url and "://" not in url and not url.startswith("/") and ":" not in url.split("/")[0]:
                url = os.path.normpath(os.path.join(os.path.abspath(src), url))  # git 相對 origin 對倉庫頂層目錄解析
            if url and subprocess.run(["git", "-C", x["clone"], "fetch", "-q", url, "refs/heads/develop"], capture_output=True, stdin=subprocess.DEVNULL, timeout=60).returncode == 0:
                in_dev = _ancestor("FETCH_HEAD")
        if in_dev:
            stop[x["s"]] = "已經在開發分支裡"
            continue
        core = re.sub(r"-(1\d{3})$", "", re.sub(r"-q\d+$", "", x["s"]))[:40]
        s = next((n for i in range(2, 9) for n in [(f"rv-{core}" if kind == "審" else core) + f"-r{i}-{stamp[:4]}"]
                  if n not in rows and n not in {y[0] for y in new} and not os.path.lexists(f"{cfg['briefs']}/{n}.md")), "")
        if not s:
            stop[x["s"]] = "短名用完"
            continue
        if dry:
            print(kind, s, repo, eng, "原件", x["s"], "作者", x["fam"])
            used[eng] += 1
            new.append((s,))
            continue
        if repo not in made:
            made[repo] = make_clone(cfg, repo, src, stamp)
        c, dev = made[repo]
        git(c, "fetch", "-q", x["clone"], f"refs/heads/lane/{x['s']}:refs/keep/{x['s']}", ok=True)
        real = [f for f in x["files"] if not NOISE.search(f)]
        if subprocess.run(["git", "-C", c, "diff", "--quiet", dev, x["tip"], "--", *real], stdin=subprocess.DEVNULL).returncode == 0:
            stop[x["s"]] = "已經在開發分支裡"
            continue
        out = f"{'project/backlog' if repo == 'autopilot' else 'docs'}/review-1227/{s}.{'txt' if repo == 'hangar' else 'tsv'}"
        prev = "\n".join("> " + " | ".join(r) for r in notes)
        t = tpl[kind]
        for k, v in (("__FT__", cfg["task_id"]), ("__TIP__", x["tip"]), ("__B__", x["base"]), ("__DEV__", dev), ("__OUT__", out),
                     ("__S__", s if kind == "修" else x["s"]), ("__PREV__", prev)):  # 意見最後填，裡面的字不再被代換
            t = t.replace(k, v)
        size = "S_compile" if repo == "fleet" else "S"
        new.append((s, f"{s} {c} {x['tip']} {cfg['task_id']} {eng} {size} {cfg['seat']}\n", t))
        used[eng] += 1
    if dry:
        print(f"清單 {wait}，門檻 {want}，可排 {len(todo)}，這輪排 {len(new)}，停掉 {len(stop)}：")
        for s, w in sorted(stop.items()):
            print("  ", s, w)
        return
    n = 0
    if new:
        with open(cfg["queue"] + ".lock", "a") as lk:
            deadline = time.monotonic() + 5
            while True:
                try:
                    fcntl.flock(lk, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    if time.monotonic() >= deadline:
                        raise RuntimeError("清單鎖等不到 5 秒，補件沒有在跑")
                    time.sleep(0.25)
            have = read_rows(cfg)
            for s, row, t in new:
                if s in have:
                    continue
                fd = os.open(f"{cfg['briefs']}/{s}.md", os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
                with os.fdopen(fd, "w") as f:
                    f.write(t)
                with open(cfg["queue"], "a") as f:  # 任務書寫好才進清單，一件一件來，中途停也不會有半套
                    f.write(row)
                n += 1
        state["put"] = now
    old = state.get("stop", {})
    fresh = {k: v for k, v in stop.items() if old.get(k) != v}
    with open(cfg["ledger"], "a") as f:
        f.write(json.dumps(dict(ts=int(now), wait=wait, want=want, put=n, engines=used, left=len(todo) - n, stop=fresh), ensure_ascii=False) + "\n")
    state["stop"] = {**old, **stop}
    if wait + n < want:
        tell(cfg, state, f"[補件] 清單 {wait} 件、自動補了 {n} 件，還不到 30 分鐘的量（{want} 件）：可自動排的審查和重修已經排完。新停掉 {len(fresh)} 件（其中倉庫讀不到 {sum(k in lost for k in fresh)} 件），原因在 {cfg['ledger']}", now)
    state["fail"] = 0
    save(cfg, state)


def failed(cfg, why):
    """出錯就記下、隔 10 分鐘再試；連兩次就自己停用並通知，不會一直開新倉庫。"""
    try:
        state = load_state(cfg)
    except (OSError, ValueError):  # 狀態檔壞了：原檔改名留著，直接停用
        os.replace(cfg["ledger"] + ".state", f"{cfg['ledger']}.state.bad-{int(time.time())}")
        state = {"fail": 1}
    state.update(put=time.time(), fail=state.get("fail", 0) + 1)
    if state["fail"] >= 2 and not os.path.exists(cfg["off_file"]):
        open(cfg["off_file"], "w").close()
        state["told"] = 0
    tell(cfg, state, f"[補件] 自動補件出錯{'，已自己停用' if state['fail'] >= 2 else ''}：{why[:300]}", time.time())
    save(cfg, state)


if __name__ == "__main__":
    try:
        with open(sys.argv[1]) as f:
            CFG = json.load(f)
        if not all(k in CFG for k in ("queue", "ledger", "off_file", "notify_cmd", "not_before", "skip", "max_clones_day")):
            raise ValueError("設定缺欄位")
    except Exception as e:  # 設定壞了就沒有通知對象可讀，用寫死的；30 分鐘內只說一次
        mark = sys.argv[1] + ".broken"
        if "--dry" not in sys.argv and (not os.path.exists(mark) or time.time() - os.path.getmtime(mark) > 1800):
            open(mark, "w").close()
            subprocess.run([*NOTIFY, f"[補件] 設定讀不到，補件沒有在跑：{type(e).__name__} {e}"], stdin=subprocess.DEVNULL, timeout=60)
        raise
    try:
        main(CFG)
    except Exception as e:
        if "--dry" not in sys.argv:
            failed(CFG, f"{type(e).__name__} {e}")
        raise
