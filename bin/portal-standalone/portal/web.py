"""Request handler of the portal: one server, two hosts (home and content).

Every answer goes through ``Handler._send``: it adds the common headers and
writes exactly one access log line. The server object carries the shared state
(``config``, ``registry``, ``store``, ``intake``, ``accesslog``, ``now``).
"""
from __future__ import annotations

import ipaddress
import json
import os
import re
import sys
import traceback
from http.server import BaseHTTPRequestHandler
from urllib.parse import parse_qs, quote, unquote, urlsplit

from . import access, filetypes, pages
from .config import _is_loopback
from .registry import NotFound, RegistryError

_HOME_CSP = (
    "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; "
    "img-src {origin}; "
    "form-action 'self'; base-uri 'none'; frame-ancestors 'none'"
)
_PLAIN_CSP = "sandbox; default-src 'none'; frame-ancestors 'none'"
# the showcase page frames the item's content from the content origin
_SHOWCASE_CSP = (
    "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; "
    "form-action 'self'; base-uri 'none'; frame-ancestors 'none'; frame-src {origin}"
)
# the operator's doc page frames the same origin, without any script of its own
_DOC_CSP = (
    "default-src 'none'; style-src 'unsafe-inline'; "
    "form-action 'self'; base-uri 'none'; frame-ancestors 'none'; frame-src {origin}"
)
_HTML = "text/html; charset=utf-8"
_SINGLE_HEADERS = (
    "X-Auth-Provider", "X-Auth-User-Id", "X-Auth-Email", "X-Auth-Username",
    "X-Auth-Role", "Host", "Origin", "Content-Length",
)
_PROVIDERS = ("gitlab", "google")
_FETCH_SITES = ("none", "same-origin", "same-site", "cross-site")
_USER_ID_RE = re.compile(r"[A-Za-z0-9_-]{1,64}")
_LENGTH_RE = re.compile(r"[0-9]{1,18}")
_ITEM_ID_RE = re.compile(r"[0-9a-f]{32}")
_FORM_LIMIT = 64 * 1024
# larger than the form limit: closing with unread bytes can reset the answer away
_DRAIN_LIMIT = 1024 * 1024


class _Body:
    """The request body as a stream that never reads past Content-Length."""

    def __init__(self, handler):
        self._handler = handler

    def read(self, size=-1):
        remaining = self._handler._remaining
        if size is None or size < 0 or size > remaining:
            size = remaining
        data = self._handler.rfile.read(size) if size else b""
        self._handler._remaining -= len(data)
        return data


def _header_text(value):
    """Header bytes arrive decoded as latin-1; the ingress sends UTF-8."""
    if value is None:
        return None
    return value.encode("latin-1").decode("utf-8", "replace")


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    timeout = 30

    def handle_one_request(self):
        self.command = None
        self.headers = None
        self._answered = False
        self._kind = None
        self._person = None
        self._item = None
        self._version = None
        self._remaining = 0
        super().handle_one_request()

    def __getattr__(self, name):
        # every method, known or not, goes through the same checks
        if name.startswith("do_"):
            return self._handle
        raise AttributeError(name)

    def version_string(self):
        return "portal"

    def log_message(self, format, *args):
        """The access log is the only request log; stderr gets no request lines."""

    def send_error(self, code, message=None, explain=None):
        """Request lines and headers the base class rejects."""
        self.close_connection = True
        self._error(400 if self._peer_trusted() else 403)

    # -- answering -----------------------------------------------------------

    def _drain(self):
        """Keep the connection usable: discard an unread body, or close if it is large."""
        if 0 < self._remaining <= _DRAIN_LIMIT:
            try:
                _Body(self).read()
            except OSError:
                pass
        if self._remaining:
            self.close_connection = True
            self._remaining = 0

    def _send(self, code, body=b"", content_type=None, csp=None, headers=(), stream=None, length=None):
        self._drain()
        self._answered = True
        # only ever one of the four known words reaches the log; anything else is null
        request_headers = getattr(self, "headers", None)
        sites = request_headers.get_all("Sec-Fetch-Site") if request_headers is not None else []
        site = sites[0] if len(sites or []) == 1 and sites[0] in _FETCH_SITES else None
        self.server.accesslog.write(
            self._person, self._item, self._version, code, self._kind,
            self.command[:16] if self.command else None, site=site,
        )
        # an HTTP/0.9 request line would otherwise suppress all headers
        self.request_version = "HTTP/1.1"
        self.send_response(code)
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Cache-Control", "no-store")
        # under no-referrer a browser sends "Origin: null" on the home page's own forms
        self.send_header("Referrer-Policy", "same-origin" if self._kind == "home" else "no-referrer")
        # Content responses are embedded cross-origin by the home host
        # (shelf thumbnails); home responses stay same-origin only.
        self.send_header("Cross-Origin-Resource-Policy",
                         "cross-origin" if self._kind == "content" else "same-origin")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Content-Security-Policy",
                         csp or (_HOME_CSP.format(origin=self.server.config.content_origin)
                                 if self._kind == "home" else _PLAIN_CSP))
        if content_type:
            self.send_header("Content-Type", content_type)
        for name, value in headers:
            self.send_header(name, value)
        self.send_header("Content-Length", str(len(body) if length is None else length))
        if self.close_connection:
            self.send_header("Connection", "close")
        self.end_headers()
        if self.command == "HEAD":
            return
        if stream is None:
            self.wfile.write(body)
            return
        while True:
            chunk = stream.read(64 * 1024)
            if not chunk:
                break
            self.wfile.write(chunk)

    def _page(self, body, code=200, csp=None):
        self._send(code, body, _HTML, csp=csp)

    def _error(self, code):
        self._page(pages.error_page(code), code)

    def _redirect(self, location):
        self._send(303, headers=(("Location", location),))

    def _login(self, next_url):
        self._redirect(f"{self.server.config.login_url}?next={quote(next_url, safe='')}")

    # -- the checks every request passes --------------------------------------

    def _peer_trusted(self):
        config = self.server.config
        peer = ipaddress.ip_address(self.client_address[0].split("%", 1)[0])
        peer = getattr(peer, "ipv4_mapped", None) or peer
        if peer.is_loopback and _is_loopback(config.listen.rpartition(":")[0]):
            return True
        return any(peer in ipaddress.ip_network(net) for net in config.trusted_ingress)

    def _frame(self):
        """Set the unread body length; return False when the framing is unusable."""
        if self.headers.defects or self.headers.get("Transfer-Encoding") is not None:
            return False
        lengths = self.headers.get_all("Content-Length") or []
        if not lengths:
            return True
        if len(lengths) > 1 or not _LENGTH_RE.fullmatch(lengths[0].strip()):
            return False
        self._remaining = int(lengths[0])
        return True

    def _handle(self):
        try:
            self._checked()
        except TimeoutError:
            self.close_connection = True
            if not self._answered:
                self._error(408)
        except ConnectionError:
            self.close_connection = True
        except Exception as exc:
            # type and frames only: a message could quote request data
            print(f"portal: {type(exc).__name__}", file=sys.stderr)
            traceback.print_tb(exc.__traceback__, file=sys.stderr)
            self.close_connection = True
            if not self._answered:
                self._error(500)

    def _checked(self):
        config = self.server.config
        framed = self._frame()
        if not framed:
            self.close_connection = True
        if not self._peer_trusted():
            self.close_connection = True
            return self._error(403)
        host = self.headers.get("Host")
        if host == urlsplit(config.home_origin).netloc:
            self._kind = "home"
        elif host == urlsplit(config.content_origin).netloc:
            self._kind = "content"
        else:
            return self._error(421)
        if not framed or any(len(self.headers.get_all(n) or []) > 1 for n in _SINGLE_HEADERS):
            self.close_connection = True
            return self._error(400)
        provider = self.headers.get("X-Auth-Provider")
        user_id = self.headers.get("X-Auth-User-Id")
        principal = None
        if provider is not None and user_id is not None:
            if provider not in _PROVIDERS or not _USER_ID_RE.fullmatch(user_id):
                return self._error(400)
            principal = access.Principal(provider, user_id)
            self._person = principal.key
        if self._kind == "content":
            return self._content(principal)
        return self._home(principal)

    # -- home host -------------------------------------------------------------

    def _home(self, principal):
        path = self.path.split("?", 1)[0]
        if path == "/api/intake":
            return self._intake()
        if principal is not None:
            self.server.registry.saw(
                principal.provider, principal.user_id,
                _header_text(self.headers.get("X-Auth-Email")),
                _header_text(self.headers.get("X-Auth-Username")),
            )
        if self.command == "GET" and path == "/":
            return self._index(principal)
        if self.command == "GET" and path == "/pending":
            return self._pending(principal)
        if self.command == "GET" and path.startswith("/open/"):
            # self.path keeps the query; the stripped path above drops it
            item_id, _, query = self.path[len("/open/"):].partition("?")
            # saved is the ?saved=<visibility> echo after a share-panel save
            saved = parse_qs(query).get("saved", [None])[0]
            return self._open(principal, item_id, saved)
        if self.command == "POST" and path.startswith("/action/"):
            return self._action(principal, path[len("/action/"):])
        return self._error(404)

    def _operator_keys(self):
        return tuple(op.key for op in self.server.config.operators)

    def _index(self, principal):
        if principal is None:
            return self._login(self.server.config.home_origin + "/")
        operators = self._operator_keys()
        data = self.server.registry.snapshot()
        now = self.server.now()
        # an operator needs no bound person record
        if principal.key in operators:
            return self._page(pages.operator_page(
                data, now, operators,
                content_origin=self.server.config.content_origin))
        person = data["people"].get(principal.key)
        if person is None or person["state"] != "bound":
            return self._page(pages.pending_page(
                _header_text(self.headers.get("X-Auth-Username")),
                _header_text(self.headers.get("X-Auth-Email")),
            ))
        items = access.visible_items(data, principal, operators, now)
        return self._page(pages.reader_page(
            items, content_origin=self.server.config.content_origin))

    def _pending(self, principal):
        """Pending people with bind forms; operators only, like the actions."""
        if principal is None:
            return self._login(self.server.config.home_origin + "/pending")
        operators = self._operator_keys()
        if principal.key not in operators:
            return self._error(404)
        return self._page(pages.pending_detail_page(
            self.server.registry.snapshot(), operators))

    def _lookup(self, principal, item_id):
        """(decision, item or None, version or None); records item and version for the log."""
        data = self.server.registry.snapshot()
        decision = access.decide(data, item_id, principal, self._operator_keys(), self.server.now())
        if _ITEM_ID_RE.fullmatch(item_id):
            self._item = item_id
        item = data["items"].get(item_id)
        if item is None or decision not in (access.Decision.OK, access.Decision.GONE):
            return decision, None, None
        self._version = item["current"]
        version = next(v for v in item["versions"] if v["digest"] == item["current"])
        return decision, item, version

    def _open(self, principal, item_id, saved=None):
        config = self.server.config
        decision, item, version = self._lookup(principal, item_id)
        if decision is access.Decision.LOGIN:
            return self._login(config.home_origin + self.path)
        if decision is access.Decision.HIDDEN:
            return self._error(404)
        if decision is access.Decision.GONE:
            return self._error(410)
        entry = "/".join(quote(part, safe="") for part in version["entry"].split("/"))
        src = f"{config.content_origin}/{item_id}/{entry}"
        if item.get("kind", "doc") == "showcase":
            # the content stays on the content host; this page frames it and
            # (for operators) carries the share panel
            csp = _SHOWCASE_CSP.format(origin=config.content_origin)
            is_operator = principal.key in self._operator_keys()
            if saved not in ("login", "allowlist", "private"):
                saved = None
            people = self.server.registry.snapshot().get("people", {}) if is_operator else None
            return self._page(pages.showcase_page(item, src, is_operator, saved, people), csp=csp)
        # operators get the doc framed with its share panel; everyone else is
        # sent straight to the content host, as before
        if principal.key in self._operator_keys():
            return self._page(pages.doc_page(item, src),
                              csp=_DOC_CSP.format(origin=config.content_origin))
        return self._redirect(f"{config.content_origin}/{item_id}/{entry}")

    def _intake(self):
        if self.command != "POST" or self.server.intake is None:
            return self._error(404)
        length = self._remaining if self.headers.get("Content-Length") is not None else None
        status, answer = self.server.intake(self.headers, _Body(self), length)
        # an answer before the whole body was read ends the connection
        if self._remaining or length is None:
            self.close_connection = True
        self._send(status, json.dumps(answer, ensure_ascii=False).encode("utf-8"),
                   "application/json; charset=utf-8")

    def _action(self, principal, name):
        if name not in ("readers", "bind", "unbind", "revoke", "restore", "level", "showcase_visibility"):
            return self._error(404)
        sites = self.headers.get_all("Sec-Fetch-Site") or []
        if (self.headers.get("Origin") != self.server.config.home_origin
                or any(site != "same-origin" for site in sites)):
            return self._error(403)
        if principal is None or principal.key not in self._operator_keys():
            return self._error(404)
        if self.headers.get("Content-Length") is None:
            self.close_connection = True
            return self._error(411)
        if self._remaining > _FORM_LIMIT:
            return self._error(413)
        length = self._remaining
        body = _Body(self).read()
        if len(body) != length:
            self.close_connection = True
            return self._error(400)
        try:
            form = parse_qs(body.decode("utf-8"), keep_blank_values=True, errors="strict")
            target = self._apply(principal.key, name, {k: v[0] for k, v in form.items()})
        except NotFound:
            return self._error(404)
        except (RegistryError, KeyError, UnicodeDecodeError):
            return self._error(400)
        return self._redirect(target or "/")

    def _apply(self, actor, name, form):
        """Run one operator action; a missing field raises KeyError.
        Returns the redirect target, or None for the home page."""
        registry = self.server.registry
        if name in ("readers", "level", "revoke", "restore", "showcase_visibility") and _ITEM_ID_RE.fullmatch(form["id"]):
            self._item = form["id"]
        if name == "readers":
            readers = [r for r in re.split(r"[\s,]+", form["readers"]) if r]
            registry.set_readers(actor, form["id"], readers)
        elif name == "level":
            registry.set_level(actor, form["id"], form["level"])
        elif name == "showcase_visibility":
            readers = None
            if "readers" in form:
                readers = [r for r in re.split(r"[\s,]+", form["readers"]) if r]
            registry.set_showcase_share(actor, form["id"], form["visibility"], readers)
            # the page echoes what was stored: 已儲存，現在誰看得到：…
            return f"/open/{form['id']}?saved={form['visibility']}"
        elif name == "revoke":
            registry.revoke(actor, form["id"], by_operator=True)
        elif name == "restore":
            registry.restore(actor, form["id"], by_operator=True)
        elif name == "bind":
            registry.bind(actor, form["person"], form["bound_to"])
        else:
            registry.unbind(actor, form["person"])
        return None

    # -- content host ----------------------------------------------------------

    def _content(self, principal):
        if self.command not in ("GET", "HEAD"):
            return self._error(403)
        parts = self.path.split("?", 1)[0].split("/", 2)
        if len(parts) < 2 or parts[0]:
            return self._content_not_found()
        item_id = unquote(parts[1])
        relpath = unquote(parts[2]) if len(parts) == 3 else ""
        decision, _, version = self._lookup(principal, item_id)
        if decision is access.Decision.LOGIN:
            # pages here are written by others, so this origin is not a login
            # return address: come back through /open on the home host
            home = self.server.config.home_origin
            return self._login(f"{home}/open/{quote(item_id, safe='')}")
        if decision is access.Decision.HIDDEN:
            return self._content_not_found()
        if decision is access.Decision.GONE:
            return self._error(410)
        info = version["files"].get(relpath)
        if info is None:
            return self._content_not_found()
        content_type, disposition, csp = filetypes.describe(relpath)
        # the showcase page on the home host embeds content here in an iframe;
        # allow exactly that origin to frame us instead of 'none'
        csp = csp.replace(
            "frame-ancestors 'none'", f"frame-ancestors {self.server.config.home_origin}"
        )
        headers = (("Content-Disposition", disposition),) if disposition else ()
        with self.server.store.open(info["sha256"]) as stream:
            length = stream.seek(0, os.SEEK_END)
            stream.seek(0)
            # recorded before the answer goes out, so a list read after it sees the time
            if principal is not None and principal.key in self._operator_keys():
                try:
                    self.server.registry.mark_operator_opened(item_id)
                except Exception:
                    pass
            self._send(200, content_type=content_type, csp=csp, headers=headers,
                       stream=stream, length=length)

    def _content_not_found(self):
        """The one 404 of the content host: hidden, missing and wrong path look alike."""
        self._error(404)
