"""Content type and policy for a file by its extension. Pure function, no I/O."""
from __future__ import annotations

from urllib.parse import quote

_SANDBOX_CSP = (
    "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; "
    "style-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:; "
    "connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'"
)
_PLAIN_CSP = "default-src 'none'; frame-ancestors 'none'"

_INLINE = {
    "html": ("text/html; charset=utf-8", _SANDBOX_CSP),
    "htm": ("text/html; charset=utf-8", _SANDBOX_CSP),
    "svg": ("image/svg+xml; charset=utf-8", _SANDBOX_CSP),
    "png": ("image/png", _PLAIN_CSP),
    "jpg": ("image/jpeg", _PLAIN_CSP),
    "jpeg": ("image/jpeg", _PLAIN_CSP),
    "gif": ("image/gif", _PLAIN_CSP),
    "webp": ("image/webp", _PLAIN_CSP),
    "pdf": ("application/pdf", _PLAIN_CSP),
    "txt": ("text/plain; charset=utf-8", _PLAIN_CSP),
    "md": ("text/plain; charset=utf-8", _PLAIN_CSP),
    "csv": ("text/plain; charset=utf-8", _PLAIN_CSP),
    "json": ("text/plain; charset=utf-8", _PLAIN_CSP),
    "log": ("text/plain; charset=utf-8", _PLAIN_CSP),
    "css": ("text/css; charset=utf-8", _PLAIN_CSP),
    "js": ("text/javascript; charset=utf-8", _PLAIN_CSP),
}


def describe(relpath):
    """Return (content_type, disposition_or_None, csp) for a file by extension.

    Known types are inline; html and svg also carry the sandbox policy.
    Everything else is an attachment with an RFC 5987 encoded filename.
    """
    base = relpath.rsplit("/", 1)[-1]
    ext = base.rsplit(".", 1)[-1].lower() if "." in base else ""
    if ext in _INLINE:
        content_type, csp = _INLINE[ext]
        return content_type, None, csp
    disposition = "attachment; filename*=UTF-8''" + quote(base, safe="")
    return "application/octet-stream", disposition, _PLAIN_CSP
