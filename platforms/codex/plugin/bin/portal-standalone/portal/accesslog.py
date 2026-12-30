"""The portal access log: one JSON line per request, 90-day retention."""
from __future__ import annotations

import json
import os
import time
from datetime import datetime, timedelta, timezone

_RETENTION_DAYS = 90


class AccessLog:
    """Append-only JSONL access log in ``directory``, one file per day."""

    def __init__(self, directory, now=time.time):
        self._directory = str(directory)
        self._now = now
        os.makedirs(self._directory, mode=0o700, exist_ok=True)

    def _path(self, at: float) -> str:
        day = datetime.fromtimestamp(at, timezone.utc).strftime("%Y-%m-%d")
        return os.path.join(self._directory, f"access-{day}.jsonl")

    def write(self, person, item, version, code, host, method, site=None):
        """Append one line: time, person key or null, item id, version
        digest, result code, host kind, method, and the browser's
        Sec-Fetch-Site value: one of four fixed words, or null.
        Never cookies, headers, titles, or query strings."""
        record = {
            "at": self._now(),
            "person": person,
            "item": item,
            "version": version,
            "code": code,
            "host": host,
            "method": method,
            "site": site,
        }
        line = (json.dumps(record) + "\n").encode("utf-8")
        fd = os.open(self._path(record["at"]), os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
        try:
            os.write(fd, line)
        finally:
            os.close(fd)

    def prune(self):
        """Remove access files older than 90 days."""
        cutoff = self._now() - _RETENTION_DAYS * 86400
        for name in os.listdir(self._directory):
            if not (name.startswith("access-") and name.endswith(".jsonl")):
                continue
            try:
                day = datetime.strptime(name[len("access-"):-len(".jsonl")], "%Y-%m-%d")
            except ValueError:
                continue
            if day.replace(tzinfo=timezone.utc).timestamp() + 86400 <= cutoff:
                os.unlink(os.path.join(self._directory, name))
