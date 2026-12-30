"""Verify a seat's proof message: ``fleet message verify`` first, local inbox fallback.

The proof is a fleet message the seat sent to the intake address *before* the
request, whose text names the action, the request body's sha256 and a nonce.
Verification reads the message back from the hub (or the local inbox when the
message never reached the hub) and checks every field; the returned ``from``
is the only seat address the caller may trust.
"""
from __future__ import annotations

import fcntl
import json
import math
import os
import re
import subprocess
import tempfile
import time
from datetime import datetime, timezone

_MESSAGE_ID_RE = re.compile(r"[0-9A-HJKMNP-TV-Z]{26}")
_FROM_RE = re.compile(r"[^/\s]+/[^/\s]+/[^/\s]+")
_MAX_AGE = 600.0
_MAX_FUTURE = 60.0
_USED_TTL = 3600.0
_TIMEOUT = 10


class ProofError(Exception):
    """The proof message is missing, malformed, or fails a check."""


class SeatProof:
    def __init__(self, intake_address, run=subprocess.run, now=time.time, used_path=None):
        if used_path is None:
            raise TypeError("used_path is required: without it a proof can be replayed")
        self._intake_address = intake_address
        self._run = run
        self._now = now
        self._used_path = used_path

    def verify(self, message_id: str, expected_text: str) -> str:
        """Return the proof's ``from`` (seat address) or raise ProofError.

        The id is validated before it reaches any command line; the id is
        recorded as used only after every other check has passed.
        """
        if not isinstance(message_id, str) or not _MESSAGE_ID_RE.fullmatch(message_id):
            raise ProofError("malformed message id")
        message = self._fetch(message_id)
        self._check(message, expected_text)
        self._claim(message_id)
        return message["from"]

    # -- fetching --------------------------------------------------------------

    def _fetch(self, message_id: str) -> dict:
        try:
            proc = self._run(
                ["fleet", "message", "verify", message_id, "--json"],
                capture_output=True, text=True, timeout=_TIMEOUT,
            )
        except (OSError, subprocess.SubprocessError) as exc:
            raise ProofError(f"fleet message verify failed: {exc}") from exc
        stdout = proc.stdout or ""
        stderr = proc.stderr or ""
        if "refused: not_visible" in stdout or "refused: not_visible" in stderr:
            # A message from the same host never reaches the hub; the local
            # inbox still has it, with its `from`.
            return self._fetch_local(message_id)
        if proc.returncode != 0:
            raise ProofError(f"fleet message verify failed ({proc.returncode})")
        try:
            data = json.loads(stdout)
        except ValueError as exc:
            raise ProofError("fleet message verify did not return JSON") from exc
        if not isinstance(data, dict):
            raise ProofError("fleet message verify did not return an object")
        for key in ("message_id", "from", "to", "content", "created_at"):
            if key not in data:
                raise ProofError(f"fleet message verify response is missing {key!r}")
        if data["message_id"] != message_id:
            raise ProofError("fleet message verify returned a different message id")
        return {
            "from": data["from"],
            "to": data["to"],
            "content": data["content"],
            "created_at": data["created_at"],
        }

    def _fetch_local(self, message_id: str) -> dict:
        try:
            proc = self._run(
                ["fleet", "inbox", "--peek", "--json"],
                capture_output=True, text=True, timeout=_TIMEOUT,
            )
        except (OSError, subprocess.SubprocessError) as exc:
            raise ProofError(f"fleet inbox failed: {exc}") from exc
        if proc.returncode != 0:
            raise ProofError("fleet inbox failed")
        for line in (proc.stdout or "").splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                entry = json.loads(line)
            except ValueError:
                continue
            if not isinstance(entry, dict):
                continue
            if entry.get("id") == message_id and entry.get("kind") == "chat":
                try:
                    received_ms = entry["received_ms"]
                    if not isinstance(received_ms, (int, float)) or isinstance(received_ms, bool):
                        raise ProofError("local inbox entry has no usable received_ms")
                    created_at = datetime.fromtimestamp(
                        received_ms / 1000.0, tz=timezone.utc
                    ).isoformat().replace("+00:00", "Z")
                except ProofError:
                    raise
                except (KeyError, TypeError, ValueError, OverflowError) as exc:
                    raise ProofError("local inbox entry has no usable received_ms") from exc
                for key in ("from", "content"):
                    if key not in entry:
                        raise ProofError(f"local inbox entry is missing {key!r}")
                if "to" in entry and entry["to"] != self._intake_address:
                    raise ProofError("local inbox entry was sent to a different address")
                # The sender is trusted because the courier attested `from`,
                # not because of the message text.
                return {
                    "from": entry["from"],
                    "to": entry.get("to", self._intake_address),
                    "content": entry["content"],
                    "created_at": created_at,
                }
        raise ProofError("message id not found in the local inbox")

    # -- checks ------------------------------------------------------------------

    def _check(self, message: dict, expected_text: str):
        if message.get("content") != expected_text:
            raise ProofError("proof message text does not match the request")
        if message.get("to") != self._intake_address:
            raise ProofError("proof message was sent to a different address")
        sender = message.get("from")
        if not isinstance(sender, str) or not _FROM_RE.fullmatch(sender):
            raise ProofError("proof message sender is not a seat address")
        if sender.rsplit("/", 1)[-1] == "fleet-cli":
            raise ProofError("proof message sender is fleet-cli")
        try:
            created = datetime.fromisoformat(str(message["created_at"]).replace("Z", "+00:00"))
        except (KeyError, TypeError, ValueError) as exc:
            raise ProofError("proof message has no parseable created_at") from exc
        if created.tzinfo is None:
            raise ProofError("proof message created_at has no timezone")
        age = self._now() - created.timestamp()
        if age > _MAX_AGE:
            raise ProofError("proof message is too old")
        if age < -_MAX_FUTURE:
            raise ProofError("proof message is dated too far in the future")

    # -- used ids ------------------------------------------------------------------

    def _claim(self, message_id: str):
        """Record the id in the ledger, or raise ProofError if it is there.

        The lock is a separate file: the ledger itself is replaced, never
        rewritten in place, so a crash leaves the old one whole.
        """
        used_path = str(self._used_path)
        directory = os.path.dirname(used_path) or "."
        os.makedirs(directory, exist_ok=True)
        lock = os.open(used_path + ".lock", os.O_RDWR | os.O_CREAT, 0o600)
        try:
            fcntl.flock(lock, fcntl.LOCK_EX)
            used = self._read_used(used_path)
            now = self._now()
            used = {k: v for k, v in used.items() if v > now - _USED_TTL}
            if message_id in used:
                raise ProofError("message id has already been used")
            used[message_id] = now
            self._write_used(used_path, directory, used)
        finally:
            os.close(lock)  # closing releases the lock

    @staticmethod
    def _read_used(used_path: str) -> dict:
        """A missing ledger is empty; a damaged one refuses every proof."""
        try:
            with open(used_path, "rb") as f:
                used = json.loads(f.read().decode("utf-8"))
        except FileNotFoundError:
            return {}
        except (OSError, ValueError, RecursionError) as exc:
            raise ProofError("the ledger of used ids is unreadable") from exc
        if not isinstance(used, dict) or not all(
            type(v) is int or (type(v) is float and math.isfinite(v)) for v in used.values()
        ):
            raise ProofError("the ledger of used ids is malformed")
        return used

    @staticmethod
    def _write_used(used_path: str, directory: str, used: dict):
        fd, tmp = tempfile.mkstemp(dir=directory, prefix=".used-", suffix=".tmp")  # 0600
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                f.write(json.dumps(used, sort_keys=True) + "\n")
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp, used_path)
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise
        dir_fd = os.open(directory, os.O_RDONLY)
        try:
            os.fsync(dir_fd)
        finally:
            os.close(dir_fd)
