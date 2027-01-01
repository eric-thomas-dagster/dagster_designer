"""Branding files behind a link, with a pretend Notion and Google."""
import asyncio
import json

import httpx
import pytest

from app.services import branding_links as links

PAGE, ROW, BASE, SOURCE = (c * 32 for c in "abcd")
FILE, FOLDER, CLOSED = "F" * 20, "G" * 20, "C" * 20
DECK = "https://docs.google.com/presentation/d/" + FILE + "/edit#slide=1"


def text(said, href=None):
    return {"plain_text": said, "href": href}


@pytest.fixture
def web(monkeypatch):
    """Answers by address. Every request is kept, with its headers."""
    asked, answers = [], {}

    def answer(request):
        asked.append(request)
        url = str(request.url)
        hit = next((a for start, a in answers.items() if url.startswith(start)), None)
        return hit(request) if callable(hit) else hit or httpx.Response(404, json={})

    real = httpx.AsyncClient
    monkeypatch.setattr(links.httpx, "AsyncClient", lambda **kw: real(transport=httpx.MockTransport(answer), **kw))

    async def fine(url):
        if not url.startswith("https://"):
            raise links.LinkProblem("Only https links can be used")
    monkeypatch.setattr(links, "_public", fine)
    return asked, answers


def file(name, data=b"PK"):
    return httpx.Response(200, content=data, headers={"content-disposition": f'attachment; filename="{name}"'})


def look(url, key="k", folder=None):
    return asyncio.run(links.look(url, lambda: key, folder))


def test_links_are_understood():
    assert links.google_id(DECK) == ("presentation", FILE)
    assert links.google_id(f"https://drive.google.com/drive/u/1/folders/{FOLDER}?usp=sharing") == ("folder", FOLDER)
    assert links.google_id(f"https://drive.google.com/open?id={FILE}") == ("file", FILE)
    assert links.google_id(f"https://drive.google.com/file/d/{FILE}/view") == ("file", FILE)
    assert links.google_id(f"https://example.com/file/d/{FILE}/view") is None
    assert links.notion_id(f"https://www.notion.so/team/Brand-assets-{PAGE}?v={BASE}") == PAGE == links.notion_id(f"https://app.notion.com/p/team/{PAGE}")
    assert links.notion_id(f"https://notion.so.example.com/{PAGE}") is None
    assert links.kind_of("Product Lockup.png")[0] == "logo" and links.kind_of("Team.jpg")[0] == "picture" and links.kind_of("Letterhead.pdf")[0] == "letterhead"
    assert links.kind_of("Logo.svg") == (None, "SVG pictures can't be used in files. Is there a PNG?")


def test_a_notion_page_with_a_table_of_links(web):
    asked, answers = web
    notion = "https://api.notion.com/v1/"
    answers.update({
        notion + f"databases/{PAGE}": httpx.Response(404, json={}),
        notion + f"databases/{BASE}": httpx.Response(200, json={"data_sources": [{"id": SOURCE}]}),
        notion + f"data_sources/{SOURCE}/query": httpx.Response(200, json={"results": [{"id": ROW, "properties": {
            "Name": {"type": "title", "title": [text("Slide template")]}, "Link": {"type": "url", "url": DECK}, "Old": {"type": "url", "url": None},
            "Files": {"type": "files", "files": [{"name": "Logo.png", "type": "file", "file": {"url": "https://files.example/s/Logo.png?sig=1"}}]}}}]}),
        notion + f"blocks/{ROW}/children": httpx.Response(200, json={"results": []}),
        notion + f"blocks/{PAGE}/children": httpx.Response(200, json={"results": [
            {"id": BASE, "type": "child_database", "child_database": {"title": "Assets"}},
            {"id": "1", "type": "paragraph", "paragraph": {"rich_text": [text("Brand guide", f"https://docs.google.com/document/d/{CLOSED}/edit"), text("An artifact", "https://claude.ai/artifact/x")]}},
            {"id": "2", "type": "bookmark", "bookmark": {"url": "https://example.com/about"}},
            {"id": "3", "type": "child_database", "child_database": {"title": "Not shared"}}]}),
        "https://docs.google.com/presentation/d/" + FILE: file("Company deck.pptx"),
        "https://docs.google.com/document/d/" + CLOSED: httpx.Response(302, headers={"location": "https://accounts.google.com/v3/signin"}),
        "https://example.com/about": httpx.Response(200, text="<p>", headers={"content-type": "text/html"}),
    })
    found = look(f"https://www.notion.so/Brand-{PAGE}")
    assert [(i["name"], i["kind"], i["label"]) for i in found["items"]] == [("Logo.png", "logo", "Logo.png"), ("Company deck.pptx", "powerpoint", "Slide template")]
    assert {s["name"]: s["why"] for s in found["skipped"]} == {"Brand guide": "No access", "https://example.com/about": "A web page, not a file"}
    assert all("authorization" not in r.headers for r in asked if "notion" not in r.url.host)


def test_notion_needs_its_connection_and_the_page_shared_with_it(web):
    with pytest.raises(links.LinkProblem) as e:
        look(f"https://www.notion.so/{PAGE}", key=None)
    assert e.value.needs == "notion"
    with pytest.raises(links.LinkProblem, match="Connections"):
        look(f"https://www.notion.so/{PAGE}")


def test_a_drive_folder_with_the_projects_sign_in(web, tmp_path):
    asked, answers = web
    folder = f"https://drive.google.com/drive/folders/{FOLDER}"
    assert look(folder)["skipped"][0]["why"] == "A Drive folder needs a Google Drive sign-in"
    (tmp_path / "tokens.json").write_text(json.dumps({"access_token": "old", "refresh_token": "r"}))
    (tmp_path / "client_info.json").write_text(json.dumps({"client_id": "c", "client_secret": "s"}))
    slides, drive = "application/vnd.google-apps.presentation", "https://www.googleapis.com/drive/v3/files"
    answers.update({
        "https://oauth2.googleapis.com/token": httpx.Response(200, json={"access_token": "new"}),
        f"{drive}/{FILE}/export": lambda r: httpx.Response(200, content=b"PK deck") if r.headers["authorization"] == "Bearer new" else httpx.Response(401),
        f"{drive}/{FILE}2?alt=media": httpx.Response(302, headers={"location": "https://elsewhere.example/x"}),
        "https://elsewhere.example/x": lambda r: httpx.Response(200, content=b"leaked" if "authorization" in r.headers else b"fine", headers={"content-type": "image/png"}),
        f"{drive}?": httpx.Response(200, json={"files": [{"id": FILE, "name": "Deck", "mimeType": slides}, {"id": FILE + "2", "name": "Team.png", "mimeType": "image/png"}, {"id": "z", "name": "Logo.svg", "mimeType": "image/svg+xml"}]}),
    })
    found = look(folder, folder=str(tmp_path))
    assert [(i["name"], i["kind"]) for i in found["items"]] == [("Team.png", "picture"), ("Deck.pptx", "powerpoint")] and found["skipped"][0]["name"] == "Logo.svg"
    assert asyncio.run(links.fetch(found["items"], str(tmp_path))) == [b"fine", b"PK deck"]


@pytest.mark.parametrize("url", ["http://example.com/a.png", "https://localhost/a.png", "https://127.0.0.1/a.png", "https://169.254.169.254/latest", "https://10.0.0.1/a.png"])
def test_a_page_can_not_send_this_computer_to_its_own_network(url):
    with pytest.raises(links.LinkProblem):
        asyncio.run(links._public(url))


BLOCK = "e" * 32


def test_files_are_found_again_where_they_were(web):
    asked, answers = web
    notion = "https://api.notion.com/v1/"
    row = {"Name": {"type": "title", "title": [text("Deck")]}, "Link": {"type": "url", "url": DECK},
           "Files": {"type": "files", "files": [{"name": "Logo.png", "type": "file", "file": {"url": "https://files.example/Logo.png?sig=1"}}, {"name": "Team.png", "type": "file", "file": {"url": "https://files.example/Team.png?sig=1"}}]}}
    picture = {"id": BLOCK, "type": "image", "image": {"type": "file", "file": {"url": "https://files.example/Kiln.png?sig=1"}}}
    answers.update({
        notion + f"databases/{PAGE}": httpx.Response(404, json={}), notion + f"databases/{BASE}": httpx.Response(200, json={"data_sources": [{"id": SOURCE}]}),
        notion + f"data_sources/{SOURCE}/query": httpx.Response(200, json={"results": [{"id": ROW, "properties": row}]}), notion + f"blocks/{ROW}/children": httpx.Response(200, json={"results": []}),
        notion + f"blocks/{PAGE}/children": httpx.Response(200, json={"results": [{"id": BASE, "type": "child_database", "child_database": {}}, picture]}),
        "https://docs.google.com/presentation/d/" + FILE: file("Deck.pptx"),
    })
    link = {i["name"]: i["link"] for i in look(f"https://notion.so/{PAGE}")["items"]}
    assert link == {"Deck.pptx": f"https://www.notion.so/{ROW}?property=Link", "Logo.png": f"https://www.notion.so/{ROW}?property=Files&name=Logo.png",
                    "Team.png": f"https://www.notion.so/{ROW}?property=Files&name=Team.png", "Kiln.png": f"https://www.notion.so/{BLOCK}?name=Kiln.png"}

    # An hour later Notion's own addresses are others, somebody put in another deck, and one picture is gone.
    row["Link"]["url"] = "https://docs.google.com/presentation/d/" + "N" * 20
    row["Files"]["files"] = [{"name": "Logo.png", "type": "file", "file": {"url": "https://files.example/Logo.png?sig=2"}}, {"name": "More.png", "type": "file", "file": {"url": "https://files.example/More.png?sig=2"}}]
    answers.update({notion + f"pages/{ROW}": httpx.Response(200, json={"properties": row}), notion + f"blocks/{BLOCK}": httpx.Response(200, json=picture),
                    "https://docs.google.com/presentation/d/" + "N" * 20: file("New.pptx", b"PKnew"), "https://files.example/Logo.png?sig=2": file("x", b"logo"), "https://files.example/Kiln.png": file("x", b"kiln")})
    got = asyncio.run(links.newest({n: at for n, at in link.items()} | {"web.png": "https://files.example/gone.png"}, lambda: "k", None))
    assert got == {"Deck.pptx": b"PKnew", "Logo.png": b"logo", "Kiln.png": b"kiln", "Team.png": "It isn't in Notion any more", "web.png": links.NO_ACCESS}
    assert all(r.url.host == "api.notion.com" for r in asked if "authorization" in r.headers)
    assert asyncio.run(links.newest({"a": link["Logo.png"]}, lambda: None, None)) == {"a": "This project has no Notion connection"}
