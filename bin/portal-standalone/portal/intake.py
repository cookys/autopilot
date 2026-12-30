"""The ``POST /api/intake`` handler: proof, unpack, scan, store, register.

Order matters: length limit first, then read the whole body to a temp file
inside ``state_dir/tmp`` while hashing, parse the JSON line, check the keys,
verify the proof, and only then unpack / scan / inline / store / register.
The seat address used for the registry comes only from ``SeatProof.verify``;
nothing in the request (including the title) is trusted for ownership.
"""
from __future__ import annotations

import hashlib
import ipaddress
import json
import os
import shutil
import sys
import tarfile
import tempfile
import time
import urllib.parse
from contextlib import contextmanager
from datetime import datetime

from .bundle import BundleError, inline_html, unpack
from .contentscan import ScanUnavailable
from .registry import Revoked, VISIBILITY_RANK, NotFound, RegistryError
from .seatproof import ProofError

_MAX_BODY = 52 * 1024 * 1024
_MAX_HEADER = 16 * 1024
_MAX_TTL = 90 * 24 * 3600
_MIN_TTL = 60
_FORBIDDEN_KEYS = {"readers", "level", "groups", "people"}
_ACTIONS = ("share", "update", "revoke", "list", "showcase", "restore")
_COMMON_KEYS = {"v", "action", "nonce"}
_ACTION_KEYS = {
    "share": {"title", "ttl", "entry", "suggest"},
    "update": {"id", "entry", "ttl"},
    "revoke": {"id"},
    "restore": {"id"},
    "list": set(),
    "showcase": {"title", "entry", "visibility"},
}
_HEX32 = set("0123456789abcdefABCDEF")


def _canonical(obj) -> bytes:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")


def _error(status: int, code: str, message: str, findings=None):
    body = {"ok": False, "error": code, "message": message}
    if findings is not None:
        body["findings"] = findings
    return status, body


# The publish tool adds this to the entry page of a framed (showcase) slot:
# it reports the content height to the framing page, which grows the iframe.
# A seat never writes it; the marker keeps the step idempotent. It is added
# after the content scan, because it is trusted portal code, not seat content.
# The value is the content's bottom edge in document coordinates:
# body.offsetTop + body.scrollHeight. body.scrollHeight alone starts at the
# top of the body's own box, so a page with the default 8px body margin would
# be sized 8px short and clip the last line; offsetTop adds the body's
# position in the document. documentElement.scrollHeight is deliberately not
# used: it includes the iframe viewport, so once the frame is tall, removed
# content would keep the old height reported forever. Watching document.body
# re-triggers on shrink, so the value falls back down with the content.
_HEIGHT_SNIPPET = (
    "<!-- portal:height-report -->\n"
    "<script>\n"
    "(function(){\n"
    "function h(){var b=document.body;if(b)return b.offsetTop+b.scrollHeight;"
    "var d=document.documentElement;return d?d.scrollHeight:0;}\n"
    "function send(){try{window.parent.postMessage({h:h()},\"*\");}catch(e){}}\n"
    "if(document.readyState==='loading'){"
    "document.addEventListener('DOMContentLoaded',send);}\n"
    "else{send();}\n"
    "window.addEventListener('load',send);\n"
    "window.addEventListener('resize',send);\n"
    "if(typeof ResizeObserver!=='undefined'){"
    "try{new ResizeObserver(send).observe(document.body||document.documentElement);}"
    "catch(e){}}\n"
    "setTimeout(send,250);setTimeout(send,1000);setTimeout(send,3000);\n"
    "})();\n"
    "</script>\n"
)


class _Refusal(Exception):
    """Internal refusal carrying a (status, body) answer; caught once in __call__."""

    def __init__(self, status, body):
        super().__init__(status)
        self.status = status
        self.body = body


def _refuse(status, code, message, findings=None):
    raise _Refusal(*_error(status, code, message, findings))


def _is_private_url(url) -> bool:
    """True when the URL host is a private (LAN-only) IP address."""
    try:
        host = urllib.parse.urlsplit(url).hostname or ""
        return ipaddress.ip_address(host).is_private
    except ValueError:
        return False


def _is_hex32(value) -> bool:
    return isinstance(value, str) and len(value) == 32 and all(c in _HEX32 for c in value)


def _is_int(value) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


class Intake:
    def __init__(self, config, registry, store, proof, scan, probe, now=time.time):
        self._config = config
        self._registry = registry
        self._store = store
        self._proof = proof
        self._scan = scan
        self._probe = probe
        self._now = now

    # -- entry point --------------------------------------------------------------

    def __call__(self, headers, body_stream, length) -> tuple:
        if length is not None and length > _MAX_BODY:
            return _error(413, "too_large", "上傳內容超過 52 MB 上限。")
        if length is None:
            return _error(411, "length_required", "缺少 Content-Length。")
        tmp_dir = os.path.join(self._config.state_dir, "tmp")
        os.makedirs(tmp_dir, mode=0o700, exist_ok=True)
        fd, tmp_path = tempfile.mkstemp(dir=tmp_dir, prefix="intake-")
        os.chmod(tmp_path, 0o600)
        try:
            digest = hashlib.sha256()
            with os.fdopen(fd, "wb") as out:
                remaining = length
                while remaining > 0:
                    chunk = body_stream.read(min(65536, remaining))
                    if not chunk:
                        return _error(400, "bad_request", "請求內容比宣告的長度少。")
                    remaining -= len(chunk)
                    digest.update(chunk)
                    out.write(chunk)
            with open(tmp_path, "rb") as f:
                header = f.readline(_MAX_HEADER + 2)
            if not header.endswith(b"\n") and len(header) >= _MAX_HEADER + 1:
                return _error(400, "bad_request", "請求的 JSON 行太長。")
            try:
                request = json.loads(header.decode("utf-8"))
                # a lone surrogate escape parses but cannot be written out later
                json.dumps(request, ensure_ascii=False).encode("utf-8")
            except (ValueError, RecursionError):
                return _error(400, "bad_request", "請求的 JSON 行無法解析。")
            if not isinstance(request, dict):
                return _error(400, "bad_request", "請求的 JSON 行不是物件。")
            check = self._check_keys(request)
            if check is not None:
                return check
            owner = self._verify_proof(headers, request, digest.hexdigest())
            action = request["action"]
            if action == "list":
                return self._do_list(owner)
            if action == "revoke":
                return self._do_revoke(owner, request)
            if action == "restore":
                return self._do_restore(owner, request)
            if action == "share":
                return self._do_share(owner, request, tmp_path)
            if action == "showcase":
                return self._do_showcase(owner, request, tmp_path)
            return self._do_update(owner, request, tmp_path)
        except _Refusal as refusal:
            return refusal.status, refusal.body
        finally:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass

    # -- validation -----------------------------------------------------------------

    def _check_keys(self, request):
        for key in request:
            if key in _FORBIDDEN_KEYS:
                return _error(403, "forbidden", "請求不能帶讀者或權限設定，讀者由操作員決定。")
        # checked before the lookup below: a list or object is unhashable
        if not isinstance(request.get("action"), str):
            return _error(400, "bad_request", "action 必須是字串。")
        allowed = _COMMON_KEYS | _ACTION_KEYS.get(request["action"], set())
        for key in request:
            if key not in allowed:
                return _error(400, "bad_request", f"未知欄位：{key}。")
        if request.get("v") != 1:
            return _error(400, "bad_request", "v 必須是 1。")
        if request.get("action") not in _ACTIONS:
            return _error(400, "bad_request", "action 不支援。")
        if not _is_hex32(request.get("nonce")):
            return _error(400, "bad_request", "nonce 必須是 32 個十六進位字元。")
        action = request["action"]
        if action == "share":
            if not isinstance(request.get("title"), str) or not request["title"]:
                return _error(400, "bad_request", "title 必須是非空字串。")
            if not _is_int(request.get("ttl")) or not (_MIN_TTL <= request["ttl"] <= _MAX_TTL):
                return _error(400, "bad_request", "ttl 超出允許範圍。")
            if not isinstance(request.get("entry"), str) or not request["entry"]:
                return _error(400, "bad_request", "entry 必須是非空字串。")
            suggest = request.get("suggest", [])
            if not isinstance(suggest, list) or not all(isinstance(s, str) and s for s in suggest):
                return _error(400, "bad_request", "suggest 必須是字串清單。")
        if action == "update":
            if not isinstance(request.get("id"), str) or not request["id"]:
                return _error(400, "bad_request", "id 必須是非空字串。")
            if not isinstance(request.get("entry"), str) or not request["entry"]:
                return _error(400, "bad_request", "entry 必須是非空字串。")
            if "ttl" in request and (
                not _is_int(request["ttl"]) or not (_MIN_TTL <= request["ttl"] <= _MAX_TTL)
            ):
                return _error(400, "bad_request", "ttl 超出允許範圍。")
        if action == "showcase":
            if not isinstance(request.get("title"), str) or not request["title"]:
                return _error(400, "bad_request", "title 必須是非空字串。")
            if not isinstance(request.get("entry"), str) or not request["entry"]:
                return _error(400, "bad_request", "entry 必須是非空字串。")
            if "visibility" in request and request["visibility"] not in VISIBILITY_RANK:
                return _error(400, "bad_request", "visibility 必須是 login、allowlist 或 private。")
        if action == "revoke" and (not isinstance(request.get("id"), str) or not request["id"]):
            return _error(400, "bad_request", "id 必須是非空字串。")
        if action == "restore" and (not isinstance(request.get("id"), str) or not request["id"]):
            return _error(400, "bad_request", "id 必須是非空字串。")
        return None

    def _verify_proof(self, headers, request, body_digest):
        lowered = {str(k).lower(): v for k, v in dict(headers).items()}
        message_id = lowered.get("x-portal-message")
        if not isinstance(message_id, str) or not message_id:
            _refuse(401, "proof", "缺少 X-Portal-Message 標頭。")
        expected = (
            f"portal-intake v1 {request['action']} sha256:{body_digest} "
            f"nonce:{request['nonce']}"
        )
        try:
            return self._proof.verify(message_id, expected)
        except ProofError:
            _refuse(401, "proof", "證明訊息驗證失敗。")

    # -- actions ---------------------------------------------------------------------

    def _do_list(self, owner):
        try:
            data = self._registry.snapshot()
        except RegistryError:
            return _error(500, "registry", "登記檔無法讀取。")
        now = self._now()
        items = []
        for item in data["items"].values():
            if item["owner"] != owner:
                continue
            if item["revoked_at"] is not None:
                state = "已撤回"
            elif item["expires_at"] <= now:
                state = "已到期"
            else:
                state = "有效"
            items.append({
                "id": item["id"],
                "title": item["title"],
                "entry": next(
                    (v["entry"] for v in item["versions"] if v["digest"] == item["current"]),
                    None,
                ),
                "url": f"{self._config.home_origin}/open/{item['id']}",
                "state": state,
                "expires_at": item["expires_at"],
                "revoked": item["revoked_at"] is not None,
                "operator_opened_at": item.get("operator_opened_at"),
            })
        return 200, {"ok": True, "items": items}

    def _do_revoke(self, owner, request):
        try:
            self._registry.revoke(owner, request["id"])
        except NotFound:
            return _error(404, "not_found", "找不到這個項目，或它不屬於你。")
        except RegistryError:
            return _error(400, "bad_request", "這個項目不能撤回。")
        return 200, {"ok": True, "id": request["id"]}

    def _do_restore(self, owner, request):
        try:
            self._registry.restore(owner, request["id"])
        except NotFound:
            return _error(404, "not_found", "找不到這個項目，或它不屬於你。")
        except RegistryError:
            return _error(400, "bad_request",
                          "這個頁面不能恢復：它沒有被撤回，或是操作員撤回的（只有操作員能恢復）。")
        return 200, {"ok": True, "id": request["id"]}

    # -- bundle handling -------------------------------------------------------------

    @contextmanager
    def _workdir(self, prefix):
        with tempfile.TemporaryDirectory(dir=os.path.join(self._config.state_dir, "tmp"),
                                         prefix=prefix) as workdir:
            yield workdir

    def _prepare_bundle(self, bundle_dir, request, tmp_path):
        """Unpack, scan, inline, rescan changed pages; return (files, warnings).

        Raises _Refusal on every refusal. The caller owns ``bundle_dir`` and
        removes it (TemporaryDirectory) on every path.
        """
        try:
            with open(tmp_path, "rb") as f:
                f.readline()
                files = unpack(f, bundle_dir)
        except (BundleError, tarfile.TarError, OSError):
            _refuse(400, "bad_request", "上傳的封包無法解開。")
        if request["entry"] not in files:
            _refuse(400, "bad_request", "entry 不是封包裡的檔案。")
        try:
            findings = self._scan(bundle_dir)
        except ScanUnavailable:
            _refuse(503, "scan_unavailable", "掃描服務暫時不可用，請稍後再試。")
        if findings:
            _refuse(422, "content_refused", "內容掃描未通過，拒絕收下。",
                    findings=[{"rule": f.rule, "path": f.path} for f in findings])
        broken, warnings = inline_html(bundle_dir, request["entry"])
        if broken:
            _refuse(422, "page_incomplete", "頁面無法完整併入，缺少它需要的檔案。",
                    findings=[{"rule": f.rule, "path": f.path} for f in broken])
        # Inlining changes only .html/.htm pages; rescan just those.
        changed = [p for p in files if p.lower().endswith((".html", ".htm"))]
        if changed:
            try:
                rescan = self._scan_pages(bundle_dir, changed)
            except ScanUnavailable:
                _refuse(503, "scan_unavailable", "掃描服務暫時不可用，請稍後再試。")
            if rescan:
                _refuse(422, "content_refused", "內容掃描未通過，拒絕收下。",
                        findings=[{"rule": f.rule, "path": f.path} for f in rescan])
        return files, warnings

    def _scan_pages(self, bundle_dir, changed):
        """Rescan only the changed pages (a whole-tree rescan would flag
        findings the first scan already accepted)."""
        with self._workdir("rescan-") as tmp:
            for rel in changed:
                dest = os.path.join(tmp, *rel.split("/"))
                os.makedirs(os.path.dirname(dest), exist_ok=True)
                shutil.copyfile(os.path.join(bundle_dir, *rel.split("/")), dest)
            return self._scan(tmp)

    def _store_bundle(self, bundle_dir, files, entry):
        digests = {}
        for rel in files:
            digests[rel] = self._store.put(os.path.join(bundle_dir, *rel.split("/")))
        file_map = {
            rel: {"sha256": digests[rel], "size": os.path.getsize(os.path.join(bundle_dir, *rel.split("/")))}
            for rel in files
        }
        version_digest = hashlib.sha256(_canonical({"files": digests, "entry": entry})).hexdigest()
        version = {
            "digest": version_digest,
            "files": file_map,
            "entry": entry,
            "at": time.time(),
        }
        return version

    def _exposure_check(self, item_id, entry):
        quoted = "/".join(urllib.parse.quote(segment, safe="")
                          for segment in entry.split("/"))
        url = f"{self._config.content_origin}/{item_id}/{quoted}"
        # the reason goes to the journal: a refused share looks the same to the seat
        # whether the host cannot reach the content site or the site answers wrongly
        try:
            status = self._probe(url)
        except Exception as exc:
            reason = getattr(exc, "reason", None)
            detail = f"{type(exc).__name__}/{type(reason).__name__}" if reason else type(exc).__name__
            print(f"portal: exposure check failed: {detail}", file=sys.stderr)
            return False
        if status != 303:
            print(f"portal: exposure check failed: status {status}", file=sys.stderr)
        return status == 303

    def _inject_showcase_height(self, bundle_dir, entry):
        """Publish-tool step: the entry page of a framed slot reports its
        height to the framing page. Idempotent (marker), after the scan."""
        path = os.path.join(bundle_dir, *entry.split("/"))
        with open(path, "rb") as f:
            text = f.read().decode("utf-8")
        if "portal:height-report" in text:
            return
        at = text.rfind("</body>")
        if at < 0:
            text += _HEIGHT_SNIPPET
        else:
            text = text[:at] + _HEIGHT_SNIPPET + text[at:]
        with open(path, "wb") as f:
            f.write(text.encode("utf-8"))

    def _do_share(self, owner, request, tmp_path):
        with self._workdir("bundle-") as bundle_dir:
            files, warnings = self._prepare_bundle(bundle_dir, request, tmp_path)
            version = self._store_bundle(bundle_dir, files, request["entry"])
        try:
            item_id = self._registry.share(
                owner, request["title"], version, request["ttl"],
                suggested=request.get("suggest", []))
        except RegistryError:
            return _error(400, "bad_request", "登記項目失敗。")
        if not self._exposure_check(item_id, request["entry"]):
            try:
                self._registry.revoke(owner, item_id)
            except RegistryError:
                pass
            return _error(500, "exposure_check_failed", "曝光檢查失敗，項目已撤回。")
        item = self._registry.snapshot()["items"][item_id]
        return 200, {
            "ok": True,
            "id": item_id,
            "url": f"{self._config.home_origin}/open/{item_id}",
            "expires_at": item["expires_at"],
            "warnings": warnings,
        }

    def _showcase_meta(self, bundle_dir):
        """Card data from the bundle-root SHOWCASE.json: seat, first log line,
        updated_at, images. Display only: a missing or malformed file never
        blocks the publish; the pages fall back to owner / created_at."""
        try:
            with open(os.path.join(bundle_dir, "SHOWCASE.json"), encoding="utf-8") as f:
                data = json.load(f)
            if not isinstance(data, dict):
                return None
        except (OSError, ValueError):
            return None
        seat = data.get("seat") if isinstance(data.get("seat"), str) else ""
        log = data.get("log") if isinstance(data.get("log"), list) else []
        description = next((entry for entry in log if isinstance(entry, str) and entry), "")
        updated_at = None
        if isinstance(data.get("updated_at"), str):
            try:
                updated_at = datetime.fromisoformat(
                    data["updated_at"].replace("Z", "+00:00")).timestamp()
            except ValueError:
                updated_at = None
        images = data.get("images") if isinstance(data.get("images"), list) else []
        images = [img for img in images if isinstance(img, str) and img][:4]
        # Card badge: any link pointing at a private address marks the
        # showcase as LAN-only (home pages link out to LAN hosts).
        links = data.get("links") if isinstance(data.get("links"), list) else []
        lan_only = any(
            isinstance(link, dict) and isinstance(link.get("url"), str)
            and _is_private_url(link["url"])
            for link in links
        )
        return {"seat": seat.strip(), "description": description,
                "updated_at": updated_at, "images": images, "lan_only": lan_only}

    def _do_showcase(self, owner, request, tmp_path):
        with self._workdir("bundle-") as bundle_dir:
            files, warnings = self._prepare_bundle(bundle_dir, request, tmp_path)
            self._inject_showcase_height(bundle_dir, request["entry"])
            meta = self._showcase_meta(bundle_dir)
            version = self._store_bundle(bundle_dir, files, request["entry"])
        try:
            item_id = self._registry.showcase(
                owner, request["title"], version, ttl=_MAX_TTL,
                visibility=request.get("visibility"), meta=meta)
        except Revoked:
            return _error(400, "item_revoked", "這一頁已撤回，不能再直接發送；要恢復請用 restore。")
        except RegistryError:
            return _error(400, "bad_request", "登記項目失敗。")
        item = self._registry.snapshot()["items"][item_id]
        return 200, {
            "ok": True,
            "id": item_id,
            "url": f"{self._config.home_origin}/open/{item_id}",
            "expires_at": item["expires_at"],
            "visibility": item["visibility"],
            "warnings": warnings,
        }

    def _do_update(self, owner, request, tmp_path):
        with self._workdir("bundle-") as bundle_dir:
            files, warnings = self._prepare_bundle(bundle_dir, request, tmp_path)
            # a framed slot keeps its height snippet when its content is updated
            item = self._registry.snapshot()["items"].get(request["id"])
            if item is not None and item.get("kind", "doc") == "showcase":
                self._inject_showcase_height(bundle_dir, request["entry"])
            version = self._store_bundle(bundle_dir, files, request["entry"])
        try:
            self._registry.update(owner, request["id"], version, ttl=request.get("ttl"))
        except NotFound:
            return _error(404, "not_found", "找不到這個項目，或它不屬於你。")
        except Revoked:
            return _error(400, "item_revoked", "這一頁已撤回，不能再直接發送；要恢復請用 restore。")
        except RegistryError:
            return _error(400, "bad_request", "這個項目不能更新。")
        if not self._exposure_check(request["id"], request["entry"]):
            try:
                self._registry.revoke(owner, request["id"])
            except RegistryError:
                pass
            return _error(500, "exposure_check_failed", "曝光檢查失敗，項目已撤回。")
        item = self._registry.snapshot()["items"][request["id"]]
        return 200, {
            "ok": True,
            "id": request["id"],
            "url": f"{self._config.home_origin}/open/{request['id']}",
            "expires_at": item["expires_at"],
            "warnings": warnings,
        }
