"""What the page of a brought-over task asks: which programs are here, and to keep a key under its own name."""
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from app.api import claude_tasks, connections


def test_which_programs_are_here(monkeypatch):
    monkeypatch.setattr(claude_tasks, "require_local", lambda request: None)
    monkeypatch.setattr(claude_tasks.shutil, "which", lambda n: "/bin/uv" if n == "uv" else None)
    assert claude_tasks.programs(None, "uv,npm,../x") == {"found": {"uv": True, "npm": False}}


@pytest.mark.asyncio
async def test_a_key_under_its_own_name(tmp_path, monkeypatch):
    monkeypatch.setattr(connections, "_project", lambda id: SimpleNamespace())
    monkeypatch.setattr(connections.project_service, "_get_project_dir", lambda p: tmp_path)
    (tmp_path / ".env").write_text("OTHER=1\n", encoding="utf-8")
    assert await connections.keep_key("p", connections.NewKeyRequest(name="DEPLOY_TOKEN", value=" made-up ")) == {"name": "DEPLOY_TOKEN"}
    assert (tmp_path / ".env").read_text(encoding="utf-8").splitlines() == ["OTHER=1", "DEPLOY_TOKEN=made-up"]
    with pytest.raises(HTTPException):
        await connections.keep_key("p", connections.NewKeyRequest(name="not a name", value="x"))
