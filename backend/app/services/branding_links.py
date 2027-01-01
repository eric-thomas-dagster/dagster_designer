"""Branding files behind a link: a Notion page or database, a Google Drive file or folder, or a file on the web.

`look` lists what is there and `fetch` gets one of them. Notion is read with the key of the project's Notion connection, or as
whoever signed in to Notion for this project.
Google files anybody with the link can open need nothing; for others the project's Google Drive sign-in is used.
"""
from __future__ import annotations

import asyncio
import base64
import ipaddress
import json
import os
import re
import socket
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Callable
from urllib.parse import parse_qs, unquote, urlencode, urljoin, urlparse

import httpx

from . import branding

NOTION, DRIVE = "https://api.notion.com/v1", "https://www.googleapis.com/drive/v3"
_MAX_CALLS, _MAX_FOUND, _DEEP = 150, 300, 2
_OFFICE = "application/vnd.openxmlformats-officedocument."
# What Google's own files become, and the address that does it for a file anybody with the link can open.
_GOOGLE = {"presentation": ("pptx", _OFFICE + "presentationml.presentation", "presentation/d/{}/export/pptx"),
           "document": ("docx", _OFFICE + "wordprocessingml.document", "document/d/{}/export?format=docx"),
           "spreadsheets": ("xlsx", _OFFICE + "spreadsheetml.sheet", "spreadsheets/d/{}/export?format=xlsx")}
_MIME = {"application/vnd.google-apps.presentation": "presentation", "application/vnd.google-apps.document": "document", "application/vnd.google-apps.spreadsheet": "spreadsheets"}
_FOLDER = "application/vnd.google-apps.folder"
NO_ACCESS = "No access"


class LinkProblem(ValueError):
    """Something a person can act on. `needs`: 'notion' when a Notion connection would solve it."""

    def __init__(self, message: str, needs: str | None = None):
        super().__init__(message)
        self.needs = needs


def kind_of(name: str) -> tuple[str | None, str]:
    """(what it would be in a branding, why it can't be in one)."""
    low, end = name.lower(), os.path.splitext(name)[1].lower()
    if end in branding.PICTURES:
        return ("letterhead" if "letterhead" in low else "logo" if re.search(r"logo|lockup|wordmark", low) else "picture"), ""
    if end == ".pdf":
        return ("letterhead", "") if "letterhead" in low else (None, "A PDF can only be a letterhead")
    kind = next((k for k in ("powerpoint", "word", "excel", "font") if end in branding.KINDS[k]), None)
    return kind, "" if kind else {".svg": "SVG pictures can't be used in files. Is there a PNG?", ".otf": "Only TTF fonts can be used", ".zip": "A zip file: open it and add what is inside"}.get(end, "Not a picture, template or font")


def google_id(url: str) -> tuple[str, str] | None:
    """('presentation' | 'document' | 'spreadsheets' | 'file' | 'folder', id) of a Google link."""
    at = urlparse(url)
    if at.hostname not in ("docs.google.com", "drive.google.com"):
        return None
    if m := re.search(r"/(presentation|document|spreadsheets)/(?:u/\d+/)?d/([\w-]{15,})", at.path):
        return m[1], m[2]
    if m := re.search(r"/folders/([\w-]{15,})", at.path):
        return "folder", m[1]
    if m := re.search(r"/file/(?:u/\d+/)?d/([\w-]{15,})", at.path):
        return "file", m[1]
    given = parse_qs(at.query).get("id", [""])[0]
    return ("file", given) if at.path.rstrip("/").endswith(("/open", "/uc")) and re.fullmatch(r"[\w-]{15,}", given) else None


def notion_id(url: str) -> str | None:
    at = urlparse(url)
    host = at.hostname or ""
    if not (host in ("notion.so", "notion.com", "notion.site") or host.endswith((".notion.so", ".notion.com", ".notion.site"))):
        return None
    m = re.search(r"([0-9a-f]{32})$", at.path.replace("-", "").rstrip("/").lower())
    return m[1] if m else None


async def _public(url: str) -> None:
    """A page only gets to send this computer to the internet, never to itself or its network."""
    at = urlparse(url)
    if at.scheme != "https" or not at.hostname:
        raise LinkProblem("Only https links can be used")
    try:
        found = await asyncio.get_running_loop().getaddrinfo(at.hostname, at.port or 443, type=socket.SOCK_STREAM)
    except OSError:
        raise LinkProblem("That address wasn't found") from None
    if any(not ipaddress.ip_address(f[4][0].split("%")[0]).is_global for f in found):
        raise LinkProblem("That address is on a private network")


async def _open(http: httpx.AsyncClient, url: str, headers: dict[str, str] | None = None, body: bool = True) -> tuple[str, bytes]:
    """(the name it says it has, what is in it), following redirects one by one. The headers only go to the first address."""
    for _hop in range(6):
        await _public(url)
        async with http.stream("GET", url, headers=headers or {}) as r:
            if r.is_redirect:
                url, headers = urljoin(url, r.headers.get("location", "")), None
                if urlparse(url).hostname == "accounts.google.com":
                    raise LinkProblem(NO_ACCESS)
                continue
            if r.status_code in (401, 403, 404):
                raise LinkProblem(NO_ACCESS)
            if r.status_code >= 400:
                raise LinkProblem(f"It answered {r.status_code}")
            said = r.headers.get("content-disposition", "")
            m = re.search(r"filename\*=(?:UTF-8'')?\"?([^\";]+)", said, re.I) or re.search(r'filename="?([^";]+)', said)
            if not m and "text/html" in r.headers.get("content-type", ""):
                raise LinkProblem("A web page, not a file")
            name = unquote(m[1]) if m else unquote(Path(urlparse(url).path).name)
            if int(r.headers.get("content-length") or 0) > branding.LARGEST:
                raise LinkProblem("Larger than 40 MB")
            data = b""
            async for part in r.aiter_bytes() if body else _nothing():
                data += part
                if len(data) > branding.LARGEST:
                    raise LinkProblem("Larger than 40 MB")
            return name, data
    raise LinkProblem("The link goes round in circles")


async def _nothing():
    for part in ():
        yield part


# --- Google -----------------------------------------------------------------------------------------------------------------

async def drive_key(folder: str | None, http: httpx.AsyncClient) -> str | None:
    """A key for the files of whoever signed in to Google Drive for this project. None when nobody did, or it has run out."""
    try:
        at = Path(folder or "-").expanduser()
        kept, app = (json.loads((at / f).read_text(encoding="utf-8")) for f in ("tokens.json", "client_info.json"))
        r = await http.post("https://oauth2.googleapis.com/token", data={"grant_type": "refresh_token", "refresh_token": kept["refresh_token"],
                                                                         "client_id": app["client_id"], "client_secret": app.get("client_secret") or ""})
        return r.json().get("access_token") if r.status_code == 200 else None
    except (OSError, ValueError, KeyError, TypeError, httpx.HTTPError):
        return None


async def _drive(http: httpx.AsyncClient, key: str, path: str, **params: Any) -> dict[str, Any]:
    r = await http.get(f"{DRIVE}/{path}", headers={"Authorization": f"Bearer {key}"}, params={"supportsAllDrives": "true", **params})
    if r.status_code in (401, 403, 404):
        raise LinkProblem(NO_ACCESS)
    if r.status_code >= 400:
        raise LinkProblem(f"Google answered {r.status_code}")
    return r.json()


def _of_drive(file: dict[str, Any], key: bool) -> dict[str, Any]:
    made = _MIME.get(file.get("mimeType", ""))
    name = str(file.get("name") or "File")
    return {"name": f"{name}.{_GOOGLE[made][0]}" if made and not name.lower().endswith("." + _GOOGLE[made][0]) else name, "google": (made or "file", file["id"]), "key": key}


async def _google(http: httpx.AsyncClient, key: str | None, what: str, file: str, label: str, deep: int = 0) -> list[dict[str, Any]]:
    """What a Google link stands for: one file, or everything in a folder."""
    if what == "folder":
        if not key:
            raise LinkProblem("A Drive folder needs a Google Drive sign-in")
        out: list[dict[str, Any]] = []
        token = None
        while len(out) < _MAX_FOUND:
            d = await _drive(http, key, "files", q=f"'{file}' in parents and trashed = false", fields="nextPageToken,files(id,name,mimeType)", pageSize=200, orderBy="name",
                             includeItemsFromAllDrives="true", **({"pageToken": token} if token else {}))
            for f in d.get("files") or []:
                if f.get("mimeType") != _FOLDER:
                    out.append(_of_drive(f, True))
                elif deep < _DEEP:
                    out += await _google(http, key, "folder", f["id"], f["name"], deep + 1)
            token = d.get("nextPageToken")
            if not token:
                break
        return out[:_MAX_FOUND]
    if key:
        try:
            d = await _drive(http, key, f"files/{file}", fields="id,name,mimeType")
            return await _google(http, key, "folder", file, d["name"], deep) if d.get("mimeType") == _FOLDER else [_of_drive(d, True)]
        except LinkProblem:
            pass  # maybe it is open to everybody
    name, _ = await _open(http, _address(what, file), body=False)
    end = f".{_GOOGLE[what][0]}" if what in _GOOGLE else os.path.splitext(name)[1]
    return [{"name": name or f"{label}{end}", "google": (what, file), "key": False}]


def _address(what: str, file: str) -> str:
    return "https://docs.google.com/" + _GOOGLE[what][2].format(file) if what in _GOOGLE else f"https://drive.usercontent.google.com/download?id={file}&export=download&confirm=t"


def _link_of(what: str, file: str) -> str:
    return f"https://docs.google.com/{what}/d/{file}" if what in _GOOGLE else f"https://drive.google.com/file/d/{file}/view"


# --- Notion -----------------------------------------------------------------------------------------------------------------

def _place(block: str, name: str = "", prop: str = "") -> str:
    """Where a file or link sits in Notion. Notion's own address of a file works for an hour; this one goes on, and the library's
    `branding_resource` reads it the same way: the block, or the row and its property, and the name when there can be several."""
    asked = urlencode({k: v for k, v in (("property", prop), ("name", name)) if v})
    return f"https://www.notion.so/{block.replace('-', '')}" + (f"?{asked}" if asked else "")


class _Notion:
    """Walks a page or database and collects its files and links."""

    def __init__(self, http: httpx.AsyncClient, key: str):
        self.http, self.calls = http, 0
        self.headers = {"Authorization": f"Bearer {key}", "Notion-Version": "2025-09-03"}
        self.links: dict[str, tuple[str, bool, str]] = {}  # address -> (what it is called, whether it is a file kept in Notion, its place there)
        self.more = False

    async def ask(self, method: str, path: str, body: dict | None = None) -> dict[str, Any]:
        for wait in (1, 2, 4, 0):
            self.calls += 1
            r = await self.http.request(method, f"{NOTION}/{path}", headers=self.headers, json=body)
            if r.status_code != 429 or not wait:
                break
            await asyncio.sleep(wait)
        if r.status_code == 401:
            raise LinkProblem("Notion turned down the key of this project's Notion connection.", "notion")
        if r.status_code in (403, 404):
            raise LinkProblem("The Notion connection can't see that page. In Notion, open the page's ••• menu, choose Connections and add it.")
        if r.status_code >= 400:
            raise LinkProblem(f"Notion answered {r.status_code}.")
        return r.json()

    def _add(self, url: Any, name: str, kept: bool, place: str) -> None:
        if isinstance(url, str) and url.startswith("http") and url not in self.links and len(self.links) < _MAX_FOUND:
            self.links[url] = (name.strip() or (unquote(Path(urlparse(url).path).name) if kept else url), kept, place)

    def _texts(self, texts: Any, block: str, prop: str = "", name: str = "") -> None:
        for t in texts or []:
            said = str(t.get("plain_text") or "")
            self._add(t.get("href"), name or said, False, _place(block, said, prop))

    def _file(self, f: dict[str, Any], block: str, prop: str = "", name: str = "") -> None:
        kept = f.get("type") == "file"
        url = (f.get(f.get("type") or "") or {}).get("url")
        own = unquote(Path(urlparse(url or "").path).name)
        self._add(url, f.get("name") or (own if kept else "") or name, kept, _place(block, f.get("name") or own, prop))

    def value(self, row: str, prop: str, v: dict[str, Any], name: str = "") -> None:
        """What one property of a row holds."""
        what = v.get(v.get("type") or "")
        if v.get("type") == "url":
            self._add(what, name, False, _place(row, "", prop))
        elif v.get("type") == "files":
            for f in what or []:
                self._file(f, row, prop, name)
        elif v.get("type") in ("rich_text", "title"):
            self._texts(what, row, prop, name)

    def block(self, b: dict[str, Any]) -> None:
        """What one block of a page holds."""
        kind, at = b.get("type") or "", b["id"]
        what = b.get(kind) or {}
        said = "".join(t.get("plain_text", "") for t in what.get("caption") or [])
        if kind in ("image", "file", "pdf"):
            self._file(what, at, name=said)
        elif kind in ("bookmark", "embed", "link_preview"):
            self._add(what.get("url"), said, False, _place(at))
        elif kind == "table_row":
            for cell in what.get("cells") or []:
                self._texts(cell, at)
        self._texts(what.get("rich_text"), at)

    async def there(self, link: str) -> str:
        """The address of what is at a place now."""
        asked = parse_qs(urlparse(link).query)
        at, prop = notion_id(link), asked.get("property", [""])[0]
        if prop:
            self.value(at or "", prop, ((await self.ask("GET", f"pages/{at}")).get("properties") or {}).get(prop) or {})
        else:
            self.block(await self.ask("GET", f"blocks/{at}"))
        name = asked.get("name", [""])[0]
        same = [u for u, (_, _, place) in self.links.items() if parse_qs(urlparse(place).query).get("name", [""])[0] == name] or (list(self.links) if len(self.links) == 1 else [])
        if not same:
            raise LinkProblem("It isn't in Notion any more")
        return same[0]

    async def _all(self, method: str, path: str) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        cursor = None
        while True:
            if self.calls >= _MAX_CALLS:
                self.more = True
                return out
            if method == "GET":
                d = await self.ask(method, f"{path}?page_size=100" + (f"&start_cursor={cursor}" if cursor else ""))
            else:
                d = await self.ask(method, path, {"page_size": 100, **({"start_cursor": cursor} if cursor else {})})
            out += d.get("results") or []
            cursor = d.get("next_cursor")
            if not cursor:
                return out

    async def database(self, known: dict[str, Any], deep: int) -> None:
        for source in known.get("data_sources") or []:
            for row in await self._all("POST", f"data_sources/{source['id']}/query"):
                values = row.get("properties") or {}
                name = next(("".join(t.get("plain_text", "") for t in v.get("title") or []) for v in values.values() if v.get("type") == "title"), "")
                for prop, v in values.items():
                    self.value(row["id"], prop, v, name)
                if deep < _DEEP:
                    await self.blocks(row["id"], deep + 1)

    async def blocks(self, page: str, deep: int) -> None:
        for b in await self._all("GET", f"blocks/{page}/children"):
            kind = b.get("type") or ""
            if kind == "child_database":
                try:
                    await self.database(await self.ask("GET", f"databases/{b['id']}"), deep)
                except LinkProblem:
                    pass  # a database that isn't shared with the connection doesn't hide the rest of the page
                continue
            self.block(b)
            if b.get("has_children") and (kind != "child_page" or deep < _DEEP):
                await self.blocks(b["id"], deep + (kind == "child_page"))

    async def walk(self, page: str) -> None:
        try:
            known = await self.ask("GET", f"databases/{page}")
        except LinkProblem as e:
            if e.needs:
                raise
            known = None
        await (self.database(known, 0) if known else self.blocks(page, 0))


# --- Notion, signed in ------------------------------------------------------------------------------------------------------

MCP = "https://mcp.notion.com"
_KEPT = "notion-file-block://"  # how Notion's tools name a file it keeps itself
_ENDED = "The Notion sign-in of this project has run out. Sign in again."


def notion_token(folder: str) -> str:
    """The key of a Notion sign-in, renewed when it ran out. The component library renews the same one, so it is written under the
    library's own lock: a renewal that is used twice makes Notion end the sign-in."""
    at = Path(folder).expanduser()

    def kept() -> dict[str, Any]:
        try:
            return json.loads((at / "tokens.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            raise LinkProblem(_ENDED, "notion") from None
    if (now := kept()).get("expires_at", 0) > time.time() + 60:
        return now["access_token"]
    with open(at / "tokens.json.lock", "a+") as lock, _locked(lock.fileno()):
        if (now := kept()).get("expires_at", 0) > time.time() + 60:
            return now["access_token"]
        try:
            app = json.loads((at / "client_info.json").read_text(encoding="utf-8"))
            r = httpx.post(f"{MCP}/token", timeout=30, headers={"Accept": "application/json"}, data={
                "grant_type": "refresh_token", "refresh_token": now["refresh_token"], "client_id": app["client_id"], "client_secret": app.get("client_secret") or ""})
        except (OSError, ValueError, KeyError):
            raise LinkProblem(_ENDED, "notion") from None
        if r.status_code in (400, 401):
            raise LinkProblem(_ENDED, "notion")
        if r.status_code >= 400:
            raise LinkProblem(f"Notion answered {r.status_code}.")
        new = r.json()
        part = at / "tokens.json.tmp"
        part.touch(mode=0o600)
        part.write_text(json.dumps({"access_token": new["access_token"], "refresh_token": new.get("refresh_token") or now["refresh_token"],
                                    "expires_at": time.time() + new.get("expires_in", 8 * 3600)}), encoding="utf-8")
        part.replace(at / "tokens.json")
        return new["access_token"]


@contextmanager
def _locked(fd: int):
    """The same lock the library takes: a whole-file one, or on Windows its first byte."""
    if os.name == "nt":
        import msvcrt
        os.lseek(fd, 0, 0)
        while True:
            try:
                msvcrt.locking(fd, msvcrt.LK_LOCK, 1)
                break
            except OSError:
                pass
        try:
            yield
        finally:
            os.lseek(fd, 0, 0)
            msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
    else:
        import fcntl
        fcntl.flock(fd, fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(fd, fcntl.LOCK_UN)


def _plain(said: str) -> str:
    return re.sub(r"\\(.)", r"\1", said).strip()


def _named(ref: str) -> str:
    return parse_qs(urlparse(ref).query).get("name", [""])[0]


def _in_text(text: str) -> list[tuple[str, str]]:
    """(name, address) of the pictures, files and links in the text of a page."""
    found = re.findall(r"\[((?:\\.|[^\]\\])*)\]\(([^)\s]+)\)", text)
    found += [(said, src) for src, said in re.findall(r'<\w+ [^>]*?src="([^"]+)"[^>]*>([^<]*)', text)]
    return [(_plain(n) or _named(u), u) for n, u in found]


def _refs(value: Any) -> list[str]:
    """The files in a property. A table's rows name them another way than a page does."""
    try:
        listed = json.loads(value) if isinstance(value, str) else value
    except ValueError:
        return []
    out = []
    for v in listed if isinstance(listed, list) else []:
        if isinstance(v, str) and v.startswith("file://"):
            try:
                said = json.loads(unquote(v[7:]))
                _, file, name = said["source"].split(":", 2)
                v = f"{_KEPT}{said['permissionRecord']['id']}/{file}?" + urlencode({"space_id": said["permissionRecord"]["spaceId"], "name": name})
            except (ValueError, KeyError, TypeError):
                continue
        if isinstance(v, str) and v.startswith((_KEPT, "https://")):
            out.append(v)
    return out


class _SignedIn:
    """The same as _Notion, for a sign-in: that one only opens Notion's own tools for AI apps, not its API."""

    def __init__(self, http: httpx.AsyncClient, token: str):
        self.http, self.calls, self.more = http, 0, False
        self.headers = {"Authorization": f"Bearer {token}", "Accept": "application/json, text/event-stream"}
        self.links: dict[str, tuple[str, bool, str]] = {}
        self.ready: asyncio.Task | None = None

    async def _say(self, method: str, params: dict[str, Any], answers: bool = True) -> dict[str, Any]:
        self.calls += 1
        r = await self.http.post(f"{MCP}/mcp", headers=self.headers, json={"jsonrpc": "2.0", "method": method, "params": params, **({"id": self.calls} if answers else {})}, timeout=120)
        if r.status_code == 401:
            raise LinkProblem(_ENDED, "notion")
        if r.status_code >= 400:
            raise LinkProblem(f"Notion answered {r.status_code}.")
        if "mcp-session-id" in r.headers:
            self.headers["Mcp-Session-Id"] = r.headers["mcp-session-id"]
        if not answers:
            return {}
        said = [line[5:] for line in r.text.splitlines() if line.startswith("data:")] if "event-stream" in r.headers.get("content-type", "") else [r.text]
        for line in said:
            answer = json.loads(line)
            if "result" in answer:
                return answer["result"]
            if "error" in answer:
                raise LinkProblem("Notion didn't answer that.")
        raise LinkProblem("Notion didn't answer.")

    async def _hello(self) -> None:
        said = await self._say("initialize", {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "dagster-designer", "version": "1"}})
        self.headers["MCP-Protocol-Version"] = said.get("protocolVersion") or "2025-06-18"
        await self._say("notifications/initialized", {}, answers=False)

    async def tool(self, name: str, asked: dict[str, Any]) -> str | bytes:
        self.ready = self.ready or asyncio.create_task(self._hello())
        await self.ready
        for wait in (2, 10, 0):
            got = await self._say("tools/call", {"name": name, "arguments": asked})
            parts = got.get("content") or []
            text = "\n".join(p["text"] for p in parts if p.get("text"))
            if not got.get("isError"):
                data = next((d for p in parts if (d := p.get("data") or (p.get("resource") or {}).get("blob"))), None)
                return base64.b64decode(data) if data else text
            if not re.search(r"rate.limit", text) or not wait:
                break
            await asyncio.sleep(wait)
        if "file_too_large" in text:
            raise LinkProblem("Larger than 5 MB, the most Notion hands out to a sign-in")
        raise LinkProblem("Notion is busy. Try again in a minute." if re.search(r"rate.limit", text) else "Whoever signed in to Notion can't see that page, or it is gone.")

    async def file(self, ref: str) -> bytes:
        got = await self.tool("notion-get-file-content", {"file": ref})
        return got if isinstance(got, bytes) else got.encode()

    async def _page(self, page: str) -> dict[str, Any]:
        return json.loads(await self.tool("notion-fetch", {"id": page}))

    def _add(self, url: str, name: str, place: str) -> None:
        if url.startswith((_KEPT, "https://", "http://")) and url not in self.links and len(self.links) < _MAX_FOUND:
            self.links[url] = (name.strip() or _named(url) or url, url.startswith(_KEPT), place)

    def _value(self, row: str, prop: str, value: Any, name: str) -> None:
        files = _refs(value)
        for ref in files:
            self._add(ref, name, _place(row, _named(ref), prop))
        if not files and isinstance(value, str) and value.startswith("https://"):
            self._add(value, name, _place(row, "", prop))
        elif not files and isinstance(value, str):
            for said, url in _in_text(value):
                self._add(url, name or said, _place(row, said, prop))

    async def _database(self, text: str) -> None:
        for source, rest in re.findall(r'<data-source url="(collection://[^"]+)"(.*?)</data-source>', text, re.S):
            state = re.search(r"<data-source-state>\s*(\{.*\})\s*</data-source-state>", rest, re.S)
            schema = {n: v.get("type") for n, v in (json.loads(state[1]).get("schema") or {}).items()} if state else {}
            title = next((n for n, t in schema.items() if t == "title"), "")
            cursor = None
            while True:
                if self.calls >= _MAX_CALLS or len(self.links) >= _MAX_FOUND:
                    self.more = True
                    return
                got = json.loads(await self.tool("notion-query-data-sources", {"data": {"mode": "rows", "data_source_url": source, "limit": 100, **({"start_cursor": cursor} if cursor else {})}}))
                for row in got.get("results") or []:
                    at = notion_id(row.get("url") or "")
                    for prop, kind in schema.items():
                        if at and kind in ("file", "url", "text", "title"):
                            self._value(at, prop, row.get(prop, row.get(f"userDefined:{prop}")), _plain(str(row.get(title) or "")))
                cursor = got.get("next_cursor")
                if not cursor:
                    self.more = self.more or bool(got.get("has_more"))
                    break

    async def walk(self, page: str, deep: int = 0) -> None:
        said = await self._page(page)
        text = said["text"]
        if (said.get("metadata") or {}).get("type") == "database":
            await self._database(text)
            return
        props = re.search(r"<properties>\s*(\{.*?\})\s*</properties>", text, re.S)
        for prop, value in (json.loads(props[1]) if props else {}).items():
            if prop != "url":
                self._value(page, prop.removeprefix("userDefined:"), value, _plain(said.get("title") or ""))
        text = text[text.find("<content>"):] if "<content>" in text else ""
        for name, url in _in_text(text):
            self._add(url, "" if url.startswith(_KEPT) else name, _place(page, _named(url) or name) + "&within=page")
        for kind, url in re.findall(r'<(page|database) [^>]*?url="([^"]+)"', text):
            at = notion_id(url)
            if self.calls >= _MAX_CALLS:
                self.more = True
            elif at and (kind == "database" or deep < _DEEP):
                try:
                    await self.walk(at, deep + 1)
                except LinkProblem as e:
                    if e.needs:
                        raise  # the others wouldn't work either

    async def there(self, link: str) -> str:
        """The address of what is at a place now."""
        asked = parse_qs(urlparse(link).query)
        at, prop, name = notion_id(link) or "", asked.get("property", [""])[0], asked.get("name", [""])[0]
        text = (await self._page(at))["text"]
        if prop:
            props = re.search(r"<properties>\s*(\{.*?\})\s*</properties>", text, re.S)
            said = json.loads(props[1]) if props else {}
            self._value(at, prop, said.get(prop, said.get(f"userDefined:{prop}")), "")
        else:
            for said_name, url in _in_text(text[text.find("<content>"):]):
                self._add(url, said_name, _place(at, _named(url) or said_name))
        same = [u for u, (_, _, place) in self.links.items() if parse_qs(urlparse(place).query).get("name", [""])[0] == name] or (list(self.links) if len(self.links) == 1 else [])
        if not same:
            raise LinkProblem("It isn't in Notion any more")
        return same[0]


# --- Both -------------------------------------------------------------------------------------------------------------------

async def look(url: str, notion_key: Callable[[], str | None], drive_folder: str | None, notion_folder: str | None = None) -> dict[str, Any]:
    """{items: [what can be brought in], skipped: [{name, url, why}], more: whether there is more than was read}."""
    url = url.strip()
    if not re.match(r"https?://", url):
        url = "https://" + url
    async with httpx.AsyncClient(timeout=30, headers={"User-Agent": "dagster-designer"}) as http:
        drive = await drive_key(drive_folder, http)
        more, at = False, notion_id(url)
        links: dict[str, tuple[str, bool, str]] = {url: ("", False, "")}
        if at:
            key = notion_key()
            if not key and not notion_folder:
                raise LinkProblem("To read a Notion page, connect this project to Notion.", "notion")
            try:
                if not key:
                    raise LinkProblem("")
                walk: _Notion | _SignedIn = _Notion(http, key)
                await walk.walk(at)
            except LinkProblem:
                if not notion_folder:
                    raise
                walk = _SignedIn(http, await asyncio.to_thread(notion_token, notion_folder))  # it sees what the person sees
                await walk.walk(at)
            links, more = walk.links, walk.more
        items: list[dict[str, Any]] = []
        skipped: list[dict[str, str]] = []
        few = asyncio.Semaphore(6)

        async def one(link: str, name: str, kept: bool, place: str) -> None:
            async with few:
                try:
                    google = google_id(link)
                    if google:
                        found = await _google(http, drive, *google, name)
                    elif notion_id(link) or (urlparse(link).hostname or "").endswith("claude.ai"):
                        return  # another page, not a file
                    elif kept:
                        found = [{"name": _named(place) or name, "url": link}]
                    else:
                        found = [{"name": (await _open(http, link, body=False))[0], "url": link}]
                    for f in found:
                        kind, why = kind_of(f["name"])
                        if kind:
                            own = _link_of(*f["google"]) if f.get("google") else link
                            items.append({**f, "link": place if place and len(found) == 1 and (google or ("",))[0] != "folder" else own, "kind": kind, "label": name if name and len(found) == 1 and name != link else os.path.splitext(f["name"])[0]})
                        else:
                            skipped.append({"name": f["name"], "url": link, "why": why})
                except (LinkProblem, httpx.HTTPError) as e:
                    skipped.append({"name": name or link, "url": link, "why": str(e) if isinstance(e, LinkProblem) else "It didn't answer"})

        await asyncio.gather(*(one(link, name, kept, place) for link, (name, kept, place) in links.items()))
    seen: set[Any] = set()
    items = [i for i in items if not ((w := i.get("google") or i["url"]) in seen or seen.add(w))]
    return {"items": sorted(items, key=lambda i: (i["kind"], i["name"].lower())), "skipped": sorted(skipped, key=lambda s: s["name"].lower()), "more": more, "signed_in": bool(drive)}


async def _get(http: httpx.AsyncClient, drive: str | None, item: dict[str, Any], notion: _SignedIn | None = None) -> bytes:
    if str(item.get("url") or "").startswith(_KEPT):
        if not notion:
            raise LinkProblem(_ENDED, "notion")
        return await notion.file(item["url"])
    if item.get("key") and drive:
        what, file = item["google"]
        path = f"{DRIVE}/files/{file}/export?mimeType={_GOOGLE[what][1]}" if what in _GOOGLE else f"{DRIVE}/files/{file}?alt=media&supportsAllDrives=true"
        return (await _open(http, path, {"Authorization": f"Bearer {drive}"}))[1]
    return (await _open(http, _address(*item["google"]) if item.get("google") else item["url"]))[1]


async def fetch(items: list[dict[str, Any]], drive_folder: str | None, notion_folder: str | None = None) -> list[bytes | str]:
    """What is in each, or why it couldn't be had."""
    async with httpx.AsyncClient(timeout=120, headers={"User-Agent": "dagster-designer"}) as http:
        drive = await drive_key(drive_folder, http) if any(i.get("key") for i in items) else None
        kept = any(str(i.get("url") or "").startswith(_KEPT) for i in items)
        notion = _SignedIn(http, await asyncio.to_thread(notion_token, notion_folder)) if kept and notion_folder else None
        few = asyncio.Semaphore(4)

        async def one(item: dict[str, Any]) -> bytes | str:
            async with few:
                try:
                    return await _get(http, drive, item, notion)
                except (LinkProblem, httpx.HTTPError) as e:
                    return str(e) if isinstance(e, LinkProblem) else "It didn't answer"

        return list(await asyncio.gather(*(one(i) for i in items)))


async def newest(links: dict[str, str], notion_key: Callable[[], str | None], drive_folder: str | None, notion_folder: str | None = None) -> dict[str, bytes | str]:
    """What is behind each link now, by the file it is for, or why it couldn't be had."""
    out: dict[str, bytes | str] = {}
    key = notion_key() if any(notion_id(link) for link in links.values()) else None
    async with httpx.AsyncClient(timeout=120, headers={"User-Agent": "dagster-designer"}) as http:
        drive = await drive_key(drive_folder, http)
        few = asyncio.Semaphore(4)
        token, ended = None, "This project isn't connected to Notion"
        if notion_folder and any(notion_id(link) for link in links.values()):
            try:
                token = await asyncio.to_thread(notion_token, notion_folder)
            except (LinkProblem, httpx.HTTPError) as e:
                ended = str(e) if isinstance(e, LinkProblem) else "Notion didn't answer"

        async def one(path: str, link: str) -> None:
            async with few:
                try:
                    notion = None
                    if notion_id(link):
                        if key and "within" not in parse_qs(urlparse(link).query):
                            link = await _Notion(http, key).there(link)
                        elif token:
                            notion = _SignedIn(http, token)
                            link = await notion.there(link)
                        else:
                            raise LinkProblem(ended)
                    google = google_id(link)
                    item = (await _google(http, drive, *google, ""))[0] if google and google[0] != "folder" else {"url": link}
                    out[path] = await _get(http, drive, item, notion)
                except (LinkProblem, httpx.HTTPError) as e:
                    out[path] = str(e) if isinstance(e, LinkProblem) else "It didn't answer"

        await asyncio.gather(*(one(p, link) for p, link in links.items()))
    return out
