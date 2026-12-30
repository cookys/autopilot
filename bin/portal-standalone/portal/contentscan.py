"""Scan an unpacked bundle before it is stored.

Three checks, all reusing existing rules where they exist:

* credentials, via ``labtool.audit.run_gitleaks`` — if gitleaks is not
  installed, :func:`scan` raises :class:`ScanUnavailable` and intake must
  refuse; unscanned content is never accepted.
* transcript markers, via the patterns in ``hooks/transcripts.ere`` run with
  ``grep -E -i -l -f`` over the unpacked files.
* seat-screen signs: a text file with 3 or more lines matching a small,
  conservative list of terminal-agent screen markers.

Internal host names, private addresses and home paths are *not* findings:
portal is for internal documents. Findings carry a rule and a path only,
never the matched text.
"""
from __future__ import annotations

import os
import re
import shutil
import subprocess
import tempfile
from dataclasses import dataclass

from labtool import audit

# Conservative: only lines that look like a terminal agent's screen dump
# (transcript framing, ANSI escape sequences, agent status lines). A plain
# document does not contain three of these.
_SCREEN_MARKERS = (
    re.compile(r"^\s*❯\s"),                                    # agent prompt line
    re.compile(r"\x1b\[[0-9;]*[A-Za-z]"),                     # ANSI escape sequence
    # one \d, not \d+: the same lines match, and a long digit run stays linear
    re.compile(r"^\s*\(.*\d tokens used", re.IGNORECASE),      # agent status line
    re.compile(r"^\s*✻\s"),                                    # agent activity glyph
)

_TEXT_EXT = {
    "", ".txt", ".md", ".markdown", ".html", ".htm", ".css", ".js", ".mjs",
    ".json", ".xml", ".svg", ".csv", ".log", ".yml", ".yaml", ".toml",
    ".py", ".sh", ".cfg", ".ini", ".rst",
}
_MAX_TEXT_BYTES = 5 * 1024 * 1024
_MAX_SCREEN_LINES = 3


@dataclass(frozen=True)
class Finding:
    rule: str
    path: str


class ScanUnavailable(RuntimeError):
    """The credential scanner cannot run; intake must refuse, not accept."""


def _patterns_path() -> str:
    from labtool import REPO_ROOT
    return os.path.join(REPO_ROOT, "hooks", "transcripts.ere")


def _pattern_lines(path: str) -> list:
    """Only the pattern lines of transcripts.ere: no comments, no empty lines."""
    with open(path, encoding="utf-8") as f:
        return [line.rstrip("\n") for line in f
                if line.strip() and not line.lstrip().startswith("#")]


def _transcript_findings(root: str, findings: list):
    path = _patterns_path()
    if not os.path.isfile(path):
        raise ScanUnavailable(f"transcript patterns missing: {path}")
    try:
        patterns = _pattern_lines(path)
    except OSError as exc:
        raise ScanUnavailable(f"transcript patterns unreadable: {exc}") from exc
    files = sorted(_walk_files(root))
    if not files:
        return
    try:
        with tempfile.NamedTemporaryFile("w", encoding="utf-8", delete=False) as f:
            f.write("\n".join(patterns) + "\n")
            pattern_file = f.name
        try:
            proc = subprocess.run(
                [shutil.which("grep") or "grep", "-E", "-i", "-l", "-f", pattern_file, *files],
                capture_output=True, text=True, timeout=60,
            )
        finally:
            os.unlink(pattern_file)
    except (OSError, subprocess.SubprocessError) as exc:
        raise ScanUnavailable(f"grep failed: {exc}") from exc
    if proc.returncode not in (0, 1):
        raise ScanUnavailable(f"grep failed ({proc.returncode}): {proc.stderr.strip()[:200]}")
    for line in proc.stdout.splitlines():
        line = line.strip()
        if line:
            findings.append(Finding("transcript", os.path.relpath(line, root).replace(os.sep, "/")))


def _walk_files(root: str):
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted(dirnames)
        for name in sorted(filenames):
            yield os.path.join(dirpath, name)


def _screen_findings(root: str, findings: list):
    for abs_path in _walk_files(root):
        rel = os.path.relpath(abs_path, root).replace(os.sep, "/")
        ext = os.path.splitext(abs_path)[1].lower()
        if ext not in _TEXT_EXT or os.path.getsize(abs_path) > _MAX_TEXT_BYTES:
            continue
        try:
            with open(abs_path, "rb") as f:
                text = f.read().decode("utf-8", errors="strict")
        except (OSError, UnicodeDecodeError):
            continue
        hits = 0
        for line in text.splitlines():
            if any(marker.search(line) for marker in _SCREEN_MARKERS):
                hits += 1
                if hits >= _MAX_SCREEN_LINES:
                    findings.append(Finding("seat_screen", rel))
                    break


def scan(root) -> list:
    """Scan the unpacked bundle at *root*; return ``[Finding]`` (empty = accepted).

    Raises :class:`ScanUnavailable` when the credential scanner cannot run.
    """
    root = str(root)
    raw = []
    try:
        audit.run_gitleaks(root, "", raw)
    except audit.ToolMissing as exc:
        raise ScanUnavailable(str(exc)) from exc
    except RuntimeError as exc:
        raise ScanUnavailable(str(exc)) from exc
    # run_gitleaks appends labtool.audit Finding objects (rule "gitleaks:<id>",
    # path possibly with a display prefix); normalise to (rule, path) only.
    findings = [Finding(f.rule, f.path.replace(os.sep, "/")) for f in raw]
    _transcript_findings(root, findings)
    _screen_findings(root, findings)
    return findings
