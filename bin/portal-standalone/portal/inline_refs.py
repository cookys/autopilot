"""One HTML page of a bundle: resolve its references, inline what it may.

``Page`` answers whether a reference (``url()``, ``@import``, ``src`` …) points
inside the unpacked bundle and reads the file for inlining, counting every
inlined byte against the page limits. Faults become :class:`Broken` entries
(``<page>：<reference as written>``); warnings are 正體中文 sentences for what
still opens but degraded.
"""
from __future__ import annotations

import base64
import os
import re
from dataclasses import dataclass
from urllib.parse import quote, unquote

# Inlining limits, patchable so tests can exercise both.
MAX_FILE_BYTES = 5 * 1024 * 1024
MAX_PAGE_BYTES = 20 * 1024 * 1024

# data URI type per extension; anything else is application/octet-stream.
_MIME = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".svg": "image/svg+xml",
    ".ico": "image/x-icon",
    ".avif": "image/avif",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".ttf": "font/ttf",
    ".otf": "font/otf",
    ".mp3": "audio/mpeg",
    ".mp4": "video/mp4",
    ".webm": "video/webm",
    ".ogg": "audio/ogg",
    ".wav": "audio/wav",
    ".css": "text/css",
    ".js": "text/javascript",
}

_SCHEME_RE = re.compile(r"^[a-zA-Z][a-zA-Z0-9+.-]*:")


@dataclass(frozen=True)
class Broken:
    """One reference that will not load; ``path`` is ``<page>：<ref>``."""

    rule: str
    path: str


class Page:
    """One HTML page of the bundle unpacked at *root*; *page* is its relative path."""

    def __init__(self, root, page: str):
        self.root = str(root)
        self.page = page
        self.broken: list[Broken] = []
        self.warnings: list[str] = []
        self._seen: set = set()  # entries and sentences already listed
        self._used = 0
        self._sizes: dict[str, int] = {}
        self._data: dict[str, bytes] = {}

    # -- findings -----------------------------------------------------------------

    def fail(self, rule: str, ref: str) -> None:
        entry = Broken(rule, f"{self.page}：{ref}")
        if entry not in self._seen:
            self._seen.add(entry)
            self.broken.append(entry)

    def warn(self, sentence: str) -> None:
        if sentence not in self._seen:
            self._seen.add(sentence)
            self.warnings.append(sentence)

    # -- references ---------------------------------------------------------------

    def resolve(self, ref: str, base: str) -> str | None:
        """Relative path of the file *ref* names, or None.

        *base* is the relative path of the file containing the reference. None
        means leave the reference as it is; when the reference is a fault,
        ``resolve`` has added the entry.
        """
        ref = ref.strip()
        if not ref or ref.startswith("#") or ref[:5].lower() == "data:":
            return None
        if _SCHEME_RE.match(ref) or ref.startswith("//"):
            self.fail("external_address", ref)
            return None
        # Drop ?query and #fragment, percent-decode once; entries keep the ref
        # as it was written.
        path = unquote(ref.split("?", 1)[0].split("#", 1)[0])
        if not path:
            return None
        parts: list[str] = []
        if not path.startswith("/"):
            base_dir = base.rsplit("/", 1)[0] if "/" in base else ""
            parts.extend(base_dir.split("/") if base_dir else [])
        for seg in path.split("/"):
            if seg in ("", "."):
                continue
            if seg == "..":
                if not parts:
                    self.fail("missing_file", ref)
                    return None
                parts.pop()
            else:
                parts.append(seg)
        if not parts:
            self.fail("missing_file", ref)
            return None
        rel = "/".join(parts)
        if not os.path.isfile(os.path.join(self.root, *rel.split("/"))):
            self.fail("missing_file", ref)
            return None
        return rel

    def _take(self, relpath: str, ref: str) -> bytes | None:
        """Bytes of *relpath* within both limits; None with an entry otherwise.

        A file is read at most once per page, and one over a limit not at all.
        """
        path = os.path.join(self.root, *relpath.split("/"))
        size = self._sizes.get(relpath)
        if size is None:
            size = self._sizes[relpath] = os.stat(path).st_size
        data = self._data.get(relpath)
        if data is None and self._fits(size):
            with open(path, "rb") as f:
                data = f.read(MAX_FILE_BYTES + 1)
            size = self._sizes[relpath] = len(data)
            if size <= MAX_FILE_BYTES:
                self._data[relpath] = data
        if data is None or not self._fits(size):
            self.fail("file_too_large", ref)
            return None
        self._used += size
        return data

    def _fits(self, size: int) -> bool:
        return size <= MAX_FILE_BYTES and self._used + size <= MAX_PAGE_BYTES

    def read_text(self, relpath: str, ref: str) -> str | None:
        """Text content of *relpath* for inlining; None after an entry."""
        data = self._take(relpath, ref)
        if data is None:
            return None
        try:
            return data.decode("utf-8-sig")
        except UnicodeDecodeError:
            self.fail("not_supported", ref)
            return None

    def data_uri(self, relpath: str, ref: str) -> str | None:
        """data URI of *relpath* for inlining, keeping the ``#fragment`` of
        *ref*; None after an entry."""
        data = self._take(relpath, ref)
        if data is None:
            return None
        mime = _MIME.get(os.path.splitext(relpath)[1].lower(), "application/octet-stream")
        uri = f"data:{mime};base64," + base64.b64encode(data).decode("ascii")
        fragment = ref.strip().partition("#")[2]
        if fragment:  # quotes and spaces must not end the string it is put in
            uri += "#" + quote(fragment, safe="!$&'()*+,-./:;=?@#%~")
        return uri