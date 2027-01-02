"""A project opened from Dagster+ has an empty folder on this computer that nothing reads. What would write or run there is refused.

Call these with a project's id, or put `dependencies=[Depends(local_only)]` on a route that has `{project_id}` in its path."""
from fastapi import HTTPException

from .project_service import project_service


def _refuse(project_id: str, why: str) -> None:
    project = project_service.get_project(project_id)
    if project and getattr(project, "is_dagster_plus", False):
        raise HTTPException(status_code=400, detail=why)


def local_only(project_id: str) -> None:
    _refuse(project_id, "This project lives on Dagster+, so it can't be changed on this computer. Add the change as a draft instead.")


def local_run_only(project_id: str) -> None:
    _refuse(project_id, "This project lives on Dagster+, so it can't run on this computer. Open the step and run it on Dagster+.")
