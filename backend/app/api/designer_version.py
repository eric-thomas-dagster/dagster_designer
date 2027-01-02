"""Which Designer this is, and whether a newer one is out."""
import json
import os
import time
from typing import Any

import httpx
from fastapi import APIRouter

from ..services.library_versions import is_newer

router = APIRouter(tags=["designer-version"])
RELEASE = "https://github.com/eric-thomas-dagster/dagster-designer-desktop/releases/latest/download/latest.json"
_TTL = 3600
_kept: dict[str, Any] = {"at": float("-inf"), "latest": None}


def this_version() -> str | None:
    """The installed app says it. Designer started from its source has no version."""
    return os.environ.get("DESIGNER_VERSION") or None


@router.get("/designer-version")
async def designer_version() -> dict[str, Any]:
    version = this_version()
    if version and time.monotonic() - _kept["at"] > _TTL:
        _kept["at"] = time.monotonic()
        try:
            async with httpx.AsyncClient(follow_redirects=True) as client:
                answer = await client.get(RELEASE, timeout=10.0)
                answer.raise_for_status()
                _kept["latest"] = str(json.loads(answer.text)["version"]).removeprefix("v")
        except (httpx.HTTPError, ValueError, KeyError, TypeError):
            pass  # offline: what was found before still counts
    return {"version": version, "latest": _kept["latest"], "update": bool(version) and is_newer(_kept["latest"], version)}
