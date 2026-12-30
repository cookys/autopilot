"""Access decisions for the portal registry. Pure functions, no I/O."""
from __future__ import annotations

import enum
from dataclasses import dataclass


class Decision(enum.Enum):
    LOGIN = "login"
    OK = "ok"
    HIDDEN = "hidden"
    GONE = "gone"


@dataclass(frozen=True)
class Principal:
    provider: str
    user_id: str

    @property
    def key(self) -> str:
        return f"{self.provider}:{self.user_id}"


def _may_read(item: dict, bound_to, groups: dict) -> bool:
    if bound_to is None:
        return False
    for reader in item["readers"]:
        if reader == bound_to:
            return True
        if reader.startswith("group:") and bound_to in groups.get(reader[len("group:"):], ()):
            return True
    # a public level found in the data is treated as link: no lan bypass
    if item["level"] == "lan" and bound_to in groups.get("members", ()):
        return True
    return False


def identity_matches(people, value):
    """Person records whose verified GitLab username or email equals value.

    seen_email is only ever set from X-Auth-Email, which the ingress sends
    only when GitLab has verified the address — so an unverified email can
    never match, and a value nobody has ever signed in with matches no one
    (the share panel calls that state "尚未登入")."""
    wanted = value.lower()
    return [
        (key, record) for key, record in people.items()
        if (record.get("seen_username") or "").lower() == wanted
        or (record.get("seen_email") or "").lower() == wanted
    ]


def _allowlist_reader_grants(reader, person_key, person, data):
    """One whitelist value: a group, an explicit binding, or an identity match.

    An identity value that matches two or more records grants nobody — the
    record cannot say which account the operator meant, so it stays closed
    and the share panel says so.  An explicit bound_to value is a
    per-person operator decision and is not undone by such an overlap."""
    if reader.startswith("group:"):
        return person["bound_to"] in data["groups"].get(reader[len("group:"):], ())
    if reader == person["bound_to"]:
        return True
    matches = identity_matches(data["people"], reader)
    return len(matches) == 1 and matches[0][0] == person_key


def decide(data: dict, item_id: str, principal, operators, now) -> Decision:
    if principal is None:
        return Decision.LOGIN
    item = data["items"].get(item_id)
    if item is None:
        return Decision.HIDDEN
    person = data["people"].get(principal.key)
    # showcase visibility, when present, replaces the old level logic:
    # private is operators only, login is every bound person, allowlist is
    # exactly the readers list (group: prefixes included; the level=lan
    # bypass does not apply). Items without the key keep the old behavior.
    visibility = item.get("visibility")
    bound = person is not None and person["state"] == "bound"
    if principal.key in operators:
        may_read = True
    elif visibility == "private":
        may_read = False
    elif visibility == "login":
        may_read = bound
    elif visibility == "allowlist":
        may_read = bound and any(
            _allowlist_reader_grants(reader, principal.key, person, data)
            for reader in item["readers"]
        )
    else:
        may_read = bound and _may_read(item, person["bound_to"], data["groups"])
    if not may_read:
        return Decision.HIDDEN
    if item["revoked_at"] is not None or now >= item["expires_at"]:
        return Decision.GONE
    return Decision.OK


def visible_items(data: dict, principal, operators, now) -> list:
    """Items whose decide() is OK, newest first."""
    items = [
        item
        for item in data["items"].values()
        if decide(data, item["id"], principal, operators, now) is Decision.OK
    ]
    items.sort(key=lambda item: item["created_at"], reverse=True)
    return items
