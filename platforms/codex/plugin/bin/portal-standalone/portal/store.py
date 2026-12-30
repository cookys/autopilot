"""Content-addressed file store: bytes in once, addressed by sha256 forever."""
from __future__ import annotations

import hashlib
import os
import re
import tempfile

_DIGEST_RE = re.compile(r"[0-9a-f]{64}")
_CHUNK = 64 * 1024


class Store:
    """Put files under ``<aa>/<sha256>`` (mode 0600); there is no delete."""

    def __init__(self, directory):
        self._dir = str(directory)
        os.makedirs(self._dir, exist_ok=True)

    def _path(self, digest: str) -> str:
        return os.path.join(self._dir, digest[:2], digest)

    def put(self, path) -> str:
        """Copy *path* into the store atomically; return its sha256 hex digest."""
        fd, tmp = tempfile.mkstemp(dir=self._dir, prefix=".tmp-")
        try:
            digest = hashlib.sha256()
            with os.fdopen(fd, "wb") as out, open(path, "rb") as src:
                while True:
                    chunk = src.read(_CHUNK)
                    if not chunk:
                        break
                    digest.update(chunk)
                    out.write(chunk)
                out.flush()
                os.fsync(out.fileno())
            hexdigest = digest.hexdigest()
            dest_dir = os.path.join(self._dir, hexdigest[:2])
            os.makedirs(dest_dir, exist_ok=True)
            os.chmod(tmp, 0o600)
            os.replace(tmp, self._path(hexdigest))
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise
        return hexdigest

    def open(self, digest: str):
        """Open the stored bytes for *digest*; the digest must be 64 lowercase hex."""
        if not _DIGEST_RE.fullmatch(digest):
            raise ValueError(f"invalid digest: {digest!r}")
        return open(self._path(digest), "rb")

    def has(self, digest: str) -> bool:
        if not _DIGEST_RE.fullmatch(digest):
            return False
        return os.path.isfile(self._path(digest))
