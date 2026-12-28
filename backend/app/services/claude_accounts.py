"""More than one Claude account on this computer, such as the one from work next to the personal one. Claude Code keeps a sign-in
in its settings folder, so each further account has a folder of its own here. Claude Code writes the sign-in: Designer never reads it."""

import json
import os
import re
import shutil
import subprocess
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

from . import claude_code_planner
from .dagster_ai_service import find_claude_cli, sign_in_env, without_keys

HOME = "~/.dagster-designer/claude-accounts"  # as steps write it: the same on every computer
_NAME = "designer-account.json"
_ID = re.compile(r"[a-z0-9][a-z0-9-]{0,59}")


def _root() -> Path:
    return Path(HOME).expanduser()


def _place(account: str) -> Path:
    """Its folder. Only one that was made here."""
    place = _root() / account
    if not _ID.fullmatch(account) or not (place / _NAME).is_file():
        raise ValueError("That Claude account isn't on this computer any more.")
    return place


def environment(account: str | None) -> dict[str, str]:
    """To start Claude Code in, with this account. None is the one the computer is signed in to."""
    if not account:
        return sign_in_env()
    env = {k: v for k, v in without_keys(dict(os.environ)).items() if k.upper() != "CLAUDE_CODE_OAUTH_TOKEN"}
    return {**env, "CLAUDE_CONFIG_DIR": str(_place(account))}


def _about(place: Path) -> dict[str, Any] | None:
    try:
        name = json.loads((place / _NAME).read_text(encoding="utf-8"))["name"]
    except (OSError, ValueError, KeyError, TypeError):
        return None
    path, said = find_claude_cli(), {}
    if path:
        try:
            out = subprocess.run([path, "auth", "status", "--json"], capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=20,
                                 env=environment(place.name), creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
            said = json.loads(out.stdout or "{}")
        except (OSError, ValueError, subprocess.SubprocessError):
            said = {}
    said = said if isinstance(said, dict) else {}
    return {"id": place.name, "name": str(name), "folder": f"{HOME}/{place.name}", "email": said.get("email") if isinstance(said.get("email"), str) else None,
            "signed_in": said["loggedIn"] if isinstance(said.get("loggedIn"), bool) else None}


def listed() -> list[dict[str, Any]]:
    places = [p for p in sorted(_root().glob("*")) if _ID.fullmatch(p.name) and (p / _NAME).is_file()]
    with ThreadPoolExecutor(max_workers=3) as pool:
        return [a for a in pool.map(_about, places) if a]


def add(name: str) -> str:
    """Make its folder. Signing in comes next."""
    name = " ".join(name.split())[:60]
    if not name:
        raise ValueError("Give the account a name, such as Work.")
    account = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-") or "account"
    place = _root() / account
    if place.exists():
        raise ValueError(f"There is already an account called {name}. Pick another name.")
    place.mkdir(parents=True, mode=0o700)
    (place / _NAME).write_text(json.dumps({"name": name}, ensure_ascii=False), encoding="utf-8")
    return account


def sign_in(account: str) -> None:
    claude_code_planner.start_sign_in(environment(account))


def remove(account: str) -> None:
    """Sign out, and take its folder away."""
    place, path = _place(account), find_claude_cli()
    if path:
        try:
            subprocess.run([path, "auth", "logout"], capture_output=True, timeout=20, env=environment(account), creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        except (OSError, subprocess.SubprocessError):
            pass
    shutil.rmtree(place)
