"""Unpack seat bundles safely, then inline the files a sandboxed page needs.

The sandboxed page has an opaque origin, so the browser loads no separate
stylesheet, script or image: everything it needs must be inside the page.
``inline_html`` splices replacements into the original text of each page (all
other bytes stay) and reports what will not load.
"""
from __future__ import annotations

import html
import os
import re
import tarfile
from html.parser import HTMLParser

from .inline_css import inline_css
from .inline_refs import Page

MAX_NAME_BYTES = 200


class BundleError(Exception):
    """The tar cannot be unpacked safely."""


class _Unsafe(Exception):
    """Internal: one tar member is unsafe; carries the reason."""


# --------------------------------------------------------------------------- unpack


def unpack(fileobj, dest, max_bytes=50 * 1024 * 1024, max_files=500):
    """Unpack an uncompressed tar from *fileobj* into *dest*.

    Returns the sorted list of relative file paths (``/`` separated).
    Regular files and directories only; anything unsafe raises BundleError.
    Byte counts are measured while reading, never taken from headers.
    """
    try:
        archive = tarfile.open(fileobj=fileobj, mode="r|")
    except tarfile.TarError as exc:
        raise BundleError(f"cannot read tar: {exc}") from exc
    dest = str(dest)
    seen = set()          # casefolded relative paths already claimed
    files = []
    total = 0
    count = 0
    try:
        for member in archive:
            _check_member(member)
            if member.isdir():
                target = os.path.join(dest, *member.name.rstrip("/").split("/"))
                os.makedirs(target, exist_ok=True)
                continue
            count += 1
            if count > max_files:
                raise BundleError(f"too many files (limit {max_files})")
            rel = member.name
            key = rel.casefold()
            if key in seen:
                raise BundleError(f"duplicate file name: {rel!r}")
            seen.add(key)
            target = os.path.join(dest, *rel.split("/"))
            os.makedirs(os.path.dirname(target), exist_ok=True)
            written = 0
            try:
                stream = archive.extractfile(member)
                if stream is None:
                    raise BundleError(f"cannot extract {rel!r}: no data stream")
                with open(target, "wb") as out, stream:
                    while True:
                        chunk = stream.read(64 * 1024)
                        if not chunk:
                            break
                        written += len(chunk)
                        total += len(chunk)
                        if written > max_bytes or total > max_bytes:
                            raise _Unsafe("too many bytes")
                        out.write(chunk)
            except _Unsafe:
                raise BundleError("bundle exceeds the size limit")
            except (tarfile.TarError, OSError) as exc:
                raise BundleError(f"cannot extract {rel!r}: {exc}") from exc
            files.append(rel)
    except tarfile.TarError as exc:
        raise BundleError(f"cannot read tar: {exc}") from exc
    return sorted(files)


def _check_member(member):
    if member.issym() or member.islnk():
        raise BundleError(f"link member refused: {member.name!r}")
    if not (member.isfile() or member.isdir()):
        raise BundleError(f"non-regular member refused: {member.name!r}")
    name = member.name
    if member.isdir():
        name = name.rstrip("/")
    if not name or name == "." or name.startswith("/") or "\\" in name:
        raise BundleError(f"unsafe member name: {member.name!r}")
    if len(name.encode("utf-8", "surrogateescape")) > MAX_NAME_BYTES:
        raise BundleError(f"member name too long: {name[:32]!r}…")
    for part in name.split("/"):
        if part in ("", ".", ".."):
            raise BundleError(f"unsafe member name: {name!r}")
    if any(ord(c) < 0x20 or ord(c) == 0x7F for c in name):
        raise BundleError(f"control character in member name: {name!r}")


# --------------------------------------------------------------------------- HTML

_STYLE_CLOSE_RE = re.compile(r"</(?=style)", re.IGNORECASE)
_SCRIPT_CLOSE_RE = re.compile(r"</(?=script)", re.IGNORECASE)
# "module", no type, and the JavaScript MIME types of the MIME Sniffing standard.
_JS_TYPES = frozenset((
    "", "module",
    "application/ecmascript", "application/javascript", "application/x-ecmascript",
    "application/x-javascript", "text/ecmascript", "text/javascript",
    "text/javascript1.0", "text/javascript1.1", "text/javascript1.2",
    "text/javascript1.3", "text/javascript1.4", "text/javascript1.5",
    "text/jscript", "text/livescript", "text/x-ecmascript", "text/x-javascript",
))
_SCRIPT_OPEN_RE = re.compile(r"<s(?=cript)", re.IGNORECASE)
_SRCSET_GAP_RE = re.compile(r"[\t\n\f\r ,]*")
_SRCSET_URL_RE = re.compile(r"[^\t\n\f\r ]*")
_SRCSET_STOP_RE = re.compile(r"[(),]")
_NETWORK_RE = re.compile(
    r"fetch\(|XMLHttpRequest|new\s+Worker\(|(?<![\w$.])import\s*\(")
# A static import (not ``import(``, ``import.meta`` or a key) or a re-export.
_STATIC_IMPORT_RE = re.compile(
    r"(?<![\w$.])(?:import(?![\w$])\s*(?=[\w$\"'{*])"
    r"|export\s*(?:\*|\{[^{}]*\}\s*from(?![\w$])))")
_JS_SPECIAL_RE = re.compile(r"//|/\*|[\"'`]")
_JS_STRING_END_RE = {
    '"': re.compile(r'[\\"\n]'),
    "'": re.compile(r"[\\'\n]"),
    "`": re.compile(r"[\\`]"),
}


# Elements and the attributes that each name one file.
_FILE_ATTRS = {
    "img": ("src",),
    "source": ("src",),
    "video": ("src", "poster"),
    "audio": ("src",),
    "image": ("href", "xlink:href"),
}
_EMBEDS = ("iframe", "object", "embed")
# Elements whose file cannot be inlined, with the attributes that name it.
_REFUSED = {
    "use": ("href", "xlink:href"),
    "feimage": ("href", "xlink:href"),
    "track": ("src",),
    "frame": ("src",),
}
_BACKGROUND_TAGS = ("body", "table", "td", "th")


def _js_code(text: str) -> str:
    """*text* with comments blanked and string literals emptied, in one pass.

    Regular expression literals are not recognised; this only feeds the search
    for static imports.
    """
    out = []
    pos = 0
    n = len(text)
    while True:
        match = _JS_SPECIAL_RE.search(text, pos)
        if match is None:
            out.append(text[pos:])
            return "".join(out)
        out.append(text[pos:match.start()])
        token = match.group(0)
        pos = match.end()
        if token == "//":
            end = text.find("\n", pos)
            pos = n if end < 0 else end
            out.append(" ")
        elif token == "/*":
            end = text.find("*/", pos)
            pos = n if end < 0 else end + 2
            out.append(" ")
        else:
            while True:
                stop = _JS_STRING_END_RE[token].search(text, pos)
                if stop is None:
                    pos = n
                    break
                if stop.group(0) == "\\":
                    pos = stop.end() + 1
                    continue
                pos = stop.end()
                break
            out.append('""')


def _script_text(text: str) -> str:
    """File text that can stand inside a ``<script>`` element."""
    # "<!--" followed by "<script" would hide the end tag from the browser. The
    # \u escape reads the same in strings, templates, regular expressions and
    # identifiers.
    if "<!--" in text and _SCRIPT_OPEN_RE.search(text):
        text = _SCRIPT_OPEN_RE.sub(
            lambda m: "<\\u0073" if m.group()[1] == "s" else "<\\u0053", text)
    return _SCRIPT_CLOSE_RE.sub(r"<\\/", text)


def _srcset_urls(value: str):
    """``(start, end, url)`` of each candidate, split as the HTML standard does."""
    pos = _SRCSET_GAP_RE.match(value).end()
    while pos < len(value):
        end = _SRCSET_URL_RE.match(value, pos).end()
        url = value[pos:end].rstrip(",")
        yield pos, pos + len(url), url
        if pos + len(url) == end:  # descriptors run to a comma outside ()
            depth = 0
            while True:
                stop = _SRCSET_STOP_RE.search(value, end)
                if stop is None:
                    return
                end = stop.end()
                if stop.group() == "(":
                    depth += 1
                elif stop.group() == ")":
                    depth = max(depth - 1, 0)
                elif not depth:
                    break
        pos = _SRCSET_GAP_RE.match(value, end).end()


def _attributes(tag_text: str) -> dict:
    """Attributes of a start tag: name -> (value, lead, value_start, end).

    ``lead`` is where the white space before the name begins; ``value_start``
    to ``end`` covers the value with its quotes (empty for a bare attribute).
    The first of two equal names wins, as in a browser.
    """
    found: dict = {}
    n = len(tag_text) - 1  # the final ">"
    pos = 1
    while pos < n and not tag_text[pos].isspace() and tag_text[pos] != "/":
        pos += 1
    while True:
        lead = pos
        while pos < n and (tag_text[pos].isspace() or tag_text[pos] == "/"):
            pos += 1
        if pos >= n:
            return found
        start = pos
        pos += 1
        while pos < n and not tag_text[pos].isspace() and tag_text[pos] not in "/=":
            pos += 1
        name = tag_text[start:pos].lower()
        value, value_start, end = "", pos, pos
        after = pos
        while after < n and tag_text[after].isspace():
            after += 1
        if after < n and tag_text[after] == "=":
            after += 1
            while after < n and tag_text[after].isspace():
                after += 1
            value_start = after
            if after < n and tag_text[after] in "\"'":
                close = tag_text.find(tag_text[after], after + 1)
                end = n if close < 0 else close + 1
                value = tag_text[after + 1:n if close < 0 else close]
            else:
                end = after
                while end < n and not tag_text[end].isspace():
                    end += 1
                value = tag_text[after:end]
            pos = end
        found.setdefault(name, (html.unescape(value), lead, value_start, end))


def _rewrite_tag(tag_text: str, attrs: dict, changes: dict) -> str:
    """*tag_text* with each changed value replaced; a None value drops the attribute."""
    spans = []
    for name, new in changes.items():
        _value, lead, value_start, end = attrs[name]
        if new is None:
            glue = "" if tag_text[end] in "/>" or tag_text[end].isspace() else " "
            spans.append((lead, end, glue))
        else:
            spans.append((value_start, end, f'"{html.escape(new, quote=True)}"'))
    return _splice(tag_text, spans)


def _splice(text: str, edits: list) -> str:
    """Apply non-overlapping ``(start, end, replacement)`` edits to *text*."""
    out = []
    pos = 0
    for start, end, replacement in sorted(edits, key=lambda e: (e[0], e[1])):
        out.append(text[pos:start])
        out.append(replacement)
        pos = end
    out.append(text[pos:])
    return "".join(out)


class _Finder(HTMLParser):
    """Finds positions in one page and collects edits; never rebuilds it."""

    def __init__(self, page: Page, text: str):
        super().__init__()
        self._page = page
        self._text = text
        self._lines = [0]
        pos = text.find("\n")
        while pos >= 0:
            self._lines.append(pos + 1)
            pos = text.find("\n", pos + 1)
        self.edits: list = []
        self._open = None  # (tag, start, raw, attrs) of an open <script> or <style>
        self._late: list = []  # inlined defer/async scripts, in document order
        self._body_end = None

    def _offset(self) -> int:
        line, column = self.getpos()
        return self._lines[line - 1] + column

    def _data_uri(self, ref: str) -> str | None:
        target = self._page.resolve(ref, self._page.page)
        return None if target is None else self._page.data_uri(target, ref)

    def _stylesheet(self, attrs: dict) -> str | None:
        """The ``<style>`` element that replaces a stylesheet link, or None."""
        rel = attrs.get("rel", ("",))[0].lower().split()
        if ("stylesheet" not in rel or "alternate" in rel or "disabled" in attrs
                or "href" not in attrs):
            return None
        ref = attrs["href"][0]
        target = self._page.resolve(ref, self._page.page)
        sheet = None if target is None else self._page.read_text(target, ref)
        if sheet is None:
            return None
        css = _STYLE_CLOSE_RE.sub(r"<\\/", inline_css(self._page, sheet, target))
        media = ""
        if "media" in attrs:
            media = f' media="{html.escape(attrs["media"][0], quote=True)}"'
        return f"<style{media}>{css}</style>"

    def _style_text(self, start: int, end: int) -> None:
        """Rewrite the content of a ``<style>`` element already in the page."""
        text = self._text[start:end]
        css = inline_css(self._page, text, self._page.page)
        if css != text:
            self.edits.append((start, end, _STYLE_CLOSE_RE.sub(r"<\\/", css)))

    def _check_script(self, kind: str, text: str, ref: str) -> None:
        if kind == "module" and _STATIC_IMPORT_RE.search(_js_code(text)):
            self._page.fail("not_supported", ref)
        if _NETWORK_RE.search(text):
            self._page.warn(f"{self._page.page}：腳本會另外讀取資料，開啟時讀不到。")

    def _script(self, start: int, raw: str, attrs: dict, body_end: int, end: int) -> None:
        """One script element: ``start`` to ``end``, its text ending at ``body_end``."""
        kind = attrs.get("type", ("",))[0].strip().lower()
        if kind not in _JS_TYPES:  # a data block; the browser does not load it
            return
        if "src" not in attrs:
            self._check_script(kind, self._text[start + len(raw):body_end],
                               '<script type="module">')
            return
        ref = attrs["src"][0]
        if ref.strip()[:5].lower() == "data:":
            self._page.fail("not_supported", ref)
            return
        target = self._page.resolve(ref, self._page.page)
        text = None if target is None else self._page.read_text(target, ref)
        if text is None:
            return
        self._check_script(kind, text, ref)
        text = _script_text(text)
        dropped = ("src", "defer", "async", "integrity", "crossorigin")
        tag_text = _rewrite_tag(raw, attrs, {name: None for name in dropped if name in attrs})
        if tag_text.endswith("/>"):
            tag_text = tag_text[:-2] + ">"
        element = f"{tag_text}{text}</script>"
        if kind != "module" and ("defer" in attrs or "async" in attrs):
            self._late.append(element)
            element = ""
        self.edits.append((start, end, element))

    def _srcset(self, value: str) -> str | None:
        """*value* with its files inlined, or None when nothing changes."""
        edits = []
        for start, end, url in _srcset_urls(value):
            uri = self._data_uri(url)
            if uri is not None:
                edits.append((start, end, uri))
        return _splice(value, edits) if edits else None

    def _element(self, tag: str, attrs: dict, changes: dict) -> None:
        if "style" in attrs:
            value = attrs["style"][0]
            css = inline_css(self._page, value, self._page.page)
            if css != value:
                changes["style"] = css
        if tag in _EMBEDS:
            ref = attrs.get("src", attrs.get("data", ("",)))[0]
            self._page.fail("not_supported", ref or f"<{tag}>")
            return
        if tag == "base" and "href" in attrs:
            self._page.fail("not_supported", attrs["href"][0] or "<base>")
            return
        if tag in _REFUSED:
            ref = next((attrs[name][0] for name in _REFUSED[tag] if name in attrs), "").strip()
            if ref and not ref.startswith("#") and ref[:5].lower() != "data:":
                self._page.fail("not_supported", ref)
            return
        names = _FILE_ATTRS.get(tag, ())
        if tag in _BACKGROUND_TAGS:
            names = ("background",)
        if tag == "link" and "icon" in attrs.get("rel", ("",))[0].lower().split():
            names = ("href",)
        elif tag == "input" and attrs.get("type", ("",))[0].lower() == "image":
            names = ("src",)
        for name in names:
            if name in attrs:
                uri = self._data_uri(attrs[name][0])
                if uri is not None:
                    changes[name] = uri
        if tag in ("img", "source") and "srcset" in attrs:
            srcset = self._srcset(attrs["srcset"][0])
            if srcset is not None:
                changes["srcset"] = srcset

    def handle_starttag(self, tag, attrs):
        start = self._offset()
        raw = self.get_starttag_text()
        found = _attributes(raw)
        if tag == "link":
            style = self._stylesheet(found)
            if style is not None:
                self.edits.append((start, start + len(raw), style))
                return
        changes: dict = {}
        if tag != "script":  # a script is replaced as a whole, at its end tag
            self._element(tag, found, changes)
        if changes:
            self.edits.append((start, start + len(raw), _rewrite_tag(raw, found, changes)))
        if tag in ("script", "style"):
            self._open = (tag, start, raw, found)

    def handle_startendtag(self, tag, attrs):
        self.handle_starttag(tag, attrs)
        if self._open is None:
            return
        _tag, start, raw, found = self._open
        self._open = None
        end = start + len(raw)
        if tag == "script" and "src" in found:
            self._script(start, raw, found, end, end)

    def handle_endtag(self, tag):
        if tag == "body":
            self._body_end = self._offset()
        if self._open is not None and tag == self._open[0]:
            start = self._offset()
            close = self._text.find(">", start)
            self._close(start, len(self._text) if close < 0 else close + 1)

    def _close(self, body_end: int, end: int) -> None:
        """Finish the open element, whose text ends at *body_end*."""
        tag, start, raw, attrs = self._open
        self._open = None
        if tag == "style":
            self._style_text(start + len(raw), body_end)
        else:
            self._script(start, raw, attrs, body_end, end)

    def finish(self) -> None:
        self.close()
        if self._open is not None:  # no end tag: the element runs to the end
            self._close(len(self._text), len(self._text))
        if self._late:
            at = len(self._text) if self._body_end is None else self._body_end
            self.edits.append((at, at, "".join(self._late)))


def _process_page(root: str, page: Page) -> None:
    path = os.path.join(root, *page.page.split("/"))
    with open(path, "rb") as f:
        raw = f.read()
    try:
        text = raw.decode("utf-8")
        finder = _Finder(page, text)
        finder.feed(text)
        finder.finish()
    except (UnicodeDecodeError, AssertionError):  # HTMLParser asserts on bad "<!["
        page.fail("not_supported", page.page)
        return
    if finder.edits:
        with open(path, "wb") as f:
            f.write(_splice(text, finder.edits).encode("utf-8"))


def inline_html(root, entry=None) -> tuple[list, list]:
    """Inline bundle references into every ``.html``/``.htm`` under *root*.

    Returns ``(broken, warnings)`` over all pages. *entry* is accepted for the
    caller; the whole bundle is covered regardless.
    """
    pages = []
    for dirpath, _dirnames, filenames in os.walk(root):
        for name in filenames:
            if name.lower().endswith((".html", ".htm")):
                pages.append(os.path.relpath(os.path.join(dirpath, name), root)
                             .replace(os.sep, "/"))
    broken: list = []
    warnings: list = []
    for rel in sorted(pages):
        page = Page(root, rel)
        _process_page(str(root), page)
        broken.extend(page.broken)
        warnings.extend(page.warnings)
    return broken, warnings
