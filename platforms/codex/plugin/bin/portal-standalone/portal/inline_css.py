"""Rewrite one CSS text: every @import, url() and image-set() reference the
bundle can carry, inline.

One pass over the text with a single token pattern: comments and strings are
recognised, so references inside them stay byte-identical, and text that was
put in (an imported sheet, a data URI) is never scanned again. ``base`` is the
relative path of the file the text came from; ``page`` is the
:class:`~portal.inline_refs.Page` that owns it and records faults.
"""
from __future__ import annotations

import re

from portal.inline_refs import Page

# An identifier, escapes included, with the "@" before it and the "(" after it.
_IDENT = r"(?:[-\w]|\\(?:[0-9a-fA-F]{1,6}[ \t\r\n\f]?|[^0-9a-fA-F\r\n\f]))++"
_TOKEN_RE = re.compile(r"/\*|[\"']|@?" + _IDENT + r"\(?")
_NAME_RE = re.compile(_IDENT)
_ESCAPE_RE = re.compile(r"\\(?:([0-9a-fA-F]{1,6})[ \t\r\n\f]?|(.))")
_SPACE_RE = re.compile(r"\s*")
_STATEMENT_RE = re.compile(r"/\*|[\"';]")
_IN_STRING_RE = {'"': re.compile(r'[\\"]'), "'": re.compile(r"[\\']")}
# Used with match(): only a rule at the very start of a sheet.
_CHARSET_RE = re.compile(r"\s*@charset\s[^;]*;")
# Sheets importing one another deeper than this are refused.
_MAX_IMPORT_DEPTH = 32


def inline_css(page: Page, text: str, base: str) -> str:
    """The style sheet *text* with every inlinable reference replaced.

    *base* is the relative path of the file the text came from. An import
    cycle is dropped without an entry; an import that stays (unresolvable)
    stays as written.
    """
    return _scan(page, text, base, ())


def _scan(page: Page, text: str, base: str, stack: tuple) -> str:
    out: list[str] = []
    pos = 0
    n = len(text)
    while pos < n:
        match = _TOKEN_RE.search(text, pos)
        if match is None:
            out.append(text[pos:])
            break
        out.append(text[pos:match.start()])
        pos = match.end()
        tok = match.group(0)
        if tok == "/*":
            end = _comment_end(text, match.start())
        elif tok in ('"', "'"):
            end = _string_end(text, match.start())
            if end is None:  # unterminated string runs to the end
                end = n
        else:
            called = tok.endswith("(")
            word = tok[:-1] if called else tok
            at = word.startswith("@")
            name = _unescape(word[1:] if at else word).lower()
            end, replacement = pos, None
            if "\\" in word and _hidden(name, at, called):
                page.fail("not_supported", word)
            elif at and name == "import" and not called:
                end, replacement = _parse_import(page, text, pos, base, stack)
            elif called and not at and name == "url":
                end, replacement = _parse_url(page, text, pos, base)
            elif called and not at and name.endswith("image-set"):
                end, replacement = _parse_image_set(page, text, pos, base)
                replacement = tok + replacement  # the spelling stays as written
            if replacement is not None:
                out.append(replacement)
                pos = end
                continue
        out.append(text[match.start():end])
        pos = end
    return "".join(out)


def _unescape(word: str) -> str:
    def char(match):
        if match.group(1) is None:
            return match.group(2)
        code = int(match.group(1), 16)
        return chr(code) if 0 < code <= 0x10FFFF else "\ufffd"

    return _ESCAPE_RE.sub(char, word)


def _hidden(name: str, at: bool, called: bool) -> bool:
    """Whether an escaped spelling hides a construct that loads a file."""
    if at:
        return name == "import"
    return called and (name in ("url", "src") or name.endswith("image-set"))


def _comment_end(text: str, start: int) -> int:
    end = text.find("*/", start + 2)
    return len(text) if end < 0 else end + 2


def _skip(text: str, pos: int) -> int:
    """Index of the next character that is neither white space nor comment."""
    while True:
        pos = _SPACE_RE.match(text, pos).end()
        if not text.startswith("/*", pos):
            return pos
        pos = _comment_end(text, pos)


def _statement_end(text: str, pos: int) -> int:
    """Index of the ";" that ends the statement at *pos*, or the text's end."""
    while True:
        match = _STATEMENT_RE.search(text, pos)
        if match is None:
            return len(text)
        if match.group() == ";":
            return match.start()
        if match.group() == "/*":
            pos = _comment_end(text, match.start())
        else:
            end = _string_end(text, match.start())
            pos = len(text) if end is None else end


def _string_end(text: str, start: int) -> int | None:
    """Index after the string that starts at *start*; None if unterminated."""
    stop = _IN_STRING_RE[text[start]]
    pos = start + 1
    while True:
        match = stop.search(text, pos)
        if match is None:
            return None
        if match.group() != "\\":
            return match.end()
        pos = match.end() + 1


def _paren_end(text: str, start: int) -> int:
    """Index after the parenthesis that closes the one at *start* (unterminated: end)."""
    depth = 0
    pos = start
    n = len(text)
    while pos < n:
        ch = text[pos]
        if ch in "\"'":
            j = _string_end(text, pos)
            if j is None:
                return n  # unterminated string; the paren runs to the end
            pos = j
            continue
        if ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
            if depth == 0:
                return pos + 1
        pos += 1
    return n


def _parse_import(page: Page, text: str, pos: int, base: str,
                  stack: tuple) -> tuple[int, str | None]:
    """Parse the @import statement whose reference starts at *pos*.

    Returns (end_index, replacement_or_None); None keeps the statement as is.
    """
    n = len(text)
    start = pos
    pos = _skip(text, pos)
    if pos < n and text[pos] in "\"'":
        str_end = _string_end(text, pos)
        if str_end is None:  # unterminated string; leave the statement as is
            return n, None
        ref = text[pos + 1:str_end - 1]
        after = str_end
    elif text[pos:pos + 4].lower() == "url(":
        arg = _skip(text, pos + 4)
        if arg < n and text[arg] in "\"'":
            str_end = _string_end(text, arg)
            if str_end is None:
                return n, None
            ref = text[arg + 1:str_end - 1]
            after = _skip(text, str_end)
        else:
            stop = arg
            while stop < n and not text[stop].isspace() and text[stop] != ")":
                stop += 1
            ref = text[arg:stop]
            after = _skip(text, stop)
        if after < n and text[after] == ")":
            after += 1  # consume the closing parenthesis
    else:
        # Not a reference we can parse; scan on right after @import.
        return start, None
    # Media list: everything up to the terminating semicolon.
    after = _skip(text, after)
    media = ""
    if after < n and text[after] != ";":
        stop = _statement_end(text, after)
        media = text[after:stop].strip()
        after = stop
    if after < n:
        after += 1  # consume the semicolon
    if media[:5].lower() == "layer" or media[:9].lower() == "supports(":
        page.fail("not_supported", ref)
        return after, None
    target = page.resolve(ref, base)
    if target is None:
        return after, None
    if target in stack:
        return after, ""  # cycle: drop the statement, no entry
    if len(stack) >= _MAX_IMPORT_DEPTH:
        page.fail("not_supported", ref)
        return after, None
    sheet = page.read_text(target, ref)
    if sheet is None:
        return after, None
    inner = _scan(page, sheet, target, stack + (target,))
    charset = _CHARSET_RE.match(inner)
    if charset:
        inner = inner[charset.end():]
    if media:
        return after, f"@media {media} {{{inner}}}"
    return after, inner


def _parse_url(page: Page, text: str, pos: int, base: str) -> tuple[int, str | None]:
    """Parse the url(...) whose argument starts at *pos*.

    Returns (end_index, replacement_or_None); None keeps the reference as is.
    """
    n = len(text)
    arg = _skip(text, pos)
    if arg < n and text[arg] in "\"'":
        str_end = _string_end(text, arg)
        if str_end is None:  # unterminated string; leave the reference as is
            return n, None
        ref = text[arg + 1:str_end - 1]
        after = _skip(text, str_end)
        if after < n and text[after] != ")":
            return str_end, None
    else:
        after = text.find(")", pos)
        after = n if after < 0 else after
        ref = text[pos:after].strip()
    if after < n:
        after += 1  # consume the closing parenthesis
    target = page.resolve(ref, base)
    if target is None:
        return after, None
    uri = page.data_uri(target, ref)
    if uri is None:
        return after, None
    return after, f"url(\"{uri}\")"


def _parse_image_set(page: Page, text: str, pos: int, base: str) -> tuple[int, str]:
    """Parse the image-set(...) whose argument starts at *pos*.

    One walk through the argument up to the matching parenthesis: a comment is
    copied; a string directly inside is a reference, and only the string is
    replaced with a quoted data URI; ``url(`` goes to :func:`_parse_url`; any
    other function (``type(``, ``linear-gradient(``) is copied up to its own
    closing parenthesis. Returns (end_index, replacement) where replacement
    is the argument plus the closing parenthesis; the caller keeps the
    opening ``image-set(`` with its spelling as written. Spaces, commas and
    resolution suffixes are copied byte-identically.
    """
    n = len(text)
    out: list[str] = []
    i = pos
    while i < n:
        ch = text[i]
        if ch == ")":
            out.append(ch)
            return i + 1, "".join(out)
        if ch == "/" and text[i + 1:i + 2] == "*":
            end = text.find("*/", i + 2)
            end = n if end < 0 else end + 2
            out.append(text[i:end])
            i = end
            continue
        if ch in "\"'":
            str_end = _string_end(text, i)
            if str_end is None:  # unterminated string runs to the end
                out.append(text[i:])
                return n, "".join(out)
            replacement = _image_set_ref(page, text[i + 1:str_end - 1], base)
            out.append(replacement if replacement is not None else text[i:str_end])
            i = str_end
            continue
        m = _NAME_RE.match(text, i)
        if m:
            j = m.end()
            if text[j:j + 1] == "(":
                word = m.group()
                name = _unescape(word).lower()
                if "\\" in word and _hidden(name, False, True):
                    page.fail("not_supported", word)
                if name == "url" and "\\" not in word:
                    end, replacement = _parse_url(page, text, j + 1, base)
                    out.append(replacement if replacement is not None else text[i:end])
                else:  # type(...), linear-gradient(...): copied, not scanned
                    end = _paren_end(text, j)
                    out.append(text[i:end])
                i = end
                continue
            out.append(m.group())
            i = j
            continue
        out.append(ch)
        i += 1
    return n, "".join(out)


def _image_set_ref(page: Page, ref: str, base: str) -> str | None:
    """Quoted data URI for a string directly inside image-set(, or None."""
    target = page.resolve(ref, base)
    if target is None:
        return None
    uri = page.data_uri(target, ref)
    return None if uri is None else f'"{uri}"'
