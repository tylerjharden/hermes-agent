"""Regression for #180384: notification setup must not pin a host per secondary profile."""
from __future__ import annotations

import os
import threading
from pathlib import Path

import pytest

from hermes_cli import web_server_plugin_profiles as routing
from hermes_cli.plugin_host import PluginHost
from tests.hermes_cli import test_plugin_api_consent_gate as consent
from tests.hermes_cli.test_plugin_secondary_profile_host import _HOME_API, _REAL_ASGI_REQUEST

daemon = consent.daemon
NAME = "hermes-mobile-app-connector"
BASE = f"/api/plugins/{NAME}"


@pytest.fixture
def mobile(daemon):
    marker = consent._install(daemon.beta, NAME)
    consent._plugins(daemon.beta, enabled=[NAME])
    consent._plugins(daemon.launch)
    return marker.parent


@pytest.mark.platforms("posix")
def test_real_pair_read_leaves_no_resident_host(daemon, mobile, monkeypatch):
    """Exercise the actual child process, not just the request recorder."""
    (mobile / "plugin_api.py").write_text(_HOME_API.replace("/whoami", "/pair"))
    hosts = []

    def send(host, *args, **kwargs):
        hosts.append(host)
        return _REAL_ASGI_REQUEST(host, *args, **kwargs)

    monkeypatch.setattr(PluginHost, "asgi_request", send)
    try:
        response = daemon.client.get(f"{BASE}/pair", headers=daemon.beta_ticket())
        assert response.status_code == 200, response.text
        assert response.json()["pid"] != os.getpid()
        assert Path(response.json()["home"]).resolve() == daemon.beta.resolve()
        assert len(hosts) == 1 and not hosts[0].alive
    finally:
        for host in hosts:
            host.shutdown()


def test_sweep_bounds_children_through_post_reconciliation(daemon, mobile, monkeypatch):
    """Each successful POST keeps its slot until the delayed close actually runs."""
    from hermes_constants import reset_hermes_home_override, set_hermes_home_override

    live, pending = set(), []
    slots = threading.BoundedSemaphore(4)
    monkeypatch.setattr(routing, "_PAIR_SLOTS", slots)
    monkeypatch.setattr(PluginHost, "ensure_started", lambda host: live.add(host))
    monkeypatch.setattr(PluginHost, "shutdown", lambda host: live.remove(host))
    monkeypatch.setattr(routing, "_after_pair_post", lambda host, gate: pending.append((host, gate)))
    try:
        for index in range(52):
            if len(pending) == 4:
                assert not slots.acquire(blocking=False)
                routing._finish_pair_host(*pending.pop(0))
            home = daemon.beta.parent / f"agent-{index}"
            home.mkdir()
            (home / "config.yaml").write_text("{}\n")
            token = set_hermes_home_override(home)
            try:
                with routing._pair_host(home, "POST", routing.time.monotonic() + 10) as host:
                    assert host.home == home
            finally:
                reset_hermes_home_override(token)
            assert len(live) == len(pending) <= 4
    finally:
        for args in pending:
            routing._finish_pair_host(*args)
    assert not live


def test_pair_routes_leave_a_shared_device_host_alone(daemon, mobile, monkeypatch):
    started, closed, seen = [], [], []
    send = PluginHost.asgi_request

    def record(host, *args, **kwargs):
        seen.append(host)
        return send(host, *args, **kwargs)

    monkeypatch.setattr(PluginHost, "asgi_request", record)
    monkeypatch.setattr(PluginHost, "ensure_started", lambda host: started.append(host))
    monkeypatch.setattr(PluginHost, "shutdown", lambda host: closed.append(host))
    monkeypatch.setattr(routing, "_PAIR_GRACE_SECS", 0)
    from tests.waiting import wait_until

    for method, path in [("GET", "devices"), ("POST", "pair"), ("GET", "pair"),
                         ("DELETE", "pair"), ("GET", "devices")]:
        response = daemon.client.request(method, f"{BASE}/{path}?profile=beta&keep=1", headers=daemon.owner)
        assert response.status_code == 200
    assert wait_until(lambda: len(closed) == 3, timeout=5)
    assert seen[0] is seen[-1] and seen[0] not in closed
    assert set(started) == set(closed) == set(seen[1:-1])
    assert all(c.home == daemon.beta and c.query == "keep=1" for c in daemon.calls)


@pytest.mark.parametrize("failure", ["startup", "handler"])
def test_pair_failure_does_not_strand_capacity(daemon, mobile, monkeypatch, failure):
    slots = threading.BoundedSemaphore(1)
    monkeypatch.setattr(routing, "_PAIR_SLOTS", slots)
    closed = []
    monkeypatch.setattr(PluginHost, "shutdown", lambda host: closed.append(host))
    monkeypatch.setattr(PluginHost, "ensure_started", lambda host: None)

    def fail(*args, **kwargs):
        raise RuntimeError("synthetic failure")

    monkeypatch.setattr(PluginHost, "ensure_started" if failure == "startup" else "asgi_request", fail)
    response = daemon.client.get(f"{BASE}/pair", headers=daemon.beta_ticket())
    assert response.status_code == 502
    assert len(closed) == 1 and slots.acquire(blocking=False)


def test_expired_waiter_does_not_dispatch_a_late_post(daemon, mobile, monkeypatch):
    from types import SimpleNamespace

    now = [0.0]
    monkeypatch.setattr(routing, "time", SimpleNamespace(monotonic=lambda: now[0]))
    def slow_start(host):
        now[0] = 1000.0

    monkeypatch.setattr(PluginHost, "ensure_started", slow_start)
    closed = []
    monkeypatch.setattr(PluginHost, "shutdown", lambda host: closed.append(host))
    response = daemon.client.post(f"{BASE}/pair", headers=daemon.beta_ticket(), json={})
    assert response.status_code == 504
    assert not daemon.calls and len(closed) == 1
