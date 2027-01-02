"""A GitHub sign-in that may not make repositories uses the empty one the person made."""
import asyncio
from types import SimpleNamespace

import httpx
import pytest
from fastapi import HTTPException
from git import Repo

from app.api import projects as api


def _github(monkeypatch, tmp_path, repository, branches=()):
    Repo.init(tmp_path)
    monkeypatch.setattr(api.project_service, "get_project", lambda _: SimpleNamespace(id="p"))
    monkeypatch.setattr(api.project_service, "_get_project_dir", lambda _: tmp_path)
    monkeypatch.setattr(api.promotion_config, "get_github_token", lambda: "tok")

    def answer(request):
        path = request.url.path
        if request.method == "POST":
            return httpx.Response(403, json={"message": "Resource not accessible by integration"})
        if path == "/user":
            return httpx.Response(200, json={"login": "ann"})
        if path.endswith("/branches"):
            return httpx.Response(200, json=list(branches))
        return httpx.Response(200, json=repository) if repository else httpx.Response(404, json={})
    real = httpx.AsyncClient
    monkeypatch.setattr(api.httpx, "AsyncClient", lambda **_: real(transport=httpx.MockTransport(answer)))
    return lambda: asyncio.run(api.project_git_create_remote("p", api.GitCreateRemoteRequest(repo_name="demo")))


THERE = {"clone_url": "https://github.com/ann/demo.git", "html_url": "https://github.com/ann/demo"}


def test_the_person_is_sent_to_make_it(monkeypatch, tmp_path):
    with pytest.raises(HTTPException) as e:
        _github(monkeypatch, tmp_path, None)()
    assert e.value.status_code == 428 and "https://github.com/new?owner=ann&name=demo&visibility=private" in e.value.detail
    assert not Repo(tmp_path).remotes


def test_an_empty_one_is_used(monkeypatch, tmp_path):
    made = _github(monkeypatch, tmp_path, THERE)()
    assert made.created and Repo(tmp_path).remote("origin").url == THERE["clone_url"]


def test_one_with_something_in_it_is_left_alone(monkeypatch, tmp_path):
    with pytest.raises(HTTPException) as e:
        _github(monkeypatch, tmp_path, THERE, [{"name": "main"}])()
    assert e.value.status_code == 400 and not Repo(tmp_path).remotes
