"""lab audit — scan a directory (the final release artifact) for leaks.

Scans the tree as it will be published, not the repo history: an allowlisted snapshot
only ever contains this tree (hangar runbook open-source-release, step 3).
"""

import fnmatch
import gzip
import hashlib
import io
import json
import os
import re
import shutil
import struct
import subprocess
import tarfile
import tempfile
import tomllib
import zipfile
from dataclasses import asdict, dataclass

from . import RULES_PATH

MEDIA_EXT = {
    ".jpg", ".jpeg", ".png", ".webp", ".gif", ".tif", ".tiff", ".heic", ".avif", ".bmp",
    ".mp4", ".mov", ".m4v", ".webm", ".mkv", ".avi",
    ".mp3", ".m4a", ".wav", ".ogg", ".flac", ".aac", ".opus",
}
VIDEO_EXT = {".mp4", ".mov", ".m4v", ".webm", ".mkv", ".avi", ".mp3", ".m4a", ".ogg", ".flac", ".opus"}
ARCHIVE_EXT = (".zip", ".tar", ".tar.gz", ".tgz", ".gz")
MAX_ARCHIVE_DEPTH = 3
MAX_ARCHIVE_BYTES = 2 * 1024 ** 3
LFS_POINTER = b"version https://git-lfs.github.com/spec/v1"

# exiftool tags that identify a device or a person even without GPS
DEVICE_TAGS = {"Make", "Model", "SerialNumber", "InternalSerialNumber", "LensSerialNumber",
               "BodySerialNumber", "OwnerName", "CameraOwnerName", "Artist", "HostComputer"}
# tags whose values are structural noise, not text worth rule-scanning
SKIP_META_GROUPS = ("File:", "ExifTool:", "Composite:")

_STRINGS_RE = re.compile(rb"[\x20-\x7e]{6,}")


@dataclass
class Finding:
    rule: str
    severity: str
    path: str
    line: int | None
    excerpt: str
    sha12: str

    def key(self):
        return (self.rule, self.path, self.line, self.excerpt)


class ToolMissing(RuntimeError):
    pass


# --------------------------------------------------------------------------- rules

def deny_list_path():
    """The fleet hygiene deny list (private, never in a repo), in the hook's order: LAB_DENY_LIST, else the
    account's own list, else the host's system list /etc/lab/deny.txt (LAB_MANAGED_ROOT prefixes it in tests).
    Neither present: the account's path, so the error names where to put it."""
    from labtool import hygiene
    return hygiene.deny_read_path()


def _deny_alternation(rule_id):
    """Host names come from the private deny list, so the repo never lists them (PM 11-07)."""
    path = deny_list_path()
    try:
        with open(path, encoding="utf-8") as f:
            names = [l.strip() for l in f if l.strip() and not l.lstrip().startswith("#")]
    except FileNotFoundError:
        raise ValueError(f"rule {rule_id} needs the fleet deny list: {path} not found "
                         f"(lab hygiene deny-sync, or set LAB_DENY_LIST)") from None
    except PermissionError:
        raise ValueError(f"rule {rule_id} needs the fleet deny list: {path} exists but this account cannot "
                         f"read it (permission)") from None
    if not names:
        raise ValueError(f"rule {rule_id} needs the fleet deny list: {path} is empty")
    def one(n):  # not inside a word: a boundary check only on a side that is itself alphanumeric
        return ((r"(?<![A-Za-z0-9])" if n[0].isalnum() else "") + re.escape(n)
                + (r"(?![A-Za-z0-9])" if n[-1].isalnum() else ""))
    return "(?i:" + "|".join(one(n) for n in names) + ")"


class Rules:
    def __init__(self, path=RULES_PATH):
        with open(path, "rb") as f:
            raw = tomllib.load(f)
        self.version = raw["version"]
        self.text = []
        for r in raw.get("text", []):
            pattern = r["pattern"]
            if r.get("deny_list"):
                pattern += "|" + _deny_alternation(r["id"])
            self.text.append({
                "id": r["id"],
                "severity": r["severity"],
                "re": re.compile(pattern, re.M),
                "skip_line": re.compile(r["skip_line"]) if r.get("skip_line") else None,
                "skip_match": re.compile(r["skip_match"]) if r.get("skip_match") else None,
            })
        self.path = [{"id": r["id"], "severity": r["severity"], "re": re.compile(r["pattern"])}
                     for r in raw.get("path", [])]
        e = raw["email"]
        self.email_re = re.compile(e["pattern"])
        self.email_skip = re.compile(e["skip_match"]) if e.get("skip_match") else None
        self.email_operator = set(e.get("operator_sha256", []))
        self.email_ok = {x.lower() for x in e.get("always_ok", [])}
        self.email_ok_suffix = tuple(x.lower() for x in e.get("ok_suffix", []))


# --------------------------------------------------------------------------- helpers

def _sha12(data):
    return hashlib.sha256(data).hexdigest()[:12]


def _excerpt(line, start, end, width=40):
    a = max(0, start - width)
    b = min(len(line), end + width)
    s = line[a:b].replace("\t", " ").strip()
    return ("…" if a > 0 else "") + s + ("…" if b < len(line) else "")


def is_binary(data):
    head = data[:8192]
    if b"\0" in head:
        return True
    try:
        head.decode("utf-8")
    except UnicodeDecodeError as e:
        # a multi-byte character cut by the 8 KiB window is still text
        return not (len(head) == 8192 and e.start >= len(head) - 3)
    return False


CHUNK = 20000
CHUNK_OVERLAP = 512
SKIP_LINE_WINDOW = 40


def _chunks(line):
    """(offset, text) pieces; long lines overlap so a match across a boundary is still whole."""
    if len(line) <= CHUNK:
        return [(0, line)]
    out, i = [], 0
    while True:
        out.append((i, line[i:i + CHUNK]))
        if i + CHUNK >= len(line):
            return out
        i += CHUNK - CHUNK_OVERLAP


def scan_text(rules, text, path, sha12, findings):
    """Apply text + email rules to `text` line by line.

    skip_line is tested on a window: up to SKIP_LINE_WINDOW chars before the match through its end.
    """
    for n, line in enumerate(text.splitlines(), 1):
        seen = set()  # (rule, absolute offset): a match inside a chunk overlap is reported once
        for off, chunk in _chunks(line):
            for r in rules.text:
                for m in r["re"].finditer(chunk):
                    if r["skip_match"] and r["skip_match"].search(m.group(0)):
                        continue
                    if r["skip_line"] and r["skip_line"].search(
                            chunk[max(0, m.start() - SKIP_LINE_WINDOW):m.end()]):
                        continue
                    if (r["id"], off + m.start()) in seen:
                        continue
                    seen.add((r["id"], off + m.start()))
                    findings.append(Finding(r["id"], r["severity"], path, n,
                                            _excerpt(chunk, m.start(), m.end()), sha12))
            for m in rules.email_re.finditer(chunk):
                addr = m.group(0).lower()
                if rules.email_skip and rules.email_skip.search(addr):
                    continue
                if addr in rules.email_ok or addr.endswith(rules.email_ok_suffix):
                    continue
                if ("email", off + m.start()) in seen:
                    continue
                seen.add(("email", off + m.start()))
                h = hashlib.sha256(addr.encode()).hexdigest()
                if h in rules.email_operator:
                    findings.append(Finding("email-operator", "finding", path, n,
                                            _excerpt(chunk, m.start(), m.end()), sha12))
                else:
                    findings.append(Finding("email-other", "info", path, n, addr, sha12))


def binary_strings(data):
    return "\n".join(m.group(0).decode("ascii") for m in _STRINGS_RE.finditer(data))


def glb_json(data):
    """Return the JSON chunk of a .glb as text, or None if it is not a valid GLB."""
    if len(data) < 20 or data[:4] != b"glTF":
        return None
    length, ctype = struct.unpack("<I4s", data[12:20])
    if ctype != b"JSON":
        return None
    return data[20:20 + length].decode("utf-8", "replace")


def _ext(path):
    low = path.lower()
    for e in (".tar.gz",):
        if low.endswith(e):
            return e
    return os.path.splitext(low)[1]


# --------------------------------------------------------------------------- media

def scan_media(rules, root, media, findings, have_tool):
    """media: list of (abs_path, rel_path, sha12). exiftool for all, ffprobe for video/audio."""
    if not media:
        return
    if not have_tool("exiftool"):
        raise ToolMissing("exiftool is required to audit images / video (apt install libimage-exiftool-perl)")
    by_abs = {a: (rel, sha) for a, rel, sha in media}
    for i in range(0, len(media), 200):
        batch = [a for a, _, _ in media[i:i + 200]]
        out = subprocess.run(["exiftool", "-json", "-G", "-n", "-a", "-u", "-q", "-q", "--"] + batch,
                             capture_output=True)
        try:
            records = json.loads(out.stdout or b"[]")
        except json.JSONDecodeError as e:
            raise RuntimeError(f"exiftool output not JSON: {e}") from e
        for rec in records:
            src = rec.get("SourceFile")
            rel, sha = by_abs.get(src, (os.path.relpath(src, root), ""))
            lines = []
            for tag, val in rec.items():
                if tag == "SourceFile" or tag.startswith(SKIP_META_GROUPS):
                    continue
                name = tag.split(":", 1)[-1]
                if name.startswith("GPS") and val not in ("", None, 0, "0"):
                    findings.append(Finding("media-gps", "finding", rel, None, f"{tag}", sha))
                elif name in DEVICE_TAGS and str(val).strip():
                    findings.append(Finding("media-device", "finding", rel, None, f"{tag}={val}"[:80], sha))
                if isinstance(val, str):
                    lines.append(f"{tag}={val}")
            scan_text(rules, "\n".join(lines), rel + " (metadata)", sha, findings)
    if not have_tool("ffprobe"):
        return
    for a, rel, sha in media:
        if _ext(rel) not in VIDEO_EXT:
            continue
        out = subprocess.run(["ffprobe", "-v", "quiet", "-print_format", "json",
                              "-show_format", "-show_streams", a], capture_output=True)
        try:
            info = json.loads(out.stdout or b"{}")
        except json.JSONDecodeError:
            continue
        tags = dict(info.get("format", {}).get("tags", {}))
        for s in info.get("streams", []):
            tags.update(s.get("tags", {}))
        for k, v in tags.items():
            if "location" in k.lower() and str(v).strip():
                findings.append(Finding("media-gps", "finding", rel, None, f"ffprobe {k}", sha))
        scan_text(rules, "\n".join(f"{k}={v}" for k, v in tags.items()), rel + " (ffprobe)", sha, findings)


# --------------------------------------------------------------------------- archives

def _safe_member(name):
    return not (name.startswith("/") or ".." in name.replace("\\", "/").split("/"))


def extract_archive(path, data, dest):
    """Extract into dest. Returns None, or an error string. Refuses path traversal and bombs."""
    ext = _ext(path)
    total = 0
    try:
        if ext == ".zip":
            with zipfile.ZipFile(io.BytesIO(data)) as z:
                for info in z.infolist():
                    if info.is_dir():
                        continue
                    if not _safe_member(info.filename):
                        return f"unsafe member path {info.filename!r}"
                    total += info.file_size
                    if total > MAX_ARCHIVE_BYTES:
                        return "archive expands beyond size limit"
                    target = os.path.join(dest, info.filename)
                    os.makedirs(os.path.dirname(target), exist_ok=True)
                    with z.open(info) as src, open(target, "wb") as out:
                        shutil.copyfileobj(src, out)
        elif ext in (".tar", ".tar.gz", ".tgz"):
            with tarfile.open(fileobj=io.BytesIO(data)) as t:
                for m in t.getmembers():
                    if not m.isfile():
                        continue
                    if not _safe_member(m.name):
                        return f"unsafe member path {m.name!r}"
                    total += m.size
                    if total > MAX_ARCHIVE_BYTES:
                        return "archive expands beyond size limit"
                    target = os.path.join(dest, m.name)
                    os.makedirs(os.path.dirname(target), exist_ok=True)
                    with t.extractfile(m) as src, open(target, "wb") as out:
                        shutil.copyfileobj(src, out)
        elif ext == ".gz":
            inner = os.path.basename(path)[:-3] or "member"
            with gzip.open(io.BytesIO(data)) as src, open(os.path.join(dest, inner), "wb") as out:
                while chunk := src.read(1 << 20):
                    total += len(chunk)
                    if total > MAX_ARCHIVE_BYTES:
                        return "archive expands beyond size limit"
                    out.write(chunk)
    except (zipfile.BadZipFile, tarfile.TarError, OSError, EOFError) as e:
        return f"cannot open archive: {e}"
    return None


# --------------------------------------------------------------------------- gitleaks

IGNORE_FILE = ".gitleaksignore"


def run_gitleaks(root, display_prefix, findings):
    exe = shutil.which("gitleaks")
    if not exe:
        raise ToolMissing("gitleaks is required (v8.21.2; see README) — or pass --no-gitleaks for a dev run")
    with tempfile.TemporaryDirectory() as td:
        # `gitleaks dir` honours a `.gitleaksignore` found inside the scanned tree (absolute
        # fingerprints) even with --config / --gitleaks-ignore-path. So scan a copy of the tree with
        # every such file removed; scan_tree reports the files themselves as blocking findings.
        scan_root = os.path.join(td, "tree")
        shutil.copytree(root, scan_root, symlinks=True, ignore=shutil.ignore_patterns(IGNORE_FILE))
        # the audited tree is untrusted input: it must not configure its own audit. Use a fixed
        # config (defaults only), an empty ignore dir, a neutral cwd, no env override, and ignore
        # inline `gitleaks:allow` comments.
        cfg = os.path.join(td, "gitleaks.toml")
        with open(cfg, "w") as f:
            f.write("[extend]\nuseDefault = true\n")
        empty = os.path.join(td, "empty")
        os.mkdir(empty)
        env = {k: v for k, v in os.environ.items() if not k.startswith("GITLEAKS_CONFIG")}
        report = os.path.join(td, "report.json")
        p = subprocess.run([exe, "dir", scan_root, "--no-banner", "--redact", "--exit-code", "3",
                            "--config", cfg, "--gitleaks-ignore-path", empty, "--ignore-gitleaks-allow",
                            "--report-format", "json", "--report-path", report, "--log-level", "error"],
                           capture_output=True, text=True, cwd=empty, env=env)
        if p.returncode not in (0, 3):
            raise RuntimeError(f"gitleaks failed ({p.returncode}): {p.stderr.strip()[:500]}")
        with open(report) as f:
            leaks = json.load(f) or []
    for leak in leaks:
        rel = os.path.relpath(leak.get("File", ""), scan_root)
        findings.append(Finding("gitleaks:" + leak.get("RuleID", "?"), "finding",
                                display_prefix + rel, leak.get("StartLine"),
                                (leak.get("Match") or "")[:80], ""))


# --------------------------------------------------------------------------- walk

def _walk(root):
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted(d for d in dirnames if d != ".git")
        for name in sorted(filenames):
            yield os.path.join(dirpath, name)


def scan_tree(rules, root, prefix, findings, have_tool, depth, gitleaks, archive_roots):
    media = []
    for abs_path in _walk(root):
        rel = prefix + os.path.relpath(abs_path, root).replace(os.sep, "/")
        if os.path.islink(abs_path):
            findings.append(Finding("symlink", "finding", rel, None, os.readlink(abs_path), ""))
            continue
        with open(abs_path, "rb") as f:
            data = f.read()
        sha = _sha12(data)

        if os.path.basename(abs_path) == IGNORE_FILE:
            findings.append(Finding("gitleaks-ignore-file", "finding", rel, None,
                                    "in-tree ignore file can hide secrets from gitleaks", ""))

        for r in rules.path:
            if r["re"].search(rel.split("!/")[-1]):
                findings.append(Finding(r["id"], r["severity"], rel, None, "", sha))

        if data.startswith(LFS_POINTER):
            findings.append(Finding("lfs-pointer", "finding", rel, None,
                                    "LFS pointer, media not included", sha))
            continue

        ext = _ext(rel)
        if not is_binary(data):
            # text is scanned as text whatever its name: evidence stubs are often named *.png
            scan_text(rules, data.decode("utf-8", "replace"), rel, sha, findings)
            if ext == ".glb":
                findings.append(Finding("glb-invalid", "finding", rel, None, "not a parseable GLB", sha))
            elif ext in ARCHIVE_EXT:
                findings.append(Finding("archive-unreadable", "finding", rel, None, "text, not an archive", sha))
            continue

        if ext in MEDIA_EXT:
            media.append((abs_path, rel, sha))
            continue
        if ext == ".glb":
            js = glb_json(data)
            if js is None:
                findings.append(Finding("glb-invalid", "finding", rel, None, "not a parseable GLB", sha))
            else:
                scan_text(rules, js, rel + " (glTF JSON)", sha, findings)
            continue
        if ext in ARCHIVE_EXT:
            if depth >= MAX_ARCHIVE_DEPTH:
                findings.append(Finding("archive-depth", "finding", rel, None,
                                        f"nested deeper than {MAX_ARCHIVE_DEPTH}", sha))
                continue
            sub = tempfile.mkdtemp(prefix="lab-audit-")
            archive_roots.append(sub)
            err = extract_archive(rel, data, sub)
            if err:
                findings.append(Finding("archive-unreadable", "finding", rel, None, err, sha))
                continue
            scan_tree(rules, sub, rel + "!/", findings, have_tool, depth + 1, gitleaks, archive_roots)
            if gitleaks:
                run_gitleaks(sub, rel + "!/", findings)
            continue
        scan_text(rules, binary_strings(data), rel + " (binary strings)", sha, findings)
    scan_media(rules, root, media, findings, have_tool)


# --------------------------------------------------------------------------- allow file

@dataclass
class AllowEntry:
    rule: str
    path_glob: str
    sha12: str
    reason: str
    lineno: int
    used: bool = False


def load_allow(path):
    """Format: `<rule> <path-glob> <sha12>  # reason` — reason required, sha12 pins the content."""
    entries = []
    if not path:
        return entries
    with open(path, encoding="utf-8") as f:
        for n, raw in enumerate(f, 1):
            line = raw.strip()
            if not line or line.startswith("#"):
                continue
            body, sep, reason = line.partition("#")
            parts = body.split()
            if len(parts) != 3 or not sep or not reason.strip():
                raise ValueError(f"{path}:{n}: expected `<rule> <path-glob> <sha12>  # reason`")
            if not re.fullmatch(r"[0-9a-f]{12}", parts[2]):
                raise ValueError(f"{path}:{n}: sha12 must be the first 12 hex chars of the file's sha256")
            entries.append(AllowEntry(parts[0], parts[1], parts[2], reason.strip(), n))
    return entries


def _base_path(display):
    # "a/b.png (metadata)" -> "a/b.png"
    return display.split(" (", 1)[0]


def apply_allow(findings, entries):
    kept, allowed = [], []
    for f in findings:
        hit = None
        for e in entries:
            if (e.rule == f.rule and e.sha12 == f.sha12
                    and fnmatch.fnmatchcase(_base_path(f.path), e.path_glob)):
                hit = e
                break
        if hit:
            hit.used = True
            allowed.append(f)
        else:
            kept.append(f)
    return kept, allowed


# --------------------------------------------------------------------------- entry

def audit(root, *, rules_path=RULES_PATH, allow_path=None, gitleaks=True, have_tool=None):
    """Return dict(findings, info, allowed, stale_allow, rules_version)."""
    rules = Rules(rules_path)
    have_tool = have_tool or (lambda name: shutil.which(name) is not None)
    raw = []
    archive_roots = []
    try:
        scan_tree(rules, root, "", raw, have_tool, 0, gitleaks, archive_roots)
        if gitleaks:
            run_gitleaks(root, "", raw)
    finally:
        for d in archive_roots:
            shutil.rmtree(d, ignore_errors=True)
    seen, uniq = set(), []
    for f in raw:
        if f.key() not in seen:
            seen.add(f.key())
            uniq.append(f)
    entries = load_allow(allow_path)
    blocking = [f for f in uniq if f.severity == "finding"]
    info = [f for f in uniq if f.severity != "finding"]
    kept, allowed = apply_allow(blocking, entries)
    return {
        "rules_version": rules.version,
        "findings": [asdict(f) for f in kept],
        "allowed": [asdict(f) for f in allowed],
        "info": [asdict(f) for f in info],
        "stale_allow": [f"line {e.lineno}: {e.rule} {e.path_glob} {e.sha12}" for e in entries if not e.used],
    }


def format_table(result, show_info=False):
    out = []
    rows = result["findings"] + (result["info"] if show_info else [])
    for f in rows:
        loc = f["path"] + (f":{f['line']}" if f["line"] else "")
        out.append(f"{f['severity']:<7} {f['rule']:<20} {loc}\n        {f['excerpt']}")
    out.append(f"\nrules {result['rules_version']}: {len(result['findings'])} finding(s), "
               f"{len(result['allowed'])} allowed, {len(result['info'])} info")
    for s in result["stale_allow"]:
        out.append(f"stale allow entry (matched nothing): {s}")
    return "\n".join(out)
