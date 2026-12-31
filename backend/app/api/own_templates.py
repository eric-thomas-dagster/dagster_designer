"""Templates people make from their own steps. Kept with Designer's own data on this computer, so every project can use them; a file
of one can be given to somebody else."""
import json
import re
import uuid
from typing import Any

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field, field_validator

from ..core.config import settings

router = APIRouter(prefix="/own-templates", tags=["own-templates"])
_ID = re.compile(r"[0-9a-f]{32}")
_LARGEST = 1_000_000


def _folder():
    return settings.data_dir / "own_templates"


class Step(BaseModel):
    id: str = Field(min_length=1, max_length=200)
    component: str = Field(pattern=r"^[a-z0-9_]{1,100}$")
    settings: dict[str, Any]
    makes: list[str] = []


class OwnTemplate(BaseModel):
    title: str = Field(min_length=1, max_length=120)
    description: str = Field("", max_length=1000)
    name: str = Field(pattern=r"^[a-z0-9_]{1,120}$")
    needs: str = "Nothing else"
    shows: list[str] = []
    names: list[str]
    library: dict[str, str] = {}
    steps: list[Step] = Field(min_length=1, max_length=100)
    form: list[dict[str, Any]] = []

    @field_validator("form")
    @classmethod
    def _form(cls, form):
        for part in form:
            if not part.get("title") or not all(isinstance(f, dict) and f.get("id") and f.get("label") and (f.get("setting") or f.get("type")) for f in part.get("fields") or [None]):
                raise ValueError("isn't a form")
        return form


def _read(path) -> dict[str, Any] | None:
    try:
        return {**OwnTemplate(**json.loads(path.read_text(encoding="utf-8"))).model_dump(), "id": path.stem, "own": True, "category": "Yours"}
    except (OSError, ValueError, TypeError):
        return None


def _without_secrets(t: OwnTemplate) -> list[str]:
    """Takes out anything typed in that looks like a password. It is asked for each time instead."""
    from ..services.mcp_tools import without_secrets
    asked, parts = [], [f for p in t.form for f in p["fields"]]
    for s in t.steps:
        for k in list(s.settings):
            if without_secrets(s.settings[k], k) == s.settings[k]:
                continue
            where = f"{s.id}.{k}"
            del s.settings[k]
            asked.append(where)
            there = next((f for f in parts if f.get("setting") == where), None)
            if there:
                there.pop("default", None)
            else:
                t.form.append({"title": f"Not kept in the template: {k.replace('_', ' ')}", "fields": [{"id": f"secret_{len(asked)}", "label": k.replace("_", " ").capitalize(), "setting": where, "required": True}]})
    return asked


@router.get("")
async def own_templates() -> dict[str, Any]:
    found = sorted(_folder().glob("*.json"), key=lambda p: p.stat().st_mtime, reverse=True) if _folder().is_dir() else []
    return {"templates": [t for p in found if (t := _read(p))]}


@router.post("")
async def save(template: OwnTemplate) -> dict[str, Any]:
    left_out = _without_secrets(template)
    text = json.dumps(template.model_dump(), ensure_ascii=False, indent=1)
    if len(text) > _LARGEST:
        raise HTTPException(status_code=400, detail="That is too much for one template.")
    _folder().mkdir(parents=True, exist_ok=True)
    path = _folder() / f"{uuid.uuid4().hex}.json"
    path.write_text(text, encoding="utf-8")
    return {"template": _read(path), "left_out": left_out}


@router.delete("/{template_id}")
async def remove(template_id: str) -> dict[str, Any]:
    path = _folder() / f"{template_id}.json"
    if not _ID.fullmatch(template_id) or not path.is_file():
        raise HTTPException(status_code=404, detail="That template isn't there any more.")
    path.unlink()
    return {"ok": True}
