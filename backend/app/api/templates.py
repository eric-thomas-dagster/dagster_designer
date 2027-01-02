"""API endpoints for template operations."""

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel
from typing import Any, Literal

from app.services.template_service import TemplateService, PrimitiveType
from app.services.partition_validation import validate_partition_compatibility, get_partition_summary
from app.models.partition import PartitionConfig
from app.core.uv_binary import venv_bin_path
from ..services.dagster_plus_token import project_token as project_dagster_plus_token
from ..services.local_only import local_only

router = APIRouter(prefix="/templates", tags=["templates"])
template_service = TemplateService()


class PythonAssetRequest(BaseModel):
    """Request to generate a Python asset."""

    asset_name: str
    group_name: str = ""
    description: str = ""
    compute_kind: str = "python"
    code: str = ""
    deps: list[str] = []
    owners: list[str] = []
    tags: dict[str, str] = {}


class SQLAssetRequest(BaseModel):
    """Request to generate a SQL asset."""

    asset_name: str
    query: str
    group_name: str = ""
    description: str = ""
    io_manager_key: str = "db_io_manager"
    deps: list[str] = []


class ScheduleRequest(BaseModel):
    """Request to generate a schedule."""

    schedule_name: str
    cron_expression: str
    job_name: str = ""
    asset_selection: list[str] | None = None
    description: str = ""
    timezone: str = "UTC"


class JobRequest(BaseModel):
    """Request to generate a job."""

    job_name: str
    asset_selection: list[str]
    description: str = ""
    tags: dict[str, str] = {}
    project_id: str | None = None  # Optional for validation


class SensorRequest(BaseModel):
    """Request to generate a sensor."""
    model_config = {"extra": "allow"}  # Allow extra fields for community sensors

    sensor_name: str
    sensor_type: str  # Changed from Literal to accept community sensor IDs
    job_name: str
    description: str = ""
    file_path: str = ""
    minimum_interval_seconds: int = 30
    # S3 sensor params
    bucket_name: str = ""
    prefix: str = ""
    pattern: str = ""
    aws_region: str = ""
    since_key: str = ""
    # Email sensor params
    imap_host: str = ""
    imap_port: int = 993
    email_user: str = ""
    email_password: str = ""
    mailbox: str = "INBOX"
    subject_pattern: str = ""
    from_pattern: str = ""
    mark_as_read: bool = True
    # Filesystem sensor params
    directory_path: str = ""
    file_pattern: str = "*"
    recursive: bool = False
    move_after_processing: bool = False
    archive_directory: str = ""
    # Database sensor params
    connection_string: str = ""
    table_name: str = ""
    timestamp_column: str = ""
    query_condition: str = ""
    batch_size: int = 100
    # Webhook sensor params
    webhook_path: str = ""
    auth_token: str = ""
    validate_signature: bool = False
    signature_header: str = "X-Hub-Signature-256"
    secret_key: str = ""


class AssetCheckRequest(BaseModel):
    """Request to generate an asset check."""

    check_name: str
    asset_name: str
    check_type: Literal["row_count", "freshness", "schema", "custom"]
    description: str = ""
    threshold: int | None = None
    max_age_hours: int | None = None


class FreshnessPolicyRequest(BaseModel):
    """Request to generate a freshness policy."""

    policy_name: str
    description: str = ""
    maximum_lag_minutes: int = 60
    maximum_lag_env_var: str = ""
    cron_schedule: str = ""
    cron_env_var: str = ""


class IOManagerRequest(BaseModel):
    """Request to generate an IO manager."""

    io_manager_name: str
    io_manager_type: Literal[
        "filesystem", "duckdb", "duckdb_pandas", "duckdb_polars", "duckdb_pyspark",
        "snowflake", "snowflake_pandas", "snowflake_polars", "snowflake_pyspark",
        "polars", "deltalake", "deltalake_pandas", "deltalake_polars",
        "iceberg", "custom"
    ]
    description: str = ""
    base_path: str = ""
    database_path: str = ""
    account: str = ""
    user: str = ""
    password: str = ""
    database: str = ""
    schema: str = ""
    warehouse: str = ""
    table_path: str = ""
    config_params: dict[str, str] = {}


class ResourceRequest(BaseModel):
    """Request to generate a resource."""

    resource_name: str
    resource_type: Literal[
        "database", "api_client",
        "airbyte", "fivetran", "census", "hightouch",
        "databricks", "snowflake_resource",
        "aws_s3", "aws_athena", "gcp_bigquery", "gcp_gcs", "azure_blob",
        "dbt", "sling",
        "custom"
    ]
    description: str = ""
    connection_string: str = ""
    api_key: str = ""
    api_url: str = ""
    account_id: str = ""
    region: str = ""
    project_id: str = ""
    workspace_id: str = ""
    host: str = ""
    token: str = ""
    config_params: dict[str, str] = {}


class TemplatePreviewRequest(BaseModel):
    """Request to preview a template."""

    primitive_type: PrimitiveType
    params: dict[str, Any]


class SaveTemplateRequest(BaseModel):
    """Request to save a template to a project."""

    project_id: str
    primitive_type: PrimitiveType
    name: str
    code: str


@router.post("/preview")
async def preview_template(request: TemplatePreviewRequest):
    """
    Preview a template without saving it.

    Args:
        request: Template preview request

    Returns:
        Generated code
    """
    try:
        code = template_service.get_template_preview(
            request.primitive_type, request.params
        )
        return {"code": code, "primitive_type": request.primitive_type}
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except Exception as e:
        raise HTTPException(
            status_code=500, detail=f"Failed to generate template: {str(e)}"
        )


@router.post("/python-asset")
async def generate_python_asset(request: PythonAssetRequest):
    """
    Generate a Python asset template.

    Args:
        request: Python asset parameters

    Returns:
        Generated Python code
    """
    try:
        code = template_service.generate_python_asset(
            asset_name=request.asset_name,
            group_name=request.group_name,
            description=request.description,
            compute_kind=request.compute_kind,
            code=request.code,
            deps=request.deps,
            owners=request.owners,
            tags=request.tags,
        )
        return {"code": code, "asset_name": request.asset_name}
    except Exception as e:
        raise HTTPException(
            status_code=500, detail=f"Failed to generate Python asset: {str(e)}"
        )


@router.post("/sql-asset")
async def generate_sql_asset(request: SQLAssetRequest):
    """
    Generate a SQL asset template.

    Args:
        request: SQL asset parameters

    Returns:
        Generated Python code
    """
    try:
        code = template_service.generate_sql_asset(
            asset_name=request.asset_name,
            query=request.query,
            group_name=request.group_name,
            description=request.description,
            io_manager_key=request.io_manager_key,
            deps=request.deps,
        )
        return {"code": code, "asset_name": request.asset_name}
    except Exception as e:
        raise HTTPException(
            status_code=500, detail=f"Failed to generate SQL asset: {str(e)}"
        )


@router.post("/schedule")
async def generate_schedule(request: ScheduleRequest):
    """
    Generate a schedule template.

    Args:
        request: Schedule parameters

    Returns:
        Generated Python code
    """
    try:
        code = template_service.generate_schedule(
            schedule_name=request.schedule_name,
            cron_expression=request.cron_expression,
            job_name=request.job_name,
            asset_selection=request.asset_selection,
            description=request.description,
            timezone=request.timezone,
        )
        return {"code": code, "schedule_name": request.schedule_name}
    except Exception as e:
        raise HTTPException(
            status_code=500, detail=f"Failed to generate schedule: {str(e)}"
        )


@router.post("/job")
async def generate_job(request: JobRequest):
    """
    Generate a job template.

    Validates that all partitioned assets in the job have compatible partition definitions.
    According to Dagster requirements, all partitioned assets in a job must have the same
    partition definition.

    Args:
        request: Job parameters

    Returns:
        Generated Python code
    """
    try:
        # Validate partition compatibility if project_id provided
        if request.project_id and request.asset_selection:
            from app.services.project_service import project_service

            project = project_service.get_project(request.project_id)
            if project and project.graph and project.graph.nodes:
                # Extract partition configs for selected assets
                partition_configs = []
                asset_partition_info = []

                for asset_key in request.asset_selection:
                    # Find the node for this asset
                    node = next(
                        (
                            n
                            for n in project.graph.nodes
                            if n.node_kind == "asset"
                            and (n.data.get("asset_key") == asset_key or n.id == asset_key)
                        ),
                        None,
                    )

                    if node and node.data.get("partition_config"):
                        config = PartitionConfig(**node.data["partition_config"])
                        partition_configs.append(config)
                        asset_partition_info.append({
                            "asset_key": asset_key,
                            "partition_summary": get_partition_summary(config),
                        })

                # Validate compatibility
                is_compatible, issues = validate_partition_compatibility(partition_configs)

                if not is_compatible:
                    # Build detailed error message
                    error_details = {
                        "error": "Incompatible partition definitions",
                        "message": "Dagster requires that all partitioned assets in a job must have the same partition definition.",
                        "issues": issues,
                        "assets": asset_partition_info,
                    }
                    raise HTTPException(status_code=400, detail=error_details)

        # Generate the job code
        code = template_service.generate_job(
            job_name=request.job_name,
            asset_selection=request.asset_selection,
            description=request.description,
            tags=request.tags,
        )
        return {"code": code, "job_name": request.job_name}
    except HTTPException:
        # Re-raise HTTP exceptions (including our validation error)
        raise
    except Exception as e:
        raise HTTPException(
            status_code=500, detail=f"Failed to generate job: {str(e)}"
        )


@router.post("/sensor")
async def generate_sensor(request: SensorRequest):
    """
    Generate a sensor template.

    Args:
        request: Sensor parameters

    Returns:
        Generated Python code
    """
    try:
        # Get all fields from request, including extra fields for community sensors
        request_dict = request.model_dump()

        code = template_service.generate_sensor(
            sensor_name=request.sensor_name,
            sensor_type=request.sensor_type,
            job_name=request.job_name,
            description=request.description,
            file_path=request.file_path,
            asset_key=request_dict.get('asset_key', ''),  # Asset key for asset sensors
            minimum_interval_seconds=request.minimum_interval_seconds,
            # S3 params
            bucket_name=request.bucket_name,
            prefix=request.prefix,
            pattern=request.pattern,
            aws_region=request.aws_region,
            since_key=request.since_key,
            # Email params
            imap_host=request.imap_host,
            imap_port=request.imap_port,
            email_user=request.email_user,
            email_password=request.email_password,
            mailbox=request.mailbox,
            subject_pattern=request.subject_pattern,
            from_pattern=request.from_pattern,
            mark_as_read=request.mark_as_read,
            # Filesystem params
            directory_path=request.directory_path,
            file_pattern=request.file_pattern,
            recursive=request.recursive,
            move_after_processing=request.move_after_processing,
            archive_directory=request.archive_directory,
            # Database params
            connection_string=request.connection_string,
            table_name=request.table_name,
            timestamp_column=request.timestamp_column,
            query_condition=request.query_condition,
            batch_size=request.batch_size,
            # Webhook params
            webhook_path=request.webhook_path,
            auth_token=request.auth_token,
            validate_signature=request.validate_signature,
            signature_header=request.signature_header,
            secret_key=request.secret_key,
            # Pass all extra fields for community sensors (excluding asset_key since we handled it)
            **{k: v for k, v in request_dict.items() if k not in {
                'sensor_name', 'sensor_type', 'job_name', 'description', 'file_path', 'asset_key',
                'minimum_interval_seconds', 'bucket_name', 'prefix', 'pattern', 'aws_region',
                'since_key', 'imap_host', 'imap_port', 'email_user', 'email_password',
                'mailbox', 'subject_pattern', 'from_pattern', 'mark_as_read', 'directory_path',
                'file_pattern', 'recursive', 'move_after_processing', 'archive_directory',
                'connection_string', 'table_name', 'timestamp_column', 'query_condition',
                'batch_size', 'webhook_path', 'auth_token', 'validate_signature',
                'signature_header', 'secret_key'
            }}
        )
        return {"code": code, "sensor_name": request.sensor_name}
    except Exception as e:
        raise HTTPException(
            status_code=500, detail=f"Failed to generate sensor: {str(e)}"
        )


@router.post("/asset-check")
async def generate_asset_check(request: AssetCheckRequest):
    """
    Generate an asset check template.

    Args:
        request: Asset check parameters

    Returns:
        Generated Python code
    """
    try:
        code = template_service.generate_asset_check(
            check_name=request.check_name,
            asset_name=request.asset_name,
            check_type=request.check_type,
            description=request.description,
            threshold=request.threshold,
            max_age_hours=request.max_age_hours,
        )
        return {"code": code, "check_name": request.check_name}
    except Exception as e:
        raise HTTPException(
            status_code=500, detail=f"Failed to generate asset check: {str(e)}"
        )


@router.post("/freshness-policy")
async def generate_freshness_policy(request: FreshnessPolicyRequest):
    """
    Generate a freshness policy template.

    Args:
        request: Freshness policy parameters

    Returns:
        Generated Python code
    """
    try:
        code = template_service.generate_freshness_policy(
            policy_name=request.policy_name,
            description=request.description,
            maximum_lag_minutes=request.maximum_lag_minutes,
            maximum_lag_env_var=request.maximum_lag_env_var,
            cron_schedule=request.cron_schedule,
            cron_env_var=request.cron_env_var,
        )
        return {"code": code, "policy_name": request.policy_name}
    except Exception as e:
        raise HTTPException(
            status_code=500, detail=f"Failed to generate freshness policy: {str(e)}"
        )


@router.post("/io-manager")
async def generate_io_manager(request: IOManagerRequest):
    """
    Generate an IO manager template.

    Args:
        request: IO manager parameters

    Returns:
        Generated Python code
    """
    try:
        code = template_service.generate_io_manager(
            io_manager_name=request.io_manager_name,
            io_manager_type=request.io_manager_type,
            description=request.description,
            base_path=request.base_path,
            database_path=request.database_path,
            account=request.account,
            user=request.user,
            password=request.password,
            database=request.database,
            schema=request.schema,
            warehouse=request.warehouse,
            table_path=request.table_path,
            config_params=request.config_params,
        )
        return {"code": code, "io_manager_name": request.io_manager_name}
    except Exception as e:
        raise HTTPException(
            status_code=500, detail=f"Failed to generate IO manager: {str(e)}"
        )


@router.post("/resource")
async def generate_resource(request: ResourceRequest):
    """
    Generate a resource template.

    Args:
        request: Resource parameters

    Returns:
        Generated Python code
    """
    try:
        code = template_service.generate_resource(
            resource_name=request.resource_name,
            resource_type=request.resource_type,
            description=request.description,
            connection_string=request.connection_string,
            api_key=request.api_key,
            api_url=request.api_url,
            account_id=request.account_id,
            region=request.region,
            project_id=request.project_id,
            workspace_id=request.workspace_id,
            host=request.host,
            token=request.token,
            config_params=request.config_params,
        )
        return {"code": code, "resource_name": request.resource_name}
    except Exception as e:
        raise HTTPException(
            status_code=500, detail=f"Failed to generate resource: {str(e)}"
        )


class CreatePythonAssetFileRequest(BaseModel):
    """Request to create a Python asset file directly."""
    project_id: str
    asset_name: str
    group_name: str = "default"
    description: str = ""
    deps: list[str] = []


@router.post("/create-python-asset")
async def create_python_asset_file(request: CreatePythonAssetFileRequest):
    """
    Create a Python asset file using dg scaffold defs command.

    Args:
        request: Python asset creation request

    Returns:
        Path to created file
    """
    local_only(request.project_id)
    import subprocess
    from pathlib import Path

    try:
        # Get project path and ensure it's absolute
        project_path = template_service._get_project_path(request.project_id).resolve()

        # Find defs directory - could be in different locations
        defs_dir = None
        is_standard_structure = False
        module_name = None

        # First, try <module>/defs at project root (imported projects)
        # This is checked first to avoid false positives from empty src/ directories
        for item in project_path.iterdir():
            if item.is_dir() and not item.name.startswith('.') and item.name not in ['src', 'tests', 'dbt_project', '.venv', '__pycache__']:
                potential_defs_dir = item / "defs"
                if potential_defs_dir.exists() and (potential_defs_dir / "__init__.py").exists():
                    # Found a valid defs directory with __init__.py
                    defs_dir = potential_defs_dir
                    module_name = item.name
                    is_standard_structure = False
                    break

        # If not found, check if this is a standard structure (src/module/defs)
        if not defs_dir:
            src_dir = project_path / "src"
            if src_dir.exists() and src_dir.is_dir():
                for item in src_dir.iterdir():
                    if item.is_dir() and not item.name.startswith('.'):
                        potential_defs_dir = item / "defs"
                        if potential_defs_dir.exists() and (potential_defs_dir / "__init__.py").exists():
                            defs_dir = potential_defs_dir
                            module_name = item.name
                            is_standard_structure = True
                            break

        if not defs_dir or not defs_dir.exists():
            raise FileNotFoundError(f"Could not find defs directory in project {project_path}")

        # Create assets directory if it doesn't exist
        assets_dir = defs_dir / "assets"
        assets_dir.mkdir(parents=True, exist_ok=True)

        # Create __init__.py if it doesn't exist
        init_file = assets_dir / "__init__.py"
        if not init_file.exists():
            init_file.write_text("")

        created_file = assets_dir / f"{request.asset_name}.py"

        # Use dg scaffold for standard structure projects, manual creation for imported projects
        if is_standard_structure:
            try:
                # Use dg scaffold defs to create the asset
                venv_dg = venv_bin_path(project_path / ".venv", "dg").resolve()
                if not venv_dg.exists():
                    # Fallback to manual creation if dg not found
                    raise FileNotFoundError("dg not found in venv")

                asset_path = f"assets/{request.asset_name}.py"
                cmd = [str(venv_dg), "scaffold", "defs", "dagster.asset", asset_path]

                result = subprocess.run(
                    cmd,
                    cwd=str(project_path),
                    capture_output=True,
                    text=True, encoding="utf-8", errors="replace",
                    timeout=30,
                )

                if result.returncode != 0:
                    raise Exception(f"dg scaffold failed: {result.stderr}")

            except Exception as e:
                # Fallback to manual creation if dg scaffold fails
                print(f"dg scaffold failed, creating file manually: {e}")
                asset_template = f'''from dagster import asset


@asset
def {request.asset_name}():
    """A new asset.

    Add your asset logic here.
    """
    # TODO: Implement asset logic
    return None
'''
                created_file.write_text(asset_template)
        else:
            # For imported projects, create the file manually
            asset_template = f'''from dagster import asset


@asset
def {request.asset_name}():
    """A new asset.

    Add your asset logic here.
    """
    # TODO: Implement asset logic
    return None
'''
            created_file.write_text(asset_template)

        if not created_file.exists():
            raise Exception(f"Asset file was not created: {created_file}")

        # Get relative path from project root
        projects_dir_abs = template_service.projects_dir.resolve()
        relative_path = created_file.relative_to(projects_dir_abs)

        return {
            "message": "Python asset created successfully",
            "file_path": str(relative_path),
            "asset_name": request.asset_name,
        }
    except FileNotFoundError as e:
        raise HTTPException(status_code=404, detail=str(e))
    except subprocess.TimeoutExpired:
        raise HTTPException(status_code=500, detail="dg scaffold command timed out")
    except Exception as e:
        raise HTTPException(
            status_code=500, detail=f"Failed to create Python asset: {str(e)}"
        )


async def _list_cloud_resources(project) -> dict:
    """Real resources + IO managers for a Dagster+ connection, via
    allTopLevelResourceDetails -- creating a NEW one is local-only (means
    writing Python source Dagster+ has no equivalent for), but listing
    EXISTING ones works from real data instead of the empty result a pure
    cloud connection always got before (no local resources.py to parse)."""
    from app.services.dagster_plus_client import query as dagster_plus_query, DagsterPlusError
    from app.services.live_resources import CONNECTIONS_QUERY

    try:
        data = await dagster_plus_query(
            project.dagster_plus_org or "",
            project.dagster_plus_deployment or "",
            project_dagster_plus_token(project),
            CONNECTIONS_QUERY,
            region=project.dagster_plus_region,
        )
    except DagsterPlusError as e:
        raise HTTPException(status_code=502, detail=f"Failed to fetch resources from Dagster+: {e}")
    result = data.get("repositoriesOrError") or {}
    if result.get("__typename") != "RepositoryConnection":
        raise HTTPException(status_code=502, detail=result.get("message") or "Dagster+ returned an unexpected response for resources.")
    io_managers: list[dict[str, Any]] = []
    resources: list[dict[str, Any]] = []
    for repo in (result.get("nodes") or []):
        location_name = (repo.get("location") or {}).get("name", "")
        for res in (repo.get("allTopLevelResourceDetails") or []):
            resource_type = res.get("resourceType") or ""
            entry = {
                "name": res.get("name", ""),
                "file": location_name,   # no source file for cloud -- shows where it's defined instead
                "line_number": 0,
                "resource_type": resource_type,
                "description": res.get("description") or "",
                "code_location": location_name or None,
            }
            if "iomanager" in resource_type.lower().replace("_", ""):
                io_managers.append(entry)
            else:
                resources.append(entry)
    return {
        "project_id": project.id,
        "resources_file": None,
        "io_managers": io_managers,
        "resources": resources,
    }


async def _community_component_instances(
    project_dir, directory_name: str,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], list[dict[str, Any]]]:
    """Find community-installed resource/IO-manager component INSTANCES
    (defs.yaml files, as opposed to resources.py functions) -- plus any
    installed TEMPLATES that never got an instance configured.

    `components/<id>/manifest.yaml` (written by install-via-cli, see
    templates_registry.py) records the install but not the category --
    cross-reference each one's `component_type` against the remote
    manifest's category (keyed by the same `<id>`) to know which
    installed types are resources/IO-managers at all. Then scan every
    `defs/<instance>/defs.yaml` (one level deep -- both install-via-cli's
    stub and project_service._generate_component_yaml_files write
    instances at exactly this depth) and keep the ones whose `type:`
    matches a resource/IO-manager category.

    Anything left in `type_to_category` with no matching instance is a
    template that got installed (e.g. the catalog's "Install" button, or
    an earlier attempt that was cancelled before a real instance got
    configured) but never turned into something usable -- install-via-cli
    marks the type as already-installed so the catalog hides it, yet
    there's no defs.yaml for it either, so without surfacing it here it's
    invisible on both sides: not in the catalog (already installed) and
    not in the resources list (no instance). Confirmed live as exactly
    what happened with an earlier, pre-fix Braze install attempt.
    """
    import yaml as _yaml
    from .templates_registry import detect_project_structure
    from ..services.genie_service import fetch_manifest

    project_name_sanitized = directory_name or ""
    try:
        base_dir, _module, _use_src, defs_dir, components_dir = detect_project_structure(
            project_dir, project_name_sanitized,
        )
    except ValueError:
        return [], [], []

    if not components_dir.exists() or not defs_dir.exists():
        return [], [], []

    try:
        manifest = await fetch_manifest()
    except Exception:
        manifest = {"components": []}
    id_to_component = {c.get("id"): c for c in (manifest.get("components") or [])}

    # component_type -> (category, display name, source component id)
    type_to_info: dict[str, tuple[str, str, str]] = {}
    for item in components_dir.iterdir():
        if not item.is_dir():
            continue
        manifest_file = item / "manifest.yaml"
        if not manifest_file.exists():
            continue
        try:
            data = _yaml.safe_load(manifest_file.read_text()) or {}
        except Exception:
            continue
        component_type = data.get("component_type")
        remote = id_to_component.get(item.name) or {}
        category = (remote.get("category") or "").lower()
        if component_type and category:
            type_to_info[component_type] = (category, remote.get("name") or item.name, item.name)

    io_managers: list[dict[str, Any]] = []
    resources: list[dict[str, Any]] = []
    matched_types: set[str] = set()
    for item in defs_dir.iterdir():
        if not item.is_dir():
            continue
        defs_yaml = item / "defs.yaml"
        if not defs_yaml.exists():
            continue
        try:
            parsed = _yaml.safe_load(defs_yaml.read_text()) or {}
        except Exception:
            continue
        info = type_to_info.get(parsed.get("type"))
        if not info or info[0] not in ("resource", "resources", "io_manager", "io_managers"):
            continue
        matched_types.add(parsed["type"])
        entry = {
            "name": (parsed.get("attributes") or {}).get("name") or item.name,
            "file": str(defs_yaml.relative_to(project_dir)),
            "line_number": 1,
            "source": "community",
        }
        if info[0] in ("io_manager", "io_managers"):
            io_managers.append(entry)
        else:
            resources.append(entry)

    needs_configuration: list[dict[str, Any]] = []
    for component_type, (category, name, component_id) in type_to_info.items():
        if component_type in matched_types:
            continue
        # The "matched" branch above only ever adds a type to io_managers/
        # resources when its category is actually resource-like (see the
        # `info[0] not in (...)` check) -- this branch was missing that
        # same filter, so EVERY installed-but-unconfigured component
        # (including "source"/ingestion types like synthetic_data_generator,
        # whose real category is "source") defaulted to "resource" here.
        # Confirmed live: Synthetic Data Generator showed up on the
        # Resources page's "installed, not configured yet" list even
        # though it's an ingestion component, not a resource.
        if category not in ("resource", "resources", "io_manager", "io_managers"):
            continue
        needs_configuration.append({
            "component_id": component_id,
            "component_type": component_type,
            "name": name,
            "category": "io_manager" if category in ("io_manager", "io_managers") else "resource",
        })

    return io_managers, resources, needs_configuration


@router.get("/resources/{project_id}")
async def list_resources_and_io_managers(project_id: str):
    """List installed resources and IO managers by parsing resources.py.

    Both live in a single resources.py file created by save_template_to_project.
    We parse it for top-level function definitions and module-level assignments
    so the frontend can show a list of what's installed.
    """
    from pathlib import Path
    import re
    from app.services.project_service import project_service

    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")

    if getattr(project, "is_dagster_plus", False):
        return await _list_cloud_resources(project)

    project_dir = project_service._get_project_dir(project)
    directory_name = project.directory_name or ""

    # resources.py could live in either flat or src layout.
    candidates = [
        project_dir / directory_name / f"{directory_name}_defs" / "resources.py",
        project_dir / "src" / directory_name / "resources.py",
        project_dir / directory_name / "resources.py",
    ]
    resources_file: Path | None = next((p for p in candidates if p.exists()), None)

    io_managers: list[dict[str, Any]] = []
    resources: list[dict[str, Any]] = []

    if resources_file:
        content = resources_file.read_text()
        for m in re.finditer(r'^def\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*\(', content, re.MULTILINE):
            name = m.group(1)
            line_number = content[:m.start()].count("\n") + 1
            # Very rough classification: name contains 'io_manager' → io_manager, else resource.
            entry = {
                "name": name,
                "file": str(resources_file.relative_to(project_dir)),
                "line_number": line_number,
            }
            if "io_manager" in name.lower():
                io_managers.append(entry)
            else:
                resources.append(entry)

    # Community-installed resources/IO managers never show up above --
    # they're not hand-written functions in resources.py, they're
    # component-YAML instances (type: + attributes:) under defs/<id>/defs.yaml,
    # the same shape every other community component (ingestions, monitors,
    # ...) uses. Confirmed live as the cause of "I installed Braze but it
    # isn't showing": the install succeeds, but this endpoint never looked
    # anywhere a component-based resource could actually be.
    needs_configuration: list[dict[str, Any]] = []
    try:
        community_io_managers, community_resources, needs_configuration = await _community_component_instances(
            project_dir, directory_name,
        )
        io_managers.extend(community_io_managers)
        resources.extend(community_resources)
    except Exception as e:
        print(f"[resources] community component scan failed: {e}", flush=True)

    return {
        "project_id": project_id,
        "resources_file": (
            str(resources_file.relative_to(project_dir)) if resources_file else None
        ),
        "io_managers": io_managers,
        "resources": resources,
        "needs_configuration": needs_configuration,
    }


@router.post("/save")
async def save_template(request: SaveTemplateRequest):
    """
    Save a generated template to a project.

    Args:
        request: Save template request

    Returns:
        Path to saved file
    """
    # A Dagster+ project has no local code a real deployment reads --
    # writing any of these locally (the plain-project path below) went
    # nowhere, confirmed live the same way "Add data"/"Add monitor" did.
    # Two shapes, two sandbox primitives:
    #  * schedule/job/sensor/asset_check are component instances (a clean
    #    `type: ...dagster_designer_components.XComponent` + `attributes:`
    #    YAML -- see save_template_to_project's own module-path-fixing
    #    logic below) -> designer_loc_service.scaffold_component, same as
    #    monitors/ingestion.
    #  * python_asset/sql_asset/resource/io_manager/freshness_policy are
    #    hand-written Python appended into a shared file (resources.py,
    #    freshness_policies.py, defs/assets/<name>.py) -- no component
    #    YAML to hand the sandbox, so these use
    #    designer_loc_service.write_raw_file instead, mirroring
    #    save_template_to_project's own per-type path/header/dedupe logic
    #    (lines ~690-735 below) exactly.
    if request.primitive_type in ("schedule", "job", "sensor", "asset_check"):
        from app.services.project_service import project_service as _project_service
        project = _project_service.get_project(request.project_id)
        if project and project.is_dagster_plus:
            import yaml as _yaml
            from app.services import designer_loc_service
            try:
                parsed = _yaml.safe_load(request.code) or {}
            except Exception as e:
                raise HTTPException(status_code=400, detail=f"Generated template wasn't valid YAML: {e}")
            component_class = str(parsed.get("type", "")).split(".")[-1] or request.primitive_type
            try:
                state = await designer_loc_service.ensure_running(request.project_id)
                sandbox_module = state.dir().name
                doc_type = f"{sandbox_module}.dagster_designer_components.{component_class}"
                parsed["type"] = doc_type
                result = await designer_loc_service.scaffold_component(
                    project_id=request.project_id,
                    component_type=doc_type,
                    attributes_yaml=_yaml.dump(parsed, sort_keys=False),
                    component_id=request.name,
                )
            except RuntimeError as e:
                raise HTTPException(status_code=400, detail=str(e))
            return {
                "message": (
                    "Authored in the Designer sandbox (not your real deployment yet) -- "
                    "open the Sandbox status pill and \"Promote to PR\" or "
                    "\"Publish to Dagster+\" to ship it."
                ),
                "file_path": result["path"],
            }

    if request.primitive_type in ("python_asset", "sql_asset", "resource", "io_manager", "freshness_policy"):
        from app.services.project_service import project_service as _project_service
        project = _project_service.get_project(request.project_id)
        if project and project.is_dagster_plus:
            from app.services import designer_loc_service

            if request.primitive_type in ("python_asset", "sql_asset"):
                relative_path, mode, header, skip_if_contains, ensure_init = (
                    f"assets/{request.name}.py", "write", None, None, True,
                )
            elif request.primitive_type in ("resource", "io_manager"):
                relative_path, mode, header, skip_if_contains, ensure_init = (
                    "resources.py", "append",
                    '"""Resources and IO managers for this project."""\n\n',
                    request.code, False,
                )
            else:  # freshness_policy
                relative_path, mode, header, skip_if_contains, ensure_init = (
                    "freshness_policies.py", "append",
                    '"""Freshness policy templates for this project."""\n\n',
                    request.code, False,
                )

            try:
                result = await designer_loc_service.write_raw_file(
                    request.project_id,
                    relative_path,
                    request.code,
                    mode=mode,
                    header=header,
                    skip_if_contains=skip_if_contains,
                    ensure_init=ensure_init,
                )
            except RuntimeError as e:
                raise HTTPException(status_code=400, detail=str(e))
            return {
                "message": (
                    "Already present in the sandbox -- nothing new to add."
                    if result.get("skipped")
                    else "Authored in the Designer sandbox (not your real deployment yet) -- "
                         "open the Sandbox status pill and \"Promote to PR\" or "
                         "\"Publish to Dagster+\" to ship it."
                ),
                "file_path": result["path"],
            }

    try:
        file_path = template_service.save_template_to_project(
            project_id=request.project_id,
            primitive_type=request.primitive_type,
            name=request.name,
            code=request.code,
        )
        return {
            "message": "Template saved successfully",
            "file_path": str(file_path.relative_to(template_service.projects_dir)),
        }
    except FileNotFoundError as e:
        raise HTTPException(status_code=404, detail=str(e))
    except Exception as e:
        raise HTTPException(
            status_code=500, detail=f"Failed to save template: {str(e)}"
        )


@router.get("/examples/{primitive_type}")
async def get_template_examples(primitive_type: PrimitiveType):
    """
    Get example templates for a primitive type.

    Args:
        primitive_type: Type of primitive

    Returns:
        Example templates
    """
    examples = {
        "python_asset": [
            {
                "name": "Simple Asset",
                "params": {
                    "asset_name": "my_asset",
                    "description": "A simple Python asset",
                    "group_name": "default",
                },
            },
            {
                "name": "Asset with Dependencies",
                "params": {
                    "asset_name": "downstream_asset",
                    "description": "Asset that depends on upstream data",
                    "group_name": "analytics",
                    "deps": ["upstream_asset"],
                },
            },
        ],
        "sql_asset": [
            {
                "name": "Simple SQL Asset",
                "params": {
                    "asset_name": "customers_summary",
                    "query": "SELECT customer_id, COUNT(*) as order_count\nFROM orders\nGROUP BY customer_id",
                    "description": "Customer order summary",
                },
            }
        ],
        "schedule": [
            {
                "name": "Daily Schedule",
                "params": {
                    "schedule_name": "daily_refresh",
                    "cron_expression": "0 0 * * *",
                    "job_name": "refresh_assets",
                    "description": "Run daily at midnight",
                },
            },
            {
                "name": "Hourly Schedule",
                "params": {
                    "schedule_name": "hourly_sync",
                    "cron_expression": "0 * * * *",
                    "job_name": "sync_data",
                    "description": "Run every hour",
                },
            },
        ],
        "job": [
            {
                "name": "Analytics Job",
                "params": {
                    "job_name": "analytics_pipeline",
                    "asset_selection": ["raw_data", "transformed_data", "final_report"],
                    "description": "Complete analytics pipeline",
                },
            }
        ],
        "sensor": [
            {
                "name": "File Sensor",
                "params": {
                    "sensor_name": "watch_data_file",
                    "sensor_type": "file",
                    "job_name": "process_file",
                    "file_path": "/data/new_data.csv",
                },
            }
        ],
        "asset_check": [
            {
                "name": "Row Count Check",
                "params": {
                    "check_name": "check_row_count",
                    "asset_name": "customers",
                    "check_type": "row_count",
                    "threshold": 100,
                },
            },
            {
                "name": "Freshness Check",
                "params": {
                    "check_name": "check_freshness",
                    "asset_name": "daily_sales",
                    "check_type": "freshness",
                    "max_age_hours": 24,
                },
            },
        ],
        "io_manager": [
            {
                "name": "Filesystem IO Manager",
                "params": {
                    "io_manager_name": "fs_io_manager",
                    "io_manager_type": "filesystem",
                    "description": "Store assets as pickle files on disk",
                    "base_path": "data/storage",
                },
            },
            {
                "name": "DuckDB IO Manager",
                "params": {
                    "io_manager_name": "duckdb_io_manager",
                    "io_manager_type": "duckdb",
                    "description": "Store assets in DuckDB database",
                    "database_path": "data/dagster.duckdb",
                },
            },
        ],
        "resource": [
            {
                "name": "Database Resource",
                "params": {
                    "resource_name": "db_resource",
                    "resource_type": "database",
                    "description": "Database connection resource",
                    "connection_string": "data/analytics.duckdb",
                },
            },
            {
                "name": "API Client Resource",
                "params": {
                    "resource_name": "api_client",
                    "resource_type": "api_client",
                    "description": "External API client",
                    "api_url": "https://api.example.com",
                    "api_key": "",
                },
            },
        ],
    }

    return {"examples": examples.get(primitive_type, [])}
