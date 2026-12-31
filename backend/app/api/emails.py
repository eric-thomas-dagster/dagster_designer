"""Emails a step sends: how one looks, while its settings are filled in, and a real one to try it."""
import asyncio
from typing import Any

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from ..services import connections, email_look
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


async def _drawn(request: EmailRequest, env: Any, run_url: str = "") -> dict[str, Any]:
    s = request.settings
    token = env.need(s["html_template_token_env_var"]) if s.get("html_template_url") and s.get("html_template_token_env_var") else None
    return await asyncio.to_thread(email_look.draw, {**s, "run_url": run_url}, request.rows, request.title, token)


@router.post("/{project_id}/preview")
async def preview(project_id: str, request: EmailRequest) -> dict[str, Any]:
    _, env = _env(project_id)
    try:
        return await _drawn(request, env, "https://example.com/runs/1" if request.settings.get("include_run_link") else "")
    except (email_look.EmailProblem, connections.LookupProblem) as e:
        return {"error": env.hide(str(e))}


@router.post("/{project_id}/test")
async def send_test(project_id: str, request: TestRequest) -> dict[str, Any]:
    project, env = _env(project_id)
    s = request.settings
    try:
        email = await _drawn(request, env)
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
