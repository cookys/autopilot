"""Load and validate portal.toml."""
from __future__ import annotations

import ipaddress
import tomllib
from dataclasses import dataclass
from urllib.parse import urlsplit

_REQUIRED = (
    "home_origin",
    "content_origin",
    "login_url",
    "listen",
    "trusted_ingress",
    "state_dir",
    "store_dir",
    "intake_address",
    "operator",
)
_OPERATOR_KEYS = ("provider", "user_id", "email")
_PROVIDERS = ("gitlab", "google")


class ConfigError(ValueError):
    """portal.toml is missing a key, has an unknown key, or holds an invalid value."""


@dataclass(frozen=True)
class Operator:
    provider: str
    user_id: str
    email: str

    @property
    def key(self) -> str:
        return f"{self.provider}:{self.user_id}"


@dataclass(frozen=True)
class Config:
    home_origin: str
    content_origin: str
    login_url: str
    listen: str
    trusted_ingress: tuple
    state_dir: str
    store_dir: str
    intake_address: str
    operators: tuple[Operator, ...]


def load(path) -> Config:
    """Parse and validate portal.toml at path; raise ConfigError on any problem."""
    try:
        with open(path, "rb") as f:
            raw = tomllib.load(f)
    except (OSError, tomllib.TOMLDecodeError) as exc:
        raise ConfigError(f"cannot read {path}: {exc}") from exc

    missing = [k for k in _REQUIRED if k not in raw]
    if missing:
        raise ConfigError(f"missing key(s): {', '.join(missing)}")
    unknown = [k for k in raw if k not in _REQUIRED]
    if unknown:
        raise ConfigError(f"unknown key(s): {', '.join(unknown)}")

    home_origin = _origin(raw["home_origin"], "home_origin")
    content_origin = _origin(raw["content_origin"], "content_origin")
    if _host(home_origin) == _host(content_origin):
        raise ConfigError("home_origin and content_origin must have different hosts")
    login_url = _nonempty_str(raw["login_url"], "login_url")
    listen = _nonempty_str(raw["listen"], "listen")
    listen_host = _listen_host(listen)
    trusted_ingress = _ingress(raw["trusted_ingress"])
    if not trusted_ingress and not _is_loopback(listen_host):
        raise ConfigError("listen is not loopback but trusted_ingress is empty")
    state_dir = _nonempty_str(raw["state_dir"], "state_dir")
    store_dir = _nonempty_str(raw["store_dir"], "store_dir")
    intake_address = _nonempty_str(raw["intake_address"], "intake_address")
    operators = _operators(raw["operator"])

    return Config(
        home_origin=home_origin,
        content_origin=content_origin,
        login_url=login_url,
        listen=listen,
        trusted_ingress=trusted_ingress,
        state_dir=state_dir,
        store_dir=store_dir,
        intake_address=intake_address,
        operators=operators,
    )


def _nonempty_str(value, name):
    if not isinstance(value, str) or not value:
        raise ConfigError(f"{name} must be a non-empty string")
    return value


def _host(origin: str) -> str:
    return urlsplit(origin).hostname or ""


def _origin(value, name) -> str:
    if not isinstance(value, str):
        raise ConfigError(f"{name} must be a string")
    parts = urlsplit(value)
    if parts.scheme not in ("http", "https"):
        raise ConfigError(f"{name} must be http or https: {value!r}")
    if parts.username is not None or parts.password is not None:
        raise ConfigError(f"{name} must not carry userinfo: {value!r}")
    if not parts.hostname:
        raise ConfigError(f"{name} must name a host: {value!r}")
    if parts.path:
        raise ConfigError(f"{name} must not carry a path or trailing slash: {value!r}")
    if parts.query:
        raise ConfigError(f"{name} must not carry a query: {value!r}")
    if parts.fragment:
        raise ConfigError(f"{name} must not carry a fragment: {value!r}")
    return value


def _listen_host(value: str) -> str:
    host, sep, port = value.rpartition(":")
    if not sep or not host:
        raise ConfigError(f"listen must be host:port: {value!r}")
    if not port.isdigit():
        raise ConfigError(f"listen port must be a number: {value!r}")
    if not 1 <= int(port) <= 65535:
        raise ConfigError(f"listen port out of range: {value!r}")
    return host


def _is_loopback(host: str) -> bool:
    bare = host.strip("[]")
    if bare == "localhost":
        return True
    try:
        return ipaddress.ip_address(bare).is_loopback
    except ValueError:
        return False


def _ingress(value) -> tuple:
    if not isinstance(value, list):
        raise ConfigError("trusted_ingress must be a list")
    nets = []
    for entry in value:
        if not isinstance(entry, str):
            raise ConfigError(f"trusted_ingress entry must be a string: {entry!r}")
        try:
            net = ipaddress.ip_network(entry, strict=True)
        except ValueError:
            raise ConfigError(f"trusted_ingress is not an IP address or CIDR: {entry!r}") from None
        if net.prefixlen == 0:
            raise ConfigError(f"trusted_ingress network has prefix length 0: {entry!r}")
        nets.append(entry)
    return tuple(nets)


def _operators(value) -> tuple:
    if not isinstance(value, list) or not value:
        raise ConfigError("operator must be a non-empty list of tables")
    operators = [_operator(entry) for entry in value]
    keys = [op.key for op in operators]
    if len(set(keys)) != len(keys):
        raise ConfigError(f"operator duplicate key(s): {', '.join(sorted({k for k in keys if keys.count(k) > 1}))}")
    return tuple(operators)


def _operator(value) -> Operator:
    if not isinstance(value, dict):
        raise ConfigError("operator must be a table")
    missing = [k for k in _OPERATOR_KEYS if k not in value]
    if missing:
        raise ConfigError(f"operator missing key(s): {', '.join(missing)}")
    unknown = [k for k in value if k not in _OPERATOR_KEYS]
    if unknown:
        raise ConfigError(f"operator unknown key(s): {', '.join(unknown)}")
    provider = value["provider"]
    if not isinstance(provider, str) or provider not in _PROVIDERS:
        raise ConfigError(f"operator provider must be one of {'/'.join(_PROVIDERS)}: {provider!r}")
    user_id = value["user_id"]
    if not isinstance(user_id, str) or not user_id:
        raise ConfigError("operator user_id must be a non-empty string")
    email = value["email"]
    if not isinstance(email, str):
        raise ConfigError("operator email must be a string")
    return Operator(provider, user_id, email)
