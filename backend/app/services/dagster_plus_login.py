"""Sign in to Dagster+ through the browser, the way `dg plus login` does.

Dagster+ already supports this for its CLIs, so no server change is needed. The CLI starts a tiny HTTP server on a free
localhost port and opens

    https://dagster.cloud?next=/cli-auth/<nonce>?port=<port>      (EU: https://eu.dagster.cloud?...)

The user signs in there (SSO, Google, whatever their org uses) and approves; the Dagster+ page then POSTs
`{"nonce", "organization", "token"}` as JSON to `http://localhost:<port>/callback`. See `dagster_shared.plus.login_server`
(used by `dg plus login`) and `dagster_cloud_cli.commands.config` (used by `dagster-cloud config setup`): same protocol.

We run the same loopback server in a background thread, so the browser can be the system browser and the token never
passes through the page's address bar or a custom URL scheme. The token is held in memory until the frontend claims it
once (the desktop app then puts it in the OS keychain); it is never logged.
"""
from __future__ import annotations

import json
import secrets
import string
import threading
import time
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib import parse

LOGIN_TIMEOUT_SECONDS = 10 * 60
US_BASE_URL = "https://dagster.cloud"
EU_BASE_URL = "https://eu.dagster.cloud"


def base_url_for_region(region: str | None) -> str:
    return EU_BASE_URL if (region or "us").strip().lower() == "eu" else US_BASE_URL


def auth_url(nonce: str, port: int, region: str | None) -> str:
    """The page to open, built exactly like `dagster_shared.plus.login_server.start_login_server`."""
    escaped = parse.quote(f"/cli-auth/{nonce}?port={port}")
    return f"{base_url_for_region(region)}?next={escaped}"


def _nonce() -> str:
    # Same alphabet and length as the Dagster CLIs (the Dagster+ page echoes it back verbatim).
    return "".join(secrets.choice(string.ascii_uppercase + string.digits) for _ in range(8))


@dataclass
class LoginAttempt:
    id: str
    nonce: str
    region: str
    url: str
    started_at: float = field(default_factory=time.time)
    status: str = "pending"  # pending | done | error | expired | cancelled
    organization: str | None = None
    token: str | None = field(default=None, repr=False)
    error: str | None = None
    server: HTTPServer | None = field(default=None, repr=False)

    def expired(self) -> bool:
        return self.status == "pending" and time.time() - self.started_at > LOGIN_TIMEOUT_SECONDS


def _handler_for(attempt: LoginAttempt) -> type[BaseHTTPRequestHandler]:
    class CallbackHandler(BaseHTTPRequestHandler):
        def _cors(self) -> None:
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Methods", "POST,OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")
            # Chrome's Private Network Access preflight (a public page calling localhost) asks for this.
            self.send_header("Access-Control-Allow-Private-Network", "true")

        def _reply(self, code: int, body: dict) -> None:
            payload = json.dumps(body).encode()
            self.send_response(code)
            self._cors()
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def do_OPTIONS(self) -> None:  # noqa: N802 (http.server naming)
            self.send_response(200)
            self._cors()
            self.end_headers()

        def do_POST(self) -> None:  # noqa: N802
            # Read the body before any reply: answering early leaves the client mid-send, which Windows turns into a reset.
            try:
                length = min(int(self.headers.get("Content-Length") or 0), 64 * 1024)
                raw = self.rfile.read(length) if length else b""
            except Exception:
                raw = None
            if parse.urlparse(self.path).path != "/callback":
                self._reply(404, {"ok": False, "error": "Page not found"})
                return
            try:
                body = json.loads(raw or b"{}") if raw is not None else None
            except Exception:
                body = None
            if body is None:
                self._reply(400, {"ok": False, "error": "Invalid body"})
                return
            if not isinstance(body, dict) or not body.get("nonce") or not secrets.compare_digest(
                str(body.get("nonce")), attempt.nonce
            ):
                self._reply(400, {"ok": False, "error": "Invalid nonce"})
                return
            if not body.get("token"):
                self._reply(400, {"ok": False, "error": "No user token provided"})
                return
            if not body.get("organization"):
                self._reply(400, {"ok": False, "error": "No organization provided"})
                return
            self._reply(200, {"ok": True})
            if attempt.status == "pending":
                attempt.organization = str(body["organization"])
                attempt.token = str(body["token"])
                attempt.status = "done"

        def log_message(self, format: str, *args) -> None:  # never write requests (or anything) to the log
            return

    return CallbackHandler


class DagsterPlusLoginManager:
    """Keeps the in-flight browser sign-ins. One process-wide instance (`login_manager`)."""

    def __init__(self) -> None:
        self._attempts: dict[str, LoginAttempt] = {}
        self._lock = threading.Lock()

    def start(self, region: str | None = "us") -> LoginAttempt:
        region = "eu" if (region or "us").strip().lower() == "eu" else "us"
        self._sweep()
        nonce = _nonce()
        attempt = LoginAttempt(id=secrets.token_urlsafe(16), nonce=nonce, region=region, url="")
        # Port 0 = the OS picks a free port, so there is no find-then-bind race.
        server = HTTPServer(("localhost", 0), _handler_for(attempt))
        server.timeout = 0.5
        attempt.server = server
        attempt.url = auth_url(nonce, server.server_address[1], region)
        with self._lock:
            self._attempts[attempt.id] = attempt
        threading.Thread(target=self._serve, args=(attempt,), name="dagster-plus-login", daemon=True).start()
        return attempt

    def _serve(self, attempt: LoginAttempt) -> None:
        server = attempt.server
        assert server is not None
        try:
            while attempt.status == "pending" and not attempt.expired():
                server.handle_request()
            if attempt.expired():
                attempt.status = "expired"
        except Exception as e:  # pragma: no cover - defensive
            attempt.status = "error"
            attempt.error = type(e).__name__
        finally:
            server.server_close()

    def get(self, attempt_id: str) -> LoginAttempt | None:
        with self._lock:
            attempt = self._attempts.get(attempt_id)
        if attempt and attempt.expired():
            attempt.status = "expired"
        return attempt

    def claim(self, attempt_id: str) -> LoginAttempt | None:
        """Hand over a finished sign-in exactly once; it is forgotten afterwards."""
        with self._lock:
            attempt = self._attempts.get(attempt_id)
            if not attempt or attempt.status != "done":
                return None
            del self._attempts[attempt_id]
        return attempt

    def cancel(self, attempt_id: str) -> None:
        with self._lock:
            attempt = self._attempts.pop(attempt_id, None)
        if attempt and attempt.status == "pending":
            attempt.status = "cancelled"
            attempt.token = None

    def _sweep(self) -> None:
        cutoff = time.time() - LOGIN_TIMEOUT_SECONDS * 2
        with self._lock:
            for k in [k for k, a in self._attempts.items() if a.started_at < cutoff]:
                self._attempts[k].token = None
                del self._attempts[k]


login_manager = DagsterPlusLoginManager()
