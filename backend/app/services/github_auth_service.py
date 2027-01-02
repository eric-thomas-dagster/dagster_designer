"""Sign in with GitHub, without pasting a token.

Two ways in:

* **Device flow** ("Sign in with GitHub"): Designer asks GitHub for a short code, the user enters it at
  github.com/login/device in their browser and clicks Authorize, and Designer picks up the token by polling.
  No client secret, no redirect server, which suits a local app. Works with either kind of registered app:
    - a **GitHub App** (preferred): access limited to the repos it's installed on and the permissions it was
      given (Contents + Pull requests write); its tokens expire after 8 hours and are renewed silently with
      the refresh token (no secret needed for device-flow tokens).
    - an **OAuth App**: the `repo` scope requested here applies (all repos the user can reach); tokens don't
      expire. GitHub Apps ignore the scope parameter, so the same request serves both.
* **GitHub CLI**: reuse `gh auth token` when `gh` is installed and signed in.

The token is saved in promotion.json next to the repo mappings, same as a pasted one.
"""

import secrets
import shutil
import subprocess
import time

import httpx

from . import promotion_config

DEVICE_CODE_URL = "https://github.com/login/device/code"
ACCESS_TOKEN_URL = "https://github.com/login/oauth/access_token"
USER_URL = "https://api.github.com/user"
SCOPE = "repo"  # used by OAuth Apps; ignored by GitHub Apps

# flow_id -> {"device_code", "client_id", "interval", "expires_at"}. In memory: a flow lasts ~15 minutes.
_flows: dict[str, dict] = {}


def _post_form(url: str, data: dict) -> dict:
    r = httpx.post(url, data=data, headers={"Accept": "application/json"}, timeout=20)
    if r.status_code == 404:
        # What GitHub answers for a Client ID it doesn't know.
        raise RuntimeError("GitHub doesn't recognise this Client ID. Check it in GitHub settings, under Sign-in app.")
    try:
        return r.json()  # errors such as authorization_pending come back as JSON, sometimes with a 4xx
    except ValueError:
        r.raise_for_status()
        raise RuntimeError(f"Unexpected reply from GitHub ({r.status_code}).")


def _login_for(token: str) -> str:
    r = httpx.get(USER_URL, headers={"Authorization": f"Bearer {token}", "Accept": "application/vnd.github+json"}, timeout=20)
    r.raise_for_status()
    return r.json().get("login", "")


def _save_token(token: str, source: str, login: str, refresh_token: str = "", expires_in: int = 0) -> None:
    cfg = promotion_config.load()
    promotion_config.save(cfg.model_copy(update={
        "github_token": token,
        "github_token_source": source,
        "github_login": login,
        "github_refresh_token": refresh_token,
        "github_token_expires_at": (time.time() + expires_in) if expires_in else 0,
    }))


def status() -> dict:
    cfg = promotion_config.load()
    return {
        "signed_in": bool(cfg.github_token),
        "login": cfg.github_login,
        "source": cfg.github_token_source or ("pasted" if cfg.github_token else ""),
        "device_flow_available": bool(promotion_config.github_client_id()),
        "gh_cli_available": shutil.which("gh") is not None,
    }


def allowed() -> dict:
    """Whether Designer's GitHub app may open any repository yet. Signing in only says who somebody is. `missing` is False when that can't be told."""
    cfg, token = promotion_config.load(), promotion_config.get_github_token()
    out = {"missing": False, "url": promotion_config.ALLOW_URL}
    if cfg.github_token_source != "github_app" or not token or promotion_config.github_client_id() != promotion_config.BUILTIN_GITHUB_CLIENT_ID:
        return out
    try:
        r = httpx.get("https://api.github.com/user/installations", headers={"Authorization": f"Bearer {token}", "Accept": "application/vnd.github+json"}, timeout=15)
        return {**out, "missing": r.status_code == 200 and r.json().get("total_count") == 0}
    except (httpx.HTTPError, ValueError):
        return out


def start_device_flow() -> dict:
    client_id = promotion_config.github_client_id()
    if not client_id:
        raise RuntimeError("Sign in with GitHub isn't set up: no GitHub App Client ID. Add one in GitHub settings.")
    d = _post_form(DEVICE_CODE_URL, {"client_id": client_id, "scope": SCOPE})
    if d.get("error") == "device_flow_disabled":
        raise RuntimeError("Device flow is off for this GitHub app. In the app's settings on GitHub, tick \"Enable Device Flow\".")
    if "device_code" not in d:
        raise RuntimeError(d.get("error_description") or d.get("error") or "GitHub didn't return a device code.")
    flow_id = secrets.token_urlsafe(16)
    _flows[flow_id] = {
        "device_code": d["device_code"],
        "client_id": client_id,
        "interval": int(d.get("interval", 5)),
        "expires_at": time.time() + int(d.get("expires_in", 900)),
    }
    return {
        "flow_id": flow_id,
        "user_code": d["user_code"],
        "verification_uri": d.get("verification_uri", "https://github.com/login/device"),
        "interval": int(d.get("interval", 5)),
        "expires_in": int(d.get("expires_in", 900)),
    }


def poll_device_flow(flow_id: str) -> dict:
    """One check. Returns {"status": "pending" | "done" | "expired" | "denied" | "error", ...}.
    The caller waits `interval` seconds between checks (GitHub adds 5s on "slow_down")."""
    flow = _flows.get(flow_id)
    if not flow:
        return {"status": "expired", "message": "This sign-in has expired. Start again."}
    if time.time() > flow["expires_at"]:
        _flows.pop(flow_id, None)
        return {"status": "expired", "message": "The code expired before it was entered. Start again."}
    d = _post_form(ACCESS_TOKEN_URL, {
        "client_id": flow["client_id"],
        "device_code": flow["device_code"],
        "grant_type": "urn:ietf:params:oauth:grant-type:device_code",
    })
    err = d.get("error")
    if err == "authorization_pending":
        return {"status": "pending", "interval": flow["interval"]}
    if err == "slow_down":
        flow["interval"] = int(d.get("interval", flow["interval"] + 5))
        return {"status": "pending", "interval": flow["interval"]}
    if err == "expired_token":
        _flows.pop(flow_id, None)
        return {"status": "expired", "message": "The code expired before it was entered. Start again."}
    if err == "access_denied":
        _flows.pop(flow_id, None)
        return {"status": "denied", "message": "Sign-in was cancelled on GitHub."}
    if err or "access_token" not in d:
        _flows.pop(flow_id, None)
        return {"status": "error", "message": d.get("error_description") or err or "GitHub didn't return a token."}

    _flows.pop(flow_id, None)
    token = d["access_token"]
    # GitHub App user tokens come with a refresh token and an expiry; OAuth App tokens have neither.
    source = "github_app" if d.get("refresh_token") or token.startswith("ghu_") else "oauth_app"
    login = _login_for(token)
    _save_token(token, source, login, d.get("refresh_token", ""), int(d.get("expires_in", 0) or 0))
    return {"status": "done", "login": login, "source": source}


def refresh_saved_token() -> str:
    """Renew an expiring GitHub App token. Returns the new token, or "" if it couldn't be renewed."""
    cfg = promotion_config.load()
    client_id = promotion_config.github_client_id()
    if not (cfg.github_refresh_token and client_id):
        return ""
    d = _post_form(ACCESS_TOKEN_URL, {
        "client_id": client_id,
        "grant_type": "refresh_token",
        "refresh_token": cfg.github_refresh_token,
    })
    token = d.get("access_token")
    if not token:
        print(f"[github_auth] refresh refused: {d.get('error_description') or d.get('error')}")
        return ""
    _save_token(token, cfg.github_token_source or "github_app", cfg.github_login,
                d.get("refresh_token", cfg.github_refresh_token), int(d.get("expires_in", 0) or 0))
    return token


_KEEP_SECONDS = 300
_from_gh: dict[str, tuple[float, str]] = {}


def gh_cli_token(login: str) -> str:
    """What the GitHub CLI signs in with now, for the account that was chosen here. It can change within hours, and the CLI renews it.
    "" when the CLI doesn't tell."""
    at, token = _from_gh.get(login, (0.0, ""))
    if token and time.monotonic() - at < _KEEP_SECONDS:
        return token
    gh = shutil.which("gh")
    if not gh or not login:
        return ""
    try:
        r = subprocess.run([gh, "auth", "token", "--hostname", "github.com", "--user", login], capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=20)
    except (OSError, subprocess.TimeoutExpired):
        return ""
    token = (r.stdout or "").strip() if r.returncode == 0 else ""
    if token:
        _from_gh[login] = (time.monotonic(), token)
    return token


def sign_in_with_gh_cli() -> dict:
    gh = shutil.which("gh")
    if not gh:
        raise RuntimeError("The GitHub CLI (gh) isn't installed.")
    r = subprocess.run(
        [gh, "auth", "token", "--hostname", "github.com"],
        capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=20,
    )
    token = (r.stdout or "").strip()
    if r.returncode != 0 or not token:
        raise RuntimeError("The GitHub CLI isn't signed in. Run `gh auth login` first, or use Sign in with GitHub.")
    login = _login_for(token)
    _save_token(token, "gh_cli", login)
    return {"status": "done", "login": login, "source": "gh_cli"}


def sign_out() -> None:
    _save_token("", "", "")
