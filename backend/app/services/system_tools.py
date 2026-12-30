"""Programs some steps need that aren't Python packages: is it here, and how to get it on this kind of computer.

Components name them by their Homebrew formula."""
import os
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any

# name: (its program, how people know it, what it does, its winget package, its apt package)
TOOLS = {
    "tesseract": ("tesseract", "Tesseract", "a free program that reads the text in pictures and scans", "tesseract-ocr.tesseract", "tesseract-ocr"),
    "ffmpeg": ("ffmpeg", "FFmpeg", "a free program that opens sound and video files", "Gyan.FFmpeg", "ffmpeg"),
    "poppler": ("pdftoppm", "Poppler", "a free program that turns PDF pages into pictures", "oschwartz10612.Poppler", "poppler-utils"),
}


def folders() -> list[str]:
    """Where Windows installs them. Some don't add themselves to PATH, and a running program doesn't notice when one does."""
    if sys.platform != "win32":
        return []
    programs, own = os.environ.get("ProgramFiles", r"C:\Program Files"), os.environ.get("LOCALAPPDATA", "")
    places = [Path(programs) / "Tesseract-OCR", Path(programs) / "WinGet" / "Links"]
    if own:
        places += [Path(own) / "Programs" / "Tesseract-OCR", Path(own) / "Microsoft" / "WinGet" / "Links"]
    return [str(p) for p in places if p.is_dir()]


def add_usual_folders_to_path() -> None:
    """An app opened from the Dock or a desktop menu gets a much shorter PATH than a terminal does, without Homebrew's folder or
    the person's own, so gh, node and brew looked as if they weren't there. Appended, so what is on PATH already still wins.
    Called once at startup. Windows gives every program the same PATH."""
    if sys.platform == "win32":
        return
    home = Path.home()
    usual = [Path("/opt/homebrew/bin"), Path("/opt/homebrew/sbin"), Path("/usr/local/bin"), home / ".local" / "bin"]
    path = [p for p in os.environ.get("PATH", "").split(os.pathsep) if p]
    os.environ["PATH"] = os.pathsep.join([*path, *(str(p) for p in usual if str(p) not in path and p.is_dir())])


def with_folders(path: str) -> str:
    return os.pathsep.join([p for p in [path, *folders()] if p])


def missing(names: list[str]) -> list[str]:
    path = with_folders(os.environ.get("PATH", ""))
    return [n for n in dict.fromkeys(names) if shutil.which(TOOLS[n][0] if n in TOOLS else n, path=path) is None]


def _commands(names: list[str]) -> tuple[str | None, list[list[str]]]:
    """The installer of this computer, and what to run."""
    if sys.platform == "win32":
        return "winget", [["winget", "install", "--id", TOOLS[n][3], "--exact"] for n in names if n in TOOLS]
    if sys.platform == "darwin":
        return "brew", [["brew", "install", *names]]
    return "apt-get", [["sudo", "apt-get", "install", *(TOOLS[n][4] if n in TOOLS else n for n in names)]]


def how(names: list[str]) -> dict[str, Any]:
    """What to tell someone who needs these. `can_install`: Designer can do it for them."""
    installer, commands = _commands(names)
    can = sys.platform in ("win32", "darwin") and shutil.which(installer) is not None and len(names) > 0
    return {"tools": [{"id": n, "name": TOOLS[n][1] if n in TOOLS else n, "about": TOOLS[n][2] if n in TOOLS else ""} for n in names],
            "commands": [" ".join(c) for c in commands], "can_install": can, "asks": sys.platform == "win32"}


def install(names: list[str]) -> None:
    """Raises ValueError saying what went wrong."""
    installer, commands = _commands(names)
    if installer == "apt-get":
        raise ValueError(f"Run this in a terminal: {' '.join(commands[0])}")
    if shutil.which(installer) is None:
        raise ValueError("Homebrew isn't on this Mac. Get it from https://brew.sh, then try again." if installer == "brew"
                         else "winget isn't on this computer. Get \"App Installer\" from the Microsoft Store, then try again.")
    said = ""
    for command in commands:
        extra = ["--silent", "--accept-package-agreements", "--accept-source-agreements", "--disable-interactivity"] if installer == "winget" else []
        try:
            done = subprocess.run([*command, *extra], capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=900)
        except subprocess.TimeoutExpired as e:
            raise ValueError("It took longer than 15 minutes, so it was stopped.") from e
        if done.returncode:
            said = next((line.strip() for line in reversed((done.stderr or done.stdout or "").splitlines()) if line.strip()), "")
    left = missing(names)  # winget also says no when it was there already, so what counts is whether it is here now
    if left:
        raise ValueError(f"{' and '.join(TOOLS[n][1] if n in TOOLS else n for n in left)} still isn't here.{' ' + said if said else ''}")
