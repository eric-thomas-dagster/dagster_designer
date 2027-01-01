"""Emails a step sends: how one looks, while its settings are filled in, and a real one to try it."""
import asyncio
import base64
import mimetypes
from pathlib import Path
from typing import Any

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from ..services import branding, connections, email_look
from ..services.project_service import project_service

router = APIRouter(prefix="/emails", tags=["emails"])


class EmailRequest(BaseModel):
    settings: dict[str, Any]
    """Rows the step reads, when the project has them. Its first is what a preview shows."""
    rows: list[dict[str, Any]] | None = Field(default=None, max_length=50)
    title: str = "Your morning summary"


class TestRequest(EmailRequest):
    to: str


def _env(project_id: str):
    project = project_service.get_project(project_id)
    if project is None:
        raise HTTPException(status_code=404, detail="That project isn't there any more.")
    return project, connections._Env(project_service._get_project_dir(project))


def _branded(project: Any, s: dict[str, Any]) -> tuple[dict[str, Any], Path | None]:
    """(settings with what the branding fills in, the logo's file), as the step does it: what it says itself goes first."""
    step = next((c for c in project.components or [] if s.get("branding_key") and branding.is_branding(c) and branding.key_of(c) == s["branding_key"]), None)
    theirs, out = (step.attributes or {}) if step else {}, dict(s)
    for mine, its in (("accent_color", "accent_color"), ("footer_template", "footer"), ("company_name", "company_name"), ("font_family", "font_family")):
        if out.get(mine) in (None, "", "#4136d1") and theirs.get(its):
            out[mine] = theirs[its]
    if not (out.get("logo_url") or out.get("logo_path")):
        out.update({k: theirs[k] for k in ("logo_url", "logo_path") if theirs.get(k)})
    root = project_service._get_project_dir(project)
    name = out.get("logo_path") if not out.get("logo_url") else None
    at = next((p for base in (*root.glob("src/*/defs"), *root.glob("*/defs"), root) if name and (p := (base / name).resolve()).is_relative_to(root.resolve())
               and p.is_file() and p.suffix.lower() in branding.PICTURES), None)
    return out, at


async def _drawn(request: EmailRequest, env: Any, project: Any, run_url: str = "", sending: bool = False) -> dict[str, Any]:
    s, logo = _branded(project, request.settings)
    if logo:  # inside the email itself when it is sent; a page has no such place to look
        s["logo_url"] = "cid:logo" if sending else f"data:{mimetypes.guess_type(logo.name)[0]};base64,{base64.b64encode(logo.read_bytes()).decode()}"
    token = env.need(s["html_template_token_env_var"]) if s.get("html_template_url") and s.get("html_template_token_env_var") else None
    email = await asyncio.to_thread(email_look.draw, {**s, "run_url": run_url}, request.rows, request.title, token)
    return {**email, "logo": str(logo)} if logo and sending else email


@router.post("/{project_id}/preview")
async def preview(project_id: str, request: EmailRequest) -> dict[str, Any]:
    project, env = _env(project_id)
    try:
        return await _drawn(request, env, project, "https://example.com/runs/1" if request.settings.get("include_run_link") else "")
    except (email_look.EmailProblem, connections.LookupProblem) as e:
        return {"error": env.hide(str(e))}


@router.post("/{project_id}/test")
async def send_test(project_id: str, request: TestRequest) -> dict[str, Any]:
    project, env = _env(project_id)
    s = request.settings
    try:
        email = await _drawn(request, env, project, sending=True)
        server = {k: s.get(k) for k in ("host", "port", "username", "use_ssl", "password_env_var") if s.get(k) not in (None, "")}
        server["use_starttls"] = s.get("use_starttls") is not False
        if s.get("resource_key"):
            await connections.learn_default_keys(project)
            step = next((c for c in project.components if connections.is_connection(c) and connections.key_of(c) == s["resource_key"]), None)
            if step is None:
                raise email_look.EmailProblem("That email connection isn't in this project.")
            theirs = {k: env.fill(v) for k, v in (step.attributes or {}).items() if v not in (None, "")}
            if server.get("port") == 587:  # the step's default, which gives way to the connection's
                server.pop("port")
            server = {**{k: theirs[k] for k in ("host", "port", "username", "password_env_var") if k in theirs}, **server}
        else:
            for name in ("host", "username"):
                if not server.get(name) and s.get(f"{name}_env_var"):
                    server[name] = env.need(s[f"{name}_env_var"])
        if server.get("password_env_var"):
            server["password"] = env.need(server["password_env_var"])
        sender = str(s.get("sender") or "") or (env.need(s["sender_env_var"]) if s.get("sender_env_var") else "")
        people = await asyncio.to_thread(email_look.send, server, sender, request.to, email)
    except (email_look.EmailProblem, connections.LookupProblem) as e:
        return {"ok": False, "message": env.hide(str(e))}
    return {"ok": True, "message": f"Sent to {', '.join(people)}."}
