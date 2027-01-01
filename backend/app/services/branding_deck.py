"""Slides an AI draws for somebody's branding: what may be in them, and the question to ask. The answer is a description of every
slide, which the page draws as a picture to check; only when it is wanted does `branding_write_deck` make it a PowerPoint file."""
from __future__ import annotations

import re
from typing import Any, Awaitable, Callable

WIDTH, HEIGHT = 13.333, 7.5
COLORS = ("main", "dark", "light", "white", "black", "gray", "second", "third", "fourth")
CHARTS = ("bars", "ranking", "line", "ring")
SHAPES = ("box", "circle")
MAX_SLIDES, MAX_ITEMS = 12, 40
_HEX = re.compile(r"#[0-9a-fA-F]{6}")
_FIELD = re.compile(r"\{\{\s*([^{}]{1,40}?)\s*\}\}")

ASK = """You are a presentation designer. Design a PowerPoint template: a set of ready-made slides that somebody else fills in many times.

Answer with only JSON:
{"name": "short name", "slides": [{"name": "Opening", "about": "one sentence: when to use this slide", "background": COLOR or "picture:NAME", "items": [ITEM, ...]}]}

The slide is 13.333 wide and 7.5 high (inches). x and y are the top left corner. Items are drawn in order, later ones on top. ITEM is one of:
{"kind": "box", "x": 0, "y": 0, "w": 4, "h": 7.5, "color": COLOR, "see": 100, "round": false}   see: 100 solid, 20 faint
{"kind": "circle", "x": 9, "y": -2, "w": 6, "h": 6, "color": COLOR, "see": 100}   may run off the slide
{"kind": "text", "x": 1, "y": 1, "w": 8, "h": 1, "text": "{{title}}", "size": 40, "color": COLOR, "bold": true, "heading": true, "align": "left", "middle": false, "example": "What it could say"}
{"kind": "chart", "x": 1, "y": 2, "w": 7, "h": 4.5, "type": "bars"}   type: bars, ranking, line or ring
{"kind": "table", "x": 1, "y": 2, "w": 11, "h": 3}
{"kind": "logo", "x": 11, "y": 6.8, "w": 1.5, "h": 0.4}
{"kind": "picture", "x": 0, "y": 0, "w": 5, "h": 7.5, "name": "NAME"}
COLOR is main, dark, light, white, black, gray, second, third, fourth (the brand's own, which may change later) or a code like "#aabbcc" where none fits.

Rules:
- What gets filled in is written as {{name}}, short and lower case. Every slide has exactly one {{title}}. Text without {{ }} stays on every slide, so use it sparingly.
- "example" is a realistic text of the length you planned for, and it must fit its box: a line is about size/72*1.2 inches high, and a letter about size/72*0.5 inches wide.
- Words must be easy to read on what is behind them. Text never overlaps other text, a chart or a table. Keep 0.6 inches free at the edges for text.
- A chart or table goes on white, light or another calm background, one per slide.
- Make it look designed, not like a default: strong contrast in size, one clear idea for shapes that returns on every slide, generous empty space.
- Unless told otherwise, 6 to 8 slides: an opening, a new part, big numbers, a chart with a takeaway, a table, a few points, a quote and a closing."""


class DeckProblem(ValueError):
    pass


def _number(v: Any, low: float, high: float, default: float) -> float:
    return round(min(high, max(low, float(v))), 3) if isinstance(v, (int, float)) and not isinstance(v, bool) and v == v else default


def _color(v: Any, default: str) -> str:
    v = str(v or "").strip().lower()
    return v if v in COLORS or _HEX.fullmatch(v) else default


def _item(raw: Any, pictures: list[str]) -> dict[str, Any] | None:
    if not isinstance(raw, dict) or raw.get("kind") not in (*SHAPES, "text", "chart", "table", "logo", "picture"):
        return None
    kind = raw["kind"]
    out: dict[str, Any] = {"kind": kind, "x": _number(raw.get("x"), -14, WIDTH, 0), "y": _number(raw.get("y"), -14, HEIGHT, 0), "w": _number(raw.get("w"), 0.02, 28, 2), "h": _number(raw.get("h"), 0.02, 28, 1)}
    if kind not in SHAPES:  # what has to be read or seen whole stays on the slide
        out["x"], out["y"] = max(0, min(out["x"], WIDTH - 0.3)), max(0, min(out["y"], HEIGHT - 0.2))
        out["w"], out["h"] = round(min(out["w"], WIDTH - out["x"]), 3), round(min(out["h"], HEIGHT - out["y"]), 3)
    if kind in SHAPES:
        out |= {"color": _color(raw.get("color"), "main"), "see": _number(raw.get("see"), 5, 100, 100)}
        if kind == "box" and raw.get("round") is True:
            out["round"] = True
    elif kind == "text":
        text = str(raw.get("text") or "").strip()[:300]
        if not text:
            return None
        out |= {"text": text, "size": _number(raw.get("size"), 9, 160, 18), "color": _color(raw.get("color"), "black"), "bold": raw.get("bold") is True, "heading": raw.get("heading") is True,
                "align": raw.get("align") if raw.get("align") in ("left", "center", "right") else "left", "middle": raw.get("middle") is True, "example": str(raw.get("example") or "").strip()[:400]}
    elif kind == "chart":
        out["type"] = raw.get("type") if raw.get("type") in CHARTS else "bars"
    elif kind == "picture":
        if raw.get("name") not in pictures:
            return None
        out["name"] = raw["name"]
    return out


def checked(raw: Any, pictures: list[str]) -> dict[str, Any]:
    """The deck with only what can be drawn. DeckProblem when it isn't one."""
    if not isinstance(raw, dict) or not isinstance(raw.get("slides"), list):
        raise DeckProblem("There are no slides in the answer.")
    slides, names = [], set()
    for s in raw["slides"][:MAX_SLIDES]:
        if not isinstance(s, dict):
            continue
        items = [i for raw_item in (s.get("items") or [])[:MAX_ITEMS] if (i := _item(raw_item, pictures))]
        titles = [i for i in items if i["kind"] == "text" and "title" in _FIELD.findall(i["text"])]
        if not titles:
            continue
        for extra in titles[1:]:  # one title a slide: PowerPoint has only one place for it
            extra["text"] = extra["text"].replace("title", "subtitle")
        titles[0]["text"] = "{{title}}"
        name = " ".join(str(s.get("name") or "Slide").split())[:40]
        n, first = 2, name
        while name.lower() in names:
            name, n = f"{first} {n}", n + 1
        names.add(name.lower())
        back = str(s.get("background") or "white")
        back = back if back.startswith("picture:") and back[8:] in pictures else _color(back, "white")
        slides.append({"name": name, "about": " ".join(str(s.get("about") or "").split())[:200], "background": back, "items": items})
    if not slides:
        raise DeckProblem("None of the slides can be used.")
    return {"name": " ".join(str(raw.get("name") or "My slides").split())[:60], "slides": slides}


async def draft(wish: str, branding: dict[str, Any], llm: Callable[[str, str], Awaitable[str]], before: dict[str, Any] | None = None) -> dict[str, Any]:
    import json

    from .run_fix import Unfit, _answer
    pictures = list(branding.get("pictures") or {})
    about = [f"WHAT THEY WANT: {wish.strip()}", f"Company: {branding.get('company_name') or 'not said'}", f"Main color: {branding.get('accent_color') or '#4136d1'}",
             f"More colors (second, third, fourth): {', '.join((branding.get('chart_colors') or [])[1:4]) or 'picked to go with it'}", f"Font: {branding.get('font_family') or 'not said'}",
             f"Logo: {'yes' if branding.get('logo_path') else 'none, leave logo items out'}", f"Pictures you may use: {', '.join(pictures) or 'none'}"]
    if before:
        about.append("THE TEMPLATE AS IT IS. Change only what they ask for, and answer with all of it:\n" + json.dumps(before, ensure_ascii=False))
    for more in ("", "\n\nAnswer with only the JSON. Every slide needs a text item {{title}}."):
        try:
            return checked(_answer(await llm(ASK, "\n".join(about) + more)), pictures)
        except (Unfit, DeckProblem):
            continue
    raise DeckProblem("AI didn't come up with slides that can be used. Say it another way, or try again.")
