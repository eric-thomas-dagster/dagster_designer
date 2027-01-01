"""Run with the project's own Python: makes a PowerPoint template out of slides that were checked on the page, or of the library's
built-in ones. Reads {library, out, branding, deck} as JSON from its input; `deck` left out means the built-in slides."""
import importlib.util
import json
import sys


SPARE = ("#f2a600", "#00a38d", "#e4572e")  # as in the page's lib/branding.ts


def main() -> None:
    job = json.load(sys.stdin)
    spec = importlib.util.spec_from_file_location("report_tools", job["library"])
    lib = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(lib)
    b = job["branding"]
    accent, logo = b.get("accent_color") or lib.DEFAULT_ACCENT, b.get("logo")
    font = (b.get("font_family") or "").split(",")[0].strip().strip("'\"") or None
    colors = b.get("chart_colors")
    if job.get("deck") and len(colors or []) < 4:  # the same ones the page drew it with
        colors = [*(colors or [accent]), *(c for c in SPARE if c not in (colors or []))]
    prs = lib._built_in_deck(accent, colors, font, logo, b.get("company_name"))
    if job.get("deck"):
        draw(lib, prs, job["deck"], b)
    lib._pptx_name_notes(prs)  # without this the Mac's preview hangs on a file with speaker notes
    prs.save(job["out"])
    print(json.dumps({"slides": len(prs.slides)}))


def draw(lib, prs, deck, b) -> None:
    """Replaces the built-in slides. Colors stay the theme's, so another main color later changes every slide."""
    from lxml import etree
    from pptx.dml.color import RGBColor
    from pptx.enum.dml import MSO_THEME_COLOR as C
    from pptx.enum.shapes import MSO_SHAPE
    from pptx.enum.text import MSO_ANCHOR, PP_ALIGN
    from pptx.oxml.ns import qn
    from pptx.util import Inches, Pt

    theme = {"main": C.ACCENT_1, "dark": C.TEXT_2, "light": C.BACKGROUND_2, "white": C.BACKGROUND_1, "black": C.TEXT_1, "second": C.ACCENT_2, "third": C.ACCENT_3, "fourth": C.ACCENT_4}
    made = {s.name: s for s in prs.slides}
    charts = {kind: made[name] for kind, name in (("bars", "Bars with a takeaway"), ("line", "Line with a takeaway"), ("ranking", "Ranking"), ("ring", "Shares"))}
    table_from, built_in = made["Table"], len(prs.slides)

    def paint(fore, color):
        if color == "gray":
            fore.rgb = RGBColor(0x6B, 0x6B, 0x73)
        elif color in theme:
            fore.theme_color = theme[color]
        else:
            fore.rgb = RGBColor.from_string(color.lstrip("#").upper())

    def place(el, i):
        el.left, el.top, el.width, el.height = (Inches(i[k]) for k in "xywh")

    for s in deck["slides"]:
        want = next((i for i in s["items"] if i["kind"] == "chart"), None)
        # A slide with a chart starts as a copy of a built-in one, which brings the chart along with its numbers.
        source = charts[want["type"]] if want else table_from if any(i["kind"] == "table" for i in s["items"]) else made["Closing"]
        slide = lib._pptx_copy_slide(prs, source)
        slide = slide if hasattr(slide, "shapes") else prs.slides[len(prs.slides) - 1]
        title = slide.shapes.title
        keep = next((x for x in slide.shapes if x.has_chart or x.has_table), None)
        for x in list(slide.shapes):
            if x._element is not title._element and (keep is None or x._element is not keep._element):
                x._element.getparent().remove(x._element)
        tree = slide.shapes._spTree
        slide._element.cSld.set("name", s["name"])
        slide.notes_slide.notes_text_frame.text = s["about"]
        if s["background"].startswith("picture:"):
            lib._pptx_background(slide, b["pictures"][s["background"][8:]], (prs.slide_width, prs.slide_height))
        else:
            slide.background.fill.solid()
            paint(slide.background.fill.fore_color, s["background"])
        used = False
        for i in s["items"]:
            if i["kind"] in ("chart", "table"):
                if keep is None or used or (i["kind"] == "chart") != bool(keep.has_chart):
                    continue
                used = True
                place(keep, i)
                if i["kind"] == "table":
                    for col in keep.table.columns:
                        col.width = int(Inches(i["w"]) / len(keep.table.columns))
                tree.append(keep._element)
            elif i["kind"] in ("box", "circle"):
                shape = slide.shapes.add_shape(MSO_SHAPE.OVAL if i["kind"] == "circle" else MSO_SHAPE.ROUNDED_RECTANGLE if i.get("round") else MSO_SHAPE.RECTANGLE, *(Inches(i[k]) for k in "xywh"))
                shape.fill.solid()
                paint(shape.fill.fore_color, i["color"])
                shape.line.fill.background()
                shape.shadow.inherit = False
                if i.get("round"):
                    shape.adjustments[0] = min(0.5, 0.15 / max(0.05, min(i["w"], i["h"])))
                if i["see"] < 100:
                    etree.SubElement(shape.fill._xPr.find(qn("a:solidFill"))[0], qn("a:alpha")).set("val", str(int(i["see"] * 1000)))
            elif i["kind"] == "logo":
                if b.get("logo"):
                    w, h = lib._logo_size(b["logo"], i["w"], i["h"])
                    slide.shapes.add_picture(b["logo"], Inches(i["x"]), Inches(i["y"] + (i["h"] - h) / 2), Inches(w), Inches(h))
            elif i["kind"] == "picture":
                path = b["pictures"][i["name"]]
                w, h = lib._logo_size(path, 1e6, 1e6)
                pic, want_shape, have = slide.shapes.add_picture(path, *(Inches(i[k]) for k in "xywh")), i["w"] / i["h"], w / h
                cut = (1 - (want_shape / have if have > want_shape else have / want_shape)) / 2
                if have > want_shape:
                    pic.crop_left = pic.crop_right = cut
                else:
                    pic.crop_top = pic.crop_bottom = cut
            else:
                is_title = i["text"] == "{{title}}"
                box = title if is_title else slide.shapes.add_textbox(0, 0, 1, 1)
                place(box, i)
                tf = box.text_frame
                for p in list(tf._txBody.findall(qn("a:p")))[1:]:
                    tf._txBody.remove(p)
                for r in list(tf.paragraphs[0].runs):
                    tf.paragraphs[0]._p.remove(r._r)
                alone = i["size"] >= 60 and bool(lib._MARKER.fullmatch(i["text"].strip()))  # {{number}} is longer than the number that goes there
                tf.word_wrap, tf.vertical_anchor = not alone, MSO_ANCHOR.MIDDLE if i["middle"] else MSO_ANCHOR.TOP
                tf.margin_left = tf.margin_right = tf.margin_top = tf.margin_bottom = 0
                p = tf.paragraphs[0]
                p.alignment = {"left": PP_ALIGN.LEFT, "center": PP_ALIGN.CENTER, "right": PP_ALIGN.RIGHT}[i["align"]]
                run = p.add_run()
                run.text = i["text"]
                run.font.size, run.font.bold, run.font.name = Pt(i["size"]), i["bold"], "+mj-lt" if i["heading"] else "+mn-lt"
                paint(run.font.color, i["color"])
                if is_title:
                    tree.append(title._element)
                else:
                    box.name = " ".join(lib._MARKER.findall(i["text"])) or "Text"
    ids = prs.slides._sldIdLst
    for old in list(ids)[:built_in]:
        prs.part.drop_rel(old.rId)
        ids.remove(old)


if __name__ == "__main__":
    main()
