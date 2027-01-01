"""What an email from the library's smtp_send_asset looks like, before it is sent, and one real one to try it.

The design is the library's own code, copied: a preview has to be drawn many times while someone types, and the project's Python
takes seconds to start. tests/test_email_look.py compares the two when the library is at hand.
"""
import mimetypes
import re
import smtplib
import ssl
import time
from email.message import EmailMessage
from email.utils import getaddresses
from html import escape
from pathlib import Path
from typing import Any, Dict, List

import httpx

# BEGIN copied from the library: assets/sinks/smtp_send_asset/component.py
def _render(template: str, row: Dict[str, Any]) -> str:
    """Render `{column}` placeholders against a dict. Missing keys yield empty string."""
    def sub(m):
        key = m.group(1)
        v = row.get(key)
        return "" if v is None else str(v)
    return re.sub(r"\{(\w+)\}", sub, template)


# How a designed email looks. Email programs are strict: no scripts, no stylesheets that all of them read, tables for the page, and
# every style on its own element. Replace it with html_template or html_template_url: Jinja2, with the names in _designed's `known`.
EMAIL_TEMPLATE = """\
<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>{{ subject }}</title></head>
<body style="margin:0;padding:0;background:#f4f4f5">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f5"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:640px;background:#ffffff;border-top:6px solid {{ accent }}">
{% if logo_url %}<tr><td style="padding:24px 32px 0"><img src="{{ logo_url }}" alt="{{ company }}" style="display:block;height:auto;width:auto;max-height:32px;max-width:100%;border:0"></td></tr>{% elif company %}<tr><td style="padding:24px 32px 0;font-family:{{ font }};font-size:15px;line-height:1.3;font-weight:700;color:{{ accent_text }}">{{ company }}</td></tr>{% endif %}
<tr><td style="padding:24px 32px 4px;font-family:{{ font }};font-size:24px;line-height:1.3;font-weight:700;color:#17162b">{{ heading }}</td></tr>
<tr><td style="padding:4px 32px 24px;font-family:{{ font }};font-size:15px;line-height:1.55;color:#17162b">{{ body }}</td></tr>
{% if footer or run_url %}<tr><td style="padding:14px 32px 20px;border-top:1px solid #e4e4e7;font-family:{{ font }};font-size:12px;line-height:1.5;color:#6b6980">{{ footer }}{% if footer and run_url %} &middot; {% endif %}{% if run_url %}<a href="{{ run_url }}" style="color:#6b6980">See the run</a>{% endif %}</td></tr>{% endif %}
</table></td></tr></table>
</body></html>
"""
_FONT = "'Inter','Segoe UI',Helvetica,Arial,sans-serif"


def _inline(text: str, accent: str) -> str:
    """One line of Markdown as HTML. What isn't Markdown is escaped: the text may come from an AI, or from a customer."""
    kept: List[str] = []

    def keep(html: str) -> str:
        kept.append(html)
        return f"\x00{len(kept) - 1}\x00"

    text = text.replace("\x00", "")
    text = re.sub(r"`([^`]+)`", lambda m: keep(f'<code style="background:#f4f4f5;padding:1px 4px;font-family:Consolas,Menlo,monospace;font-size:13px">{escape(m[1])}</code>'), text)
    link = lambda name, url: keep(f'<a href="{escape(url)}" style="color:{escape(_accent_words(accent))};text-decoration:underline">') + name + keep("</a>")  # noqa: E731
    text = re.sub(r"!?\[([^\]\n]+)\]\(((?:https?://|mailto:)(?:[^\s()\x00]|\([^\s()\x00]*\))+)\)", lambda m: link(m[1], m[2]), text)
    text = re.sub(r"!?\[([^\]\n]+)\]\([^)\n]*\)", r"\1", text)  # a link that goes nowhere: only its name
    text = re.sub(r"(?<![\w\x00])https?://[^\s<>\x00]*[^\s<>\x00.,;:!?)\]'\"]", lambda m: link(m[0], m[0]), text)
    text = escape(text, quote=False)
    text = re.sub(r"\*\*(\S(?:.*?\S)?)\*\*", r"<strong>\1</strong>", text)
    text = re.sub(r"~~(\S(?:.*?\S)?)~~", r"<s>\1</s>", text)
    text = re.sub(r"(?<![\w*])[*](\S(?:[^*]*?\S)?)[*](?![\w*])|(?<!\w)_(\S(?:[^_]*?\S)?)_(?!\w)", lambda m: f"<em>{m[1] or m[2]}</em>", text)
    while "\x00" in text:
        text = re.sub(r"\x00(\d+)\x00", lambda m: kept[int(m[1])], text)
    return text


def markdown_to_email_html(text: str, accent: str = "#4136d1") -> str:
    """Markdown as HTML for an email: paragraphs, headings, lists, quotes, tables and code, each with its style on it."""
    out: List[str] = []
    lines, i = (text or "").replace("\r\n", "\n").split("\n"), 0
    item = re.compile(r"^(\s*)(?:([-*+\u2022])|(\d+)[.)])\s+(.*)$")
    headline = re.compile(r"^(<strong><a [^>]*>[^<]*</a></strong>)[:.]?\s+")  # a point that begins with a linked headline: the rest goes under it
    starts = re.compile(r"^\s*(?:[-*+\u2022]\s|\d+[.)]\s|>|#{1,6}\s|```|\|)")
    cells = lambda row: [c.strip().replace("\\|", "|") for c in re.split(r"(?<!\\)\|", row.strip().strip("|"))]  # noqa: E731
    while i < len(lines):
        line = lines[i]
        if not line.strip():
            i += 1
        elif line.strip().startswith("```"):
            code, i = [], i + 1
            while i < len(lines) and not lines[i].strip().startswith("```"):
                code.append(lines[i])
                i += 1
            i += 1
            out.append(f'<pre style="margin:12px 0;padding:12px;background:#f4f4f5;font-family:Consolas,Menlo,monospace;font-size:13px;line-height:1.45;white-space:pre-wrap">{escape(chr(10).join(code))}</pre>')
        elif re.match(r"^\s*(?:-{3,}|\*{3,}|_{3,})\s*$", line):
            out.append('<hr style="border:0;border-top:1px solid #e4e4e7;margin:20px 0">')
            i += 1
        elif (m := re.match(r"^#{1,6}\s+(.*)$", line)) or (m := re.match(r"^\s*(\*\*[^*\n]+\*\*:?)\s*$", line)):
            out.append(f'<h2 style="margin:22px 0 6px;font-size:17px;line-height:1.35;font-weight:700;color:#17162b">{_inline(m[1].replace("**", ""), accent)}</h2>')
            i += 1
        elif line.lstrip().startswith("|") and i + 1 < len(lines) and re.match(r"^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$", lines[i + 1]):
            head, rows, i = cells(line), [], i + 2
            while i < len(lines) and lines[i].lstrip().startswith("|"):
                rows.append((cells(lines[i]) + [""] * len(head))[:len(head)])
                i += 1
            number = [bool(rows) and all(re.fullmatch(r"[-+$\u20ac\u00a3]?[\d.,]+\s?%?", r[c].replace("**", "")) for r in rows) for c in range(len(head))]
            side = lambda c: "right" if number[c] else "left"  # noqa: E731
            top = "".join(f'<th align="{side(c)}" style="padding:8px 10px;border-bottom:2px solid {escape(accent)};font-size:13px;color:#17162b">{_inline(h, accent)}</th>' for c, h in enumerate(head))
            body = "".join("<tr>" + "".join(f'<td align="{side(c)}" style="padding:8px 10px;border-bottom:1px solid #e4e4e7;font-size:14px;color:#17162b">{_inline(v, accent)}</td>' for c, v in enumerate(r)) + "</tr>" for r in rows)
            out.append(f'<table width="100%" cellpadding="0" cellspacing="0" style="margin:12px 0;border-collapse:collapse"><tr>{top}</tr>{body}</table>')
        elif line.lstrip().startswith(">"):
            said = []
            while i < len(lines) and lines[i].lstrip().startswith(">"):
                said.append(_inline(lines[i].lstrip()[1:].strip(), accent))
                i += 1
            under = 22 if out and out[-1].endswith(("</ul>", "</ol>")) else 0
            out.append(f'<blockquote style="margin:8px 0 14px {under}px;padding:2px 0 2px 14px;border-left:3px solid {escape(accent)};font-style:italic;color:#45435c">{"<br>".join(said)}</blockquote>')
        elif m := item.match(line):
            tag, first, made = ("ol" if m[3] else "ul"), len(m[1]), []
            start = f' start="{m[3]}"' if m[3] and m[3] != "1" else ""
            while i < len(lines) and (m := item.match(lines[i])) and ("ol" if m[3] else "ul") == tag or (made and i < len(lines) and item.match(lines[i]) and len(item.match(lines[i])[1]) > first):
                m = item.match(lines[i])
                words, deeper, i = [m[4]], len(m[1]) > first, i + 1
                while i < len(lines) and lines[i].strip() and not starts.match(lines[i]):
                    words.append(lines[i].strip())
                    i += 1
                said = headline.sub(r"\1<br>", _inline(" ".join(words), accent))  # not in the f-string: Python before 3.12 takes no backslash there
                made.append(f'<li style="margin:0 0 6px{" 20px" if deeper else ""}">{said}</li>')
            out.append(f'<{tag}{start} style="margin:6px 0 12px;padding-left:22px">{"".join(made)}</{tag}>')
        else:
            words, i = [line.strip()], i + 1
            while i < len(lines) and lines[i].strip() and not starts.match(lines[i]):
                words.append(lines[i].strip())
                i += 1
            out.append(f'<p style="margin:0 0 12px">{"<br>".join(_inline(w, accent) for w in words)}</p>')
    return "\n".join(out)


def markdown_to_plain(text: str) -> str:
    """The same text for email programs that show no HTML: without the signs, and with addresses written out."""
    text = re.sub(r"!?\[([^\]\n]+)\]\(((?:https?://|mailto:)(?:[^\s()\x00]|\([^\s()\x00]*\))+)\)", lambda m: m[1] if m[1] == m[2] else f"{m[1]} ({m[2]})", text or "")
    text = re.sub(r"!?\[([^\]\n]+)\]\([^)\n]*\)", r"\1", text)
    text = re.sub(r"(?m)^#{1,6}\s+", "", text)
    text = re.sub(r"\*\*(\S(?:.*?\S)?)\*\*", r"\1", text)
    text = re.sub(r"(?m)^(\s*)[-*+]\s+", "\\1\u2022 ", text)
    return re.sub(r"`([^`\n]+)`", r"\1", text)


def _designed(template: str, known: Dict[str, Any]) -> str:
    """The email from its Jinja2 template. Values are escaped, except `body`, which is HTML made from Markdown already."""
    from jinja2.sandbox import SandboxedEnvironment
    from markupsafe import Markup

    accent = known["accent"]
    env = SandboxedEnvironment(autoescape=True)
    env.filters["markdown"] = lambda v: Markup(markdown_to_email_html(str(v or ""), accent))
    return env.from_string(template).render(**{**known, "body": Markup(known["body"]), "font": Markup(escape(known.get("font") or _FONT, quote=True).replace("&#x27;", "'")),
                                                   "accent_text": _accent_words(accent)})
def _hex6(value):
    """'#d43' / 'd44333' -> '#dd4433'-style six digits; None for anything else."""
    text = str(value or "").strip().lstrip("#").lower()
    if len(text) == 3:
        text = "".join(c * 2 for c in text)
    return "#" + text if len(text) == 6 and not text.strip("0123456789abcdef") else None


def _linear(color):
    parts = [int(color[i:i + 2], 16) / 255 for i in (1, 3, 5)]
    return [p / 12.92 if p <= 0.04045 else ((p + 0.055) / 1.055) ** 2.4 for p in parts]


def _contrast(a, b):
    lums = sorted(0.2126 * r + 0.7152 * g + 0.0722 * b_ for r, g, b_ in (_linear(a), _linear(b)))
    return (lums[1] + 0.05) / (lums[0] + 0.05)


def _mix(a, b, share):
    """`share` of color a over color b."""
    return "#" + "".join(f"{round(int(a[i:i + 2], 16) * share + int(b[i:i + 2], 16) * (1 - share)):02x}" for i in (1, 3, 5))


def _readable(color, ground="#ffffff"):
    """The color as text on that ground: darkened (or lightened, on a dark one) until it is easy to read."""
    share, toward = 1.0, "#000000" if _contrast(ground, "#000000") > _contrast(ground, "#ffffff") else "#ffffff"
    while _contrast(_mix(color, toward, share), ground) < 4.5 and share > 0:
        share -= 0.05
    return _mix(color, toward, max(share, 0))


def _accent_words(accent, ground="#ffffff"):
    """The accent color for links and other words on that ground: as it is where it can be read, else a darker or lighter one."""
    color = _hex6(accent)
    return accent if not color or _contrast(color, ground) >= 2.7 else _readable(color, ground)


def _font_stack(family):
    """'DejaVu Serif' -> "DejaVu Serif, serif": a reader who doesn't have the font gets one of the same kind."""
    import re

    names = [n.strip() for n in str(family or "").split(",") if n.strip()]
    if not names:
        return None
    generic = ("serif", "sans-serif", "monospace", "cursive", "fantasy", "system-ui", "inherit")
    if names[-1].lower() not in generic and "(" not in names[-1]:
        first = names[0].lower()
        names.append("monospace" if re.search("mono|courier|code|consol", first) else "serif" if "sans" not in first and re.search(
            "serif|times|georgia|garamond|palatino|baskerville|playfair|merriweather|lora|cambria|didot|bodoni|caslon|slab", first) else "sans-serif")
    return ", ".join(n if re.fullmatch(r"[A-Za-z-]+( [A-Za-z-]+)*", n) or n[0] in "'\"" or "(" in n else "'" + n + "'" for n in names)


# END copied from the library

SAMPLE = """\
Sales were up **12%** on last week, and one thing needs a look.

## What stands out
- **[Oat milk is running low](https://example.com/stock)** At this pace it lasts until Thursday.
- **[Mornings are busier](https://example.com/hours)** Most orders now come before 9.

## What people said
> Best latte in town, but the line was long.

## The numbers
| Shop | Orders | Sales |
|---|---|---|
| Main Street | 412 | $3,180 |
| Station | 298 | $2,240 |
"""
_MAX_TEMPLATE = 500_000
_KEPT_SECONDS = 60
_templates: Dict[tuple, tuple] = {}


class EmailProblem(Exception):
    """Something to change, in words for the person setting it up."""


class _Row(dict):
    """A row to fill in with: a column that isn't known yet shows its name, so a gap is never a surprise."""

    def get(self, key, default=None):
        return self[key] if key in self else f"({key})"


def _table(rows: List[Dict[str, Any]]) -> str:
    if not rows:
        return "(empty)"
    names = list(rows[0])
    line = lambda cells: "| " + " | ".join(str("" if c is None else c).replace("|", "\\|").replace("\n", " ") for c in cells) + " |"  # noqa: E731
    return "\n".join([line(names), "|" + "---|" * len(names), *(line(r.get(n) for n in names) for r in rows[:50])])


def _template_at(url: str, token: str | None) -> str:
    if not url.startswith("https://"):
        raise EmailProblem("The address of your own design has to start with https://.")
    kept = _templates.get((url, token))
    if kept and time.monotonic() - kept[0] < _KEPT_SECONDS:
        return kept[1]
    try:
        answer = httpx.get(url, headers={"User-Agent": "dagster-designer", **({"Authorization": f"Bearer {token}"} if token else {})}, timeout=15)
    except httpx.HTTPError as e:
        raise EmailProblem(f"Your own design couldn't be read from that address ({type(e).__name__}).") from None
    if answer.status_code != 200:
        raise EmailProblem(f"Your own design couldn't be read from that address (it answered {answer.status_code}).")
    if len(answer.content) > _MAX_TEMPLATE:
        raise EmailProblem("What is at that address is too big to be an email.")
    _templates.clear()
    _templates[(url, token)] = (time.monotonic(), answer.content.decode("utf-8", "replace"))
    return _templates[(url, token)][1]


def draw(s: Dict[str, Any], rows: List[Dict[str, Any]] | None = None, title: str = "Your morning summary", token: str | None = None) -> Dict[str, Any]:
    """{subject, text, html} as the step would send it, for its first row. Without rows, a made-up message."""
    accent = str(s.get("accent_color") or "#4136d1").strip()
    if not re.fullmatch(r"#[0-9a-fA-F]{3,8}|[a-zA-Z]+", accent):
        raise EmailProblem("The color has to look like #4136d1.")
    if s.get("html_template") and s.get("html_template_url"):
        raise EmailProblem("Give your own design as HTML or as an address, not both.")
    markdown = s.get("text_format") == "markdown"
    body = str(s.get("body_template") or "")
    if s.get("mode") == "summary":
        row: Dict[str, Any] = _Row({"row_count": len(rows), "table_md": _table(rows)} if rows is not None else {"row_count": 2, "table_md": _table([{"shop": "Main Street", "orders": 412}, {"shop": "Station", "orders": 298}])})
        body = body or str(s.get("summary_template") or "")
    elif rows:
        row = _Row(rows[0])
    else:
        row = _Row({"title": title, "subject": title, "body": SAMPLE, "message": SAMPLE, "text": SAMPLE, "summary": SAMPLE})
    subject = _render(str(s.get("subject_template") or ""), row)
    text = _render(body, row)
    own = str(s.get("html_template") or "") or (_template_at(str(s["html_template_url"]).strip(), token) if s.get("html_template_url") else "")
    if not (own or markdown):
        html = _render(str(s["html_body_template"]), row) if s.get("html_body_template") else None
        return {"subject": subject, "text": text, "html": html}
    try:
        html = _designed(own or EMAIL_TEMPLATE, {
            "subject": subject, "heading": _render(str(s["heading_template"]), row) if s.get("heading_template") else subject, "text": text,
            "body": markdown_to_email_html(text, accent) if markdown else escape(text).replace("\n", "<br>\n"),
            "row": dict(row), "rows": [dict(r) for r in rows or [row]], "footer": _render(str(s.get("footer_template") or ""), row),
            "logo_url": s.get("logo_url") or None, "company": s.get("company_name") or "", "font": _font_stack(s.get("font_family")), "accent": accent, "run_url": s.get("run_url") or "",
        })
    except Exception as e:  # noqa: BLE001 -- a mistake in their own HTML: anything Jinja2 can raise
        line = getattr(e, "lineno", None)
        raise EmailProblem(f"Your own design has a mistake{f' on line {line}' if line else ''}: {e}") from None
    return {"subject": subject, "text": markdown_to_plain(text) if markdown else text, "html": html}


def addresses(typed: str) -> List[str]:
    found = [a.strip() for _, a in getaddresses([typed or ""]) if a.strip()]
    if not found or any(not re.fullmatch(r"[^@\s,;<>]+@[^@\s,;<>]+\.[^@\s,;<>]+", a) for a in found):
        raise EmailProblem("Give the address to send it to, such as me@example.com.")
    if len(found) > 5:
        raise EmailProblem("A test goes to five addresses at most.")
    return found


def send(server: Dict[str, Any], sender: str, to: str, email: Dict[str, Any]) -> List[str]:
    """Send one, logging in the way the step does, so that what works here works there."""
    people = addresses(to)
    if not sender.strip():
        raise EmailProblem("Fill in who it is from first.")
    host, port = str(server.get("host") or "").strip(), int(server.get("port") or 587)
    if not host:
        raise EmailProblem("The email connection doesn't say which mail server to use.")
    if port == 465 and not server.get("use_ssl"):
        raise EmailProblem("This connection uses port 465, which steps can't use through a connection yet. Change it to 587 under Connections.")
    m = EmailMessage()
    try:
        m["From"], m["To"], m["Subject"] = sender.strip(), ", ".join(people), " ".join(f"Test: {email['subject']}".split())
    except ValueError:
        raise EmailProblem("The From address isn't one an email can have.") from None
    m.set_content(email["text"] or "")
    if email["html"]:
        m.add_alternative(email["html"], subtype="html")
        if email.get("logo") and "cid:logo" in email["html"]:
            kind = (mimetypes.guess_type(email["logo"])[0] or "image/png").split("/")[-1]
            m.get_payload()[-1].add_related(Path(email["logo"]).read_bytes(), maintype="image", subtype=kind, cid="<logo>", disposition="inline", filename=Path(email["logo"]).name)
    user, password = server.get("username"), server.get("password")
    if bool(user) != bool(password):
        raise EmailProblem(f"The email connection has no {'password' if user else 'user name'} yet. Fill it in under Connections.")
    try:
        with (smtplib.SMTP_SSL if server.get("use_ssl") else smtplib.SMTP)(host, port, timeout=20) as s:
            if not server.get("use_ssl") and server.get("use_starttls", True):
                s.starttls(context=ssl.create_default_context())
            s.ehlo_or_helo_if_needed()
            if user and password and "auth" in s.esmtp_features:
                s.login(user, password)
            refused = s.send_message(m)
    except smtplib.SMTPAuthenticationError:
        raise EmailProblem(f"{host} didn't accept the user name or password of this connection.") from None
    except smtplib.SMTPNotSupportedError:
        raise EmailProblem(f"{host} doesn't offer a secure connection on port {port}.") from None
    except smtplib.SMTPRecipientsRefused as e:
        raise EmailProblem(f"{host} didn't accept that address. {_said(next(iter(e.recipients.values()), (0, b''))[1])}") from None
    except smtplib.SMTPResponseException as e:
        raise EmailProblem(f"{host} didn't send it. {_said(e.smtp_error)}") from None
    except (OSError, smtplib.SMTPException) as e:
        raise EmailProblem(f"{host} couldn't be reached on port {port} ({type(e).__name__}).") from None
    if refused:
        raise EmailProblem(f"It wasn't accepted for {', '.join(refused)}.")
    return people


def _said(answer: Any) -> str:
    return "It said: " + " ".join((answer.decode("utf-8", "replace") if isinstance(answer, bytes) else str(answer)).split())[:300]
