"""Claude's scheduled tasks that can be brought over (see services/claude_tasks.py)."""
import re
import shutil

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel

from ..services import claude_accounts, claude_tasks, skills
from ..services.genie_service import GenieError
from .mcp_server import require_local

router = APIRouter(prefix="/claude-tasks", tags=["claude-tasks"])


@router.get("")
def listed(request: Request) -> dict:
    require_local(request)
    return {"tasks": claude_tasks.listed()}


@router.post("/read")
async def read(request: Request, account: str | None = None) -> dict:
    """Ask the signed-in Claude Code for the scheduled tasks of its account. Only lists them."""
    require_local(request)
    try:
        found = await claude_tasks.read_from_claude(account)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    return {"tasks": claude_tasks.listed(), "found": len(found)}


@router.get("/programs")
def programs(request: Request, names: str) -> dict:
    """Which of these programs are on this computer, so that what a task runs can be installed first."""
    require_local(request)
    asked = [n for n in names.split(",")[:30] if re.fullmatch(r"[A-Za-z0-9_-]+", n)]
    return {"found": {n: bool(shutil.which(n) or (n == "python" and shutil.which("python3"))) for n in asked}}


@router.get("/skills")
def list_skills(request: Request) -> dict:
    """The skills Claude Code has on this computer."""
    require_local(request)
    return {"skills": skills.found()}


@router.get("/skill")
def read_skill(request: Request, path: str) -> dict:
    require_local(request)
    try:
        return skills.read(path)
    except (ValueError, OSError) as e:
        raise HTTPException(status_code=400, detail=str(e) if isinstance(e, ValueError) else "It couldn't be read.")


@router.get("/connectors")
async def connectors(request: Request, account: str | None = None) -> dict:
    """What is connected to the signed-in Claude account, with its tools."""
    require_local(request)
    try:
        return {"connectors": await claude_tasks.connectors(account)}
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


class NewAccount(BaseModel):
    name: str


@router.get("/accounts")
def accounts(request: Request) -> dict:
    """The further Claude accounts on this computer, and whether they are signed in."""
    require_local(request)
    return {"accounts": claude_accounts.listed()}


@router.post("/accounts")
def add_account(body: NewAccount, request: Request) -> dict:
    require_local(request)
    try:
        account = claude_accounts.add(body.name)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    return {"id": account, "accounts": claude_accounts.listed()}


@router.post("/accounts/{account}/sign-in")
def sign_in(account: str, request: Request) -> dict:
    """Open Claude's sign-in page in this computer's browser, for this account."""
    require_local(request)
    try:
        claude_accounts.sign_in(account)
    except (ValueError, GenieError) as e:
        raise HTTPException(status_code=400, detail=str(e))
    return {"ok": True}


@router.delete("/accounts/{account}")
def remove_account(account: str, request: Request) -> dict:
    require_local(request)
    try:
        claude_accounts.remove(account)
    except ValueError as e:
        raise HTTPException(status_code=404, detail=str(e))
    return {"accounts": claude_accounts.listed()}


@router.delete("/{task_id}")
def forget(task_id: str, request: Request) -> dict:
    require_local(request)
    claude_tasks.forget(task_id)
    return {"tasks": claude_tasks.listed()}
