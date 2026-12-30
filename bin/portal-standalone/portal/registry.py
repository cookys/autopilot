"""The portal registry: one JSON file, one writer at a time, every change audited."""
from __future__ import annotations

import fcntl
import hashlib
import json
import os
import re
import secrets
import tempfile
import time
from contextlib import contextmanager

MIN_TTL = 60
MAX_TTL = 90 * 24 * 3600

# showcase visibility, loosest to tightest; a seat may only tighten its slot
VISIBILITY_RANK = {"login": 0, "allowlist": 1, "private": 2}

_NOOP = object()


class RegistryError(Exception):
    """The registry refused the operation, or registry.json is unreadable."""


class NotFound(RegistryError):
    """Unknown id (or person); deliberately indistinguishable from a foreign one."""


class Revoked(RegistryError):
    """The item was revoked; republishing must not pretend to succeed."""


def _empty() -> dict:
    return {"schema": 1, "items": {}, "people": {}, "groups": {"members": []}, "audit": []}


def _check_ttl(ttl):
    if not MIN_TTL <= ttl <= MAX_TTL:
        raise RegistryError(f"ttl must be between {MIN_TTL} and {MAX_TTL} seconds")


class Registry:
    def __init__(self, state_dir, operators=(), now=time.time):
        self._state_dir = str(state_dir)
        self._data_path = os.path.join(self._state_dir, "registry.json")
        self._lock_path = os.path.join(self._state_dir, "registry.lock")
        self._operators = tuple(operators)
        self._now = now
        os.makedirs(self._state_dir, exist_ok=True)

    # -- locking and file I/O -------------------------------------------------

    @contextmanager
    def _lock(self, exclusive: bool):
        fd = os.open(self._lock_path, os.O_RDWR | os.O_CREAT, 0o600)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX if exclusive else fcntl.LOCK_SH)
            yield
        finally:
            fcntl.flock(fd, fcntl.LOCK_UN)
            os.close(fd)

    def _read(self) -> dict:
        try:
            with open(self._data_path, "rb") as f:
                raw = f.read()
        except FileNotFoundError:
            return _empty()
        try:
            data = json.loads(raw)
        except ValueError as exc:  # JSONDecodeError, UnicodeDecodeError
            raise RegistryError(f"registry.json is malformed: {exc}") from exc
        if not isinstance(data, dict):
            raise RegistryError("registry.json is malformed: top level is not an object")
        return data

    def _write(self, data: dict):
        fd, tmp = tempfile.mkstemp(dir=self._state_dir, prefix=".registry.json.", suffix=".tmp")
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                f.write(json.dumps(data, indent=2) + "\n")
                f.flush()
                os.fsync(f.fileno())
            os.chmod(tmp, 0o600)
            os.replace(tmp, self._data_path)
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise
        dir_fd = os.open(self._state_dir, os.O_RDONLY)
        try:
            os.fsync(dir_fd)
        finally:
            os.close(dir_fd)

    def _mutate(self, apply):
        with self._lock(exclusive=True):
            data = self._read()
            result = apply(data)
            if result is _NOOP:
                return None
            self._write(data)
            return result

    def snapshot(self) -> dict:
        """Shared-lock read; a missing file is an empty registry."""
        with self._lock(exclusive=False):
            return self._read()

    # -- helpers --------------------------------------------------------------

    @staticmethod
    def _audit(data: dict, now: float, *, actor: str, action: str, target: str, basis):
        data["audit"].append({"at": now, "actor": actor, "action": action, "target": target, "basis": basis})

    def _check_basis(self, actor: str, basis):
        if actor in self._operators:
            return
        if not basis:
            raise RegistryError("basis is required when the actor is not an operator")

    def _own_item(self, data: dict, owner: str, item_id: str) -> dict:
        item = data["items"].get(item_id)
        if item is None or item["owner"] != owner:
            raise NotFound(item_id)
        if item["revoked_at"] is not None:
            raise Revoked(item_id)
        return item

    # -- identity ---------------------------------------------------------------

    def saw(self, provider: str, user_id: str, email, username):
        """Record a sighting; creates a pending person on first sight."""
        person_key = f"{provider}:{user_id}"

        def apply(data):
            person = data["people"].get(person_key)
            if person is None:
                data["people"][person_key] = {
                    "state": "pending",
                    "bound_to": None,
                    "seen_email": email,
                    "seen_username": username,
                    "first_seen": self._now(),
                    "bound_by": None,
                    "bound_at": None,
                }
                self._audit(data, self._now(), actor=person_key, action="seen", target=person_key, basis=None)
                return person_key
            if person["seen_email"] == email and person["seen_username"] == username:
                return _NOOP
            person["seen_email"] = email
            person["seen_username"] = username
            self._audit(data, self._now(), actor=person_key, action="seen", target=person_key, basis=None)
            return person_key

        self._mutate(apply)

    # -- seat operations ----------------------------------------------------------

    def share(self, owner: str, title: str, version: dict, ttl, suggested=()) -> str:
        _check_ttl(ttl)

        def apply(data):
            item_id = secrets.token_hex(16)
            now_s = self._now()
            data["items"][item_id] = {
                "id": item_id,
                "owner": owner,
                "title": title,
                "kind": "doc",
                "level": "link",
                "readers": [],
                "suggested": [s.strip().lower() for s in suggested],
                "versions": [version],
                "current": version["digest"],
                "created_at": now_s,
                "expires_at": now_s + ttl,
                "revoked_at": None,
                "revoked_by": None,
                "operator_opened_at": None,
            }
            self._audit(data, now_s, actor=owner, action="share", target=item_id, basis=None)
            return item_id

        return self._mutate(apply)

    def showcase(self, owner: str, title: str, version: dict, ttl, visibility=None,
                 meta=None) -> str:
        """One slot per seat, latest publish wins; the slot id is fixed.

        visibility=None keeps the slot's existing visibility on update and
        means "login" when the slot is created; the seat may only tighten.
        meta, when given, is the card data read from SHOWCASE.json (seat,
        description, updated_at, images) and refreshes on every publish;
        items without it fall back to owner / created_at in the pages."""
        _check_ttl(ttl)
        if visibility is not None and visibility not in VISIBILITY_RANK:
            raise RegistryError("visibility must be login, allowlist or private")
        item_id = hashlib.md5(("showcase:" + owner).encode()).hexdigest()
        meta = meta or {}

        def apply(data):
            now_s = self._now()
            card = {
                "seat": meta.get("seat", ""),
                "description": meta.get("description", ""),
                "updated_at": meta.get("updated_at", now_s),
                "images": list(meta.get("images", [])),
                "lan_only": bool(meta.get("lan_only")),
            }
            item = data["items"].get(item_id)
            if item is None:
                data["items"][item_id] = {
                    "id": item_id,
                    "owner": owner,
                    "title": title,
                    "kind": "showcase",
                    "level": "lan",
                    "readers": ["group:members"],
                    "visibility": visibility or "private",
                    "suggested": [],
                    "versions": [version],
                    "current": version["digest"],
                    "created_at": now_s,
                    "expires_at": now_s + ttl,
                    "revoked_at": None,
                    "revoked_by": None,
                    "operator_opened_at": None,
                    **card,
                }
                self._audit(data, now_s, actor=owner, action="showcase", target=item_id, basis=None)
                return item_id
            if item["owner"] != owner:
                raise RegistryError(f"showcase slot {item_id} is owned by another seat")
            if item["revoked_at"] is not None:
                # a revoked slot does not revive on republish; the revoker restores it
                raise Revoked(item_id)
            if visibility is not None:
                if VISIBILITY_RANK[visibility] < VISIBILITY_RANK.get(item.get("visibility"), 0):
                    raise RegistryError(
                        "showcase visibility can only be tightened by the seat; loosening is an operator action"
                    )
                item["visibility"] = visibility
            item["title"] = title
            if meta:
                item.update(card)
            item["versions"].append(version)
            item["current"] = version["digest"]
            item["expires_at"] = now_s + ttl
            self._audit(data, now_s, actor=owner, action="showcase", target=item_id, basis=None)
            return item_id

        return self._mutate(apply)

    def mark_operator_opened(self, item_id: str):
        """Record the first operator read; later reads leave the registry untouched."""

        def apply(data):
            item = data["items"].get(item_id)
            if item is None or item.get("operator_opened_at") is not None:
                return _NOOP
            item["operator_opened_at"] = self._now()
            return item_id

        self._mutate(apply)

    def update(self, owner: str, item_id: str, version: dict, ttl=None):
        def apply(data):
            item = self._own_item(data, owner, item_id)
            if ttl is not None:
                _check_ttl(ttl)
                item["expires_at"] = self._now() + ttl
            item["versions"].append(version)
            item["current"] = version["digest"]
            self._audit(data, self._now(), actor=owner, action="update", target=item_id, basis=None)
            return None

        self._mutate(apply)

    def revoke(self, actor: str, item_id: str, by_operator=False):
        def apply(data):
            if by_operator and actor not in self._operators:
                raise RegistryError(f"{actor} is not an operator")
            item = data["items"].get(item_id)
            if item is None:
                raise NotFound(item_id)
            if not by_operator and item["owner"] != actor:
                raise NotFound(item_id)
            if item["revoked_at"] is not None:
                return _NOOP
            item["revoked_at"] = self._now()
            # who revokes decides who may restore: seat revokes the seat
            # restores, operator revokes only the operator restores
            item["revoked_by"] = "operator" if by_operator else "seat"
            self._audit(data, self._now(), actor=actor, action="revoke", target=item_id, basis=None)
            return None

        self._mutate(apply)

    def restore(self, actor: str, item_id: str, by_operator=False):
        """Undo a revocation. A seat may restore only what it revoked itself
        (the item keeps its stored visibility, so the scope cannot widen);
        the operator may restore anything."""
        def apply(data):
            if by_operator and actor not in self._operators:
                raise RegistryError(f"{actor} is not an operator")
            item = data["items"].get(item_id)
            if item is None:
                raise NotFound(item_id)
            if not by_operator and item["owner"] != actor:
                raise NotFound(item_id)
            if item["revoked_at"] is None:
                raise RegistryError(f"item {item_id} is not revoked")
            if not by_operator and item.get("revoked_by", "operator") != "seat":
                raise RegistryError("this item was revoked by the operator; only the operator may restore it")
            item["revoked_at"] = None
            item["revoked_by"] = None
            self._audit(data, self._now(), actor=actor, action="restore", target=item_id, basis=None)
            return None

        self._mutate(apply)

    # -- operator operations --------------------------------------------------------

    def _normalise_readers(self, data, readers):
        """Shared by set_readers and set_showcase_share; raises RegistryError on any bad entry."""
        normalised = []
        for reader in readers:
            if not isinstance(reader, str):
                raise RegistryError(f"reader must be a string: {reader!r}")
            entry = reader.strip()
            if entry.startswith("group:"):
                name = entry[len("group:"):]
                if not name or name not in data["groups"]:
                    raise RegistryError(f"unknown group: {entry!r}")
            else:
                entry = entry.lower()
                if not entry:
                    raise RegistryError("empty reader")
            normalised.append(entry)
        return normalised

    def set_readers(self, actor: str, item_id: str, readers, basis=None):
        self._check_basis(actor, basis)

        def apply(data):
            item = data["items"].get(item_id)
            if item is None:
                raise NotFound(item_id)
            normalised = self._normalise_readers(data, readers)
            item["readers"] = normalised
            item["suggested"] = [s for s in item["suggested"] if _norm_reader(s) not in normalised]
            self._audit(data, self._now(), actor=actor, action="set_readers", target=item_id, basis=basis)
            return None

        self._mutate(apply)

    def set_level(self, actor: str, item_id: str, level: str, basis=None):
        self._check_basis(actor, basis)

        def apply(data):
            item = data["items"].get(item_id)
            if item is None:
                raise NotFound(item_id)
            if level not in ("link", "lan"):
                raise RegistryError("level must be link or lan (public is not open in phase 1)")
            item["level"] = level
            self._audit(data, self._now(), actor=actor, action="set_level", target=item_id, basis=basis)
            return None

        self._mutate(apply)

    def set_showcase_visibility(self, actor: str, item_id: str, visibility: str, basis=None):
        """Showcase visibility; the public level is not open in this phase."""
        self._check_basis(actor, basis)
        if visibility not in VISIBILITY_RANK:
            raise RegistryError("visibility must be login, allowlist or private")

        def apply(data):
            item = data["items"].get(item_id)
            if item is None:
                raise NotFound(item_id)
            item["visibility"] = visibility
            self._audit(data, self._now(), actor=actor, action="set_showcase_visibility",
                        target=item_id, basis=basis)
            return None

        self._mutate(apply)

    def set_showcase_share(self, actor: str, item_id: str, visibility, readers=None, basis=None):
        """One save: the share panel stores level and readers together.
        readers=None leaves the list untouched."""
        self._check_basis(actor, basis)
        if visibility not in VISIBILITY_RANK:
            raise RegistryError("visibility must be login, allowlist or private")

        def apply(data):
            item = data["items"].get(item_id)
            if item is None:
                raise NotFound(item_id)
            item["visibility"] = visibility
            if readers is not None:
                normalised = self._normalise_readers(data, readers)
                item["readers"] = normalised
                item["suggested"] = [s for s in item["suggested"] if _norm_reader(s) not in normalised]
            self._audit(data, self._now(), actor=actor, action="set_showcase_share",
                        target=item_id, basis=basis)
            return None

        self._mutate(apply)

    def set_group(self, actor: str, name: str, members, basis=None):
        self._check_basis(actor, basis)

        def apply(data):
            if not isinstance(name, str) or not re.fullmatch(r"[a-z0-9_-]+", name):
                raise RegistryError("group name must match [a-z0-9_-]+")
            normalised = []
            for member in members:
                if not isinstance(member, str):
                    raise RegistryError(f"group member must be a string: {member!r}")
                entry = member.strip().lower()
                if not entry:
                    raise RegistryError("empty group member")
                if entry.startswith("group:"):
                    raise RegistryError(f"group member must not be a group: entry: {member!r}")
                normalised.append(entry)
            data["groups"][name] = normalised
            self._audit(data, self._now(), actor=actor, action="set_group", target=name, basis=basis)
            return None

        self._mutate(apply)

    def bind(self, actor: str, person_key: str, bound_to: str, basis=None):
        self._check_basis(actor, basis)

        def apply(data):
            person = data["people"].get(person_key)
            if person is None:
                raise NotFound(person_key)
            if not isinstance(bound_to, str) or not bound_to.strip():
                raise RegistryError("bound_to must be a non-empty string")
            target = bound_to.strip().lower()
            if target.startswith("group:"):
                raise RegistryError("bound_to must not be a group: entry")
            person["state"] = "bound"
            person["bound_to"] = target
            person["bound_by"] = actor
            person["bound_at"] = self._now()
            self._audit(data, self._now(), actor=actor, action="bind", target=person_key, basis=basis)
            return None

        self._mutate(apply)

    def unbind(self, actor: str, person_key: str, basis=None):
        self._check_basis(actor, basis)

        def apply(data):
            person = data["people"].get(person_key)
            if person is None:
                raise NotFound(person_key)
            person["state"] = "pending"
            person["bound_to"] = None
            person["bound_by"] = None
            person["bound_at"] = None
            self._audit(data, self._now(), actor=actor, action="unbind", target=person_key, basis=basis)
            return None

        self._mutate(apply)


def _norm_reader(reader) -> str:
    """Reader comparison form: e-mail is stripped and lowered; group: names as stored."""
    entry = reader.strip()
    if entry.startswith("group:"):
        return entry
    return entry.lower()
