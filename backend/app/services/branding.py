"""Branding: the library's `branding_resource` and its files, kept together in the project's `defs/branding` folder.

Everything is in that folder as plain files, so a project works without Designer, and a folder in Git with the same content can
be shared by several projects. `SOURCE` remembers where a copy came from, to say when there is a newer one.
"""
from __future__ import annotations

import hashlib
import io
import json
import os
import re
import shutil
import struct
import subprocess
import tempfile
import zipfile
from pathlib import Path
from typing import Any

import yaml

from .git_service import GitService

COMPONENT = "branding_resource"
CLASS = "BrandingResourceComponent"
TYPE = f"dagster_community_components.{CLASS}"
NEEDS = "0.10.352"  # the library version that has it
STEP = "branding"
SOURCE = "from_git.json"
# The library's components that take a `branding_key`, and what each one's own setting for a part is called.
TAKES = {
    "ReportToolsServerComponent": "Charts and files", "SmtpSendAssetComponent": "Email", "StaticSiteComponent": "Web page", "PdfReportComponent": "PDF report",
    "HtmlDashboardComponent": "Dashboard", "AssetCheckMonitorSiteComponent": "Checks page", "IngestionMonitorSiteComponent": "Ingestion page",
    "ScheduledReportDeliveryComponent": "Scheduled report", "StaticSitePublishComponent": "Published site",
}
OWN = {"accent_color": "color", "accent": "color", "chart_colors": "chart colors", "logo_url": "logo", "logo_path": "logo", "font_family": "font", "footer": "footer",
       "footer_template": "footer", "pptx_template_path": "PowerPoint template", "docx_template_path": "Word template"}
TEXTS = ("company_name", "accent_color", "logo_path", "logo_url", "font_family", "footer", "pptx_template_path", "docx_template_path", "letterhead_path")
NAMED = ("pptx_templates", "pictures", "docx_templates", "xlsx_templates")
NUMBERS = ("letterhead_top", "letterhead_bottom")
SETTINGS = (*TEXTS, "chart_colors", "font_files", *NAMED, *NUMBERS, "file_links")
_EMPTY: tuple = (None, "", [], {})  # a margin of 0 is a choice
PICTURES = (".png", ".jpg", ".jpeg")
KINDS = {"logo": PICTURES, "picture": PICTURES, "powerpoint": (".pptx", ".potx"), "word": (".docx", ".dotx"), "excel": (".xlsx", ".xltx"), "letterhead": (*PICTURES, ".pdf"), "font": (".ttf",)}
FILES = tuple(sorted({e for ends in KINDS.values() for e in ends}))
LARGEST = 40_000_000
_COLOR = re.compile(r"#[0-9a-fA-F]{6}")
_STARTS = {".png": (b"\x89PNG",), ".jpg": (b"\xff\xd8\xff",), ".jpeg": (b"\xff\xd8\xff",), ".pdf": (b"%PDF",), ".ttf": (b"\x00\x01\x00\x00", b"true")}  # the others are zip files


class BrandingProblem(ValueError):
    """Something a person can act on, in plain words."""


def is_branding(component: Any) -> bool:
    return str(component.component_type).endswith(f".{CLASS}")


def class_of(component: Any) -> str:
    return str(component.component_type).rsplit(".", 1)[-1]


def key_of(component: Any) -> str:
    return str((component.attributes or {}).get("resource_key") or "branding")


def for_new_step(project: Any, component_type: str, attributes: dict[str, Any], known: Any = None) -> dict[str, Any]:
    """A new step's settings, with the project's branding when it has just one and the step can take it. `known`: the
    settings this project's version of the step has."""
    if str(component_type).rsplit(".", 1)[-1] not in TAKES or "branding_key" in attributes or (known and "branding_key" not in known):
        return attributes
    keys = {key_of(c) for c in project.components or [] if is_branding(c)}
    return {**attributes, "branding_key": keys.pop()} if len(keys) == 1 else attributes


def folder_of(root: Path, step: str) -> Path | None:
    return next((p.parent for p in (*root.glob(f"src/*/defs/{step}/defs.yaml"), *root.glob(f"*/defs/{step}/defs.yaml"))), None)


def new_folder(root: Path) -> Path:
    """Where the branding goes in a project that has none yet."""
    defs = next((p for p in (*root.glob("src/*/defs"), *root.glob("*/defs")) if p.is_dir() and ".venv" not in p.parts), None)
    if defs is None:
        raise BrandingProblem("This project has no folder for its steps.")
    return defs / STEP


def clean_name(name: str) -> str:
    stem, end = os.path.splitext(Path(name.replace("\\", "/")).name)
    stem = re.sub(r"[^\w .()-]+", "_", stem).strip(" .") or "file"
    return stem[:80] + end.lower()


def checked_file(kind: str, name: str, data: bytes) -> str:
    """The name to keep it under. Says what is wrong with a file that can't be used."""
    name = clean_name(name)
    end = os.path.splitext(name)[1]
    if end not in KINDS[kind]:
        raise BrandingProblem(f"This needs a {' or '.join(e[1:].upper() for e in KINDS[kind] if e != '.jpeg')} file.")
    if len(data) > LARGEST:
        raise BrandingProblem("That file is larger than 40 MB.")
    if not data.startswith(_STARTS.get(end, (b"PK\x03\x04",))):
        raise BrandingProblem("That file can't be read. Is it really what its name says?")
    return name


def with_file(attributes: dict[str, Any], kind: str, name: str, label: str = "") -> dict[str, Any]:
    """The settings once that file is part of the branding. The first template is the standard one, others get a name."""
    path, label = f"{STEP}/{name}", (label or os.path.splitext(name)[0]).strip()
    if kind == "font":
        return {"font_files": [*(p for p in attributes.get("font_files") or [] if p != path), path]}
    single = {"logo": "logo_path", "letterhead": "letterhead_path", "powerpoint": "pptx_template_path", "word": "docx_template_path"}.get(kind)
    several = {"powerpoint": "pptx_templates", "word": "docx_templates", "excel": "xlsx_templates", "picture": "pictures"}.get(kind)
    if single and (not several or attributes.get(single) in (None, "", path)):
        return {single: path}
    return {several: {**(attributes.get(several) or {}), label: path}}


def without_file(attributes: dict[str, Any], path: str) -> tuple[dict[str, Any], list[str]]:
    """(settings to change, settings to take out) when that file goes."""
    change: dict[str, Any] = {}
    remove = [k for k in TEXTS if attributes.get(k) == path]
    for k in NAMED:
        kept = {n: p for n, p in (attributes.get(k) or {}).items() if p != path}
        if len(kept) != len(attributes.get(k) or {}):
            if kept:
                change[k] = kept
            else:
                remove.append(k)
    fonts = [p for p in attributes.get("font_files") or [] if p != path]
    if fonts:
        change["font_files"] = fonts
    elif attributes.get("font_files"):
        remove.append("font_files")
    return change, remove


def font_name(path: Path) -> str | None:
    """What a font calls itself ('Archivo'), which is the name a file or page has to ask for."""
    try:
        data = path.read_bytes()
        tables = {data[i:i + 4]: struct.unpack(">II", data[i + 8:i + 16]) for i in range(12, 12 + 16 * struct.unpack(">H", data[4:6])[0], 16)}
        at = tables[b"name"][0]
        count, words = struct.unpack(">HH", data[at + 2:at + 6])
        found = {}
        for n in range(count):
            system, _, language, what, size, start = struct.unpack(">6H", data[at + 6 + 12 * n:at + 18 + 12 * n])
            if what in (1, 16) and (system != 3 or language == 0x409):
                raw = data[at + words + start:at + words + start + size]
                found[what] = raw.decode("utf-16-be" if system in (0, 3) else "latin-1").strip()
        return re.sub(r"[^\w .&-]", "", found.get(16) or found.get(1) or "")[:80] or None  # 16: the family that has all its weights
    except (OSError, KeyError, struct.error, UnicodeDecodeError):
        return None


def usable(attributes: Any, files: set[str]) -> dict[str, Any]:
    """Only what a branding can say, from a file somebody else wrote. Paths must name a file that came with it."""
    out: dict[str, Any] = {}
    given = attributes if isinstance(attributes, dict) else {}

    def words(v: Any) -> str | None:
        v = str(v).strip() if isinstance(v, (str, int, float)) and not isinstance(v, bool) else ""
        return v[:500] if v and "{{" not in v and "{%" not in v else None

    def path(v: Any) -> str | None:
        name = str(v or "").replace("\\", "/").rsplit("/", 1)[-1]
        return f"{STEP}/{name}" if name in files else None
    for k in TEXTS:
        v = path(given.get(k)) if k.endswith("_path") else words(given.get(k))
        if k == "accent_color" and not _COLOR.fullmatch(v or ""):
            v = None
        if k == "logo_url" and not (v or "").startswith("https://"):
            v = None
        if v:
            out[k] = v
    colors = [c for c in given.get("chart_colors") or [] if isinstance(c, str) and _COLOR.fullmatch(c)] if isinstance(given.get("chart_colors"), list) else []
    if colors:
        out["chart_colors"] = colors[:12]
    fonts = [p for v in given["font_files"] if (p := path(v)) and p.endswith(".ttf")] if isinstance(given.get("font_files"), list) else []
    if fonts:
        out["font_files"] = list(dict.fromkeys(fonts))
    for k in NAMED:
        named = {n: p for name, v in (given[k].items() if isinstance(given.get(k), dict) else ()) if (n := words(name)) and (p := path(v))}
        if named:
            out[k] = named
    for k in NUMBERS:
        if isinstance(given.get(k), (int, float)) and not isinstance(given[k], bool) and 0 <= given[k] <= 8:
            out[k] = given[k]
    links = {p: v for name, v in (given["file_links"].items() if isinstance(given.get("file_links"), dict) else ())
             if (p := path(name)) and isinstance(v, str) and v.startswith("https://") and len(v) <= 2000 and "{{" not in v and "{%" not in v}
    if links := links_in_use({**out, "file_links": links}):
        out["file_links"] = links
    return out


def files_in(attributes: dict[str, Any]) -> set[str]:
    """Every file the settings use, as branding/name."""
    values: list[Any] = []
    for k in SETTINGS:
        v = attributes.get(k)
        if k != "file_links":
            values += v.values() if isinstance(v, dict) else v if isinstance(v, list) else [v]
    return {v for v in values if isinstance(v, str) and v.startswith(f"{STEP}/")}


def links_in_use(attributes: dict[str, Any]) -> dict[str, str]:
    """Where the files that are still used come from. A link for a file nobody uses would only be fetched in vain."""
    used = files_in(attributes)
    return {p: link for p, link in (attributes.get("file_links") or {}).items() if p in used}


def _same(old: bytes, new: bytes) -> bool:
    """Whether two copies of a file are the same. Google numbers a deck's pictures and themes differently each time it makes a PowerPoint file."""
    if old == new:
        return True
    if not (old.startswith(b"PK") and new.startswith(b"PK")):
        return False

    def parts(data: bytes) -> list[str]:
        with zipfile.ZipFile(io.BytesIO(data)) as z:
            crc = {i.filename.rsplit("/", 1)[-1]: str(i.CRC) for i in z.infolist() if not i.filename.endswith(".rels")}
            links = [re.sub(r'(?<=Target=")[^"]*?([^"/]+)(?=")', lambda m: crc.get(m[1], m[0]), z.read(i).decode("utf-8", "replace")) for i in z.infolist() if i.filename.endswith(".rels")]
            return sorted([str(i.CRC) for i in z.infolist() if not i.filename.endswith(".rels")] + ["".join(sorted(re.findall(r"<Relationship [^>]*>", t))) for t in links])
    try:
        return parts(old) == parts(new)
    except (zipfile.BadZipFile, NotImplementedError, RuntimeError):
        return False


def put_newest(attributes: dict[str, Any], folder: Path, got: dict[str, bytes | str]) -> tuple[dict[str, Any], list[str], list[dict[str, str]]]:
    """Writes what was fetched over the files it is for: (settings to change, the files that changed, what didn't work)."""
    change: dict[str, Any] = {}
    changed: list[str] = []
    failed: list[dict[str, str]] = []
    now = {k: v for k, v in attributes.items() if k in SETTINGS}
    for path, data in got.items():
        name = path.rsplit("/", 1)[-1]
        end = os.path.splitext(name)[1]
        if isinstance(data, bytes):
            new = name
            kind = "letterhead" if attributes.get("letterhead_path") == path else next((k for k, ends in KINDS.items() if end in ends), "logo")
            is_now = next((e for e in (".png", ".jpg", ".pdf") if data.startswith(_STARTS[e])), None)
            if is_now in KINDS[kind] and not data.startswith(_STARTS.get(end, (b"PK",))):
                new = os.path.splitext(name)[0] + is_now  # a PNG became a JPG
            try:
                checked_file(kind, new, data)
                if new != name and (folder / new).exists():
                    raise BrandingProblem(f"There is another {new} here")
            except BrandingProblem as e:
                data = str(e)
            else:
                if new != name or not (folder / name).is_file() or not _same((folder / name).read_bytes(), data):
                    (folder / new).write_bytes(data)
                    changed.append(new)
                    if new != name:
                        now = json.loads(json.dumps(now, ensure_ascii=False).replace(json.dumps(path, ensure_ascii=False), json.dumps(f"{STEP}/{new}", ensure_ascii=False)))
                        change = {k: v for k, v in now.items() if v != attributes.get(k)}
                continue
        failed.append({"name": name, "why": data})
    return change, changed, failed


def guessed(names: list[str]) -> dict[str, Any]:
    """Settings for a folder that only has files: what each one is, by its name and kind."""
    out: dict[str, Any] = {}
    for name in sorted(names):
        low, end = name.lower(), os.path.splitext(name)[1]
        kind = "letterhead" if "letterhead" in low and end in KINDS["letterhead"] else "logo" if "logo" in low and end in PICTURES and "logo_path" not in out else \
            next((k for k in ("powerpoint", "word", "excel", "picture", "font") if end in KINDS[k]), None)
        if kind:
            out.update(with_file(out, kind, name))
    return out


# A folder in Git

def _git(*args: str, cwd: str | Path | None = None) -> str:
    env = {**os.environ, "GIT_TERMINAL_PROMPT": "0", "GIT_LFS_SKIP_SMUDGE": "1"}
    try:
        r = subprocess.run(["git", *args], cwd=str(cwd or tempfile.gettempdir()), capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=180, env=env)
    except FileNotFoundError:
        raise BrandingProblem("Git isn't on this computer yet.") from None
    except subprocess.TimeoutExpired:
        raise BrandingProblem("The repository took too long to answer.") from None
    if r.returncode:
        said = re.sub(r"//[^/@\s]+@", "//", r.stderr.strip())
        if re.search(r"not found|could not read Username|Authentication failed|does not exist|Permission denied|403", said):
            raise BrandingProblem("That repository can't be opened. Check its address, and that this computer's GitHub account can see it.")
        raise BrandingProblem(said.splitlines()[-1][:300] if said else "Git didn't work.")
    return r.stdout.strip()


def _place(url: str) -> dict[str, Any]:
    url = url.strip()
    if not url or url.startswith("-"):
        raise BrandingProblem("Give the address of the repository.")
    found = GitService.parse_github_url(url)
    return {"url": found["repo_url"], "branch": found["branch"] if "/tree/" in url else None, "folder": (found["subdir"] or "").strip("/")}


def newest(source: dict[str, Any]) -> str:
    """The commit the shared folder is at now, or the same for one that is kept on this computer."""
    if source.get("saved"):
        return saved_mark(source["saved"])
    out = _git("ls-remote", source["url"], f"refs/heads/{source['branch']}" if source.get("branch") else "HEAD")
    if not out:
        raise BrandingProblem("The repository has nothing in it, or the branch is gone.")
    return out.split()[0]


def _brand_folder(repo: Path, folder: str) -> Path:
    if folder:
        at = (repo / folder).resolve()
        if not at.is_relative_to(repo.resolve()) or not at.is_dir():
            raise BrandingProblem(f"There is no folder {folder!r} in that repository.")
        return at
    for f in sorted(repo.rglob("defs.yaml"), key=lambda p: len(p.parts)):
        if not f.is_symlink() and CLASS in f.read_text(encoding="utf-8", errors="replace"):
            return f.parent
    return next((repo / n for n in ("branding", "brand") if (repo / n).is_dir()), repo)


def _files(folder: Path) -> dict[str, Path]:
    return {clean_name(p.name): p for p in sorted(folder.iterdir()) if p.is_file() and not p.is_symlink() and p.suffix.lower() in FILES and p.stat().st_size <= LARGEST}


def _read_folder(folder: Path, into: Path, called: str) -> dict[str, Any]:
    """Copies what is usable in a branding's folder into `into`, and returns its settings."""
    said: Any = {}
    if (folder / "defs.yaml").is_file() and not (folder / "defs.yaml").is_symlink():
        try:
            said = (yaml.safe_load((folder / "defs.yaml").read_text(encoding="utf-8")) or {}).get("attributes")
        except (yaml.YAMLError, AttributeError, UnicodeDecodeError):
            raise BrandingProblem(f"The settings in {called} can't be read.") from None
    good = {}
    for name, path in _files(folder).items():
        kind = next(k for k, ends in KINDS.items() if os.path.splitext(name)[1] in ends)
        try:
            good[checked_file(kind, name, path.read_bytes())] = path
        except BrandingProblem:
            continue
    settings = usable(said, set(good)) or guessed(list(good))
    if not settings:
        raise BrandingProblem(f"There is no branding in {called}: no settings, logo or templates.")
    into.mkdir(parents=True, exist_ok=True)
    for name, path in good.items():
        shutil.copyfile(path, into / name)
    return settings


def _used(attributes: dict[str, Any], folder: Path) -> dict[str, Path]:
    """The files the settings name."""
    used = files_in(attributes)
    return {name: path for name, path in _files(folder).items() if f"{STEP}/{name}" in used}


def _write_folder(at: Path, folder: Path, attributes: dict[str, Any]) -> None:
    said = {"type": TYPE, "attributes": {"resource_key": "branding", **{k: attributes[k] for k in SETTINGS if attributes.get(k) not in _EMPTY}}}
    (at / "defs.yaml").write_text(yaml.safe_dump(said, sort_keys=False, allow_unicode=True), encoding="utf-8")
    for name, path in _used(attributes, folder).items():
        shutil.copyfile(path, at / name)


# The brandings somebody keeps on this computer, to use in any of their projects. Each is a folder like the shared ones.

def _saved_folder(name: str) -> Path:
    from ..core.config import settings
    name = name.strip()
    if not re.fullmatch(r"[\w][\w .,&()+'\u2019-]{0,59}", name) or name.endswith("."):
        raise BrandingProblem("Give it a short name, such as Work or Personal.")
    return Path(settings.data_dir).resolve() / "brandings" / name


def saved() -> list[dict[str, Any]]:
    out = []
    for at in sorted(_saved_folder("x").parent.glob("*/defs.yaml"), key=lambda p: p.parent.name.lower()):
        try:
            a = yaml.safe_load(at.read_text(encoding="utf-8"))["attributes"]
            out.append({"name": at.parent.name, "company_name": a.get("company_name") or "", "accent_color": a.get("accent_color") or ""})
        except (OSError, yaml.YAMLError, KeyError, TypeError, AttributeError, UnicodeDecodeError):
            continue
    return out


def save_as(name: str, folder: Path, attributes: dict[str, Any], replace: bool = False) -> dict[str, Any]:
    """Keeps this project's branding for other projects. Returns where it is now, as `keep_source` takes it."""
    at = _saved_folder(name)
    if at.exists() and not replace:
        raise FileExistsError(name)
    at.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=at.parent, prefix=".new-") as tmp:
        new = Path(tmp) / "b"
        new.mkdir()
        _write_folder(new, folder, attributes)
        if at.exists():
            at.rename(Path(tmp) / "old")
        new.rename(at)
    return {"saved": at.name, "commit": saved_mark(at.name)}


def kept_as(attributes: dict[str, Any], folder: Path) -> str | None:
    """What this branding is called among the kept ones, when one is just like it."""
    mine = {k: attributes[k] for k in SETTINGS if attributes.get(k) not in _EMPTY}
    for s in saved():
        said = yaml.safe_load((_saved_folder(s["name"]) / "defs.yaml").read_text(encoding="utf-8"))["attributes"]
        if {k: said[k] for k in SETTINGS if said.get(k) not in _EMPTY} == mine and saved_mark(s["name"]) == mark_of(attributes, folder):
            return s["name"]
    return None


def saved_mark(name: str) -> str:
    at = _saved_folder(name)
    try:
        return mark_of((yaml.safe_load((at / "defs.yaml").read_text(encoding="utf-8")) or {})["attributes"], at)
    except (OSError, yaml.YAMLError, KeyError, TypeError):
        raise BrandingProblem(f"The branding {name} isn't on this computer.") from None


def read_saved(name: str, into: Path) -> tuple[dict[str, Any], dict[str, Any]]:
    mark = saved_mark(name)
    return _read_folder(_saved_folder(name), into, name), {"saved": name.strip(), "commit": mark}


def forget_saved(name: str) -> None:
    saved_mark(name)  # says so when there is none
    shutil.rmtree(_saved_folder(name))


def read_shared(url: str, into: Path) -> tuple[dict[str, Any], dict[str, Any]]:
    """Copies the files of a shared branding into `into`. Returns (its settings, where it came from)."""
    place = _place(url)
    with tempfile.TemporaryDirectory() as tmp:
        repo = Path(tmp).resolve() / "repo"
        _git("clone", "-q", "--depth", "1", *(["-b", place["branch"]] if place["branch"] else []), "--", place["url"], str(repo))
        try:
            commit = _git("rev-parse", "HEAD", cwd=repo)
        except BrandingProblem:
            raise BrandingProblem("There is nothing in that repository yet.") from None
        folder = _brand_folder(repo, place["folder"])
        settings = _read_folder(folder, into, "that repository")
    return settings, {"url": place["url"], "branch": place["branch"], "folder": str(folder.relative_to(repo)).replace("\\", "/").strip("."), "commit": commit}


def mark_of(attributes: dict[str, Any], folder: Path) -> str:
    """Changes whenever the settings or a file do."""
    seen = hashlib.sha256(json.dumps({k: attributes.get(k) for k in SETTINGS if attributes.get(k) not in _EMPTY}, sort_keys=True).encode())
    for name, path in sorted(_used(attributes, folder).items()):
        seen.update(name.encode() + hashlib.sha256(path.read_bytes()).digest())
    return seen.hexdigest()


def source_of(folder: Path) -> dict[str, Any] | None:
    try:
        found = json.loads((folder / SOURCE).read_text(encoding="utf-8"))
        return found if isinstance(found, dict) and (found.get("url") or found.get("saved")) else None
    except (OSError, ValueError):
        return None


FOLLOW = ("git_url", "git_branch", "git_folder")


def following(source: dict[str, Any] | None) -> dict[str, str]:
    """The settings with which the branding takes what is newest in its repository by itself (the library's `branding_resource` fetches it)."""
    if not source or not source.get("url"):
        raise BrandingProblem("This branding doesn't come from a repository.")
    if re.search(r"//[^/@\s]+@", source["url"]):
        raise BrandingProblem("That address has a sign-in in it, which would end up in the project's files. Bring it in again with the plain address.")
    return {k: v for k, v in zip(FOLLOW, (source["url"], source.get("branch"), source.get("folder"))) if v}


def sends(source: dict[str, Any] | None) -> bool:
    """Whether what is saved here goes to the repository by itself."""
    return bool(source and source.get("url") and source.get("sends"))


def keep_source(folder: Path, source: dict[str, Any], attributes: dict[str, Any]) -> None:
    (folder / SOURCE).write_text(json.dumps({**source, "as_brought": mark_of(attributes, folder)}, indent=1) + "\n", encoding="utf-8")


README = """# Branding

Colors, logo, font and templates, shared by several Dagster projects.

`defs.yaml` has the settings; the files it names are next to it. It is a step of the component library
(`branding_resource`), so this folder also works as it is in a project's `defs` folder.
"""


def share(url: str, folder: Path, attributes: dict[str, Any], message: str = "Branding") -> dict[str, Any]:
    """Puts this project's branding in a repository. Files there that the branding doesn't have are left alone."""
    place = _place(url)
    with tempfile.TemporaryDirectory() as tmp:
        repo = Path(tmp).resolve() / "repo"
        _git("clone", "-q", "--depth", "1", *(["-b", place["branch"]] if place["branch"] else []), "--", place["url"], str(repo))
        at = (repo / place["folder"]).resolve()
        if not at.is_relative_to(repo.resolve()):
            raise BrandingProblem("That folder isn't inside the repository.")
        if not place["folder"] and any(p.name != ".git" for p in repo.iterdir()):
            at = _brand_folder(repo, "")
            if at == repo and not (repo / "defs.yaml").is_file() and not guessed(list(_files(repo))) and any(p.is_dir() and p.name != ".git" for p in repo.iterdir()):
                at = repo / STEP  # a repository with other things in it gets a folder of its own for this
        at.mkdir(parents=True, exist_ok=True)
        _write_folder(at, folder, attributes)
        if not (at / "README.md").exists():
            (at / "README.md").write_text(README, encoding="utf-8")
        _git("add", "-A", "--", str(at), cwd=repo)
        if _git("status", "--porcelain", cwd=repo):
            who = [] if _has_name(repo) else ["-c", "user.name=Dagster Designer", "-c", "user.email=designer@localhost"]
            _git(*who, "commit", "-q", "-m", message, cwd=repo)
            _git("push", "-q", "origin", "HEAD", cwd=repo)
        return {"url": place["url"], "branch": place["branch"], "folder": str(at.relative_to(repo.resolve())).replace("\\", "/").strip("."), "commit": _git("rev-parse", "HEAD", cwd=repo)}


def _has_name(repo: Path) -> bool:
    try:
        return bool(_git("config", "user.email", cwd=repo))
    except BrandingProblem:
        return False
