"""Claude's scheduled tasks that can be brought over (see services/claude_tasks.py)."""
from fastapi import APIRouter, HTTPException, Request

from ..services import claude_tasks
from .mcp_server import require_local

router = APIRouter(prefix="/claude-tasks", tags=["claude-tasks"])


@router.get("")
def listed(request: Request) -> dict:
    require_local(request)
    return {"tasks": claude_tasks.listed()}


@router.post("/read")
async def read(request: Request) -> dict:
    """Ask the signed-in Claude Code for the scheduled tasks of its account. Only lists them."""
    require_local(request)
    try:
        found = await claude_tasks.read_from_claude()
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    return {"tasks": claude_tasks.listed(), "found": len(found)}


@router.get("/connectors")
async def connectors(request: Request) -> dict:
    """What is connected to the signed-in Claude account, with its tools."""
    require_local(request)
    try:
        return {"connectors": await claude_tasks.connectors()}
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


@router.delete("/{task_id}")
def forget(task_id: str, request: Request) -> dict:
    require_local(request)
    claude_tasks.forget(task_id)
    return {"tasks": claude_tasks.listed()}
