"""Branding: its files and settings, the shared folder in Git, and slides an AI draws."""
import asyncio
import json
import subprocess

from types import SimpleNamespace

import pytest

from app.services import branding, branding_deck

PNG, ZIP = b"\x89PNG\r\n\x1a\n....", b"PK\x03\x04...."


def git(*a, cwd):
    subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", *a], cwd=cwd, check=True, capture_output=True)


@pytest.fixture
def shared(tmp_path):
    """An empty repository somebody can push to."""
    git("init", "-q", "--bare", "-b", "main", "shared.git", cwd=tmp_path)
    return tmp_path / "shared.git"


@pytest.fixture
def mine(tmp_path):
    folder = tmp_path / "defs" / "branding"
    folder.mkdir(parents=True)
    (folder / "logo.png").write_bytes(PNG)
    (folder / "deck.pptx").write_bytes(ZIP)
    (folder / "notes.txt").write_text("mine", encoding="utf-8")
    return folder, {"resource_key": "branding", "accent_color": "#b4532a", "logo_path": "branding/logo.png", "pptx_template_path": "branding/deck.pptx", "footer": "Über uns"}


def test_shared_and_brought_into_another_project(shared, mine, tmp_path):
    folder, settings = mine
    put = branding.share(str(shared), folder, settings)
    got, source = branding.read_shared(str(shared), tmp_path / "other")
    assert got == {k: v for k, v in settings.items() if k != "resource_key"}
    assert sorted(p.name for p in (tmp_path / "other").iterdir()) == ["deck.pptx", "logo.png"]  # only what a branding uses
    assert source["commit"] == put["commit"] == branding.newest(source)
    branding.keep_source(tmp_path / "other", source, got)
    assert branding.source_of(tmp_path / "other")["as_brought"] == branding.mark_of(got, tmp_path / "other")
    (tmp_path / "other" / "logo.png").write_bytes(PNG + b"new")
    assert branding.source_of(tmp_path / "other")["as_brought"] != branding.mark_of(got, tmp_path / "other")
    branding.share(str(shared), folder, {**settings, "accent_color": "#112233"})
    assert branding.newest(source) != source["commit"]


def test_sharing_leaves_the_rest_of_a_repository_alone(shared, mine, tmp_path):
    git("clone", "-q", str(shared), "w", cwd=tmp_path)
    (tmp_path / "w" / "src").mkdir()
    (tmp_path / "w" / "src" / "a.py").write_text("1", encoding="utf-8")
    git("checkout", "-q", "-b", "main", cwd=tmp_path / "w")
    git("add", "-A", cwd=tmp_path / "w")
    git("commit", "-qm", "x", cwd=tmp_path / "w")
    git("push", "-q", "origin", "main", cwd=tmp_path / "w")
    assert branding.share(str(shared), *mine)["folder"] == "branding"
    git("pull", "-q", "origin", "main", cwd=tmp_path / "w")
    assert (tmp_path / "w" / "src" / "a.py").exists() and (tmp_path / "w" / "branding" / "defs.yaml").exists()
    assert branding.read_shared(str(shared), tmp_path / "o")[1]["folder"] == "branding"


def test_a_folder_with_only_files_is_understood(tmp_path, shared):
    git("clone", "-q", str(shared), "w", cwd=tmp_path)
    for name, data in (("Acme Logo.png", PNG), ("Sales deck.potx", ZIP), ("Board.pptx", ZIP), ("workshop.jpg", b"\xff\xd8\xff"), ("fake.png", b"<svg")):
        (tmp_path / "w" / name).write_bytes(data)
    git("checkout", "-q", "-b", "main", cwd=tmp_path / "w")
    git("add", "-A", cwd=tmp_path / "w")
    git("commit", "-qm", "x", cwd=tmp_path / "w")
    git("push", "-q", "origin", "main", cwd=tmp_path / "w")
    got, _ = branding.read_shared(str(shared), tmp_path / "o")
    assert got == {"logo_path": "branding/Acme Logo.png", "pptx_template_path": "branding/Board.pptx", "pptx_templates": {"Sales deck": "branding/Sales deck.potx"}, "pictures": {"workshop": "branding/workshop.jpg"}}


def test_settings_from_somebody_else_only_say_what_a_branding_says():
    got = branding.usable({"accent_color": "red", "footer": "{{ env('SECRET') }}", "company_name": "Acme", "logo_path": "/etc/passwd", "chart_colors": ["#123456", "x"], "type": "x",
                           "pictures": {"a": "../../b.png", "c": "branding/c.png"}, "letterhead_top": 2, "letterhead_bottom": True, "logo_url": "file:///x"}, {"c.png"})
    assert got == {"company_name": "Acme", "chart_colors": ["#123456"], "pictures": {"c": "branding/c.png"}, "letterhead_top": 2}


@pytest.mark.parametrize("url,says", [("", "address"), ("--upload-pack=x", "address"), ("/nowhere/at/all.git", "can't be opened")])
def test_an_address_that_does_not_work_says_so(url, says, tmp_path):
    with pytest.raises(branding.BrandingProblem, match=says):
        branding.read_shared(url, tmp_path / "o")


def test_files_are_what_their_name_says():
    assert branding.checked_file("powerpoint", "../My <deck>.PPTX", ZIP) == "My _deck_.pptx"
    for kind, name, data in (("logo", "logo.svg", b"<svg"), ("logo", "logo.png", b"<svg"), ("word", "a.docx", b"hello")):
        with pytest.raises(branding.BrandingProblem):
            branding.checked_file(kind, name, data)


def test_the_first_template_is_the_standard_one_and_a_removed_file_is_forgotten():
    a = branding.with_file({}, "powerpoint", "a.pptx", "Board")
    assert a == {"pptx_template_path": "branding/a.pptx"}
    a |= branding.with_file(a, "powerpoint", "b.pptx", "Sales")
    assert a["pptx_templates"] == {"Sales": "branding/b.pptx"}
    assert branding.without_file(a, "branding/a.pptx") == ({}, ["pptx_template_path"])
    assert branding.without_file(a, "branding/b.pptx") == ({}, ["pptx_templates"])


SLIDE = {"name": "Opening", "background": "dark", "items": [
    {"kind": "circle", "x": 9, "y": -2, "w": 6, "h": 6, "color": "main", "see": 40}, {"kind": "text", "x": 1, "y": 2, "w": 20, "h": 2, "text": "{{title}}", "size": 44, "color": "white"}]}


def test_slides_keep_only_what_can_be_drawn():
    deck = branding_deck.checked({"name": "x", "slides": [
        SLIDE, {**SLIDE, "background": "picture:none", "items": [*SLIDE["items"], {"kind": "script"}, {"kind": "picture", "name": "/etc/passwd"}, {"kind": "text", "text": "{{title}}"}]}, {"name": "No title", "items": []}]}, [])
    first, second = deck["slides"]
    assert [first["name"], second["name"]] == ["Opening", "Opening 2"] and second["background"] == "white"
    assert first["items"][0]["y"] == -2 and first["items"][1]["w"] == pytest.approx(12.333)  # words stay on the slide, shapes may run off it
    assert [i.get("text") for i in second["items"]] == [None, "{{title}}", "{{subtitle}}"]


def test_ai_gets_a_second_try_and_what_there_is():
    asked = []

    async def llm(system, prompt):
        asked.append(prompt)
        return "Sorry" if len(asked) == 1 else "Here: " + json.dumps({"name": "Bold", "slides": [SLIDE]})
    deck = asyncio.run(branding_deck.draft("make it bold", {"accent_color": "#b4532a", "pictures": {"kiln": "x"}}, llm, {"slides": []}))
    assert deck["name"] == "Bold" and len(asked) == 2 and "#b4532a" in asked[0] and "kiln" in asked[0] and "AS IT IS" in asked[0]

    async def never(system, prompt):
        return "{}"
    with pytest.raises(branding_deck.DeckProblem):
        asyncio.run(branding_deck.draft("make it bold", {}, never))


def _font(family: str) -> bytes:
    """As little of a font file as has a name in it."""
    import struct
    words = family.encode("utf-16-be")
    table = struct.pack(">HHH", 0, 1, 18) + struct.pack(">6H", 3, 1, 0x409, 1, len(words), 0) + words
    return b"\x00\x01\x00\x00" + struct.pack(">4H", 1, 0, 0, 0) + b"name" + struct.pack(">III", 0, 28, len(table)) + table


def test_a_font_is_known_by_its_own_name_and_forgotten_with_its_file(tmp_path):
    (tmp_path / "a.ttf").write_bytes(_font("Quiet Kiln"))
    (tmp_path / "b.ttf").write_bytes(b"\x00\x01\x00\x00 nothing more")
    assert branding.font_name(tmp_path / "a.ttf") == "Quiet Kiln" and branding.font_name(tmp_path / "b.ttf") is None
    assert branding.checked_file("font", "a.ttf", _font("x")) == "a.ttf"
    with pytest.raises(branding.BrandingProblem):
        branding.checked_file("font", "a.ttf", b"<html>")
    one = branding.with_file({}, "font", "a.ttf")
    two = branding.with_file(one, "font", "b.ttf")
    assert two == {"font_files": ["branding/a.ttf", "branding/b.ttf"]} == branding.with_file(two, "font", "b.ttf")
    assert branding.without_file(two, "branding/a.ttf") == ({"font_files": ["branding/b.ttf"]}, [])
    assert branding.without_file(one, "branding/a.ttf") == ({}, ["font_files"])
    assert branding.usable({"font_files": ["/etc/passwd", "x/a.ttf"]}, {"a.ttf", "passwd"}) == {"font_files": ["branding/a.ttf"]}


def test_a_new_step_takes_the_branding():
    def project(*keys):
        return SimpleNamespace(components=[SimpleNamespace(component_type=branding.TYPE, attributes={"resource_key": k}) for k in keys])
    page = "dagster_community_components.StaticSiteComponent"
    assert branding.for_new_step(project("shop"), page, {"a": 1}) == {"a": 1, "branding_key": "shop"}
    assert branding.for_new_step(project("shop"), page, {"branding_key": None}) == {"branding_key": None}
    assert branding.for_new_step(project("shop"), page, {}, {"asset_name": {}}) == {}  # an older library, whose page has no such setting
    for other in (project(), project("shop", "market")):
        assert branding.for_new_step(other, page, {}) == {}
    assert branding.for_new_step(project("shop"), "x.DataframeToTableComponent", {}) == {}


def test_brandings_kept_for_other_projects(mine, tmp_path, monkeypatch):
    from app.core.config import settings
    monkeypatch.setattr(settings, "data_dir", tmp_path / "data")
    mine, a = mine[0], {"company_name": "Work", "accent_color": "#123456", "logo_path": "branding/logo.png"}
    put = branding.save_as(" Work ", mine, a)
    assert put["saved"] == "Work" and [s["name"] for s in branding.saved()] == ["Work"]
    with pytest.raises(FileExistsError):
        branding.save_as("Work", mine, a)
    got, came_from = branding.read_saved("Work", tmp_path / "other")
    assert got == a and (tmp_path / "other" / "logo.png").is_file() and branding.newest(came_from) == put["commit"] == came_from["commit"]
    assert not (tmp_path / "other" / "deck.pptx").exists()  # nothing uses it
    assert branding.kept_as(a, mine) == "Work" and branding.kept_as({**a, "footer": "x"}, mine) is None
    branding.save_as("Work", mine, {**a, "accent_color": "#654321"}, replace=True)
    assert branding.newest(came_from) != came_from["commit"] and branding.saved()[0]["accent_color"] == "#654321"
    for bad in ("../Work", "", ".hidden", "a/b", "x."):
        with pytest.raises(branding.BrandingProblem):
            branding.save_as(bad, mine, a)
    branding.forget_saved("Work")
    assert branding.saved() == [] and mine.is_dir()
    edge = {**a, "letterhead_path": "branding/logo.png", "letterhead_top": 0}  # the words start at the very top: a choice, not an empty field
    branding.save_as("Mia's Shop, Ltd.x", mine, edge)
    assert branding.read_saved("Mia's Shop, Ltd.x", tmp_path / "edge")[0] == edge and branding.kept_as(edge, mine) and not branding.kept_as({**edge, "letterhead_top": 2}, mine)
    with pytest.raises(branding.BrandingProblem):
        branding.newest(came_from)


def test_following_a_repository_says_where_it_is():
    assert branding.following({"url": "https://github.com/acme/brand.git", "branch": None, "folder": "brand", "commit": "x"}) == {"git_url": "https://github.com/acme/brand.git", "git_folder": "brand"}
    for source, says in ((None, "doesn't come from"), ({"saved": "Work"}, "doesn't come from"), ({"url": "https://me:secret@github.com/acme/brand.git"}, "sign-in")):
        with pytest.raises(branding.BrandingProblem, match=says) as e:
            branding.following(source)
        assert "secret" not in str(e.value)


def test_following_can_be_turned_on_and_off_and_ends_with_another_branding(tmp_path, monkeypatch):
    from types import SimpleNamespace

    from app.api import branding as api

    folder = tmp_path / "branding"
    folder.mkdir()
    component = SimpleNamespace(id="branding", component_type=branding.TYPE, attributes={"resource_key": "branding", "accent_color": "#123456"})
    branding.keep_source(folder, {"url": "https://github.com/acme/brand.git", "branch": "main", "folder": "", "commit": "x"}, component.attributes)

    async def write(_project, _step, change, remove):
        component.attributes = {**{k: v for k, v in component.attributes.items() if k not in remove}, **change}

    async def read(_project):
        return {}

    monkeypatch.setattr(api, "_project", lambda _id: (SimpleNamespace(components=[component]), tmp_path))
    monkeypatch.setattr(api, "_write", write)
    monkeypatch.setattr(api, "read", read)
    monkeypatch.setattr(branding, "folder_of", lambda *_: folder)
    asyncio.run(api.follow("p", "branding", api.Follow(on=True)))
    assert component.attributes["git_url"] == "https://github.com/acme/brand.git" and component.attributes["git_branch"] == "main"

    def reader(source):
        def bring(into):
            into.mkdir()
            return {"accent_color": "#654321"}, source
        return bring
    asyncio.run(api._bring("p", True, reader({"url": "https://github.com/acme/other.git", "branch": None, "folder": "", "commit": "y"}), "that"))
    assert component.attributes["git_url"] == "https://github.com/acme/other.git" and "git_branch" not in component.attributes
    asyncio.run(api._bring("p", True, reader({"saved": "Personal", "commit": "z"}), "Personal"))
    assert component.attributes == {"resource_key": "branding", "accent_color": "#654321"}


def test_links_only_for_files_that_are_used():
    got = branding.usable({"logo_path": "branding/a.png", "file_links": {"branding/a.png": "https://x.example/a", "branding/b.png": "https://x.example/b", "branding/c.png": "file:///x"}}, {"a.png", "b.png", "c.png"})
    assert got == {"logo_path": "branding/a.png", "file_links": {"branding/a.png": "https://x.example/a"}}
    assert "file_links" not in branding.usable({"logo_path": "branding/a.png", "file_links": {"branding/a.png": "{{ env('X') }}"}}, {"a.png"})


def test_the_newest_files_take_the_place_of_the_old(tmp_path):
    attributes = {"logo_path": "branding/a.png", "pictures": {"sea": "branding/sea.jpg"}, "pptx_template_path": "branding/d.pptx", "file_links": {p: "https://x.example" for p in ("branding/a.png", "branding/sea.jpg", "branding/d.pptx")}}
    for name, data in (("a.png", PNG), ("sea.jpg", b"\xff\xd8\xff"), ("d.pptx", ZIP)):
        (tmp_path / name).write_bytes(data)
    change, changed, failed = branding.put_newest(attributes, tmp_path, {"branding/a.png": b"\xff\xd8\xffnew", "branding/sea.jpg": b"\xff\xd8\xff", "branding/d.pptx": b"<html>"})
    assert changed == ["a.jpg"] and [f["name"] for f in failed] == ["d.pptx"] and (tmp_path / "d.pptx").read_bytes() == ZIP
    assert change == {"logo_path": "branding/a.jpg", "file_links": {"branding/a.jpg": "https://x.example", "branding/sea.jpg": "https://x.example", "branding/d.pptx": "https://x.example"}}


def test_links_go_with_their_files_and_name_the_notion_key(tmp_path, monkeypatch):
    from types import SimpleNamespace

    from app.api import branding as api
    from app.api import templates_registry
    from app.models.project import ComponentInstance

    notion = "https://www.notion.so/" + "a" * 32
    component = ComponentInstance(id="branding", component_type=branding.TYPE, label="", attributes={"resource_key": "branding"})
    both = [component, ComponentInstance(id="notion", component_type="x.NotionResourceComponent", label="", attributes={"resource_key": "notion", "token_env_var": "TEAM_NOTION"})]
    monkeypatch.setattr(api, "_project", lambda _id: (SimpleNamespace(components=both), tmp_path))
    monkeypatch.setattr(api.project_service, "update_project", lambda *_a: None)

    async def update(_step, request):
        component.attributes = {**{k: v for k, v in component.attributes.items() if k not in request.remove}, **request.attributes}
        return {"attributes": component.attributes}
    monkeypatch.setattr(templates_registry, "update_component_instance_attributes", update)
    asyncio.run(api._write("p", "branding", {"logo_path": "branding/a.png", "file_links": {"branding/a.png": notion, "branding/gone.png": notion}}, []))
    assert component.attributes["file_links"] == {"branding/a.png": notion} and component.attributes["notion_token_env_var"] == "TEAM_NOTION"
    both.append(ComponentInstance(id="me", component_type="x.NotionMcpServerComponent", label="", attributes={"oauth_dir": "~/a", "state_key": "kept"}))
    asyncio.run(api.sign_in_changed("p"))
    assert component.attributes["notion_oauth_dir"] == "~/a" and component.attributes["notion_state_key"] == "kept"
    asyncio.run(api._write("p", "branding", {}, ["logo_path"]))
    assert component.attributes == {"resource_key": "branding"}


def _deck(pictures, shown):
    import io
    import zipfile
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w") as z:
        for name, data in pictures.items():
            z.writestr(f"ppt/media/{name}", data)
        z.writestr("ppt/slides/_rels/slide1.xml.rels", f'<Relationships><Relationship Id="rId1" Target="../media/{shown}"/></Relationships>')
    return out.getvalue()


def test_a_deck_with_other_numbers_for_its_pictures_is_the_same_deck():
    sea, hill = b"sea", b"hill"
    first = _deck({"image1.png": sea, "image2.png": hill}, "image1.png")
    assert branding._same(first, _deck({"image1.png": hill, "image2.png": sea}, "image2.png"))
    assert not branding._same(first, _deck({"image1.png": sea, "image2.png": hill}, "image2.png"))  # the slide shows the other one
    assert not branding._same(first, b"PK broken") and not branding._same(b"a", b"b")


def test_changes_go_to_the_repository_only_for_those_who_want_that(shared, mine, tmp_path, monkeypatch):
    from fastapi import HTTPException

    from app.api import branding as api

    other = tmp_path / "other"
    other.mkdir()
    settings = {"resource_key": "branding"}
    people = {"a": (mine[0], dict(mine[1])), "b": (other, settings)}

    def project(who):
        folder, attributes = people[who]
        return SimpleNamespace(components=[SimpleNamespace(id="branding", component_type=branding.TYPE, attributes=attributes)]), folder

    async def write(who, _step, change, remove):
        for k in remove:
            people[who][1].pop(k)
        people[who][1].update(change)

    async def read(who):
        return branding.source_of(people[who][0])

    monkeypatch.setattr(api, "_project", project)
    monkeypatch.setattr(api, "_write", write)
    monkeypatch.setattr(api, "read", read)
    monkeypatch.setattr(branding, "folder_of", lambda folder, _step: folder)
    url = str(shared)
    share = lambda who, replace=False: asyncio.run(api.share(who, "branding", api.Shared(url=url, replace=replace)))  # noqa: E731
    assert share("a")["sends"] is True  # it is this project that shares it
    bring = lambda replace=False: asyncio.run(api._bring("b", replace, lambda into: branding.read_shared(url, into), "that"))  # noqa: E731
    assert not branding.sends(bring(True)) and people["b"][1]["accent_color"] == "#b4532a"
    assert asyncio.run(api.send("b", "branding", api.Follow(on=True)))["sends"] is True
    people["b"][1]["accent_color"] = "#112233"
    assert asyncio.run(api.newer("b", "branding")) == {"newer": False, "changed_here": True}
    assert share("b")["sends"] is True
    people["a"][1]["footer"] = "Both changed"
    with pytest.raises(HTTPException) as no:
        share("a")
    assert no.value.status_code == 409
    assert share("a", replace=True)["sends"] is True
    assert branding.sends(bring()) and people["b"][1]["footer"] == "Both changed"  # still wanted after taking the newest
    asyncio.run(api.send("b", "branding", api.Follow(on=False)))
    assert share("b")["sends"] is False  # saving once by hand doesn't turn it on again
