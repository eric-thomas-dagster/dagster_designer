"""How an email looks before it is sent, and sending one to try it."""
import ast
import asyncio
import os
import smtplib
from pathlib import Path
from types import SimpleNamespace

import pytest

from app.api import emails
from app.services import connections, email_look
from app.services.project_service import project_service

STEP = {"resource_key": "mail", "sender": "me@example.com", "subject_template": "{title}", "body_template": "{body}", "text_format": "markdown"}


class Server:
    """A mail server that keeps what it is given."""
    made: list = []
    refuse = None

    def __init__(self, host, port, timeout=None):
        self.host, self.port, self.did, self.sent, self.esmtp_features = host, port, [], [], {"auth": "PLAIN"}
        Server.made.append(self)

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def starttls(self, context=None):
        self.did.append("starttls")

    def ehlo_or_helo_if_needed(self):
        pass

    def login(self, user, password):
        self.did.append((user, password))
        if Server.refuse == "login":
            raise smtplib.SMTPAuthenticationError(535, b"bad key-123456")

    def send_message(self, m):
        if Server.refuse:
            raise Server.refuse
        self.sent.append(m)
        return {}


@pytest.fixture
def project(tmp_path, monkeypatch):
    (tmp_path / ".env").write_text("MAIL_KEY=key-123456\n", encoding="utf-8")
    mail = SimpleNamespace(id="m1", component_type="dagster_community_components.SMTPResourceComponent",
                           attributes={"resource_key": "mail", "host": "smtp.example.com", "port": 2587, "username": "resend", "password_env_var": "MAIL_KEY"})
    p = SimpleNamespace(id="p", components=[mail])
    monkeypatch.setattr(project_service, "get_project", lambda pid: p)
    monkeypatch.setattr(project_service, "_get_project_dir", lambda _: tmp_path)

    async def nothing(_):
        return None
    monkeypatch.setattr(connections, "learn_default_keys", nothing)
    monkeypatch.setattr(smtplib, "SMTP", Server)
    Server.made, Server.refuse = [], None
    return p


def test_a_preview_without_rows_shows_a_message_with_everything_in_it():
    named = email_look.draw({**STEP, "company_name": "Mia & Co", "accent_color": "#ffe14d", "font_family": "Georgia"})["html"]  # no logo: the name, in a color that can be read
    assert "Mia &amp; Co</td>" in named and "font-family:Georgia, serif" in named and "font-weight:700;color:#ffe14d" not in named
    assert 'alt=""' in email_look.draw({**STEP, "logo_url": "https://example.com/l.png"})["html"]
    drawn = email_look.draw({**STEP, "logo_url": "https://example.com/l.png", "accent_color": "#d43d12", "footer_template": "From news"}, title="The news")
    for part in ("The news", "<blockquote", "<table width", "<h2", "https://example.com/l.png", "#d43d12", "From news"):
        assert part in drawn["html"], part
    assert drawn["subject"] == "The news" and "**" not in drawn["text"]


def test_a_preview_with_rows_uses_the_first_and_names_what_is_missing():
    drawn = email_look.draw({**STEP, "footer_template": "{shop} {nothing}"}, [{"title": "Real", "body": "- **<b>one</b>**", "shop": "Main"}, {"title": "Second"}])
    assert drawn["subject"] == "Real" and "&lt;b&gt;one" in drawn["html"] and "Main (nothing)" in drawn["html"]


def test_one_email_for_all_rows_has_their_table():
    drawn = email_look.draw({"mode": "summary", "subject_template": "{row_count} orders", "summary_template": "{table_md}", "text_format": "markdown"}, [{"a": "x|y", "b": 1}, {"a": None, "b": 2}])
    assert drawn["subject"] == "2 orders" and "x|y" in drawn["html"] and "<table width" in drawn["html"]


def test_plain_text_stays_plain_and_an_own_design_is_used():
    assert email_look.draw({**STEP, "text_format": "text"})["html"] is None
    assert email_look.draw({**STEP, "html_template": "<p>{{ row.n }} {{ rows|length }} {{ body }}</p>"}, [{"n": 3, "body": "**hi** you"}])["html"].startswith("<p>3 1 <p")


@pytest.mark.parametrize("change, words", [
    ({"html_template": "a\n{% if %}"}, "mistake on line 2"),
    ({"html_template": "{{ ''.__class__.__mro__ }}"}, "mistake"),
    ({"accent_color": "red;}"}, "color"),
    ({"html_template": "a", "html_template_url": "https://example.com/a"}, "not both"),
    ({"html_template_url": "http://example.com/a"}, "https://"),
])
def test_what_is_wrong_is_said_in_words(change, words):
    with pytest.raises(email_look.EmailProblem, match=words):
        email_look.draw({**STEP, **change})


def ask(**kw):
    return asyncio.run(emails.send_test("p", emails.TestRequest(**{"settings": STEP, "to": "you@example.com", **kw})))


def test_a_test_goes_out_through_the_connection(project):
    assert ask(to="you@example.com, Two <two@example.com>", settings={**STEP, "port": 587, "include_run_link": True}) == {"ok": True, "message": "Sent to you@example.com, two@example.com."}
    server = Server.made[0]
    assert (server.host, server.port, server.did) == ("smtp.example.com", 2587, ["starttls", ("resend", "key-123456")])
    m = server.sent[0]
    assert m["Subject"] == "Test: Your morning summary" and m["From"] == "me@example.com" and "See the run" not in m.get_body(("html",)).get_content()


def test_why_a_test_was_not_sent(project):
    Server.refuse = "login"
    assert ask() == {"ok": False, "message": "smtp.example.com didn't accept the user name or password of this connection."}
    Server.refuse = smtplib.SMTPDataError(550, b"The example.com domain is not verified, key-123456")
    said = ask()["message"]
    assert "not verified" in said and "key-123456" not in said
    Server.refuse = None
    assert "address" in ask(to="nobody")["message"]
    assert "isn't in this project" in ask(settings={**STEP, "resource_key": "other"})["message"]
    project.components[0].attributes["port"] = 465
    assert "587" in ask()["message"]
    project.components[0].attributes["port"] = 587
    Path(project_service._get_project_dir(project), ".env").write_text("", encoding="utf-8")
    assert "MAIL_KEY" in ask()["message"]
    assert all(not s.sent for s in Server.made)


def test_the_branding_fills_in_what_the_email_leaves_empty(project):
    folder = project_service._get_project_dir(project) / "src" / "shop" / "defs" / "branding"
    folder.mkdir(parents=True)
    (folder / "logo.png").write_bytes(b"\x89PNG a logo")
    project.components.append(SimpleNamespace(id="branding", component_type="dagster_community_components.BrandingResourceComponent",
                                              attributes={"resource_key": "branding", "accent_color": "#b4532a", "footer": "By hand", "logo_path": "branding/logo.png"}))
    settings = {"text_format": "markdown", "body_template": "{body}", "subject_template": "{title}", "branding_key": "branding"}
    see = lambda **s: asyncio.run(emails.preview("p", emails.EmailRequest(settings={**settings, **s})))["html"]  # noqa: E731
    assert all(part in see() for part in ("#b4532a", "By hand", "data:image/png;base64,"))
    own = see(accent_color="#123456", footer_template="Mine", logo_url="https://example.com/l.png")
    assert "#123456" in own and "Mine" in own and "https://example.com/l.png" in own and "data:image" not in own
    assert "data:image" not in see(logo_path="../../../.env")
    assert "#b4532a" not in see(branding_key=None)
    assert "#b4532a" in see(accent_color="#4136d1")  # the color every email has until somebody picks one
    sent = asyncio.run(emails.send_test("p", emails.TestRequest(settings={**settings, "resource_key": "mail", "sender": "a@example.com"}, to="me@example.com")))
    assert sent["ok"], sent
    message = Server.made[-1].sent[0]
    assert "cid:logo" in message.get_body(("html",)).get_content() and [p.get("Content-ID") for p in message.walk() if p.get_content_type() == "image/png"] == ["<logo>"]


def test_the_design_is_the_librarys():
    library = os.environ.get("DESIGNER_LIBRARY")
    if not library:
        pytest.skip("Set DESIGNER_LIBRARY to the library's folder to compare.")

    def parts(path):
        text = Path(path).read_text(encoding="utf-8")
        return {getattr(n, "name", None) or n.targets[0].id: ast.get_source_segment(text, n) for n in ast.parse(text).body
                if isinstance(n, ast.FunctionDef) or (isinstance(n, ast.Assign) and isinstance(n.targets[0], ast.Name))}
    ours, theirs = parts(email_look.__file__), parts(Path(library, "assets/sinks/smtp_send_asset/component.py"))
    for name in ("_render", "EMAIL_TEMPLATE", "_FONT", "_inline", "markdown_to_email_html", "markdown_to_plain", "_designed", "_hex6", "_linear", "_contrast", "_mix", "_readable", "_accent_words", "_font_stack"):
        assert ours[name] == theirs[name], name
