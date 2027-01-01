"""Branding files behind a link, with a pretend Notion and Google."""
import asyncio
import base64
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
    assert asyncio.run(links.newest({"a": link["Logo.png"]}, lambda: None, None)) == {"a": "This project isn't connected to Notion"}


REF = "notion-file-block://b1/a1?space_id=s&name=Logo.png"


@pytest.fixture
def signed_in(web, tmp_path):
    """Notion's tools for somebody who signed in: {what is asked for: the answer}."""
    import json as j
    asked, answers = web
    says, used = {}, []
    (tmp_path / "tokens.json").write_text(j.dumps({"access_token": "old", "refresh_token": "r1", "expires_at": 9e12}))
    (tmp_path / "client_info.json").write_text(j.dumps({"client_id": "c"}))

    def answer(request):
        q = j.loads(request.content)
        if q["method"] == "initialize":
            return httpx.Response(200, json={"jsonrpc": "2.0", "id": q["id"], "result": {"protocolVersion": "2025-06-18"}}, headers={"mcp-session-id": "s1"})
        if q["method"] != "tools/call":
            return httpx.Response(202)
        assert request.headers["mcp-session-id"] == "s1"
        given = q["params"]["arguments"]
        what = given.get("id") or given.get("file") or given["data"].get("start_cursor") or given["data"]["data_source_url"]
        used.append((q["params"]["name"], what, request.headers["authorization"]))
        got = says.get(what)
        parts = {"isError": True, "content": [{"type": "text", "text": "object_not_found"}]} if got is None else {"content": [
            {"type": "image", "data": base64.b64encode(got).decode(), "mimeType": "image/png"} if isinstance(got, bytes) else {"type": "text", "text": j.dumps(got)}]}
        return httpx.Response(200, text="event: message\ndata: " + j.dumps({"jsonrpc": "2.0", "id": q["id"], "result": parts}) + "\n\n", headers={"content-type": "text/event-stream"})
    answers["https://mcp.notion.com/mcp"] = answer
    return says, used, answers, str(tmp_path)


def test_notion_with_a_sign_in(signed_in):
    says, used, answers, me = signed_in
    answers["https://docs.google.com/presentation/d/" + FILE] = file("Deck.pptx")
    schema = '{"schema":{"Asset":{"type":"title"},"Preview":{"type":"file"},"Source":{"type":"url"},"Tags":{"type":"multi_select"}}}'
    says[PAGE] = {"metadata": {"type": "page"}, "title": "Brand", "text": f'<page><content>\n![The sea](notion-file-block://b2/a2?space_id=s&name=sea.jpg)\n<database url="https://app.notion.com/p/{BASE}" inline="true">\nAssets\n</database>\n</content></page>'}
    says[BASE] = {"metadata": {"type": "database"}, "text": f'<data-sources>\n<data-source url="collection://{SOURCE}">\n<data-source-state>\n{schema}\n</data-source-state>\n</data-source></data-sources>'}
    row = {"url": f"https://app.notion.com/p/{ROW}", "Asset": "Main \\| logo", "Tags": '["https://no.example"]', "Source": DECK,
           "Preview": '["file://%7B%22source%22%3A%22attachment%3Aa1%3ALogo.png%22%2C%22permissionRecord%22%3A%7B%22id%22%3A%22b1%22%2C%22spaceId%22%3A%22s%22%7D%7D"]'}
    says[f"collection://{SOURCE}"] = {"results": [row], "has_more": True, "next_cursor": "two"}
    says["two"] = {"results": [], "has_more": False}
    got = asyncio.run(links.look(f"https://notion.so/{PAGE}", lambda: None, None, me))
    found = {i["name"]: i for i in got["items"]}
    assert set(found) == {"sea.jpg", "Logo.png", "Deck.pptx"} and found["Logo.png"]["label"] == "Main | logo" and not got["more"]
    assert {n: i["link"] for n, i in found.items()} == {"sea.jpg": f"https://www.notion.so/{PAGE}?name=sea.jpg&within=page", "Logo.png": f"https://www.notion.so/{ROW}?property=Preview&name=Logo.png",
                                                       "Deck.pptx": f"https://www.notion.so/{ROW}?property=Source"}
    says[REF] = b"logo"
    assert asyncio.run(links.fetch([found["Logo.png"]], None, me)) == [b"logo"]

    # Later the picture is another one, and the one on the page is gone.
    says[ROW] = {"text": f'<page><properties>\n{{"Preview":["{REF.replace("a1", "a9")}"],"Source":"{DECK}"}}\n</properties></page>'}
    says[REF.replace("a1", "a9")] = b"new logo"
    says[PAGE] = {"text": "<page><content>\nNothing\n</content></page>"}
    new = asyncio.run(links.newest({n: i["link"] for n, i in found.items()}, lambda: None, None, me))
    assert new == {"Logo.png": b"new logo", "Deck.pptx": b"PK", "sea.jpg": "It isn't in Notion any more"}
    assert {name for name, _, _ in used} == {"notion-fetch", "notion-query-data-sources", "notion-get-file-content"}  # nothing that changes anything


def test_a_notion_sign_in_renews_itself_once(signed_in, tmp_path, monkeypatch):
    _says, _used, _answers, me = signed_in
    sent = []

    def post(url, **kw):
        sent.append(kw["data"]["refresh_token"])
        return httpx.Response(200, json={"access_token": "new", "refresh_token": "r2", "expires_in": 100}) if len(sent) == 1 else httpx.Response(400)
    monkeypatch.setattr(links.httpx, "post", post)
    assert links.notion_token(me) == "old" and not sent
    (tmp_path / "tokens.json").write_text('{"access_token": "old", "refresh_token": "r1", "expires_at": 1}')
    assert links.notion_token(me) == "new" == links.notion_token(me) and sent == ["r1"]
    assert '"r2"' in (tmp_path / "tokens.json").read_text()
    (tmp_path / "tokens.json").write_text('{"access_token": "old", "refresh_token": "r2", "expires_at": 1}')
    with pytest.raises(links.LinkProblem, match="Sign in again") as e:
        links.notion_token(me)
    assert e.value.needs == "notion"
