"""API endpoints for managing Dagster pipelines (Jobs + Schedules/Sensors)."""

import asyncio
import json
import re
import time
from pathlib import Path
from typing import Any, List, Literal
from fastapi import APIRouter, Depends, HTTPException, BackgroundTasks
from pydantic import BaseModel

from app.core.config import settings
from app.core.uv_binary import venv_bin_path
from app.core.console_isolation import isolated_console_kwargs
from app.services.project_service import project_service
from app.services.dagster_plus_client import (
    query as dagster_plus_query,
    JOBS_QUERY,
    LAUNCH_PARTITION_RUN_MUTATION,
    DagsterPlusError,
)
from ..services.dagster_plus_token import project_token as project_dagster_plus_token
from ..services.local_only import local_only
from .projects import RUN_LIMIT

router = APIRouter(prefix="/pipelines", tags=["pipelines"])


_CLOUD_JOBS_KEPT_SECONDS = 60
_cloud_jobs: dict[tuple, tuple[float, asyncio.Task]] = {}


async def _list_cloud_jobs(project) -> list[dict]:
    """The deployment's jobs. Several pages ask for them, and a large deployment takes ten seconds to answer, so one answer
    serves whoever asks within a minute."""
    key = (project.dagster_plus_org, project.dagster_plus_deployment, project_dagster_plus_token(project))
    kept = _cloud_jobs.get(key)
    if not kept or time.time() - kept[0] > _CLOUD_JOBS_KEPT_SECONDS or kept[1].get_loop() is not asyncio.get_running_loop() or (
            kept[1].done() and (kept[1].cancelled() or kept[1].exception())):
        kept = _cloud_jobs[key] = (time.time(), asyncio.create_task(_read_cloud_jobs(project)))
    return [dict(j) for j in await asyncio.shield(kept[1])]


async def _read_cloud_jobs(project) -> list[dict]:
    """Real jobs for a Dagster+ connection -- listed via
    repositoriesOrError.nodes[].pipelines rather than a dedicated query
    (Dagster+'s schema still calls jobs "pipelines" internally). Creating
    a NEW job is local-only (it means writing Python source Dagster+ has
    no equivalent for), but listing and launching EXISTING ones works the
    same way local's `dg launch` does, just via GraphQL instead of a
    project-local venv (which a pure cloud connection never has)."""
    try:
        data = await dagster_plus_query(
            project.dagster_plus_org or "",
            project.dagster_plus_deployment or "",
            project_dagster_plus_token(project),
            JOBS_QUERY,
            region=project.dagster_plus_region,
        )
    except DagsterPlusError as e:
        raise HTTPException(status_code=502, detail=f"Failed to fetch jobs from Dagster+: {e}")
    result = data.get("repositoriesOrError") or {}
    if result.get("__typename") != "RepositoryConnection":
        raise HTTPException(status_code=502, detail=result.get("message") or "Dagster+ returned an unexpected response for jobs.")
    jobs = []
    for repo in (result.get("nodes") or []):
        location_name = (repo.get("location") or {}).get("name", "")
        for p in (repo.get("pipelines") or []):
            name = p.get("name", "")
            if name.startswith("__"):
                continue  # Dagster's own auto-generated "materialize everything" job, not user-created
            jobs.append({
                "id": f"{location_name}::{name}",
                "name": name,
                "description": p.get("description") or "",
                "location_name": location_name,
                "repository_name": repo.get("name", ""),
                "schedules": [s.get("name") for s in (p.get("schedules") or [])],
                "sensors": [s.get("name") for s in (p.get("sensors") or [])],
            })
    return jobs


async def _launch_cloud_job(project, location_name: str, repository_name: str, job_name: str, config: dict | None = None, tags: dict[str, str] | None = None) -> str:
    """Returns the new run's id, or raises HTTPException with Dagster+'s
    own error message on failure (invalid config, name conflicts, etc)."""
    try:
        data = await dagster_plus_query(
            project.dagster_plus_org or "",
            project.dagster_plus_deployment or "",
            project_dagster_plus_token(project),
            LAUNCH_PARTITION_RUN_MUTATION,
            variables={"executionParams": {
                "selector": {"jobName": job_name, "repositoryName": repository_name, "repositoryLocationName": location_name},
                "runConfigData": config or {}, "mode": "default",
                "executionMetadata": {"tags": [{"key": k, "value": v} for k, v in (tags or {}).items()]},
            }},
            region=project.dagster_plus_region,
        )
    except DagsterPlusError as e:
        raise HTTPException(status_code=502, detail=f"Failed to launch job: {e}")
    result = data.get("launchRun") or {}
    if result.get("__typename") == "LaunchRunSuccess":
        return (result.get("run") or {}).get("runId", "")
    if result.get("__typename") == "RunConfigValidationInvalid":
        errors = "; ".join(e.get("message", "") for e in (result.get("errors") or []))
        raise HTTPException(status_code=400, detail=errors or "Invalid run config.")
    raise HTTPException(status_code=400, detail=result.get("message") or "Failed to launch job.")


class PipelineCreateRequest(BaseModel):
    """Request model for creating a pipeline."""
    name: str
    description: str
    asset_selection: List[str]
    trigger_type: Literal["manual", "schedule", "sensor"]
    cron_schedule: str | None = None
    sensor_config: dict | None = None


class PipelineResponse(BaseModel):
    """Response model for pipeline operations."""
    id: str
    name: str
    description: str
    asset_selection: List[str]
    trigger_type: str
    cron_schedule: str | None = None
    files_created: List[str]


def _root_module(project_path, directory_name: str) -> str:
    """The project's real package: pyproject's [tool.dg.project].root_module, else the directory name. A project
    folder is project_<id>_<slug> but its package is just <slug>, so assuming they match made pipelines for
    such projects fail with "Could not find defs directory"."""
    try:
        import toml
        data = toml.load(project_path / "pyproject.toml")
        root = data.get("tool", {}).get("dg", {}).get("project", {}).get("root_module")
        if root:
            return root
    except Exception:
        pass
    return directory_name


COMMUNITY_SENSOR_TYPES = {"file", "filesystem", "s3"}


def _quote(v) -> str:
    import json as _json
    return _json.dumps(v)


def uses_designer_components(trigger_type: str, sensor_config: dict | None) -> bool:
    """True when the generated pipeline still needs the project's copy of dagster_designer_components: only for
    primitive sensor kinds the community catalog has no equivalent for (run_status, email, database, webhook, custom)."""
    if trigger_type != "sensor" or not sensor_config:
        return False
    if sensor_config.get("component_type", "primitive") != "primitive":
        return False
    return sensor_config.get("sensor_type", "custom") not in COMMUNITY_SENSOR_TYPES


def generate_defs_yaml(
    pipeline_name: str,
    description: str,
    asset_selection: List[str],
    project_module: str,
    trigger_type: str,
    cron_schedule: str | None = None,
    sensor_config: dict | None = None
) -> str:
    """Generate defs.yaml for a pipeline from community components: a CronScheduleComponent (which defines its own
    job over the selected assets) for a schedule, an AssetJobComponent for a manual or sensor-triggered pipeline."""
    components = []
    asset_list_lines = "\n".join([f"    - {_quote(asset)}" for asset in asset_selection])

    if trigger_type == "schedule" and cron_schedule:
        components.append(f"""type: dagster_community_components.CronScheduleComponent
attributes:
  schedule_name: {pipeline_name}_schedule
  cron_expression: {_quote(cron_schedule)}
  job_name: {pipeline_name}
  default_status: RUNNING
  asset_keys:
{asset_list_lines}
""")
    else:
        components.append(f"""type: dagster_community_components.AssetJobComponent
attributes:
  job_name: {pipeline_name}
  description: {_quote(description)}
  asset_keys:
{asset_list_lines}
""")

    # Sensor-triggered pipelines add a sensor next to the job.
    if trigger_type == "sensor" and sensor_config:
        sensor_type = sensor_config.get("sensor_type", "custom")
        is_primitive = sensor_config.get("component_type", "primitive") == "primitive"

        if is_primitive and sensor_type in COMMUNITY_SENSOR_TYPES:
            import posixpath
            if sensor_type == "s3":
                attrs = {"sensor_name": f"{pipeline_name}_sensor", "bucket_name": sensor_config.get("bucket_name", ""), "job_name": pipeline_name,
                         "minimum_interval_seconds": 30, "default_status": "RUNNING"}
                if sensor_config.get("prefix"): attrs["prefix"] = sensor_config["prefix"]
                if sensor_config.get("pattern"): attrs["key_pattern"] = sensor_config["pattern"]
                if sensor_config.get("aws_region"): attrs["region_name"] = sensor_config["aws_region"]
                ctype = "dagster_community_components.S3MonitorSensorComponent"
            else:
                if sensor_type == "file":
                    fp = sensor_config.get("file_path", "")
                    directory, pattern = posixpath.dirname(fp) or ".", posixpath.basename(fp)
                else:
                    directory, pattern = sensor_config.get("directory_path", "."), sensor_config.get("file_pattern")
                attrs = {"sensor_name": f"{pipeline_name}_sensor", "directory_path": directory, "job_name": pipeline_name,
                         "minimum_interval_seconds": 30, "default_status": "RUNNING"}
                if pattern: attrs["file_pattern"] = pattern
                if sensor_config.get("recursive"): attrs["recursive"] = True
                ctype = "dagster_community_components.FilesystemMonitorSensorComponent"
            import yaml as _yaml
            components.append(_yaml.safe_dump({"type": ctype, "attributes": attrs}, sort_keys=False))
        elif is_primitive:
            # No community equivalent for this kind: Designer's own SensorComponent
            sensor_attrs = [
                f"  sensor_name: {pipeline_name}_sensor",
                f"  sensor_type: {sensor_type}",
                f"  job_name: {pipeline_name}",
                f"  description: \"Sensor for {description}\"",
                f"  minimum_interval_seconds: 30",
                f"  default_status: RUNNING"
            ]

            # Add type-specific attributes
            if sensor_type == "file" and "file_path" in sensor_config:
                sensor_attrs.append(f"  file_path: \"{sensor_config['file_path']}\"")
            elif sensor_type == "run_status":
                if "monitored_job_name" in sensor_config:
                    sensor_attrs.append(f"  monitored_job_name: {sensor_config['monitored_job_name']}")
                if "run_status" in sensor_config:
                    sensor_attrs.append(f"  run_status: {sensor_config['run_status']}")
            elif sensor_type == "s3":
                if "bucket_name" in sensor_config:
                    sensor_attrs.append(f"  bucket_name: \"{sensor_config['bucket_name']}\"")
                if "prefix" in sensor_config and sensor_config["prefix"]:
                    sensor_attrs.append(f"  prefix: \"{sensor_config['prefix']}\"")
                if "pattern" in sensor_config and sensor_config["pattern"]:
                    sensor_attrs.append(f"  pattern: \"{sensor_config['pattern']}\"")
                if "aws_region" in sensor_config and sensor_config["aws_region"]:
                    sensor_attrs.append(f"  aws_region: \"{sensor_config['aws_region']}\"")
            elif sensor_type == "email":
                for key in ["imap_host", "email_user", "email_password"]:
                    if key in sensor_config:
                        sensor_attrs.append(f"  {key}: \"{sensor_config[key]}\"")
                if "imap_port" in sensor_config and sensor_config["imap_port"]:
                    sensor_attrs.append(f"  imap_port: {sensor_config['imap_port']}")
                if "subject_pattern" in sensor_config and sensor_config["subject_pattern"]:
                    sensor_attrs.append(f"  subject_pattern: \"{sensor_config['subject_pattern']}\"")
            elif sensor_type == "filesystem":
                if "directory_path" in sensor_config:
                    sensor_attrs.append(f"  directory_path: \"{sensor_config['directory_path']}\"")
                if "file_pattern" in sensor_config and sensor_config["file_pattern"]:
                    sensor_attrs.append(f"  file_pattern: \"{sensor_config['file_pattern']}\"")
                if "recursive" in sensor_config and sensor_config["recursive"]:
                    sensor_attrs.append(f"  recursive: {sensor_config['recursive']}")
            elif sensor_type == "database":
                for key in ["connection_string", "table_name", "timestamp_column"]:
                    if key in sensor_config:
                        sensor_attrs.append(f"  {key}: \"{sensor_config[key]}\"")
                if "query_condition" in sensor_config and sensor_config["query_condition"]:
                    sensor_attrs.append(f"  query_condition: \"{sensor_config['query_condition']}\"")
            elif sensor_type == "webhook":
                if "webhook_path" in sensor_config:
                    sensor_attrs.append(f"  webhook_path: \"{sensor_config['webhook_path']}\"")
                if "auth_token" in sensor_config and sensor_config["auth_token"]:
                    sensor_attrs.append(f"  auth_token: \"{sensor_config['auth_token']}\"")

            sensor_component = f"type: {project_module}.dagster_designer_components.SensorComponent\nattributes:\n" + "\n".join(sensor_attrs)
            components.append(sensor_component)

        else:
            # Use installed sensor component
            component_type_full = sensor_config.get("component_type_full", "")

            # Build attributes from sensor_config, excluding internal fields
            sensor_attrs = [
                f"  sensor_name: {pipeline_name}_sensor",
                f"  job_name: {pipeline_name}",
                f"  description: \"Sensor for {description}\"",
            ]

            # Add all other config attributes
            for key, value in sensor_config.items():
                if key not in ["sensor_type", "component_type", "component_id", "component_type_full"]:
                    if isinstance(value, str):
                        sensor_attrs.append(f"  {key}: \"{value}\"")
                    elif isinstance(value, bool):
                        sensor_attrs.append(f"  {key}: {str(value).lower()}")
                    elif isinstance(value, (int, float)):
                        sensor_attrs.append(f"  {key}: {value}")
                    else:
                        sensor_attrs.append(f"  {key}: \"{value}\"")

            sensor_component = f"type: {component_type_full}\nattributes:\n" + "\n".join(sensor_attrs)
            components.append(sensor_component)

    # Join with --- separator
    return "---\n".join(components)


def generate_job_code(
    job_name: str,
    description: str,
    asset_selection: List[str]
) -> str:
    """Generate Dagster Job code."""
    # Create asset key strings
    asset_keys = ", ".join([f'"{asset}"' for asset in asset_selection])

    code = f'''"""
{description}
"""
from dagster import define_asset_job, AssetSelection

# Job definition for {job_name}
{job_name} = define_asset_job(
    name="{job_name}",
    description="""{description}""",
    selection=AssetSelection.keys({asset_keys}),
)
'''
    return code


def generate_schedule_code(
    schedule_name: str,
    job_name: str,
    cron_schedule: str,
    description: str
) -> str:
    """Generate Dagster Schedule code."""
    code = f'''"""
Schedule for {job_name}
"""
from dagster import ScheduleDefinition
from .job import {job_name}

# Schedule definition for {schedule_name}
{schedule_name} = ScheduleDefinition(
    name="{schedule_name}",
    job={job_name},
    cron_schedule="{cron_schedule}",
    description="""{description}""",
)
'''
    return code


@router.post("/create/{project_id}", dependencies=[Depends(local_only)])
async def create_pipeline(
    project_id: str,
    pipeline: PipelineCreateRequest
) -> PipelineResponse:
    """
    Create a new pipeline (Job + optional Schedule/Sensor).

    Args:
        project_id: Project ID
        pipeline: Pipeline configuration

    Returns:
        Pipeline details with generated files
    """
    try:
        # Get project path
        project_file = (settings.projects_dir / f"{project_id}.json").resolve()
        if not project_file.exists():
            raise HTTPException(status_code=404, detail=f"Project {project_id} not found")

        # Read project metadata
        with open(project_file, 'r') as f:
            project_data = json.load(f)

        directory_name = project_data.get("directory_name", project_id)
        project_path = (settings.projects_dir / directory_name).resolve()

        if not project_path.exists():
            raise HTTPException(status_code=404, detail="Project directory not found")

        # Detect project structure and find defs directory
        # Check for src layout first
        module_name = _root_module(project_path, directory_name)
        src_module_dir = project_path / "src" / module_name
        if src_module_dir.exists():
            # Src layout
            defs_dir = src_module_dir / "defs"
            project_module = module_name
        else:
            # Non-src layout - module is directly in project
            module_dir = project_path / directory_name
            if module_dir.exists():
                defs_dir = module_dir / "defs"
                project_module = directory_name
            else:
                # Fallback to flat layout
                defs_dir = project_path / "defs"
                project_module = directory_name

        if not defs_dir.exists():
            raise HTTPException(
                status_code=500,
                detail=f"Could not find defs directory. Checked: {defs_dir}"
            )

        # Create pipelines component directory
        pipeline_dir = defs_dir / "pipelines" / pipeline.name
        pipeline_dir.mkdir(parents=True, exist_ok=True)

        files_created = []

        # Generate defs.yaml with asset references, job, and optional schedule/sensor
        defs_yaml_content = generate_defs_yaml(
            pipeline_name=pipeline.name,
            description=pipeline.description,
            asset_selection=pipeline.asset_selection,
            project_module=project_module,
            trigger_type=pipeline.trigger_type,
            cron_schedule=pipeline.cron_schedule,
            sensor_config=pipeline.sensor_config
        )

        defs_yaml_file = pipeline_dir / "defs.yaml"
        defs_yaml_file.write_text(defs_yaml_content)
        files_created.append(str(defs_yaml_file.relative_to(project_path)))

        # Only a primitive sensor kind with no community equivalent still needs Designer's own components.
        if uses_designer_components(pipeline.trigger_type, pipeline.sensor_config):
            from ..services.project_service import project_service as _ps
            _proj = _ps.get_project(project_id)
            if _proj:
                _ps._copy_component_classes_to_project(_proj)

        return PipelineResponse(
            id=f"pipeline_{pipeline.name}",
            name=pipeline.name,
            description=pipeline.description,
            asset_selection=pipeline.asset_selection,
            trigger_type=pipeline.trigger_type,
            cron_schedule=pipeline.cron_schedule,
            files_created=files_created
        )

    except HTTPException:
        raise
    except Exception as e:
        import traceback
        print(f"[ERROR] Failed to create pipeline: {str(e)}")
        print(traceback.format_exc())
        raise HTTPException(
            status_code=500,
            detail=f"Failed to create pipeline: {str(e)}"
        )


@router.get("/details/{project_id}/{pipeline_name}")
async def get_pipeline_details(project_id: str, pipeline_name: str):
    """
    Get detailed information about a specific pipeline.

    Args:
        project_id: Project ID
        pipeline_name: Pipeline name

    Returns:
        Pipeline details including asset selection and triggers
    """
    try:
        # Get project path
        project_file = (settings.projects_dir / f"{project_id}.json").resolve()
        if not project_file.exists():
            raise HTTPException(status_code=404, detail=f"Project {project_id} not found")

        # Read project metadata
        with open(project_file, 'r') as f:
            project_data = json.load(f)

        directory_name = project_data.get("directory_name", project_id)
        project_path = (settings.projects_dir / directory_name).resolve()

        if not project_path.exists():
            raise HTTPException(status_code=404, detail="Project directory not found")

        # Detect project structure and find defs directory
        module_name = _root_module(project_path, directory_name)
        src_module_dir = project_path / "src" / module_name
        if src_module_dir.exists():
            defs_dir = src_module_dir / "defs"
        else:
            module_dir = project_path / directory_name
            if module_dir.exists():
                defs_dir = module_dir / "defs"
            else:
                defs_dir = project_path / "defs"

        # Find the pipeline folder
        pipeline_dir = defs_dir / "pipelines" / pipeline_name
        if not pipeline_dir.exists():
            raise HTTPException(status_code=404, detail=f"Pipeline {pipeline_name} not found")

        defs_yaml_file = pipeline_dir / "defs.yaml"
        if not defs_yaml_file.exists():
            raise HTTPException(status_code=404, detail=f"Pipeline defs.yaml not found")

        # Parse the defs.yaml to extract asset_selection and trigger info
        import yaml
        content = defs_yaml_file.read_text()

        # Split by --- to get individual components
        yaml_docs = content.split('---\n')

        asset_selection = []
        trigger_type = "manual"
        cron_schedule = None
        description = ""

        for doc in yaml_docs:
            if not doc.strip():
                continue

            try:
                component = yaml.safe_load(doc)
                if not component:
                    continue

                # Check if this is a JobComponent
                if 'JobComponent' in component.get('type', ''):
                    attrs = component.get('attributes', {})
                    asset_selection = attrs.get('asset_keys') or attrs.get('asset_selection', [])
                    description = attrs.get('description', '')

                # Check if this is a ScheduleComponent
                elif 'ScheduleComponent' in component.get('type', ''):
                    trigger_type = "schedule"
                    attrs = component.get('attributes', {})
                    cron_schedule = attrs.get('cron_expression', '')
                    # A CronScheduleComponent defines its own job, so the selection lives on it.
                    if not asset_selection:
                        asset_selection = attrs.get('asset_keys') or attrs.get('asset_selection', [])

                # Check if this is a SensorComponent
                elif 'SensorComponent' in component.get('type', ''):
                    trigger_type = "sensor"
            except Exception as e:
                print(f"Error parsing YAML doc: {e}")
                continue

        return {
            "project_id": project_id,
            "name": pipeline_name,
            "description": description,
            "asset_selection": asset_selection,
            "trigger_type": trigger_type,
            "cron_schedule": cron_schedule,
        }

    except HTTPException:
        raise
    except Exception as e:
        import traceback
        print(f"[ERROR] Failed to get pipeline details: {str(e)}")
        print(traceback.format_exc())
        raise HTTPException(
            status_code=500,
            detail=f"Failed to get pipeline details: {str(e)}"
        )


@router.get("/sensor-types/{project_id}")
async def list_sensor_types(project_id: str):
    """
    List all available sensor component types.

    Returns primitive sensor types plus any installed sensor components in the project.
    """
    # Start with primitive sensor types (always available)
    sensor_types = [
        {
            "id": "primitive_file",
            "name": "File Monitor (Primitive)",
            "description": "Monitor file paths and trigger when files exist/change",
            "type": "primitive",
            "sensor_type": "file",
            "config_schema": {
                "file_path": {"type": "string", "required": True, "description": "File path to monitor"}
            }
        },
        {
            "id": "primitive_run_status",
            "name": "Run Status Monitor (Primitive)",
            "description": "Monitor another job and trigger when it completes with a specific status",
            "type": "primitive",
            "sensor_type": "run_status",
            "config_schema": {
                "monitored_job_name": {"type": "string", "required": True, "description": "Job name to monitor"},
                "run_status": {"type": "select", "required": True, "options": ["SUCCESS", "FAILURE", "CANCELED"], "description": "Status to trigger on"}
            }
        },
        {
            "id": "primitive_custom",
            "name": "Custom Sensor (Primitive)",
            "description": "Custom sensor logic - customize code after creation",
            "type": "primitive",
            "sensor_type": "custom",
            "config_schema": {}
        },
        {
            "id": "s3",
            "name": "S3 Bucket Monitor",
            "description": "Monitor S3 buckets for new files and trigger jobs",
            "type": "primitive",
            "sensor_type": "s3",
            "config_schema": {
                "bucket_name": {"type": "string", "required": True, "description": "S3 bucket name"},
                "prefix": {"type": "string", "required": False, "description": "Key prefix to filter (optional)"},
                "pattern": {"type": "string", "required": False, "description": "Regex pattern to match keys (optional)"},
                "aws_region": {"type": "string", "required": False, "description": "AWS region (optional)"}
            }
        },
        {
            "id": "email",
            "name": "Email Monitor",
            "description": "Monitor email inbox and trigger jobs based on incoming emails",
            "type": "primitive",
            "sensor_type": "email",
            "config_schema": {
                "imap_host": {"type": "string", "required": True, "description": "IMAP server host"},
                "imap_port": {"type": "string", "required": False, "description": "IMAP port (default: 993)"},
                "email_user": {"type": "string", "required": True, "description": "Email username"},
                "email_password": {"type": "string", "required": True, "description": "Email password"},
                "subject_pattern": {"type": "string", "required": False, "description": "Subject regex pattern (optional)"}
            }
        },
        {
            "id": "filesystem",
            "name": "Filesystem Monitor",
            "description": "Monitor directories for new files with advanced options",
            "type": "primitive",
            "sensor_type": "filesystem",
            "config_schema": {
                "directory_path": {"type": "string", "required": True, "description": "Directory path to monitor"},
                "file_pattern": {"type": "string", "required": False, "description": "Regex pattern to match files (optional)"},
                "recursive": {"type": "select", "required": False, "options": ["true", "false"], "description": "Monitor subdirectories (optional)"}
            }
        },
        {
            "id": "database",
            "name": "Database Monitor",
            "description": "Monitor database tables for new rows and trigger jobs",
            "type": "primitive",
            "sensor_type": "database",
            "config_schema": {
                "connection_string": {"type": "string", "required": True, "description": "Database connection string"},
                "table_name": {"type": "string", "required": True, "description": "Table name to monitor"},
                "timestamp_column": {"type": "string", "required": True, "description": "Timestamp column for tracking"},
                "query_condition": {"type": "string", "required": False, "description": "WHERE clause condition (optional)"}
            }
        },
        {
            "id": "webhook",
            "name": "Webhook Sensor",
            "description": "Trigger jobs via HTTP webhooks with authentication",
            "type": "primitive",
            "sensor_type": "webhook",
            "config_schema": {
                "webhook_path": {"type": "string", "required": True, "description": "Webhook URL path (e.g., /webhooks/my-sensor)"},
                "auth_token": {"type": "string", "required": False, "description": "Authentication token (optional)"}
            }
        }
    ]

    # Add installed sensor components from the project
    try:
        from pathlib import Path
        import yaml
        from app.services.project_service import project_service

        project = project_service.get_project(project_id)
        if project:
            project_dir = project_service._get_project_dir(project)
            project_name_sanitized = project.name.replace(" ", "_").replace("-", "_")

            # Check for components directory (both flat and src layouts)
            flat_components_dir = project_dir / project_name_sanitized / "components"
            src_components_dir = project_dir / "src" / project_name_sanitized / "components"

            components_dir = None
            if flat_components_dir.exists():
                components_dir = flat_components_dir
            elif src_components_dir.exists():
                components_dir = src_components_dir

            if components_dir and components_dir.exists():
                # Scan for installed sensor components
                for item in components_dir.iterdir():
                    if item.is_dir() and not item.name.startswith('_') and not item.name.startswith('.'):
                        manifest_file = item / "manifest.yaml"
                        if manifest_file.exists():
                            try:
                                with open(manifest_file, 'r') as f:
                                    manifest_data = yaml.safe_load(f)

                                # Check if this is a sensor component
                                category = manifest_data.get('category', '')
                                component_type = manifest_data.get('component_type', '')

                                if category == 'sensors' or 'sensor' in component_type.lower():
                                    # Load schema if available
                                    schema_file = item / "schema.json"
                                    config_schema = {}
                                    if schema_file.exists():
                                        import json
                                        with open(schema_file, 'r') as f:
                                            schema_data = json.load(f)
                                            # Convert JSON schema to our config_schema format
                                            properties = schema_data.get('properties', {})
                                            for prop_name, prop_def in properties.items():
                                                config_schema[prop_name] = {
                                                    "type": prop_def.get("type", "string"),
                                                    "required": prop_name in schema_data.get('required', []),
                                                    "description": prop_def.get("description", "")
                                                }

                                    sensor_types.append({
                                        "id": item.name,
                                        "name": manifest_data.get('name', item.name.replace('_', ' ').title()),
                                        "description": manifest_data.get('description', ''),
                                        "type": "component",
                                        "sensor_type": item.name,
                                        "component_type": component_type,
                                        "config_schema": config_schema
                                    })
                            except Exception as e:
                                print(f"Warning: Could not read sensor manifest for {item.name}: {e}")
    except Exception as e:
        print(f"Error loading installed sensor components: {e}")

    return {
        "sensor_types": sensor_types
    }


@router.get("/list/{project_id}")
async def list_pipelines(project_id: str):
    """
    List all pipelines in a project.

    This returns jobs that were created through the pipeline builder.

    Args:
        project_id: Project ID

    Returns:
        List of pipelines
    """
    cloud_project = project_service.get_project(project_id)
    if cloud_project and getattr(cloud_project, "is_dagster_plus", False):
        jobs = await _list_cloud_jobs(cloud_project)
        return {"project_id": project_id, "pipelines": jobs, "total": len(jobs)}

    try:
        # Get project path
        project_file = (settings.projects_dir / f"{project_id}.json").resolve()
        if not project_file.exists():
            raise HTTPException(status_code=404, detail=f"Project {project_id} not found")

        # Read project metadata
        with open(project_file, 'r') as f:
            project_data = json.load(f)

        directory_name = project_data.get("directory_name", project_id)
        project_path = (settings.projects_dir / directory_name).resolve()

        if not project_path.exists():
            raise HTTPException(status_code=404, detail="Project directory not found")

        # Detect project structure and find defs directory
        module_name = _root_module(project_path, directory_name)
        src_module_dir = project_path / "src" / module_name
        if src_module_dir.exists():
            defs_dir = src_module_dir / "defs"
        else:
            module_dir = project_path / directory_name
            if module_dir.exists():
                defs_dir = module_dir / "defs"
            else:
                defs_dir = project_path / "defs"

        pipelines = []

        # Check new component-based pipelines directory
        pipelines_dir = defs_dir / "pipelines"
        if pipelines_dir.exists():
            for pipeline_folder in pipelines_dir.iterdir():
                if not pipeline_folder.is_dir():
                    continue

                # Look for defs.yaml in the pipeline folder
                defs_yaml_file = pipeline_folder / "defs.yaml"
                if defs_yaml_file.exists():
                    content = defs_yaml_file.read_text()
                    job_name = pipeline_folder.name

                    # Extract description from JobComponent in YAML
                    description = ""
                    if 'description:' in content:
                        # Simple extraction - look for description after JobComponent
                        lines = content.split('\n')
                        for i, line in enumerate(lines):
                            if 'description:' in line and 'JobComponent' in content:
                                # Extract the description value
                                desc_line = line.split('description:', 1)[1].strip()
                                description = desc_line.strip('"').strip("'")
                                break

                    pipelines.append({
                        "id": f"pipeline_{job_name}",
                        "name": job_name,
                        "description": description,
                        "folder": str(pipeline_folder.relative_to(project_path))
                    })

        # Also check legacy jobs directory for backwards compatibility
        jobs_dir = defs_dir / "jobs"
        if jobs_dir.exists():
            for job_file in jobs_dir.glob("*.py"):
                if job_file.name == "__init__.py":
                    continue

                content = job_file.read_text()
                job_name = job_file.stem

                # Extract description (simple parsing)
                description = ""
                if 'description="""' in content:
                    start = content.index('description="""') + len('description="""')
                    end = content.index('"""', start)
                    description = content[start:end].strip()

                pipelines.append({
                    "id": f"pipeline_{job_name}",
                    "name": job_name,
                    "description": description,
                    "file": str(job_file.relative_to(project_path))
                })

        return {
            "project_id": project_id,
            "pipelines": pipelines,
            "total": len(pipelines)
        }

    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(
            status_code=500,
            detail=f"Failed to list pipelines: {str(e)}"
        )


class LaunchJobRequest(BaseModel):
    """Request to launch a job."""
    config: dict | None = None  # Run config (ops, resources, execution, loggers)
    tags: dict[str, str] | None = None  # Run tags
    # Only meaningful for Dagster+ (cloud) jobs -- a bare job name alone
    # doesn't uniquely identify one there the way it does locally (a
    # deployment can have several code locations each with a job of the
    # same name). See CloudJob.id's "location::name" shape in the list
    # endpoint above, which the frontend splits back apart to fill these in.
    location_name: str | None = None
    repository_name: str | None = None
    # Required when the job's own assets are partitioned -- confirmed
    # live: running e.g. a CronScheduleComponent-backed job manually with
    # no partition fails with DagsterInvariantViolationError (the asset's
    # compute function reads context.partition_key_range, which only
    # exists when a partition was specified). `dg launch --job ... `
    # accepts the exact same --partition/--partition-range flags it does
    # for --assets (confirmed by reading dagster_dg_cli's launch.py
    # directly), so this just threads the same option through for jobs.
    partition: str | None = None
    partition_range: dict[str, str] | None = None  # {"start": ..., "end": ...}


class LaunchJobResponse(BaseModel):
    """Response from launching a job."""
    success: bool
    message: str
    stdout: str
    stderr: str
    launch_id: str | None = None


# How runs started in the background are doing, the newest 100: {state: running | ok | failed, started, stdout, stderr}.
_launches: dict[str, dict[str, Any]] = {}


@router.get("/{project_id}/launches/{launch_id}")
async def launch_state(project_id: str, launch_id: str) -> dict[str, Any]:
    """How a run started in the background is doing, so that one that never gets going doesn't fail without a word."""
    found = _launches.get(launch_id)
    if not found or found["project_id"] != project_id:
        raise HTTPException(status_code=404, detail="That run isn't known any more.")
    return found


@router.post("/{project_id}/{job_name}/launch", response_model=LaunchJobResponse)
async def launch_job(project_id: str, job_name: str, request: LaunchJobRequest, background_tasks: BackgroundTasks):
    """Launch a job using dg launch command.

    Fire-and-forget for local projects, matching launch_backfill's own
    reasoning (see its docstring): a `dg launch` call on this project's
    catalog takes ~20s+ even in the ordinary case, confirmed live as
    exactly this endpoint sitting there with no feedback until the whole
    run finished -- "it is working!!! ... it sits there for a while,
    like its just waiting for the job to finish rather than start". The
    real work now runs in a BackgroundTask after this response is
    already sent; its result is only observable via the Runs page.
    Cloud (Dagster+) stays synchronous -- it's a GraphQL mutation, not a
    cold local subprocess, so there's nothing slow to hide it from.
    """
    from app.services.project_service import project_service

    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")

    if getattr(project, "is_dagster_plus", False):
        location, repository = request.location_name, request.repository_name
        if not location or not repository:  # a page that only knows the job's name, and maybe which project it is in
            found = [j for j in await _list_cloud_jobs(project) if j["name"] == job_name and location in (None, j["location_name"])]
            if not found:
                raise HTTPException(status_code=404, detail=f"Dagster+ doesn't know a pipeline called {job_name}. It may have been renamed or removed.")
            if len(found) > 1:
                raise HTTPException(status_code=409, detail=f"{len(found)} projects there have a pipeline called {job_name}, so it isn't clear which one to run.")
            location, repository = found[0]["location_name"], found[0]["repository_name"]
        tags = {**(request.tags or {}), **({"dagster/partition": request.partition} if request.partition else {})}
        run_id = await _launch_cloud_job(project, location, repository, job_name, request.config, tags)
        return LaunchJobResponse(success=True, message=f"Launched run {run_id}", stdout="", stderr="")

    # Get project path. This used to hand-reconstruct the directory name
    # from the project's display name and a short id prefix, then resolve
    # it against a RELATIVE "./projects" path -- which is the backend's
    # own cwd, never where real projects actually live (~/Library/
    # Application Support/.../projects/, confirmed live: this guaranteed
    # a 404 for every project, every call, since the guessed relative
    # path could never exist). Every other endpoint in this codebase
    # already uses this real, established helper instead.
    project_path = project_service._get_project_dir(project)
    if not project_path.exists():
        raise HTTPException(status_code=404, detail=f"Project directory not found: {project_path}")

    venv_dg = venv_bin_path(project_path / ".venv", "dg")
    if not venv_dg.exists():
        raise HTTPException(
            status_code=500,
            detail="Project virtual environment not found. Please ensure the project was created successfully."
        )

    import uuid
    launch_id = uuid.uuid4().hex
    for old in list(_launches)[:-99]:
        _launches.pop(old, None)
    _launches[launch_id] = {"project_id": project_id, "state": "running", "started": False, "stdout": "", "stderr": ""}
    background_tasks.add_task(_run_job_launch_in_background, project_id, project_path, job_name, request, _launches[launch_id])
    return LaunchJobResponse(
        success=True,
        message="Job launched -- check the Runs page for progress.",
        stdout="",
        stderr="",
        launch_id=launch_id,
    )


async def _run_job_launch_in_background(project_id: str, project_path: Path, job_name: str, request: LaunchJobRequest, state: dict[str, Any]) -> None:
    """The actual job-launch work -- see launch_job's own docstring for
    why this runs as a BackgroundTask instead of being awaited inline."""
    import asyncio
    import subprocess

    config_file_path = None
    try:
        # Build dg launch command using project's venv. venv_dg's own
        # existence was already checked in launch_job before this task was
        # even scheduled.
        venv_dg = venv_bin_path(project_path / ".venv", "dg")

        # Build the command - use absolute path to dg binary
        cmd = [str(venv_dg.absolute()), "launch", "--job", job_name]
        if request.partition:
            cmd.extend(["--partition", request.partition])
        elif request.partition_range:
            start = request.partition_range.get("start")
            end = request.partition_range.get("end")
            if start and end:
                cmd.extend(["--partition-range", f"{start}...{end}"])

        from ..services import quick_runs

        config = await asyncio.to_thread(quick_runs.job_config, project_service.get_project(project_id), project_path, job_name, request.config)
        if config:
            import yaml
            import tempfile
            # Write config to temporary YAML file
            config_file = tempfile.NamedTemporaryFile(mode='w', suffix='.yaml', delete=False, dir=str(project_path))
            config_file_path = config_file.name
            yaml.dump(config, config_file)
            config_file.close()
            cmd.extend(["--config", config_file_path])

        # dg launch has no option for tags, so a small script around it adds them (as materialize_assets does, also for dbt).
        from .projects import has_dbt

        if request.tags or has_dbt(project_service.get_project(project_id)):
            venv_python = venv_bin_path(project_path / ".venv", "python")
            cmd[:1] = [str(venv_python.absolute()), str(Path(__file__).parents[2] / "scripts" / "launch_with_tags.py")]

        print(f"[launch_job] Running command: {' '.join(cmd)}")
        print(f"[launch_job] Working directory: {project_path}")

        # Set up environment to use project's venv (use absolute paths)
        from ..core.uv_binary import project_subprocess_env
        project_path_abs = project_path.absolute()
        env = project_subprocess_env(project_path_abs, fast_load=True)
        if request.tags:
            env["DESIGNER_RUN_TAGS"] = json.dumps(request.tags)

        # Same DAGSTER_HOME pinning materialize_assets/launch_backfill use
        # for their own `dg launch` calls -- without it, this job's run
        # goes into `dg`'s default/ephemeral instance location instead of
        # the project's real, persistent one, making it invisible to the
        # Runs page (same bug class those two had, fixed earlier this
        # session; this third subprocess-launching endpoint had never
        # gotten the same fix since this whole code path was unreachable
        # until the project-path bug above was fixed).
        dagster_home = project_path_abs / ".designer_dagster_home"
        dagster_home.mkdir(exist_ok=True)
        env["DAGSTER_HOME"] = str(dagster_home)
        from ..services.dagster_home_repair import repair_alembic_heads

        repair_alembic_heads(project_path_abs)

        print(f"[launch_job] Using venv: {project_path_abs / '.venv'}")

        # Serialize against any other BACKEND-initiated subprocess call
        # loading this same project's defs (asset preview, partition
        # info, ...) -- a state-backed dbt component's manifest refresh
        # writes to a shared on-disk cache (.local_defs_state), and this
        # endpoint was the one subprocess-launching call site in the file
        # that never took this lock.
        from ..services.asset_introspection_service import get_project_defs_lock

        # This lock alone doesn't fully solve it, though: confirmed live,
        # TWICE, that the same "Did not find dbt_project.yml at expected
        # path .../local_defs_state/.../project/dbt_project.yml" error
        # happens even with the lock held, because the thing actually
        # racing this read isn't another backend call at all -- it's the
        # project's own auto-started `dg dev` process (a separate, already-
        # running OS process this backend's in-process lock has no way to
        # coordinate with), regenerating that same staged directory on its
        # own schedule. Both times, retrying the exact same call
        # immediately after succeeded with no other change, confirming
        # this is a real but transient race, not a permanent failure --
        # so retry once automatically rather than surfacing a scary
        # traceback for something that fixes itself a moment later.
        _TRANSIENT_DEFS_STATE_MARKERS = ("local_defs_state", "dbt_project.yml")

        async def _run_launch():
            async with get_project_defs_lock(project_id):
                # Run command off the event loop -- same reasoning as the
                # materialize endpoint's identical fix: a job can
                # legitimately run for minutes, and a direct blocking call
                # here would freeze every other request against this
                # backend for that whole time.
                return await asyncio.to_thread(
                    subprocess.run,
                    cmd,
                    cwd=str(project_path),
                    env=env,
                    capture_output=True,
                    text=True, encoding="utf-8", errors="replace",
                    timeout=RUN_LIMIT,
                    **isolated_console_kwargs(),
                )

        result = await _run_launch()
        if result.returncode != 0 and all(m in result.stderr for m in _TRANSIENT_DEFS_STATE_MARKERS):
            print("[launch_job] Hit the known local_defs_state race -- retrying once", flush=True)
            result = await _run_launch()

        # A SEPARATE local_defs_state failure mode from the race above: git
        # packfiles staged into .local_defs_state/<id>/ are read-only (mode
        # 444), so once a staged copy exists, a later re-copy over it can't
        # overwrite those files in place -- shutil.Error/PermissionError
        # ("Permission denied") naming a path under local_defs_state.
        # Confirmed live (see validate_project's identical fix). A bare
        # retry does NOT fix this one (the stale read-only file is still
        # there blocking the next attempt too) -- the stale subtree has to
        # be deleted first.
        if result.returncode != 0 and "local_defs_state" in result.stderr and (
            "Permission denied" in result.stderr or "shutil.Error" in result.stderr
        ):
            import re as _re
            import shutil as _shutil
            # Extract via quote delimiters, not a path-segment regex -- see
            # validate_project's identical fix for why (a space in this
            # machine's own install path breaks a `[^\s]+`-per-segment
            # pattern).
            stale_dirs = set()
            for _p in _re.findall(r"'([^']*\.local_defs_state[^']*)'", result.stderr):
                _idx = _p.find(".local_defs_state/")
                if _idx == -1:
                    continue
                _start = _idx + len(".local_defs_state/")
                _seg = _p[_start:].split("/", 1)[0]
                stale_dirs.add(_p[:_start] + _seg)
            stale_dirs = sorted(stale_dirs)
            if stale_dirs:
                print(f"[launch_job] stale .local_defs_state cache detected -- clearing {stale_dirs} and retrying", flush=True)
                for d in stale_dirs:
                    _shutil.rmtree(d, ignore_errors=True)
                result = await _run_launch()

        print(f"[launch_job] Return code: {result.returncode}")
        print(f"[launch_job] stdout: {result.stdout[:500]}")  # First 500 chars
        print(f"[launch_job] stderr: {result.stderr[:500]}")  # First 500 chars

        success = result.returncode == 0
        print(f"[launch_job] project={project_id} job={job_name} success={success}", flush=True)
        # Once there is a run, the Runs page and the notifications tell how it went.
        state.update(state="ok" if success else "failed", stdout=result.stdout[-6000:], stderr=result.stderr[-6000:],
                     started=bool(re.search(r"RUN_START|RUN_FAILURE|Started execution of run", result.stdout + result.stderr)))

        # Clean up temporary config file
        if config_file_path:
            try:
                import os
                os.unlink(config_file_path)
            except Exception as e:
                print(f"[launch_job] Warning: Failed to delete temp config file: {e}")

    except subprocess.TimeoutExpired:
        print(f"[launch_job] project={project_id} job={job_name} was still running after {RUN_LIMIT // 3600} hours", flush=True)
        state.update(state="failed", started=True)
        if config_file_path:
            try:
                import os
                os.unlink(config_file_path)
            except Exception:
                pass
    except Exception as e:
        print(f"[launch_job] project={project_id} job={job_name} error: {e}", flush=True)
        state.update(state="failed", stderr=str(e))
        if config_file_path:
            try:
                import os
                os.unlink(config_file_path)
            except Exception:
                pass
