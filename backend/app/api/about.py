"""Version info for the About tab in Settings."""
import os
import subprocess
from functools import lru_cache
from pathlib import Path

from fastapi import APIRouter
from pydantic import BaseModel

from ..core.config import settings

router = APIRouter(prefix="/about", tags=["about"])

_REPO_ROOT = Path(__file__).resolve().parents[3]


class About(BaseModel):
    backend_version: str
    commit: str | None = None


@lru_cache(maxsize=1)
def _commit() -> str | None:
    """Short commit of the running backend code: a build-time env var wins, then a git checkout, else unknown."""
    env = os.environ.get("DESIGNER_BUILD_SHA", "").strip()
    if env:
        return env[:7]
    if not (_REPO_ROOT / ".git").exists():
        return None
    try:
        out = subprocess.run(
            ["git", "-C", str(_REPO_ROOT), "rev-parse", "--short", "HEAD"],
            capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=3,
            creationflags=0x08000000 if os.name == "nt" else 0,
        )
        return out.stdout.strip() or None
    except Exception:
        return None


@router.get("", response_model=About)
async def get_about():
    return About(backend_version=settings.api_version, commit=_commit())
