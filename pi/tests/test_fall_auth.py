"""
The fall service on a public address: a shared secret on everything but a bare
health check, and no start-up on anything but loopback without one.

The service has no login of its own, and `POST /v1/calibration` accepts a higher
threshold, so a public one without this lets a stranger make the detector less
sensitive, or raise falls nobody had. The scoring itself is test_fall_service.py's.
"""

from __future__ import annotations

import base64
import json
import os
import sys
import threading
import urllib.error
import urllib.request

import pytest

np = pytest.importorskip("numpy", reason="the `fall` extra is not installed")
pytest.importorskip("scipy", reason="the `fall` extra is not installed")
pytest.importorskip("pandas", reason="the `fall` extra is not installed")

from pi_client.fall.detector import FallDetector  # noqa: E402
from pi_client.fall.serve import (  # noqa: E402
    MIN_TOKEN_CHARS,
    Streams,
    exposure_problem,
    make_handler,
    token_from_env,
)
from pi_client.sensors.imu import parse_axis_map  # noqa: E402

pytestmark = pytest.mark.filterwarnings("ignore:Precision loss occurred:RuntimeWarning")

PROJECT = os.path.join(
    os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))), "SisFall_model"
)
TOKEN = "t" * MIN_TOKEN_CHARS + "0123456789abcdef"


@pytest.fixture(scope="module")
def P():  # noqa: N802 - the name the model's own code uses
    src = os.path.join(PROJECT, "src")
    if not os.path.isfile(os.path.join(src, "preprocess.py")):
        pytest.skip("SisFall_model/src is not here")
    if src not in sys.path:
        sys.path.insert(0, src)
    import preprocess

    return preprocess


class _Quiet:
    """A model that never fires: nothing here is about what it says."""

    def predict_proba(self, feats):
        return np.column_stack([np.ones(len(feats)), np.zeros(len(feats))])


def test_it_will_not_start_on_a_reachable_address_without_a_secret() -> None:
    for host in ("127.0.0.1", "localhost", "::1"):
        assert exposure_problem(host, None) is None, "the way it has always run"
    for host in ("0.0.0.0", "192.168.1.20", "fall.example.com", ""):
        why = exposure_problem(host, None)
        assert why and "FALL_DETECTOR_TOKEN" in why, host
    assert exposure_problem("0.0.0.0", TOKEN) is None


def test_a_short_secret_is_refused_wherever_it_listens() -> None:
    for host in ("127.0.0.1", "0.0.0.0"):
        why = exposure_problem(host, "hunter2")
        assert why and str(MIN_TOKEN_CHARS) in why


def test_the_secret_comes_from_the_environment_and_blank_is_none(monkeypatch) -> None:
    monkeypatch.delenv("FALL_DETECTOR_TOKEN", raising=False)
    assert token_from_env() is None
    monkeypatch.setenv("FALL_DETECTOR_TOKEN", "   ")
    assert token_from_env() is None
    monkeypatch.setenv("FALL_DETECTOR_TOKEN", f"  {TOKEN}\n")
    assert token_from_env() == TOKEN


def _serve(P, token, logged):  # noqa: N803
    from http.server import ThreadingHTTPServer

    streams = Streams(
        lambda: FallDetector(P, _Quiet(), threshold=0.5),
        axis_map=parse_axis_map("x,y,z"),
        axis_map_spec="x,y,z",
        model_name="stand_in",
        threshold=0.5,
        log=lambda msg, **extra: logged.append((msg, extra)),
    )
    server = ThreadingHTTPServer(
        ("127.0.0.1", 0), make_handler(streams, {"model": "stand_in"}, None, token)
    )
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, f"http://127.0.0.1:{server.server_address[1]}"


def _call(base, method, path, body=None, auth=None):
    headers = {"content-type": "application/json"}
    if auth is not None:
        headers["authorization"] = auth
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(base + path, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=5) as res:
            return res.status, json.loads(res.read())
    except urllib.error.HTTPError as err:
        return err.code, json.loads(err.read())


def _batch():
    x = np.zeros((50, 6))
    x[:, 1] = -1.0
    counts = np.column_stack([np.round(x[:, :3] * 2048.0), np.round(x[:, 3:] * 16.4)])
    return {"stream": "c", "seq": 0, "hz": 200, "frames": base64.b64encode(counts.astype(">i2").tobytes()).decode()}


def test_every_request_but_a_bare_health_check_needs_the_secret(P) -> None:  # noqa: N803
    logged: list = []
    server, base = _serve(P, TOKEN, logged)
    try:
        for method, path, body in (
            ("POST", "/v1/motion", _batch()),
            ("POST", "/v1/calibration", {"decision": "accept", "threshold": 0.98}),
            ("GET", "/v1/calibration", None),
            ("GET", "/nothing-here", None),
        ):
            for auth in (None, "Bearer wrong", f"Basic {TOKEN}", TOKEN, "Bearer "):
                status, answer = _call(base, method, path, body, auth)
                assert status == 401 and answer == {"detail": "unauthorized"}, (method, path, auth)

        # A health check cannot send a token (Render's cannot): up, and nothing else.
        assert _call(base, "GET", "/health") == (200, {"ok": True})
        assert _call(base, "GET", "/health", auth="Bearer wrong") == (200, {"ok": True})

        # With it, everything answers as before, whatever case the scheme is in.
        status, health = _call(base, "GET", "/health", auth=f"Bearer {TOKEN}")
        assert status == 200 and health["model"] == "stand_in" and health["threshold"] == 0.5
        status, answer = _call(base, "POST", "/v1/motion", _batch(), f"bearer {TOKEN}")
        assert status == 200 and answer["model"] == "stand_in"
        assert _call(base, "GET", "/v1/calibration", auth=f"Bearer {TOKEN}")[0] == 404, "off, not refused"

        assert not any(TOKEN in json.dumps(extra) for _, extra in logged), "the secret is in no log line"
    finally:
        server.shutdown()
        server.server_close()


def test_refused_requests_are_logged_once_a_minute_with_how_many(P, capsys) -> None:  # noqa: N803
    server, base = _serve(P, TOKEN, [])
    try:
        for _ in range(5):
            _call(base, "POST", "/v1/motion", _batch(), "Bearer wrong")
    finally:
        server.shutdown()
        server.server_close()
    out = capsys.readouterr().out
    lines = [json.loads(l) for l in out.splitlines() if "request refused" in l]
    assert len(lines) == 1, "not one line for every request a stranger sends"
    assert lines[0]["path"] == "/v1/motion"
    assert "wrong" not in out and TOKEN not in out


def test_without_a_secret_it_answers_as_it_always_has(P) -> None:  # noqa: N803
    server, base = _serve(P, None, [])
    try:
        status, health = _call(base, "GET", "/health")
        assert status == 200 and health["model"] == "stand_in" and health["streams"] == 0
        assert _call(base, "POST", "/v1/motion", _batch())[0] == 200
    finally:
        server.shutdown()
        server.server_close()
