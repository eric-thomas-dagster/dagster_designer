"""Puts the whole walkthrough in one HTML file, to send to someone: python tools/walkthrough/one_file.py walkthrough.html"""
import base64
import json
import sys
from pathlib import Path

FILM = Path(__file__).resolve().parents[2] / "frontend/public/walkthrough"


def data(path: Path, kind: str) -> str:
    return f"data:{kind};base64,{base64.b64encode(path.read_bytes()).decode()}"


page = (FILM / "index.html").read_text()
page = page.replace('<link rel="stylesheet" href="film.css">', f"<style>{(FILM / 'film.css').read_text()}</style>")
inside = {
    "WALKTHROUGH_SHOTS": {p.stem: data(p, "image/webp") for p in sorted((FILM / "shots").glob("*.webp"))},
    "WALKTHROUGH_SOUNDS": {p.stem: data(p, "audio/mp4") for p in sorted((FILM / "audio").glob("*.m4a"))},
}
page = page.replace('<script src="script.js">', "<script>" + "".join(f"window.{k} = {json.dumps(v)};" for k, v in inside.items()) + '</script>\n<script src="script.js">')
for name in ("script.js", "audio/index.js", "film.js"):
    page = page.replace(f'<script src="{name}"></script>', f"<script>{(FILM / name).read_text()}</script>")
Path(sys.argv[1]).write_text(page)
print(sys.argv[1], round(len(page) / 1e6, 1), "MB")
