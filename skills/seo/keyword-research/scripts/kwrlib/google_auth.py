from __future__ import annotations

import base64
import hashlib
import secrets
import sys
import threading
import time
import urllib.parse
import webbrowser
from http.server import BaseHTTPRequestHandler, HTTPServer

from . import http
from .http import ApiError

AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth"
TOKEN_URL = "https://oauth2.googleapis.com/token"
ADS_SCOPE = "https://www.googleapis.com/auth/adwords"
GSC_SCOPE = "https://www.googleapis.com/auth/webmasters.readonly"
SCOPES = (ADS_SCOPE, GSC_SCOPE)
CONSENT_TIMEOUT_SECONDS = 300


class _Callback(BaseHTTPRequestHandler):
    def do_GET(self):
        params = dict(urllib.parse.parse_qsl(urllib.parse.urlparse(self.path).query))
        if "code" in params or "error" in params:
            self.server.result = params
            body = "Authorized. You can close this tab and return to the terminal."
        else:
            body = "Waiting for Google authorization."
        self.send_response(200)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.end_headers()
        self.wfile.write(body.encode())

    def log_message(self, *args):
        pass


def authorize(client_id, client_secret, scopes=SCOPES):
    verifier = secrets.token_urlsafe(64)
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
    state = secrets.token_urlsafe(16)
    server = HTTPServer(("127.0.0.1", 0), _Callback)
    server.result = None
    redirect_uri = f"http://127.0.0.1:{server.server_port}"
    url = AUTH_URL + "?" + urllib.parse.urlencode({
        "client_id": client_id,
        "redirect_uri": redirect_uri,
        "response_type": "code",
        "scope": " ".join(scopes),
        "access_type": "offline",
        "prompt": "consent",
        "code_challenge": challenge,
        "code_challenge_method": "S256",
        "state": state,
    })
    print(f"Open this URL to authorize, if the browser did not open:\n{url}", file=sys.stderr)
    webbrowser.open(url)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    deadline = time.monotonic() + CONSENT_TIMEOUT_SECONDS
    while server.result is None and time.monotonic() < deadline:
        time.sleep(0.2)
    server.shutdown()
    result = server.result or {}
    if not result:
        raise ApiError("Google authorization timed out")
    if result.get("error"):
        raise ApiError(f"Google authorization failed: {result['error']}")
    if result.get("state") != state:
        raise ApiError("Google authorization returned a mismatched state; retry")
    token = http.request("POST", TOKEN_URL, form={
        "client_id": client_id,
        "client_secret": client_secret,
        "code": result["code"],
        "code_verifier": verifier,
        "grant_type": "authorization_code",
        "redirect_uri": redirect_uri,
    })
    if not token.get("refresh_token"):
        raise ApiError("Google returned no refresh token; revoke the app's access at myaccount.google.com/permissions and retry")
    return token


class TokenProvider:
    def __init__(self, google_cfg):
        self._cfg = google_cfg
        self._token = None
        self._expires_at = 0.0

    def __call__(self):
        if self._token is None or time.monotonic() > self._expires_at - 60:
            token = http.request("POST", TOKEN_URL, form={
                "client_id": self._cfg["client_id"],
                "client_secret": self._cfg["client_secret"],
                "refresh_token": self._cfg["refresh_token"],
                "grant_type": "refresh_token",
            })
            self._token = token["access_token"]
            self._expires_at = time.monotonic() + float(token.get("expires_in", 3600))
        return self._token
