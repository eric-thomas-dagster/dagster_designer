from fastapi.testclient import TestClient

from app.api import local_files
from app.main import app

client = TestClient(app, base_url="http://localhost")


def test_lists_folders_and_files_by_name_without_hidden_ones(tmp_path):
    for d in ("b", "A", ".git"):
        (tmp_path / d).mkdir()
    (tmp_path / "clip.mp4").write_bytes(b"123")
    (tmp_path / ".env").write_text("x", encoding="utf-8")
    r = client.get("/api/v1/local-files", params={"path": str(tmp_path)}).json()
    assert [f["name"] for f in r["folders"]] == ["A", "b"]
    assert [(f["name"], f["size"]) for f in r["files"]] == [("clip.mp4", 3)]
    assert r["parent"] == str(tmp_path.parent) and r["places"][0]["name"] == "Home"


def test_a_file_a_pattern_or_a_missing_folder_opens_the_nearest_one(tmp_path):
    (tmp_path / "clip.mp4").write_bytes(b"")
    for end in ("clip.mp4", "*.mp4", "gone/deeper"):
        assert local_files.look(str(tmp_path / end))["path"] == str(tmp_path)


def test_never_leaves_this_computer(monkeypatch, tmp_path):
    monkeypatch.setattr(local_files.Path, "home", lambda: tmp_path)
    for p in ("s3://bucket/videos", "\\\\server\\share", "//server/share", None, ""):
        assert local_files.look(p)["path"] == str(tmp_path)


def test_web_pages_cannot_ask():
    assert client.get("/api/v1/local-files", headers={"origin": "https://evil.example"}).status_code == 403
    assert client.get("/api/v1/local-files", headers={"host": "evil.example"}).status_code == 403


def test_a_step_result_plays_from_a_path_in_the_project(monkeypatch, tmp_path):
    from app.api import assets
    (tmp_path / "story").mkdir()
    (tmp_path / "story" / "a.mp3").write_bytes(b"sound")
    monkeypatch.setattr(assets.project_service, "get_project", lambda i: object() if i == "p" else None)
    monkeypatch.setattr(assets.project_service, "_get_project_dir", lambda project: tmp_path)
    get = lambda project, path: client.get(f"/api/v1/assets/{project}/local-file", params={"path": path})
    assert get("p", "story/a.mp3").content == b"sound"
    assert get("p", str(tmp_path / "story" / "a.mp3")).content == b"sound"
    assert [get("p", "story/b.mp3").status_code, get("p", "story/a.txt").status_code, get("gone", "story/a.mp3").status_code] == [404, 400, 404]
