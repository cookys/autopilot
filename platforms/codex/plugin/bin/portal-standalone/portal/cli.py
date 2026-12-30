"""portal command line for seats: share, update, revoke, list, serve.

Standard library only. The intake protocol and the fleet proof message follow
docs/plans/2026-12-23-portal-phase1.md; user-facing output is Traditional Chinese.
"""

import argparse
import hashlib
import json
import os
import re
import secrets
import stat
import subprocess
import sys
import tarfile
import tempfile
import tomllib
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone

MAX_BUNDLE_BYTES = 50 * 1024 * 1024
MAX_TTL_SECONDS = 90 * 86400
TAIPEI = timezone(timedelta(hours=8))
_TTL_UNITS = {"m": 60, "h": 3600, "d": 86400}


class CliError(Exception):
    """A handled failure: message plus the exit code main() returns."""

    def __init__(self, message, code=1):
        super().__init__(message)
        self.code = code


class BundleError(CliError):
    """The content cannot be bundled (symlink, device, .git, size, entry)."""


def load_settings():
    """Return (url, intake_address): env vars first, else client.toml."""
    env = os.environ
    url = env.get("PORTAL_URL")
    intake = env.get("PORTAL_INTAKE_ADDRESS")
    xdg = env.get("XDG_CONFIG_HOME") or os.path.join(os.path.expanduser("~"), ".config")
    toml_path = os.path.join(xdg, "portal", "client.toml")
    if not url or not intake:
        data = {}
        if os.path.isfile(toml_path):
            try:
                with open(toml_path, "rb") as f:
                    data = tomllib.load(f)
            except (OSError, tomllib.TOMLDecodeError) as e:
                raise CliError(f"{toml_path}: 讀不到設定({e})", 2)
        url = url or data.get("url")
        intake = intake or data.get("intake_address")
    missing = [n for n, v in (("PORTAL_URL", url), ("PORTAL_INTAKE_ADDRESS", intake)) if not v]
    if missing:
        raise CliError(
            "缺少 " + " 與 ".join(missing)
            + ",請設定環境變數 PORTAL_URL 與 PORTAL_INTAKE_ADDRESS,或 "
            + toml_path + " 的 url 與 intake_address",
            2,
        )
    return url, intake


def parse_ttl(text):
    """Parse 30m / 12h / 14d into seconds; refuse 0 and anything over 90 days."""
    unit = text[-1]
    if len(text) < 2 or unit not in _TTL_UNITS or not text[:-1].isdigit() or int(text[:-1]) == 0:
        raise argparse.ArgumentTypeError(f"ttl 要像 30m、12h、14d:{text!r}")
    secs = int(text[:-1]) * _TTL_UNITS[unit]
    if secs > MAX_TTL_SECONDS:
        raise argparse.ArgumentTypeError(f"ttl 超過 90 天上限:{text}")
    return secs


def _collect(top):
    """Return (sorted [(arcname, abspath)], total_bytes) of the regular files under top."""
    if os.path.islink(top):
        raise BundleError(f"{top}: 符號連結不收")
    st = os.lstat(top)
    if stat.S_ISREG(st.st_mode):
        if st.st_size > MAX_BUNDLE_BYTES:
            raise BundleError(f"{top}: 內容超過 50 MB 上限,不收")
        return [(os.path.basename(top), top)], st.st_size
    if not stat.S_ISDIR(st.st_mode):
        raise BundleError(f"{top}: 不是檔案或資料夾,不收", 2)
    if os.path.basename(top) == ".git":
        raise BundleError(f"{top}: .git 不收")
    files = []
    total = 0
    for dirpath, dirnames, filenames in os.walk(top, followlinks=False):
        for name in dirnames:
            full = os.path.join(dirpath, name)
            if os.path.islink(full):
                raise BundleError(f"{full}: 符號連結不收")
            if name == ".git":
                raise BundleError(f"{full}: .git 不收")
        for name in filenames:
            full = os.path.join(dirpath, name)
            st = os.lstat(full)
            if stat.S_ISLNK(st.st_mode):
                raise BundleError(f"{full}: 符號連結不收")
            if not stat.S_ISREG(st.st_mode):
                raise BundleError(f"{full}: 不是普通檔案,不收")
            files.append((os.path.relpath(full, top).replace(os.sep, "/"), full))
            total += st.st_size
    files.sort()
    if not files:
        raise BundleError(f"{top}: 資料夾是空的", 2)
    if total > MAX_BUNDLE_BYTES:
        raise BundleError(f"{top}: 內容超過 50 MB 上限,不收")
    return files, total


def _pick_entry(names, wanted):
    """The entry file: --entry if given, else index.html, else the only file."""
    if wanted is not None:
        if wanted in names:
            return wanted
        raise BundleError(f"--entry {wanted} 不在內容裡", 2)
    if "index.html" in names:
        return "index.html"
    if len(names) == 1:
        return names[0]
    raise BundleError("找不到入口檔案,請用 --entry 指定一份", 2)


class _TarSink:
    """Keep the spooled buffer open: tarfile.close() would close it with the archive."""

    def __init__(self, buf):
        self._buf = buf

    def __getattr__(self, name):
        return getattr(self._buf, name)

    def close(self):
        pass


def _make_tar(files):
    """Deterministic tar: sorted names, 0644, uid/gid 0, mtime 0, no owner names."""
    buf = tempfile.SpooledTemporaryFile()
    tf = tarfile.open(fileobj=_TarSink(buf), mode="w")
    try:
        for arcname, full in files:
            st = os.lstat(full)
            ti = tarfile.TarInfo(arcname)
            ti.size = st.st_size
            ti.mode = 0o644
            ti.uid = 0
            ti.gid = 0
            ti.mtime = 0
            ti.uname = ""
            ti.gname = ""
            with open(full, "rb") as f:
                tf.addfile(ti, f)
    finally:
        tf.close()
    buf.seek(0)
    data = buf.read()
    buf.close()
    return data


def build_bundle(path, entry_flag):
    """Return (tar_bytes, entry) for a file or directory, refusing unsafe content."""
    top = os.path.abspath(path)
    try:
        files, _ = _collect(top)
    except FileNotFoundError:
        raise BundleError(f"{path}: 不存在", 2)
    entry = _pick_entry([arc for arc, _ in files], entry_flag)
    return _make_tar(files), entry


def _build_body(action, fields, bundle):
    payload = {"v": 1, "action": action, "nonce": secrets.token_hex(16)}
    payload.update(fields)
    line = json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return line.encode("utf-8") + b"\n" + bundle, payload["nonce"]


def fleet_message(intake_address, action, body, nonce):
    """Send the proof line via fleet send; return the message id."""
    line = f"portal-intake v1 {action} sha256:{hashlib.sha256(body).hexdigest()} nonce:{nonce}"
    env = dict(os.environ, FLEET_FYI="1")
    try:
        proc = subprocess.run(
            ["fleet", "send", "--json", intake_address, line],
            env=env,
            capture_output=True,
            text=True,
            timeout=30,
        )
    except subprocess.TimeoutExpired:
        raise CliError("fleet send 逾時(30 秒)", 1)
    except FileNotFoundError:
        raise CliError("找不到 fleet 命令", 1)
    try:
        out = json.loads(proc.stdout)
    except ValueError:
        raise CliError(f"fleet send 輸出不是 JSON: {proc.stdout.strip()[:200]}", 1)
    # An agent session answers {"ok": true, "message_id": ...}; a timer answers
    # {"ack_tier": 3, "message_id": ...} with no ok key. Both are a successful send.
    if not (
        isinstance(out, dict)
        and proc.returncode == 0
        and out.get("ok", True) is True
        and isinstance(out.get("message_id"), str)
        and out["message_id"]
    ):
        message = out.get("message") if isinstance(out, dict) else None
        raise CliError(message or f"fleet send 失敗(rc={proc.returncode})", 1)
    return out["message_id"]


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _post_intake(url, body, message_id):
    """POST the intake body; never follow redirects. Return (raw_bytes, parsed_json)."""
    req = urllib.request.Request(url.rstrip("/") + "/api/intake", data=body, method="POST")
    req.add_header("Content-Type", "application/x-portal-intake")
    req.add_header("X-Portal-Message", message_id)
    opener = urllib.request.build_opener(_NoRedirect)
    try:
        with opener.open(req, timeout=60) as resp:
            raw = resp.read()
    except urllib.error.HTTPError as e:
        raw = e.read()
        if 300 <= e.code < 400:
            raise CliError(f"收到轉址 HTTP {e.code},不跟隨轉址", 1)
    except urllib.error.URLError as e:
        raise CliError(f"連不上 {url}: {e.reason}", 1)
    except TimeoutError as e:
        raise CliError(f"連不上 {url}: {e}", 1)
    try:
        parsed = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        raise CliError("回應不是 JSON", 1)
    return raw, parsed


def _date(expires_at):
    try:
        return datetime.fromtimestamp(int(expires_at), tz=TAIPEI).strftime("%Y-%m-%d")
    except (TypeError, ValueError, OSError, OverflowError):
        return "?"


def _emit(raw, resp, action, as_json):
    ok = resp.get("ok") is True
    if as_json:
        print(raw.decode("utf-8", "replace").rstrip("\n"))
        return 0 if ok else 1
    if not ok:
        print(resp.get("message") or resp.get("error") or "送件被拒絕", file=sys.stderr)
        for f in resp.get("findings", []):
            print(f"  {f.get('rule', '?')}  {f.get('path', '?')}", file=sys.stderr)
        return 1
    if action == "list":
        for it in resp.get("items", []):
            line = f"{it.get('title', '')}  {it.get('url', '')}  到期 {_date(it.get('expires_at'))}  {it.get('state', '')}"
            opened = it.get("operator_opened_at")
            if opened is not None:
                line += f"  操作員已開啟 {_date(opened)}"
            print(line)
        return 0
    if action == "revoke":
        print(f"已撤回 {resp.get('id', '')}")
    elif action == "restore":
        print(f"已恢復 {resp.get('id', '')}")
    else:
        print(resp.get("url", ""))
        print(f"到期 {_date(resp.get('expires_at'))}")
        if action == "update":
            print("沿用原本的名單，網址不變")
        elif action == "showcase":
            level = {"login": "登入的艦隊成員都看得到",
                     "allowlist": "名單上的登入者看得到",
                     "private": "只有操作員看得到"}.get(resp.get("visibility"), "登入的艦隊成員都看得到")
            print(f"已上架成果書架,{level}")
        else:
            print("現在只有操作員看得到")
    for w in resp.get("warnings", []):
        print(w)
    return 0


def _send(url, intake, action, fields, bundle, as_json):
    body, nonce = _build_body(action, fields, bundle)
    message_id = fleet_message(intake, action, body, nonce)
    raw, resp = _post_intake(url, body, message_id)
    return _emit(raw, resp, action, as_json)


_SHOWCASE_TZ_RE = re.compile(r"(?:Z|[+-]\d{2}:\d{2})$")
_SHOWCASE_DEFAULT_ENTRY = "pages/index.html"


def _showcase_problems(data):
    """Return every structural problem with the spec; an empty list means valid."""
    if not isinstance(data, dict):
        return ["內容必須是 JSON 物件"]
    problems = []
    for key in ("seat", "title", "updated_at"):
        if key not in data:
            problems.append(f"缺 {key}")
        elif not isinstance(data[key], str):
            problems.append(f"{key} 必須是字串")
    if isinstance(data.get("updated_at"), str):
        if not _SHOWCASE_TZ_RE.search(data["updated_at"]):
            problems.append("updated_at 必須帶時區(以 Z 或 +HH:MM 結尾)")
        else:
            try:
                datetime.fromisoformat(data["updated_at"].replace("Z", "+00:00"))
            except ValueError:
                problems.append(f"updated_at 不是可解析的時間: {data['updated_at']!r}")
    if "entry" in data and not isinstance(data["entry"], str):
        problems.append("entry 必須是字串")
    log = data.get("log")
    if not isinstance(log, list) or not all(isinstance(x, str) for x in log):
        problems.append("log 必須是字串陣列")
    elif not 3 <= len(log) <= 5:
        problems.append(f"log 需要 3 到 5 條,現在 {len(log)} 條")
    if "images" in data:
        images = data["images"]
        if not isinstance(images, list) or not all(isinstance(x, str) for x in images):
            problems.append("images 必須是字串陣列")
        elif len(images) > 4:
            problems.append(f"images 最多 4 個,現在 {len(images)} 個")
    if "links" in data:
        links = data["links"]
        if not isinstance(links, list):
            problems.append("links 必須是陣列")
        elif len(links) > 5:
            problems.append(f"links 最多 5 個,現在 {len(links)} 個")
        else:
            for i, link in enumerate(links):
                if not isinstance(link, dict) or not isinstance(link.get("title"), str) or not isinstance(link.get("url"), str):
                    problems.append(f"links[{i}] 必須是含 title 與 url 字串的物件")
    if "visibility" in data and data["visibility"] not in ("login", "allowlist", "private"):
        problems.append("visibility 必須是 login、allowlist 或 private")
    return problems


def _load_showcase_spec(path):
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except OSError as e:
        raise CliError(f"{path}: 讀不到({e})", 2)
    except ValueError as e:
        raise CliError(f"{path}: 不是有效的 JSON({e})", 2)


def _showcase_entry(data, root):
    """The entry arcname inside the folder; must name a real file there."""
    entry = data.get("entry") or _SHOWCASE_DEFAULT_ENTRY
    entry = os.path.normpath(entry).replace(os.sep, "/")
    if entry.startswith("../") or entry.startswith("/"):
        raise CliError(f"entry 必須是資料夾內的相對路徑: {entry}", 2)
    if not os.path.isfile(os.path.join(root, entry)):
        raise CliError(f"entry 指不到檔案: {entry}", 2)
    return entry


def _showcase_findings(root, force):
    """Local secret scan over every file in the folder; findings block unless --force."""
    from portal import contentscan
    try:
        findings = contentscan.scan(root)
    except contentscan.ScanUnavailable as e:
        if force:
            return
        raise CliError(f"機密掃描跑不起來({e});修好環境再送,或確認內容後加 --force", 1)
    if findings and not force:
        lines = "\n".join(f"  {f.rule}  {f.path}" for f in findings)
        raise CliError(f"機密掃描有 {len(findings)} 個 finding,修正後再送,或確認沒問題後加 --force:\n{lines}", 1)


def _cmd_showcase(args):
    url, intake = load_settings()
    root = os.path.abspath(args.folder)
    data = _load_showcase_spec(os.path.join(root, "SHOWCASE.json"))
    problems = _showcase_problems(data)
    if problems:
        raise CliError(os.path.join(args.folder, "SHOWCASE.json") + " 結構有問題:\n  " + "\n  ".join(problems), 2)
    entry = _showcase_entry(data, root)
    _showcase_findings(root, args.force)
    bundle, _ = build_bundle(root, entry)
    payload = {"title": data["title"], "entry": entry}
    if data.get("visibility"):
        payload["visibility"] = data["visibility"]
    return _send(url, intake, "showcase", payload, bundle, args.json)


def _cmd_share(args):
    url, intake = load_settings()
    bundle, entry = build_bundle(args.path, args.entry)
    payload = {"title": args.title, "ttl": args.ttl, "entry": entry, "suggest": list(args.suggest)}
    return _send(url, intake, "share", payload, bundle, args.json)


def _cmd_update(args):
    url, intake = load_settings()
    bundle, entry = build_bundle(args.path, args.entry)
    payload = {"id": args.id, "entry": entry}
    if args.ttl is not None:
        payload["ttl"] = args.ttl
    return _send(url, intake, "update", payload, bundle, args.json)


def _cmd_revoke(args):
    url, intake = load_settings()
    return _send(url, intake, "revoke", {"id": args.id}, b"", args.json)


def _cmd_restore(args):
    url, intake = load_settings()
    return _send(url, intake, "restore", {"id": args.id}, b"", args.json)


def _cmd_list(args):
    url, intake = load_settings()
    return _send(url, intake, "list", {}, b"", args.json)


def _build_parser():
    parser = argparse.ArgumentParser(prog="portal", description="席位分享文件的入口(portal 第一版)")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p = sub.add_parser("share", help="分享一個檔案或資料夾")
    p.add_argument("path", help="檔案或資料夾")
    p.add_argument("--title", required=True, help="給操作員看的標題")
    p.add_argument("--ttl", type=parse_ttl, default="14d", help="有效期限,如 30m、12h、14d(預設 14d,上限 90d)")
    p.add_argument("--entry", help="資料夾裡的入口檔案")
    p.add_argument("--suggest", action="append", default=[], metavar="EMAIL|GROUP", help="建議讀者,可重複")
    p.add_argument("--json", action="store_true", help="印出原始回應")
    p.set_defaults(func=_cmd_share)

    p = sub.add_parser("update", help="換掉一份已分享內容的檔案")
    p.add_argument("id", help="項目編號")
    p.add_argument("path", help="檔案或資料夾")
    p.add_argument("--ttl", type=parse_ttl, default=None, help="新的有效期限")
    p.add_argument("--entry", help="資料夾裡的入口檔案")
    p.add_argument("--json", action="store_true", help="印出原始回應")
    p.set_defaults(func=_cmd_update)

    p = sub.add_parser("revoke", help="撤回一份已分享內容")
    p.add_argument("id", help="項目編號")
    p.add_argument("--json", action="store_true", help="印出原始回應")
    p.set_defaults(func=_cmd_revoke)

    p = sub.add_parser("restore", help="恢復自己撤回的頁面（操作員撤回的只有操作員能恢復）")
    p.add_argument("id", help="項目編號")
    p.add_argument("--json", action="store_true", help="印出原始回應")
    p.set_defaults(func=_cmd_restore)

    p = sub.add_parser("list", help="列出自己看得到的項目")
    p.add_argument("--json", action="store_true", help="印出原始回應")
    p.set_defaults(func=_cmd_list)

    p = sub.add_parser("showcase", help="上架成果書架頁(一個含 SHOWCASE.json 的資料夾)。SHOWCASE.json 的 log 第一條會顯示在書架卡片上:寫給外行看,白話說做了什麼,不寫 allowlist、bind 這類術語、單號或提交碼")
    p.add_argument("folder", help="內含 SHOWCASE.json 與 pages/ 的資料夾")
    p.add_argument("--force", action="store_true", help="機密掃描有 finding 時仍送出")
    p.add_argument("--json", action="store_true", help="印出原始回應")
    p.set_defaults(func=_cmd_showcase)

    p = sub.add_parser("serve", help="啟動 portal 服務(操作員用)")
    p.add_argument("--config", required=True, help="portal.toml 的路徑")

    return parser


def main(argv=None):
    args = _build_parser().parse_args(argv)
    if args.cmd == "serve":
        # Imported only when used: the service is a separate unit.
        from portal import serve
        return serve.main(["--config", args.config])
    try:
        return args.func(args)
    except CliError as e:
        print(f"portal: {e}", file=sys.stderr)
        return e.code
