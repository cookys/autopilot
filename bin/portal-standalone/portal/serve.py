"""Build and run the portal server."""
from __future__ import annotations

import argparse
import os
import socket
import sys
import time
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer

from . import config as config_mod
from .accesslog import AccessLog
from .web import Handler

_PRUNE_EVERY = 86400
_PROBE_TIMEOUT = 10


class _Server(ThreadingHTTPServer):
    def __init__(self, config, registry, store, intake, now):
        host, _, port = config.listen.rpartition(":")
        host = host.strip("[]")
        if ":" in host:
            self.address_family = socket.AF_INET6
        self.config = config
        self.registry = registry
        self.store = store
        self.intake = intake
        self.now = now
        self.accesslog = AccessLog(os.path.join(config.state_dir, "access"), now=now)
        self._prune()
        super().__init__((host, int(port)), Handler)

    def _prune(self):
        self.accesslog.prune()
        self._pruned_at = self.now()

    def service_actions(self):
        """Called on every turn of serve_forever: prune once a day."""
        if self.now() - self._pruned_at >= _PRUNE_EVERY:
            self._prune()


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def probe(url) -> int:
    """One GET without identity; return the status code, redirects not followed."""
    # no environment proxy: the probe must see what the portal hosts answer
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect)
    try:
        with opener.open(url, timeout=_PROBE_TIMEOUT) as response:
            return response.status
    except urllib.error.HTTPError as exc:
        exc.close()
        return exc.code


def build(config, registry, store, intake=None, now=time.time) -> ThreadingHTTPServer:
    """A bound, not yet serving, portal server."""
    return _Server(config, registry, store, intake, now)


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(prog="portal serve")
    parser.add_argument("--config", required=True, help="portal.toml 的路徑")
    args = parser.parse_args(argv)
    try:
        config = config_mod.load(args.config)
    except config_mod.ConfigError as exc:
        print(f"portal: {exc}", file=sys.stderr)
        return 2

    from .contentscan import scan
    from .intake import Intake
    from .registry import Registry
    from .seatproof import SeatProof
    from .store import Store

    registry = Registry(config.state_dir, operators=[op.key for op in config.operators])
    store = Store(config.store_dir)
    proof = SeatProof(config.intake_address,
                      used_path=os.path.join(config.state_dir, "used-ids.json"))
    intake = Intake(config, registry, store, proof, scan, probe)
    with build(config, registry, store, intake) as server:
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
    return 0
