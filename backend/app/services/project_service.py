"""Service for managing pipeline projects."""

import json
import os
import re
import shlex
import uuid
import shutil
import subprocess
import toml
import sys
import venv
import yaml
import asyncio
import time
from pathlib import Path
from datetime import datetime
from typing import Dict, Tuple

from .saved_paths import for_file, keep_newer
from ..core.config import settings
from ..core.uv_binary import find_uv_binary, env_with_bundled_uv_on_path, venv_bin_path, project_subprocess_env
from ..core import offline_bundle
from ..models.project import Project, ProjectCreate, ProjectUpdate
from ..models.partition import PartitionConfig
from ..models.freshness import FreshnessPolicy
from .component_registry import component_registry
from .partition_service import partition_service
from . import late_rules
from .freshness_service import freshness_service
from .dependency_manager import dependency_manager

# Track dependency installation status for each project
# {project_id: {'status': 'installing|success|error', 'error': str|None, 'output': str|None}}
_dependency_status: Dict[str, Dict[str, str]] = {}
_dependency_locks: Dict[str, asyncio.Lock] = {}


#  get_project() is called from 182 call sites across 28 files -- many of
# them hit several times within the same request/user action (e.g. a
# write endpoint reads the project, mutates it, calls update_project(),
# then a DIFFERENT endpoint it delegates to reads it again moments
# later). Real project.json files on disk range well into the hundreds
# of KB, so the disk read + json.loads was real, repeated cost on every
# single call. Caches the RAW PARSED DICT (not a Project instance) keyed
# by the file's own mtime -- deliberately NOT caching the constructed
# Project object itself, since that's a shared mutable graph that
# different call sites mutate in place before saving; every caller still
# gets its own fresh `Project(**data)` instance (same isolation
# guarantee as before -- two callers can't see or clobber each other's
# in-progress edits), just without re-reading+re-parsing the file when
# nothing on disk has changed.
_project_json_cache: dict[str, tuple[float, dict]] = {}


def _same_settings(component, before: dict | None) -> bool:
    """Whether a step is as it was when the project was saved last."""
    now = component if isinstance(component, dict) else component.model_dump(mode="json")
    return before is not None and all((now.get(k) or None) == (before.get(k) or None) for k in ("component_type", "attributes", "translation", "post_processing"))


def _partitions(node) -> dict | None:
    """How a step is split up, or None when it isn't."""
    config = (node.data or {}).get("partition_config")
    return config if config and not (isinstance(config, dict) and not config.get("enabled", True)) else None


def _installed_editable(project_dir: Path) -> bool:
    """Whether the project itself is already in its environment as an editable install of this very folder."""
    import tomllib
    from importlib.metadata import distributions
    from urllib.parse import urlparse
    from urllib.request import url2pathname
    try:
        name = tomllib.loads((project_dir / "pyproject.toml").read_text(encoding="utf-8"))["project"]["name"]
        site = [project_dir / ".venv" / "Lib" / "site-packages", *(project_dir / ".venv" / "lib").glob("python*/site-packages")]
        for dist in distributions(name=name, path=[str(p) for p in site if p.is_dir()]):
            info = json.loads(dist.read_text("direct_url.json") or "{}")
            if (info.get("dir_info") or {}).get("editable"):
                return Path(url2pathname(urlparse(info["url"]).path)).resolve() == project_dir.resolve()
    except (OSError, KeyError, ValueError):
        pass
    return False


def _folder_name(project_id: str, name: str) -> str:
    """project_<id>_<name>: unique, and usable as a Python module and as a package name. A package name can't end in "_", which
    is what "Sales (draft)" or a name in another alphabet would leave, and nothing in the project could then be installed."""
    module_name = re.sub(r"[^a-z0-9_]", "_", name.lower())[:60].strip("_")
    if module_name[:1].isdigit():
        module_name = f"project_{module_name}"
    return "_".join(filter(None, ["project", project_id.split("-")[0], module_name]))


def _replace_file(path: Path, text: str) -> None:
    """Write a file so that anyone reading it gets the old one or the new one, never half of it, also when Designer stops
    or the disk is full in the middle."""
    new = path.with_name(f".{path.name}.{uuid.uuid4().hex[:8]}.new")
    try:
        new.write_text(text, encoding="utf-8")
        for wait in (0.05, 0.2, 0.5, None):
            try:
                os.replace(new, path)
                return
            except PermissionError:  # Windows, while something reads the old one
                if wait is None:
                    raise
                time.sleep(wait)
    finally:
        new.unlink(missing_ok=True)


def _why_no_repo(stderr: str) -> str:
    """What git said about a repository it couldn't get, in plain words."""
    said = stderr.lower()
    if "could not resolve host" in said or "failed to connect" in said or "timed out" in said:
        return "The Git address couldn't be reached. Check the address and your internet connection."
    if any(w in said for w in ("could not read username", "authentication failed", "permission denied", "access denied", "terminal prompts disabled")):
        return "The Git repository can't be opened. Check the address. If it is private, sign in to Git on this computer first."
    if "not found" in said or "does not exist" in said or "does not appear to be a git repository" in said:
        return "There is no Git repository at that address. Check it, and if it is private, that you are signed in to Git on this computer."
    last = next((line for line in reversed(stderr.splitlines()) if line.strip()), "")
    return f"The Git repository couldn't be copied. Git said: {last.strip()}" if last else "The Git repository couldn't be copied."


_ADDED = "# Added by Dagster Designer: "


def _written_by_designer(defs_yaml: Path) -> bool:
    """Whether an imported project's defs/defs.yaml is one Designer made, not the user's own: it has only what Designer writes,
    and looks the way Designer writes it (line breaks aside)."""
    text = defs_yaml.read_text(encoding="utf-8")
    try:
        doc = yaml.safe_load(text)
    except yaml.YAMLError:
        return False
    return (isinstance(doc, dict) and "post_processing" in doc and set(doc) <= {"type", "template_vars_module", "post_processing"}
            and text.split() == yaml.dump(doc, default_flow_style=False, sort_keys=False).split())


def _add_to_own_defs_yaml(defs_yaml: Path, entries: list[dict], ruled: bool) -> None:
    """Put Designer's entries after the user's in a defs/defs.yaml the user wrote. A comment remembers which were added, so the
    next save replaces just those. A file Designer can't add to is left as it is."""
    from io import StringIO
    from ruamel.yaml import YAML, YAMLError

    lines = defs_yaml.read_text(encoding="utf-8").splitlines(keepends=True)
    before = next((json.loads(line[len(_ADDED):]) for line in lines if line.startswith(_ADDED)), [])
    if not before and not entries:
        return
    editor = YAML()
    editor.preserve_quotes = True
    editor.width = 4096
    try:
        doc = editor.load("".join(line for line in lines if not line.startswith(_ADDED)))
    except YAMLError:
        doc = None
    own = ((doc.get("post_processing") or {}).get("assets") or []) if isinstance(doc, dict) else None
    if not isinstance(own, list) or not str(doc.get("type", "")).endswith("DefsFolderComponent"):
        print(f"⚠️  Left {defs_yaml} as it is: Designer can't add its own changes to it", flush=True)
        return
    ours = f".{late_rules.MODULE}"
    if ruled and doc.get("template_vars_module") not in (None, ours):  # there can be only one, and it is the user's
        entries = [{**e, "attributes": {k: v for k, v in e["attributes"].items() if k != "freshness_policy"}} for e in entries]
        entries = [e for e in entries if e["attributes"]]
    elif ruled:
        doc["template_vars_module"] = ours
    elif doc.get("template_vars_module") == ours:
        del doc["template_vars_module"]
    for entry in before:
        if entry in own:
            own.remove(entry)
    own.extend(entries)
    if own:
        if not doc.get("post_processing"):
            doc["post_processing"] = {}
        doc["post_processing"]["assets"] = own
    elif before:
        doc["post_processing"].pop("assets", None)
        if not doc["post_processing"]:
            del doc["post_processing"]
    out = StringIO()
    editor.dump(doc, out)
    _replace_file(defs_yaml, (f"{_ADDED}{json.dumps(entries)}\n" if entries else "") + out.getvalue())


def _delete_folder(folder: Path) -> None:
    """Delete a folder and everything in it. git marks its object files read-only, and Windows refuses to delete those, so
    clear the flag and try again; a file a just-stopped process still holds gets a few seconds to be let go."""
    import shutil
    import stat
    import time

    def retry(func, path, exc):
        if isinstance(exc, FileNotFoundError):
            return
        if not isinstance(exc, PermissionError):
            raise exc
        os.chmod(path, stat.S_IWRITE | stat.S_IREAD | stat.S_IEXEC)
        for wait in (0, 0.5, 1, 2):
            time.sleep(wait)
            try:
                return func(path)
            except PermissionError as e:
                exc = e
        raise exc

    if sys.version_info >= (3, 12):
        shutil.rmtree(folder, onexc=retry)
    else:
        shutil.rmtree(folder, onerror=lambda func, path, info: retry(func, path, info[1]))


# Type prefix of components from Eric's component library.
LIBRARY_COMPONENT_PREFIX = "dagster_community_components."
# Steps that use files another step makes or needs: only their own `deps` says what they wait for.
WAITS_BY_DEPS = {"ObjectStoreCopyAssetComponent", "GeminiImageGenerationComponent", "VeoVideoGenerationComponent",
                 "GeminiMusicGenerationComponent"}


def _library_schema_props(project_dir: Path, component_type: str) -> dict | None:
    """{field: spec} from the schema.json a library component ships in the project's installed package, or None."""
    from .component_type_resolver import package_schema_json
    from .asset_introspection_service import find_installed_component_schema
    schema = package_schema_json(project_dir, component_type)
    if schema is None:
        found = find_installed_component_schema(project_dir, component_type)
        if found:
            try:
                schema = json.loads(found.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                schema = None
    props = (schema or {}).get("properties") or (schema or {}).get("attributes")
    return props if isinstance(props, dict) else None


class ProjectService:
    """Service for project CRUD operations."""

    def __init__(self):
        self.projects_dir = settings.projects_dir

    def _remove_unfinished(self, project_id: str) -> None:
        """Take away what a project that couldn't be made or imported left behind: its own folder and file, nothing else.
        (Anything else in the projects folder may be the user's, or a project another request is making right now.)"""
        for folder in self.projects_dir.glob(f"project_{project_id.split('-')[0]}*"):
            if folder.is_dir():
                try:
                    _delete_folder(folder)
                except OSError as e:
                    print(f"⚠️  Could not remove the unfinished {folder.name}: {e}")
        self._get_project_file(project_id).unlink(missing_ok=True)

    def _get_project_file(self, project_id: str) -> Path:
        """Get the file path for a project."""
        return self.projects_dir / f"{project_id}.json"

    def _get_project_dir(self, project: Project) -> Path:
        """Get the directory path for a project.

        Uses the sanitized directory_name if available, otherwise falls back to project.id
        for backwards compatibility with old projects.
        """
        if project.directory_name:
            return self.projects_dir / project.directory_name
        return self.projects_dir / project.id

    def create_project(self, project_create: ProjectCreate) -> Project:
        """Create a new project."""
        project_id = str(uuid.uuid4())
        try:
            return self._create_project(project_create, project_id)
        except BaseException:
            self._remove_unfinished(project_id)
            raise

    def _create_project(self, project_create: ProjectCreate, project_id: str) -> Project:
        print(f"\n{'='*60}")
        print(f"🚀 Creating new project: {project_create.name}")
        print(f"{'='*60}")

        # Desktop app with no package index reachable: create-dagster (and everything after it) installs from the
        # bundled wheels. A no-op online and outside the desktop app.
        offline_bundle.refresh_network_mode()

        print(f"📋 Generated project ID: {project_id}")
        if project_create.git_repo:
            print(f"🔗 Git repo URL: {project_create.git_repo}")
            print(f"🌿 Git branch: {project_create.git_branch}")

        project = Project(
            id=project_id,
            name=project_create.name,
            description=project_create.description,
            git_repo=project_create.git_repo.strip() if project_create.git_repo else None,
            git_branch=project_create.git_branch,
            is_imported=bool(project_create.git_repo),  # Mark as imported if created from git repo
        )

        # If git repo specified, clone first to detect project type
        is_existing_dagster_project = False
        if project.git_repo:
            import tempfile
            import shutil
            import subprocess
            from .git_service import GitService

            # Clone to temporary directory first to detect project type
            with tempfile.TemporaryDirectory() as temp_dir:
                print(f"📦 Cloning git repository to temporary location...")

                # Parse the GitHub URL to extract repo, branch, and subdirectory
                print(f"🔗🔗🔗 RAW GIT URL RECEIVED: {project.git_repo}")
                parsed = GitService.parse_github_url(project.git_repo)
                repo_url = parsed['repo_url']
                branch = parsed['branch'] if parsed['branch'] != 'main' else project.git_branch
                subdir = parsed['subdir']

                print(f"   URL: {repo_url}")
                print(f"   Branch: {branch}")
                print(f"🔗🔗🔗 PARSED SUBDIRECTORY: {subdir}")
                if subdir:
                    print(f"   Subdirectory: {subdir}")

                # Extract repo name from URL
                repo_name = repo_url.rstrip("/\\").replace("\\", "/").split("/")[-1].replace(".git", "")  # C:\\work\\shop too
                temp_repo_dir = Path(temp_dir) / repo_name

                try:
                    # Explicit cwd rather than inheriting the backend process's
                    # own -- a GUI app launched via LaunchServices (double-click
                    # or drag-installed, not run from a terminal) can end up
                    # with a working directory git's getcwd() can't resolve,
                    # even though the directory is objectively fine and the
                    # parent process itself works. temp_dir was just created
                    # by the context manager above, so it's guaranteed valid.
                    result = subprocess.run(
                        ["git", "clone", "--depth", "1", "-b", branch, repo_url, str(temp_repo_dir)],
                        cwd=temp_dir,
                        capture_output=True,
                        text=True, encoding="utf-8", errors="replace",
                    )

                    # If clone failed because branch not found, try to detect default branch
                    if result.returncode != 0 and "not found in upstream" in result.stderr:
                        print(f"⚠️  Branch '{branch}' not found, detecting default branch...")

                        # Get the default branch using git ls-remote
                        ls_remote_result = subprocess.run(
                            ["git", "ls-remote", "--symref", repo_url, "HEAD"],
                            cwd=temp_dir,
                            capture_output=True,
                            text=True, encoding="utf-8", errors="replace",
                            check=True,
                        )

                        # Parse output like: "ref: refs/heads/master	HEAD"
                        default_branch = "main"  # fallback
                        for line in ls_remote_result.stdout.split('\n'):
                            if line.startswith('ref:'):
                                default_branch = line.split('/')[-1].split('\t')[0].strip()
                                break

                        print(f"✅ Detected default branch: {default_branch}")

                        # Try cloning with the detected default branch
                        result = subprocess.run(
                            ["git", "clone", "--depth", "1", "-b", default_branch, repo_url, str(temp_repo_dir)],
                            cwd=temp_dir,
                            capture_output=True,
                            text=True, encoding="utf-8", errors="replace",
                            check=True,
                        )
                    elif result.returncode != 0:
                        # Some other git error occurred
                        raise subprocess.CalledProcessError(result.returncode, result.args, result.stdout, result.stderr)

                    # Determine which directory to analyze (root or subdirectory)
                    if subdir:
                        analyze_dir = temp_repo_dir / subdir
                        if not analyze_dir.exists():
                            print(f"⚠️  Warning: Subdirectory '{subdir}' not found in repository")
                            print(f"   Using root directory instead")
                            analyze_dir = temp_repo_dir
                        else:
                            print(f"✅ Using subdirectory: {subdir}")
                    else:
                        analyze_dir = temp_repo_dir

                    print(f"Successfully cloned repository to {analyze_dir}")

                    # Auto-detect project type
                    project_type, dagster_project_dir = self._detect_project_type(analyze_dir)
                    print(f"🔍 Detected project type: {project_type}")

                    # Now set the proper directory_name
                    project.directory_name = _folder_name(project.id, project.name)

                    if project_type == "dagster":
                        print(f"ℹ️  Detected existing Dagster project - importing full repo")
                        is_existing_dagster_project = True

                        # Always move the entire repo (not just the subdirectory) so user can modify and push back
                        # This preserves the full repo structure including any dbt projects, docs, etc.
                        project_dir = self._get_project_dir(project)
                        print(f"📁 Moving entire repository from {analyze_dir} to {project_dir}")
                        shutil.move(str(analyze_dir), str(project_dir))
                        print(f"✅ Repository moved to {project_dir}")

                        # If Dagster code is in a subdirectory, store it in project metadata
                        if dagster_project_dir and dagster_project_dir != analyze_dir:
                            subdir_name = dagster_project_dir.name
                            project.dagster_package_subdir = subdir_name
                            print(f"ℹ️  Dagster code located in subdirectory: {subdir_name}/")
                            print(f"   Stored in project metadata for dependency installation")

                            # Patch pyproject.toml to add [tool.dg] configuration if missing
                            dagster_subdir_path = project_dir / subdir_name
                            self._patch_pyproject_for_dg(dagster_subdir_path, subdir_name)
                        else:
                            # Patch pyproject.toml at root level
                            self._patch_pyproject_for_dg(project_dir, project_dir.name)

                        # Same discovery import_project() already does for a
                        # local-path import -- without it, project.components
                        # stays empty for ANY project imported this way, so
                        # the Ingestions page (and the Property Panel's
                        # component list) has nothing to show no matter how
                        # the classification heuristic is tuned. Confirmed
                        # missing live: a real quickstart import with 10 real
                        # component instances (including a
                        # SyntheticDataGeneratorComponent) landed in Designer
                        # with an empty ingestions list.
                        print(f"🔍 Discovering components in imported project...")
                        self._discover_components(project)

                        # Save project metadata
                        self._save_project(project)
                    elif project_type == "dbt":
                        # This branch always scaffolds a BRAND NEW
                        # Designer-managed wrapper project around the cloned
                        # dbt repo (it's not Dagster code at all) -- is_imported
                        # was set True above purely because a git_repo was
                        # given, but that flag means "existing Dagster project,
                        # hands off its YAML," which is wrong here and
                        # confirmed live to break asset generation entirely:
                        # _generate_component_yaml_files below checks
                        # `project.is_imported` and silently skips writing the
                        # defs.yaml for the dbt component just created, so `dg`
                        # finds zero assets no matter how long you wait or how
                        # many times you click "Regenerate assets."
                        project.is_imported = False
                        # Scaffold Dagster wrapper project FIRST
                        print(f"🏗️  Scaffolding Dagster wrapper project for dbt...")
                        self._scaffold_project_with_create_dagster(project)
                        self._save_project(project)

                        # Move dbt repo into scaffolded project
                        project_dir = self._get_project_dir(project)
                        # Use subdirectory name or repo name for the target directory
                        target_name = Path(subdir).name if subdir else repo_name
                        dbt_target_dir = project_dir / target_name
                        print(f"📁 Moving dbt project to {dbt_target_dir}")
                        shutil.move(str(analyze_dir), str(dbt_target_dir))

                        # Add dbt component (Enriched dbt Project, see
                        # _enriched_dbt_component_type) with a translation
                        # hook to resolve key conflicts
                        from ..models.component import ComponentInstance
                        # Use directory name as module name (with hyphens replaced by underscores)
                        full_module_name = project.directory_name.replace("-", "_")
                        self._install_enriched_dbt_project_component(project_dir)
                        component_module = self._enriched_dbt_component_type(full_module_name)
                        dbt_component = ComponentInstance(
                            id=f"dbt-{uuid.uuid4().hex[:8]}",
                            component_type=component_module,
                            label=f"{project.name} dbt",
                            attributes=self._enriched_dbt_attributes(target_name),
                            is_asset_factory=True,
                        )
                        project.components.append(dbt_component)
                        self._render_cookiecutter_dbt_template(dbt_target_dir, project.name)
                        self._modernize_dbt_packages_yml(dbt_target_dir)
                        self._set_dbt_indirect_selection_cautious(dbt_target_dir)
                        # Create/enhance profiles.yml and .env for dbt
                        self._create_dbt_profiles(dbt_target_dir, project_dir)

                        # Generate YAML files for all components
                        print(f"📝 Generating component YAML files...")
                        self._generate_component_yaml_files(project)

                        # Generate definitions.py with asset customizations
                        print(f"📝 Generating definitions.py...")
                        self._generate_definitions_with_asset_customizations(project)

                        self._save_project(project)
                    elif project_type == "multi-dbt":
                        # Same reasoning as the single-dbt branch above: this
                        # scaffolds a brand new wrapper project too, so
                        # is_imported must not stay True.
                        project.is_imported = False
                        # Multiple dbt projects detected - scaffold Dagster project and create components for each
                        print(f"ℹ️  Multiple dbt projects detected - creating components for each...")
                        dbt_projects = self._find_dbt_projects_recursive(analyze_dir)

                        if dbt_projects:
                            print(f"📦 Found {len(dbt_projects)} dbt projects:")
                            # Store relative paths BEFORE moving the directory
                            dbt_project_relative_paths = []
                            for dbt_proj in dbt_projects:
                                rel_path = dbt_proj.relative_to(analyze_dir)
                                dbt_project_relative_paths.append(rel_path)
                                print(f"   - {rel_path}")

                            # Scaffold Dagster wrapper project
                            self._scaffold_project_with_create_dagster(project)
                            self._save_project(project)

                            # Move the repository to the project directory
                            project_dir = self._get_project_dir(project)
                            target_dir = project_dir / repo_name
                            print(f"📁 Moving repository to {target_dir}")
                            shutil.move(str(analyze_dir), str(target_dir))

                            # Create a component for each dbt project found
                            from ..models.component import ComponentInstance
                            # Use directory name as module name (with hyphens replaced by underscores)
                            full_module_name = project.directory_name.replace("-", "_")
                            self._install_enriched_dbt_project_component(project_dir)
                            component_module = self._enriched_dbt_component_type(full_module_name)

                            several = [project_dir / repo_name / r for r in dbt_project_relative_paths]
                            self._prepare_dbt_mesh(project_dir, several)

                            print(f"📦 Creating {len(dbt_project_relative_paths)} dbt components...")
                            for relative_path in dbt_project_relative_paths:
                                component_path = repo_name / relative_path
                                component_name = relative_path.name

                                print(f"📦 Creating dbt component for: {component_path}")

                                dbt_component = ComponentInstance(
                                    id=f"dbt-{uuid.uuid4().hex[:8]}",
                                    component_type=component_module,
                                    label=f"{component_name}",
                                    attributes=self._enriched_dbt_attributes(component_path, project_dir, several),
                                    is_asset_factory=True,
                                )
                                project.components.append(dbt_component)

                                # Create/enhance profiles.yml for this dbt project
                                dbt_target_dir = project_dir / component_path
                                self._render_cookiecutter_dbt_template(dbt_target_dir, project.name)
                                self._modernize_dbt_packages_yml(dbt_target_dir)
                                self._set_dbt_indirect_selection_cautious(dbt_target_dir)
                                self._create_dbt_profiles(dbt_target_dir, project_dir)

                            # Generate YAML files for all components
                            print(f"📝 Generating component YAML files...")
                            self._generate_component_yaml_files(project)

                            # Generate definitions.py with asset customizations
                            print(f"📝 Generating definitions.py...")
                            self._generate_definitions_with_asset_customizations(project)

                            self._save_project(project)
                    else:
                        # Same reasoning as the dbt/multi-dbt branches above --
                        # both sub-cases below scaffold a brand new wrapper
                        # project (dbt-projects-found and generic-no-dbt
                        # alike), never a real existing-Dagster-project import.
                        project.is_imported = False
                        # Unknown project type - check for multiple dbt projects in subdirectories
                        print(f"ℹ️  Unknown project type - checking for dbt projects in subdirectories...")
                        dbt_projects = self._find_dbt_projects_recursive(analyze_dir)

                        if dbt_projects:
                            # Found dbt projects in subdirectories - treat as multi-dbt-project
                            print(f"📦 Found {len(dbt_projects)} dbt project(s) - creating components for each")

                            # Scaffold Dagster wrapper project FIRST
                            print(f"🏗️  Scaffolding Dagster wrapper project...")
                            self._scaffold_project_with_create_dagster(project)
                            self._save_project(project)

                            # Move cloned repo into scaffolded project
                            project_dir = self._get_project_dir(project)
                            target_dir = project_dir / repo_name
                            print(f"📁 Moving repository to {target_dir}")
                            shutil.move(str(analyze_dir), str(target_dir))

                            # Create a component for each dbt project found
                            from ..models.component import ComponentInstance
                            # Use directory name as module name (with hyphens replaced by underscores)
                            full_module_name = project.directory_name.replace("-", "_")
                            self._install_enriched_dbt_project_component(project_dir)
                            component_module = self._enriched_dbt_component_type(full_module_name)

                            several = [project_dir / repo_name / p.relative_to(analyze_dir) for p in dbt_projects]
                            self._prepare_dbt_mesh(project_dir, several)

                            for dbt_project_path in dbt_projects:
                                # Calculate relative path from the target_dir
                                relative_path = dbt_project_path.relative_to(analyze_dir)
                                component_path = repo_name / relative_path
                                component_name = relative_path.name

                                print(f"📦 Creating dbt component for: {component_path}")

                                dbt_component = ComponentInstance(
                                    id=f"dbt-{uuid.uuid4().hex[:8]}",
                                    component_type=component_module,
                                    label=f"{component_name}",
                                    attributes=self._enriched_dbt_attributes(component_path, project_dir, several),
                                    is_asset_factory=True,
                                )
                                project.components.append(dbt_component)

                                # Create/enhance profiles.yml for this dbt project
                                dbt_target_dir = project_dir / component_path
                                self._render_cookiecutter_dbt_template(dbt_target_dir, project.name)
                                self._modernize_dbt_packages_yml(dbt_target_dir)
                                self._set_dbt_indirect_selection_cautious(dbt_target_dir)
                                self._create_dbt_profiles(dbt_target_dir, project_dir)

                            # Generate YAML files for all components
                            print(f"📝 Generating component YAML files...")
                            self._generate_component_yaml_files(project)

                            # Generate definitions.py with asset customizations
                            print(f"📝 Generating definitions.py...")
                            self._generate_definitions_with_asset_customizations(project)

                            self._save_project(project)

                        else:
                            # No dbt projects found - scaffold as generic wrapper
                            print(f"ℹ️  No dbt projects found - scaffolding generic Dagster wrapper...")
                            self._scaffold_project_with_create_dagster(project)
                            self._save_project(project)

                            # Move cloned files into scaffolded project
                            project_dir = self._get_project_dir(project)
                            target_dir = project_dir / repo_name
                            print(f"📁 Moving repository to {target_dir}")
                            shutil.move(str(analyze_dir), str(target_dir))

                except subprocess.CalledProcessError as e:
                    print(f"Failed to clone repository: {e.stderr}")
                    raise ValueError(_why_no_repo(e.stderr)) from None
                except FileNotFoundError as e:
                    if e.filename != "git":
                        raise
                    raise ValueError("Git isn't installed on this computer. Install it from git-scm.com, then try again.") from None
        else:
            # No git repo - scaffold empty project
            print(f"🏗️  Scaffolding project structure with create-dagster...")
            self._scaffold_project_with_create_dagster(project)
            self._add_library_to_new_project(project)
            self._save_project(project)

        # Skip dependency installation during creation - will be done asynchronously
        # This allows the project to be returned to the user immediately (fast!)
        # Dependencies will be installed in the background via install_dependencies_async
        print(f"⏭️  Skipping dependency installation during creation (will install in background)")

        # For existing Dagster projects, skip scaffolding/generation steps
        if not is_existing_dagster_project:
            # Add components using dg scaffold (must come AFTER dependency installation)
            if project.components:
                print(f"📦 Scaffolding {len(project.components)} components...")
                self._scaffold_components(project)

            # Copy designer component classes (needed for custom primitives)
            print(f"📝 Copying designer component classes...")
            self._copy_component_classes_to_project(project)

            # Update pyproject.toml to register designer components (without .lib)
            self._update_pyproject_registry(project)

            # Generate definitions.py with custom lineage support
            print(f"📝 Generating definitions.py...")
            self._generate_definitions_with_asset_customizations(project)
        else:
            print(f"ℹ️  Skipping scaffolding steps - using existing Dagster project as-is")

        # From-scratch projects (no git_repo) don't come with a .git of
        # their own the way cloned/imported ones do -- init one now so
        # the project is push-able later without a separate "why isn't
        # this a repo" surprise. Best-effort: a missing git binary or
        # similar shouldn't fail project creation.
        if not project.git_repo:
            from .git_service import git_service as _git_service
            try:
                print(f"🔧 Initializing git repository...")
                _git_service.init_repo(self._get_project_dir(project), message="Initial commit from Dagster Designer")
            except Exception as e:
                print(f"⚠️  Failed to initialize git repo: {e}")

        print(f"✅ Project {project.name} created successfully!")
        print(f"{'='*60}\n")

        from .telemetry_service import log_designer_action
        log_designer_action("designer_project_created", {
            "has_git_repo": bool(project_create.git_repo),
            "is_dagster_plus": getattr(project, "is_dagster_plus", False),
        })

        return project

    def import_project(self, project_path: str) -> Project:
        """Import an existing Dagster project from disk.

        Args:
            project_path: Absolute path to the existing Dagster project directory

        Returns:
            Project object for the imported project

        Raises:
            ValueError: If the path is invalid or not a valid Dagster project
        """
        import shutil

        print(f"\n{'='*60}")
        print(f"📦 Importing existing Dagster project from: {project_path}")
        print(f"{'='*60}")

        # Validate path
        source_path = Path(project_path.strip().strip("'\"")).expanduser().resolve()  # as it is often pasted
        if not source_path.exists():
            raise ValueError(f"Path does not exist: {project_path}")

        if not source_path.is_dir():
            raise ValueError(f"Path is not a directory: {project_path}")

        # Check if it's a valid Dagster project by looking for pyproject.toml
        pyproject_file = source_path / "pyproject.toml"
        if not pyproject_file.exists():
            raise ValueError(f"Not a valid Dagster project (missing pyproject.toml): {project_path}")

        # Try to read pyproject.toml to extract project name
        try:
            with open(pyproject_file, "r", encoding="utf-8") as f:
                pyproject_data = toml.load(f)
            project_name = pyproject_data.get("project", {}).get("name", source_path.name)
        except Exception as e:
            print(f"⚠️  Warning: Could not read pyproject.toml: {e}")
            project_name = source_path.name

        # Generate new project ID
        project_id = str(uuid.uuid4())
        print(f"📋 Generated project ID: {project_id}")

        dir_name = _folder_name(project_id, project_name)

        # Create project object
        project = Project(
            id=project_id,
            name=project_name,
            description=f"Imported from {project_path}",
            directory_name=dir_name,
            is_imported=True,  # Mark as imported
            imported_from=str(source_path),
        )

        # Copy project to projects directory
        dest_path = self._get_project_dir(project)
        print(f"📁 Copying project to: {dest_path}")

        try:
            # Not its environment: that only works where it was made, is big, and its links often lead to a Python that is gone.
            shutil.copytree(source_path, dest_path, symlinks=False, ignore_dangling_symlinks=True,
                            ignore=shutil.ignore_patterns('.git', '.venv', '__pycache__', '*.pyc'))
            print(f"✅ Project files copied")
        except Exception as e:
            self._remove_unfinished(project_id)
            raise ValueError(f"Failed to copy project: {e}")

        # Install dependencies with uv
        print(f"📥 Installing project dependencies with uv...")
        offline_bundle.refresh_network_mode()
        output = self._install_dependencies_with_uv(project)
        # Left at 'installing', the app went on saying "Installing what this project needs" until Designer restarted.
        _dependency_status[project.id] = {'status': 'success', 'error': None, 'output': output}

        # Write any custom lineage edges as a native post_processing block
        print(f"🔧 Writing custom lineage support (defs.yaml post_processing)...")
        self._write_post_processing_defs_yaml(project)

        # Discover existing components in the project
        print(f"🔍 Discovering components in imported project...")
        self._discover_components(project)

        # Save project metadata
        print(f"💾 Saving project metadata...")
        self._save_project(project)

        print(f"✅ Project {project.name} imported successfully!")
        print(f"{'='*60}\n")

        from .telemetry_service import log_designer_action
        log_designer_action("designer_project_imported", {
            "is_dagster_plus": getattr(project, "is_dagster_plus", False),
        })

        return project

    def get_raw_project_json(self, project_id: str):
        """(version, stored JSON dict) for a project, from the same mtime cache get_project uses -- or None."""
        project_file = self._get_project_file(project_id)
        if not project_file.exists():
            return None
        st = project_file.stat()
        mtime = st.st_mtime
        cached = _project_json_cache.get(project_id)
        if cached is not None and cached[0] == mtime:
            data = cached[1]
        else:
            with open(project_file, "r", encoding="utf-8") as f:
                data = json.load(f)
            _project_json_cache[project_id] = (mtime, data)
        return (st.st_mtime_ns, st.st_size), data

    def get_project(self, project_id: str) -> Project | None:
        """Get a project by ID."""
        project_file = self._get_project_file(project_id)

        if not project_file.exists():
            return None

        mtime = project_file.stat().st_mtime
        cached = _project_json_cache.get(project_id)
        if cached is not None and cached[0] == mtime:
            data = cached[1]
        else:
            with open(project_file, "r", encoding="utf-8") as f:
                data = json.load(f)
            _project_json_cache[project_id] = (mtime, data)

        data = self._migrate_account_token_out(project_file, project_id, data)
        project = Project(**data)
        try:
            project.root_module = self.get_project_root_module(project)
        except Exception:
            project.root_module = project.directory_name

        # Enrich with partition configs from component files
        self._enrich_with_partition_configs(project)

        return project

    def _migrate_account_token_out(self, project_file: Path, project_id: str, data: dict) -> dict:
        """A project file holding a copy of the signed-in Dagster+ account's token (connected before projects stopped
        storing it) loses that copy: the token stays in the environment (the OS keychain on the desktop) and is read
        from there. A different, pasted token is kept. Only the token key changes in the file."""
        from .dagster_plus_token import is_account_token
        if not data.get("dagster_plus_token") or not is_account_token(data.get("dagster_plus_org"), data["dagster_plus_token"]):
            return data
        data = {k: v for k, v in data.items() if k != "dagster_plus_token"}
        try:
            _replace_file(project_file, json.dumps(data, indent=2, default=str))
            _project_json_cache[project_id] = (project_file.stat().st_mtime, data)
        except OSError:
            pass  # read-only checkout: keep using the file as it is; the token resolves from the environment anyway
        return data

    def list_projects(self) -> list[Project]:
        """List all projects."""
        projects = []

        for project_file in self.projects_dir.glob("*.json"):
            try:
                with open(project_file, "r", encoding="utf-8") as f:
                    data = json.load(f)
                    projects.append(Project(**data))
            except Exception:
                # Skip invalid project files
                continue

        # Sort by updated_at descending
        projects.sort(key=lambda p: p.updated_at, reverse=True)
        return projects

    def list_projects_summary(self) -> list[dict]:
        """List all projects with minimal metadata (optimized for large lists).

        This method only parses the essential fields from JSON files,
        skipping heavy data like graph nodes/edges and components.
        Much faster than list_projects() for displaying project lists.
        """
        from ..models.project import ProjectSummary

        projects = []

        for project_file in self.projects_dir.glob("*.json"):
            try:
                with open(project_file, "r", encoding="utf-8") as f:
                    data = json.load(f)
                    # Only extract the fields we need for the list view
                    summary = ProjectSummary(
                        id=data.get("id"),
                        name=data.get("name"),
                        description=data.get("description"),
                        created_at=data.get("created_at"),
                        updated_at=data.get("updated_at"),
                        git_repo=data.get("git_repo"),
                        is_imported=data.get("is_imported", False),
                        is_dagster_plus=data.get("is_dagster_plus", False),
                        dagster_plus_org=data.get("dagster_plus_org"),
                        dagster_plus_deployment=data.get("dagster_plus_deployment"),
                    )
                    projects.append(summary)
            except Exception as e:
                # Skip invalid project files
                print(f"Skipping invalid project file {project_file}: {e}")
                continue

        # Sort by updated_at descending
        projects.sort(key=lambda p: p.updated_at, reverse=True)
        return projects

    def update_project(self, project_id: str, project_update: ProjectUpdate) -> Project | None:
        """Update a project."""
        import sys
        from ..models.component import ComponentInstance
        from ..models.graph import PipelineGraph

        print(f"\n[update_project] ====== START ======", flush=True)
        print(f"[update_project] project_id: {project_id}", flush=True)
        sys.stdout.flush()

        project = self.get_project(project_id)
        if not project:
            print(f"[update_project] Project not found!", flush=True)
            return None

        # Update fields
        update_data = project_update.model_dump(exclude_unset=True)
        print(f"[update_project] update_data keys: {list(update_data.keys())}", flush=True)
        print(f"[update_project] 'components' in update_data: {'components' in update_data}", flush=True)
        print(f"[update_project] 'graph' in update_data: {'graph' in update_data}", flush=True)

        if "components" in update_data:
            print(f"[update_project] Number of components: {len(update_data['components'])}", flush=True)
        if "graph" in update_data:
            print(f"[update_project] Graph has {len(update_data['graph'].get('nodes', []))} nodes", flush=True)
        sys.stdout.flush()

        # Set when a partial graph (large project) was merged: only those nodes need follow-up processing below --
        # looping every node of a 30k-asset graph per save blocked the server for minutes.
        lazy_touched_ids: set[str] | None = None

        # As it was saved last, read from the file: what get_project gives shares its insides with the cache.
        try:
            saved_before = {c["id"]: c for c in json.loads(self._get_project_file(project_id).read_text(encoding="utf-8")).get("components") or []} if "components" in update_data else {}
        except (OSError, ValueError, KeyError, TypeError):
            saved_before = {}

        partitions_before = {n.id: _partitions(n) for n in project.graph.nodes} if project.graph else {}

        # Convert dicts to proper Pydantic models before setting
        for field, value in update_data.items():
            if field == "components" and isinstance(value, list):
                # Reconstruct ComponentInstance objects
                reconstructed_components = []
                for comp in value:
                    if isinstance(comp, dict):
                        reconstructed_components.append(ComponentInstance(**comp))
                    else:
                        reconstructed_components.append(comp)
                setattr(project, field, reconstructed_components)
                print(f"[update_project] Reconstructed {len(reconstructed_components)} components", flush=True)
            elif field == "graph" and isinstance(value, dict):
                # Reconstruct PipelineGraph object
                reconstructed_graph = PipelineGraph(**value)
                # Strip fields that GET /projects/{id} re-derives fresh every
                # request (_merge_local_asset_status / _merge_local_last_run_status
                # / _hydrate_cloud_graph) -- they're live status, never authored
                # content, and the merge functions only ever ADD them when they
                # find a fresh match, never clear a stale one. Confirmed live as
                # a real bug: the frontend's graph auto-save round-trips whatever
                # was in node.data straight back here, so without stripping them,
                # the very first auto-save after a page load permanently "locked
                # in" a snapshot of last_run_status in project.json -- it would
                # then sit there unchanged (not re-derived, since this endpoint
                # doesn't run the merge) regardless of what the real run history
                # later became. The frontend was also fixed to not send these in
                # the first place, but stripping here too means this can't
                # regress via some other caller.
                _ephemeral_node_fields = ("last_run_status", "stale_status", "freshness_status", "lens")
                for _node in reconstructed_graph.nodes:
                    for _f in _ephemeral_node_fields:
                        _node.data.pop(_f, None)
                # Safety net: a client that sends far fewer assets than are stored -- without saying it holds a
                # partial view -- is almost certainly one (a code path unaware of large-project mode). Never let that
                # shrink a big graph; merge instead. (Removing assets goes through the component-delete endpoints.)
                from .graph_index import LAZY_THRESHOLD
                _stored_assets = sum(1 for _n in project.graph.nodes if _n.node_kind == "asset")
                _incoming_assets = sum(1 for _n in reconstructed_graph.nodes if _n.node_kind == "asset")
                if (reconstructed_graph.lazy is None and _stored_assets > LAZY_THRESHOLD
                        and _incoming_assets < _stored_assets * 0.5):
                    print(f"[update_project] graph update carries {_incoming_assets} of {_stored_assets} assets; merging, not replacing", flush=True)
                    reconstructed_graph.lazy = {}
                if reconstructed_graph.lazy is not None:
                    # The client only holds part of a very large graph (see services/graph_index.py): merge what it
                    # sent into the stored graph rather than replacing it, which would drop every unloaded asset.
                    from .graph_index import merge_lazy_update
                    lazy_touched_ids = {n.id for n in reconstructed_graph.nodes}
                    reconstructed_graph = merge_lazy_update(project.graph, reconstructed_graph)
                setattr(project, field, reconstructed_graph)
                print(f"[update_project] Reconstructed graph with {len(reconstructed_graph.nodes)} nodes", flush=True)
            elif field == "custom_lineage" and isinstance(value, list):
                # Reconstruct CustomLineageEdge objects
                from ..models.project import CustomLineageEdge
                reconstructed_lineage = []
                for edge in value:
                    if isinstance(edge, dict):
                        reconstructed_lineage.append(CustomLineageEdge(**edge))
                    else:
                        reconstructed_lineage.append(edge)
                setattr(project, field, reconstructed_lineage)
                print(f"[update_project] Reconstructed {len(reconstructed_lineage)} custom lineage edges", flush=True)
            elif field == "asset_field_overrides" and isinstance(value, dict):
                # Reconstruct AssetFieldOverrides objects
                from ..models.project import AssetFieldOverrides
                reconstructed_overrides = {
                    k: (AssetFieldOverrides(**v) if isinstance(v, dict) else v)
                    for k, v in value.items()
                }
                setattr(project, field, reconstructed_overrides)
                print(f"[update_project] Reconstructed {len(reconstructed_overrides)} asset field override(s)", flush=True)
            elif field == "asset_post_processing_rules" and isinstance(value, list):
                # Reconstruct AssetPostProcessingRule objects
                from ..models.project import AssetPostProcessingRule
                reconstructed_rules = [
                    AssetPostProcessingRule(**r) if isinstance(r, dict) else r
                    for r in value
                ]
                setattr(project, field, reconstructed_rules)
                print(f"[update_project] Reconstructed {len(reconstructed_rules)} post-processing rule(s)", flush=True)
            else:
                setattr(project, field, value)

        # If components were updated, inject dependencies and reinstall
        if "components" in update_data:
            print(f"[update_project] Components updated! Calling YAML generation...", flush=True)
            sys.stdout.flush()
            self._update_project_dependencies(project)
            self._install_project_dependencies(project)
            # Generate YAML files for primitive components (job, schedule, sensor, asset_check)
            repartitioned = {n.id for n in project.graph.nodes if _partitions(n) != partitions_before.get(n.id)} if project.graph else set()
            unchanged = {c.id for c in project.components if c.id not in repartitioned and _same_settings(c, saved_before.get(c.id))}
            self._keep_what_is_newer_in_the_files(project, [c for c in project.components if c.id not in unchanged and c.id in saved_before], saved_before)
            self._generate_component_yaml_files(project, unchanged=unchanged)
            # Generate definitions.py with asset customizations
            self._generate_definitions_with_asset_customizations(project)
            print(f"[update_project] YAML generation and definitions completed", flush=True)
        elif "graph" in update_data:
            # If graph was updated, process partition configs for ALL nodes (including removals)
            print(f"[update_project] Graph updated! Processing partition configs...", flush=True)
            sys.stdout.flush()

            # Process ALL nodes to handle both additions and removals of partition configs
            nodes_to_process = [n for n in project.graph.nodes if lazy_touched_ids is None or n.id in lazy_touched_ids]
            # Where nothing changed there is nothing to write, and a template_vars.py of somebody's own stays.
            repartitioned_nodes = [n for n in nodes_to_process if _partitions(n) != partitions_before.get(n.id)]
            print(f"[update_project] Processing partition configs for {len(repartitioned_nodes)} node(s)...", flush=True)
            for node in repartitioned_nodes:
                # Skip nodes without data
                if not node.data:
                    continue

                # Process partition config (including null/disabled)
                # Find the component instance that matches this node
                component_found = False
                for component in project.components:
                    if component.id == node.id:
                        print(f"[update_project] Processing partition config for registered component: {component.id}", flush=True)
                        self._apply_component_partition_config(project, component)
                        component_found = True
                        break

                # If not found in registered components, it might be a community component
                if not component_found:
                    print(f"[update_project] Processing partition config for community component: {node.id}", flush=True)
                    # Create a simple object with just an id attribute
                    class PseudoComponent:
                        def __init__(self, component_id):
                            self.id = component_id

                    pseudo_component = PseudoComponent(node.id)
                    self._apply_component_partition_config(project, pseudo_component)
            print(f"[update_project] Partition config processing completed", flush=True)

            # Apply freshness policies from node data
            nodes_with_freshness_policies = []
            for node in nodes_to_process:
                if node.data and node.data.get("freshness_policy"):
                    nodes_with_freshness_policies.append(node)
                    print(f"[update_project] Found freshness policy on node: {node.id}", flush=True)

            if nodes_with_freshness_policies:
                print(f"[update_project] Applying freshness policies to {len(nodes_with_freshness_policies)} component(s)...", flush=True)
                # Find matching components and apply freshness policies
                for node in nodes_with_freshness_policies:
                    # Find the component instance that matches this node
                    component_found = False
                    for component in project.components:
                        if component.id == node.id:
                            print(f"[update_project] Applying freshness policy to registered component: {component.id}", flush=True)
                            self._apply_component_freshness_policy(project, component, node)
                            component_found = True
                            break

                    # If not found in registered components, it might be a community component
                    if not component_found:
                        print(f"[update_project] Applying freshness policy to community component: {node.id}", flush=True)
                        # Create a simple object with just an id attribute
                        class PseudoComponent:
                            def __init__(self, component_id):
                                self.id = component_id

                        pseudo_component = PseudoComponent(node.id)
                        self._apply_component_freshness_policy(project, pseudo_component, node)
                print(f"[update_project] Freshness policy application completed", flush=True)
            else:
                print(f"[update_project] No freshness policies found in graph", flush=True)
        else:
            print(f"[update_project] Neither components nor graph in update_data, skipping generation", flush=True)

        project.updated_at = datetime.now()
        self._save_project(project)
        print(f"[update_project] ====== END ======\n", flush=True)
        sys.stdout.flush()
        return project

    def discover_components_for_project(self, project_id: str) -> Project | None:
        """Discover components from YAML files in an existing project.

        This is useful for imported projects or when components are manually added.

        Args:
            project_id: The project ID

        Returns:
            Updated project with discovered components, or None if project not found
        """
        project = self.get_project(project_id)
        if not project:
            return None

        print(f"\n{'='*60}")
        print(f"🔍 Discovering components for project: {project.name}")
        print(f"{'='*60}")

        # Clear existing components before discovery
        original_count = len(project.components)
        project.components = []
        print(f"Cleared {original_count} existing components")

        # Discover components
        self._discover_components(project)

        # Save the updated project
        project.updated_at = datetime.now()
        self._save_project(project)

        print(f"✅ Component discovery complete! Found {len(project.components)} components")
        print(f"{'='*60}\n")

        return project

    def delete_project(self, project_id: str) -> bool:
        """Delete a project and its associated files."""
        import shutil

        project_file = self._get_project_file(project_id)

        if not project_file.exists():
            return False

        # Get project to find its directory
        project = self.get_project(project_id)

        # Delete project directory if it exists
        if project:
            project_dir = self._get_project_dir(project)
            if project_dir.exists():
                print(f"🗑️  Deleting project directory: {project_dir}")
                # Its warm run-history worker holds runs.db open, which blocks deleting the folder on Windows.
                from . import local_runs_worker
                local_runs_worker.stop_for(project_dir / ".designer_dagster_home")
                from . import knowledge_reader
                knowledge_reader.stop_for(project_dir)
                from . import warm_defs
                warm_defs.stop(project_dir)
                from . import library_forms
                library_forms.stop(project_dir)
                _delete_folder(project_dir)
                print(f"✅ Project directory deleted")

        from . import preview_store
        preview_store.forget_project(project_id)

        # Delete project JSON file
        project_file.unlink()
        print(f"✅ Project metadata deleted")

        return True

    def migrate_projects(self, target_dir: Path, action: str) -> dict:
        """Move or delete every project currently under self.projects_dir,
        as part of changing where new projects are created (the desktop
        app's Settings > Projects folder). `action` is "move" or "delete".

        Must be called against the CURRENT projects_dir, before whatever's
        switching PROJECTS_DIR to a new location actually does so -- once
        that happens this service (or its successor after a backend
        restart) can no longer find these projects to act on them.
        """
        import shutil

        from . import warm_defs
        warm_defs.stop()

        target_dir = Path(target_dir)
        if action == "move":
            target_dir.mkdir(parents=True, exist_ok=True)

        moved = 0
        deleted = 0
        skipped: list[dict] = []

        for project in self.list_projects():
            project_dir = self._get_project_dir(project)
            project_file = self._get_project_file(project.id)

            if action == "delete":
                if project_dir.exists():
                    _delete_folder(project_dir)
                if project_file.exists():
                    project_file.unlink()
                deleted += 1
                continue

            # action == "move"
            dest_dir = target_dir / project_dir.name
            dest_file = target_dir / project_file.name
            if dest_dir.exists() or dest_file.exists():
                skipped.append({"id": project.id, "name": project.name, "reason": "already exists at destination"})
                continue

            if project_dir.exists():
                # Each project's own .venv embeds absolute paths tied to
                # its old location and won't survive a move -- drop it here
                # so the app recreates it fresh next time this project
                # needs one, rather than carrying a silently broken venv
                # over to the new location.
                stale_venv = project_dir / ".venv"
                if stale_venv.exists():
                    _delete_folder(stale_venv)
                shutil.move(str(project_dir), str(dest_dir))
            if project_file.exists():
                shutil.move(str(project_file), str(dest_file))
            moved += 1

        return {"moved": moved, "deleted": deleted, "skipped": skipped}

    def clone_repo_for_project(self, project_id: str, git_repo: str, git_branch: str = "main") -> tuple[Project, str] | None:
        """Clone a git repository for an existing project.

        Returns:
            Tuple of (updated project, repo directory name) or None if project not found.
        """
        project = self.get_project(project_id)
        if not project:
            return None

        # Update project with git info
        project.git_repo = git_repo
        project.git_branch = git_branch
        project.updated_at = datetime.now()

        # Clone the repository
        result = self._clone_git_repo(project)
        repo_name = ""
        if result:
            repo_dir, repo_name = result
            print(f"Successfully cloned repository to {repo_dir}")
        else:
            raise RuntimeError(f"{git_repo} couldn't be downloaded. Check the address and the branch ({git_branch}), and that you may read it.")

        self._save_project(project)
        return project, repo_name

    def _save_project(self, project: Project):
        """Save a project to disk."""
        from ..api.designer_version import this_version
        from .library_versions import is_newer
        version = this_version()
        if version and (not project.saved_with or is_newer(version, project.saved_with)):
            project.saved_with = version
        _replace_file(self._get_project_file(project.id), json.dumps(project.model_dump(mode="json"), indent=2, default=str))

        # NOTE: We no longer write a root defs.yaml file because we use the modern
        # subdirectory structure where each component has its own defs.yaml in a subdirectory.
        # Writing both causes conflicts with Dagster's load_from_defs_folder.
        # self._write_defs_yaml(project)

        # Write custom lineage as a native post_processing block
        self._write_post_processing_defs_yaml(project)

    def _write_defs_yaml(self, project: Project):
        """Write all components to a defs.yaml file in the project directory.

        This creates a version-controllable YAML file that can be used as the source of truth.
        The file contains all components in multi-document YAML format (separated by ---).
        """
        import yaml

        project_dir = self._get_project_dir(project)

        # Find the defs directory (handles both src/module/defs and module/defs structures)
        defs_dir = None

        # First, try src/<module>/defs (scaffolded projects)
        if (project_dir / "src").exists():
            module_name = project.directory_name.replace("-", "_")
            candidate = project_dir / "src" / module_name / "defs"
            if candidate.exists():
                defs_dir = candidate

        # Then try <module>/defs at project root (imported projects)
        if not defs_dir:
            for item in project_dir.iterdir():
                if item.is_dir() and not item.name.startswith('.') and item.name not in ['src', 'tests', 'dbt_project', '.venv', '__pycache__']:
                    candidate = item / "defs"
                    if candidate.exists():
                        defs_dir = candidate
                        break

        if not defs_dir or not defs_dir.exists():
            print(f"[_write_defs_yaml] Could not find defs directory for project {project.name}")
            return

        # Generate YAML documents for each component
        yaml_docs = []

        for component in project.components:
            doc = {
                'type': component.component_type,
                'attributes': component.attributes
            }

            # Add optional fields if present (but not label - it's not valid in Dagster's schema)
            # ComponentInstance doesn't have description attribute
            # if needed in the future, add it to the model
            if component.translation:
                doc['translation'] = component.translation
            if component.post_processing:
                doc['post_processing'] = component.post_processing

            # Convert to YAML string
            yaml_str = yaml.dump(doc, default_flow_style=False, sort_keys=False)
            yaml_docs.append(yaml_str)

        # Combine with --- separators
        yaml_content = "---\n\n".join(yaml_docs)

        # Write to defs.yaml
        defs_yaml_file = defs_dir / "defs.yaml"

        with open(defs_yaml_file, "w", encoding="utf-8") as f:
            f.write(yaml_content)

        print(f"[_write_defs_yaml] Wrote {len(project.components)} components to {defs_yaml_file}")

    def _write_post_processing_defs_yaml(self, project: Project):
        """Write custom lineage edges AND per-asset group_name/owners/tags
        overrides as a native Dagster post_processing block in the
        project's root defs.yaml, instead of a side-channel
        custom_lineage.json file plus hand-rolled Python injected into
        definitions.py.

        Verified empirically: a root-level defs/defs.yaml declaring
        `type: dagster.DefsFolderComponent` with a `post_processing.assets[]`
        list adds a REAL asset dependency, reaching any descendant asset
        (a bare Python file, a dbt model, a component instance) regardless
        of which component produced it -- no per-component defs.yaml
        changes needed, and no custom "lineage component" required at all.
        `deps`/`group_name`/`owners`/`tags` are all attributes Dagster's
        own post-processing schema (SharedAssetKwargs) supports
        generically for every asset, not just `deps`.

        Merges edges from both project.custom_lineage (UI-drawn edges) and
        any DependencyGraphComponent instance's own `edges` attribute --
        same two sources the old custom_lineage.json writer merged -- plus
        project.asset_field_overrides for group_name/owners/tags. Both
        kinds of override are merged into ONE post_processing entry per
        target asset where they overlap, rather than two separate entries.

        dbt model TARGETS are skipped for `deps` only (same restriction the
        old definitions.py injection enforced): a dbt model's deps come
        from the dbt manifest/schema.yml, not this generic mechanism.
        group_name/owners/tags have no such restriction -- overriding them
        on a dbt-sourced asset via post_processing is Dagster's own
        documented pattern for per-model partitions/tags/owners.
        """
        import yaml as _yaml

        project_dir = self._get_project_dir(project)

        # Find the defs directory (handles both src/ and imported project structures)
        defs_dir = None

        # First, try <module>/defs at project root (imported projects)
        for item in project_dir.iterdir():
            if item.is_dir() and not item.name.startswith('.') and item.name not in ['src', 'tests', 'dbt_project', '.venv', '__pycache__']:
                potential_defs_dir = item / "defs"
                if potential_defs_dir.exists() and (potential_defs_dir / "__init__.py").exists():
                    defs_dir = potential_defs_dir
                    break

        # If not found, check for standard structure (src/module/defs)
        if not defs_dir:
            src_dir = project_dir / "src"
            if src_dir.exists() and src_dir.is_dir():
                for item in src_dir.iterdir():
                    if item.is_dir() and not item.name.startswith('.'):
                        potential_defs_dir = item / "defs"
                        if potential_defs_dir.exists():
                            defs_dir = potential_defs_dir
                            break

        if not defs_dir:
            print(f"⚠️  Could not find defs directory for custom-lineage defs.yaml", flush=True)
            return

        root_defs_yaml = defs_dir / "defs.yaml"

        # Migration cleanup -- nothing reads this anymore (definitions.py no
        # longer injects a loader for it).
        stale_json = defs_dir / "custom_lineage.json"
        if stale_json.exists():
            try:
                stale_json.unlink()
                print(f"🧹 Removed stale {stale_json} (replaced by {root_defs_yaml})", flush=True)
            except Exception as e:
                print(f"⚠️  Could not remove stale custom_lineage.json: {e}", flush=True)

        # 1. Edges from project.custom_lineage (UI-drawn edges)
        all_edges = [(edge.source, edge.target) for edge in project.custom_lineage]

        # 2. Edges from DependencyGraphComponent (YAML-based dependencies)
        dep_graph_component = next(
            (comp for comp in project.components
             if comp.component_type == 'dagster_component_templates.DependencyGraphComponent'),
            None
        )
        component_edges = []
        if dep_graph_component:
            component_edges = dep_graph_component.attributes.get('edges', [])
            for edge in component_edges:
                if isinstance(edge, dict) and 'source' in edge and 'target' in edge:
                    all_edges.append((edge['source'], edge['target']))

        # Dedup + drop self-loops, preserving first-seen order
        seen = set()
        unique_edges: list[tuple[str, str]] = []
        for source, target in all_edges:
            if source == target:
                print(f"⚠️  Skipping self-loop: {source} -> {target}", flush=True)
                continue
            if (source, target) in seen:
                continue
            seen.add((source, target))
            unique_edges.append((source, target))

        dbt_prefixes = ('models/', 'seeds/', 'snapshots/', 'analyses/')
        dbt_targets = {t for _, t in unique_edges if t.startswith(dbt_prefixes)}
        applicable_edges = [(s, t) for s, t in unique_edges if t not in dbt_targets]

        # Defense in depth: validate every target/source against the
        # project's CURRENT known asset keys before writing anything.
        # add_custom_lineage/set_asset_field_overrides already reject a
        # dangling key at creation time, but this also protects against
        # stale entries left over from BEFORE that validation existed (or
        # from an asset that was later renamed/deleted outside those two
        # code paths) -- confirmed live: a single stale target left over
        # from earlier pipeline-template-generated lineage data
        # (referencing an asset key that was never real, a naming-
        # convention mismatch with the actual ingestion component) crashed
        # loading of an entire real project the moment this mechanism went
        # from a no-op to actually being applied. A dangling TARGET raises
        # DagsterInvalidSubsetError and takes down the whole project; a
        # dangling source silently adds a phantom placeholder asset --
        # both are worth dropping rather than trusting blindly.
        #
        # dbt asset keys (models/seeds/snapshots/analyses) aren't reflected
        # as "asset" graph nodes the same way component-produced assets
        # are in every code path that calls this, so they're treated as
        # always-known here rather than risking false-positive drops.
        known_asset_keys = {
            node.data.get("asset_key", node.id)
            for node in project.graph.nodes
            if node.node_kind == "asset"
        }

        def _is_known(key: str) -> bool:
            return key in known_asset_keys or key.startswith(dbt_prefixes)

        dropped_dangling: set[str] = set()
        validated_edges = []
        for source, target in applicable_edges:
            if not _is_known(target):
                dropped_dangling.add(target)
                continue
            if not _is_known(source):
                dropped_dangling.add(source)
                continue
            validated_edges.append((source, target))
        applicable_edges = validated_edges

        # Group by target -- one post_processing entry per target asset.
        # deps and field overrides merge into the SAME entry where their
        # targets coincide, rather than writing two separate entries.
        target_to_attributes: dict[str, dict] = {}
        for source, target in applicable_edges:
            target_to_attributes.setdefault(target, {}).setdefault("deps", []).append(source)

        # post_processing REPLACES an asset's deps (Dagster merges only metadata and tags), so an entry listing just the
        # added sources dropped the asset's own inputs -- and Dagster refuses to drop an input the asset's function
        # reads ("Attempted to remove argument-backed dependency"), which broke loading the whole project. Keep the
        # asset's own deps (graph edges that aren't drawn lineage) ahead of the added ones.
        key_of = {node.id: node.data.get("asset_key", node.id) for node in project.graph.nodes}
        drawn = set(unique_edges)
        for target, attrs in target_to_attributes.items():
            if "deps" not in attrs:
                continue
            own = []
            for e in project.graph.edges:
                src, tgt = key_of.get(e.source, e.source), key_of.get(e.target, e.target)
                if tgt != target or getattr(e, "is_custom", False) or (src, tgt) in drawn or src in own:
                    continue
                own.append(src)
            attrs["deps"] = own + [d for d in attrs["deps"] if d not in own]

        override_count = 0
        for asset_key, overrides in (project.asset_field_overrides or {}).items():
            if not _is_known(asset_key):
                dropped_dangling.add(asset_key)
                continue
            attrs: dict = {}
            if overrides.description:
                attrs["description"] = overrides.description
            if overrides.group_name:
                attrs["group_name"] = overrides.group_name
            if overrides.owners:
                attrs["owners"] = overrides.owners
            if overrides.tags:
                attrs["tags"] = overrides.tags
            if overrides.kinds:
                attrs["kinds"] = overrides.kinds
            if overrides.late:
                attrs["freshness_policy"] = late_rules.reference(overrides.late)
            if not attrs:
                continue
            target_to_attributes.setdefault(asset_key, {}).update(attrs)
            override_count += 1

        if dropped_dangling:
            print(f"⚠️  Dropped post-processing entries referencing asset key(s) not found in "
                  f"this project (stale/renamed/typo'd): {', '.join(sorted(dropped_dangling))}", flush=True)

        # Project-wide rules (AssetPostProcessingRule): a real Dagster
        # selection expression, not a single literal key -- lets one rule
        # apply to many assets (e.g. "tag every staging model with owner
        # X"), which target_to_attributes's per-literal-key dict can't
        # express. Kept as separate entries rather than merged into
        # target_to_attributes, since a selector isn't a safe dedup key
        # the way a literal asset key is.
        rule_entries = []
        for rule in (project.asset_post_processing_rules or []):
            attrs: dict = {}
            if rule.group_name:
                attrs["group_name"] = rule.group_name
            if rule.owners:
                attrs["owners"] = rule.owners
            if rule.tags:
                attrs["tags"] = rule.tags
            if not attrs:
                continue
            # Only prefix if it DOESN'T already look like real selector
            # syntax -- a user typing real syntax (tag:/key:/group:/"*"/
            # boolean combinations) is responsible for it being correct,
            # the same way they would be hand-writing it in defs.yaml; a
            # user who just typed a bare asset name still gets the same
            # bare-string-crashes-the-whole-project protection as
            # AssetFieldOverrides.
            target = rule.target if (":" in rule.target or rule.target.strip() == "*") else f"key:{rule.target}"
            rule_entries.append({"target": target, "attributes": attrs})

        rules_module = defs_dir / f"{late_rules.MODULE}.py"
        ruled = any("freshness_policy" in a for a in target_to_attributes.values())
        if ruled:
            rules_module.write_text(late_rules.CODE, encoding="utf-8")
        else:
            rules_module.unlink(missing_ok=True)

        if root_defs_yaml.exists() and project.is_imported and not _written_by_designer(root_defs_yaml):
            _add_to_own_defs_yaml(root_defs_yaml, [
                {"target": f"key:{target}", "attributes": attrs} for target, attrs in target_to_attributes.items()] + rule_entries, ruled)
            return

        if not target_to_attributes and not rule_entries:
            if dbt_targets:
                print(f"⚠️  Cannot add dependencies to dbt models (define in dbt schema.yml): "
                      f"{', '.join(sorted(dbt_targets))}", flush=True)
            if root_defs_yaml.exists():
                try:
                    root_defs_yaml.unlink()
                    print(f"✅ Removed {root_defs_yaml} (no post-processing overrides remain)", flush=True)
                except Exception as e:
                    print(f"⚠️  Could not remove empty post-processing defs.yaml: {e}", flush=True)
            return

        # `key:` prefix, not a bare string -- confirmed directly: Dagster
        # resolves a bare-string target as a strict exact-key lookup that
        # raises DagsterInvalidSubsetError (crashing the whole project) if
        # it doesn't resolve, but an explicit `key:<same string>` degrades
        # gracefully to "matches nothing" for the same nonexistent key,
        # with IDENTICAL behavior to a bare string when the key DOES
        # exist (same deps/attributes applied, verified against a real
        # multi-part dbt-style key too). This makes the known_asset_keys
        # check above belt-and-suspenders (still useful: avoids littering
        # defs.yaml with no-op entries and gives a clear warning) rather
        # than the only thing preventing a crash.
        defs_yaml_content = {
            "type": "dagster.DefsFolderComponent",
            **({"template_vars_module": f".{late_rules.MODULE}"} if ruled else {}),
            "post_processing": {
                "assets": [
                    {"target": f"key:{target}", "attributes": attrs}
                    for target, attrs in target_to_attributes.items()
                ] + rule_entries
            },
        }

        with open(root_defs_yaml, "w", encoding="utf-8") as f:
            _yaml.dump(defs_yaml_content, f, default_flow_style=False, sort_keys=False)

        if dbt_targets:
            print(f"⚠️  Cannot add dependencies to dbt models (define in dbt schema.yml): "
                  f"{', '.join(sorted(dbt_targets))}", flush=True)
        print(f"✅ Written {root_defs_yaml} with {len(applicable_edges)} custom lineage edge(s) "
              f"({len(project.custom_lineage)} from UI, {len(component_edges)} from DependencyGraphComponent), "
              f"{override_count} field override(s), {len(rule_entries)} project-wide rule(s)",
              flush=True)

    def _extract_repo_name(self, git_repo: str) -> str:
        """Extract repository name from git URL.

        Examples:
            https://github.com/dbt-labs/jaffle-shop-classic.git -> jaffle-shop-classic
            git@github.com:user/my-repo.git -> my-repo
            https://github.com/user/repo -> repo
        """
        # Remove trailing .git if present
        repo_url = git_repo.replace('\\', '/').rstrip('/')  # a folder on Windows has the other slashes
        if repo_url.endswith('.git'):
            repo_url = repo_url[:-4]

        # Extract the last part of the path
        repo_name = repo_url.split('/')[-1]

        # Remove any query parameters or fragments
        repo_name = repo_name.split('?')[0].split('#')[0]

        return repo_name

    def _clone_git_repo(self, project: Project) -> tuple[Path, str] | None:
        """Clone a git repository for the project.

        Supports GitHub web URLs like:
        - https://github.com/user/repo/tree/branch/path/to/dir

        Returns:
            Tuple of (path to cloned repository or subdirectory, directory name) or None if cloning failed.
        """
        if not project.git_repo:
            return None

        from .git_service import GitService

        # Parse the GitHub URL to extract repo, branch, and subdirectory
        parsed = GitService.parse_github_url(project.git_repo)
        repo_url = parsed['repo_url']
        branch = parsed['branch'] if parsed['branch'] != 'main' else project.git_branch
        subdir = parsed['subdir']

        project_dir = self._get_project_dir(project)
        repo_name = self._extract_repo_name(repo_url)
        repo_dir = project_dir / repo_name

        try:
            print(f"📦 Cloning git repository...")
            print(f"   URL: {repo_url}")
            print(f"   Branch: {branch}")
            if subdir:
                print(f"   Subdirectory: {subdir}")

            # Clone the repository
            subprocess.run(
                ["git", "clone", "--depth", "1", "-b", branch, repo_url, str(repo_dir)],
                cwd=str(project_dir),
                check=True,
                capture_output=True,
                text=True, encoding="utf-8", errors="replace",
            )

            # If a subdirectory was specified, return that path instead
            if subdir:
                subdir_path = repo_dir / subdir
                if not subdir_path.exists():
                    print(f"⚠️  Warning: Subdirectory '{subdir}' not found in repository")
                    print(f"   Using root directory instead")
                    return repo_dir, repo_name
                print(f"✅ Using subdirectory: {subdir}")
                return subdir_path, repo_name

            return repo_dir, repo_name
        except subprocess.CalledProcessError as e:
            print(f"Failed to clone repository: {e.stderr}")
            return None

    def _update_project_dependencies(self, project: Project):
        """Update pyproject.toml with dependencies for all project components."""
        # Skip for imported Dagster projects - they manage their own dependencies.
        # Same guard gap as _generate_component_yaml_files/_generate_definitions_with_
        # asset_customizations: dagster_package_subdir alone misses a plain
        # src-layout or flat-layout import with no subdir. Worse than those two --
        # this one doesn't just build a bogus path, it actively rewrites a real
        # project's pyproject.toml via Python's `toml` library, which doesn't
        # preserve tomlkit-compatible table ordering. That corrupted a real
        # project's [tool.dg] table into a structure `dg` itself then refuses to
        # parse ("Expected 'tool.dg' to be Table, but got OutOfOrderTableProxy"),
        # breaking every subsequent `dg` invocation against that project until the
        # file is manually fixed. Confirmed live.
        if project.dagster_package_subdir or project.is_imported:
            print(f"⏭️  Skipping dependency update for imported Dagster project" + (f" (code in {project.dagster_package_subdir}/)" if project.dagster_package_subdir else ""))
            return

        project_dir = self._get_project_dir(project)
        pyproject_path = project_dir / "pyproject.toml"

        if not pyproject_path.exists():
            return

        try:
            # Read current pyproject.toml
            with open(pyproject_path, "r", encoding="utf-8") as f:
                pyproject_data = toml.load(f)

            # Get current dependencies
            current_deps = set(pyproject_data.get("project", {}).get("dependencies", []))

            # Collect all required dependencies from components
            for component in project.components:
                component_deps = component_registry.get_dependencies(component.component_type)
                for dep in component_deps:
                    # Extract package name (before >= or ==)
                    pkg_name = dep.split(">=")[0].split("==")[0].strip()

                    # Remove any existing version of this package
                    current_deps = {d for d in current_deps if not d.startswith(pkg_name)}

                    # Add the new version
                    current_deps.add(dep)

            # Update dependencies in pyproject data
            if "project" not in pyproject_data:
                pyproject_data["project"] = {}
            pyproject_data["project"]["dependencies"] = sorted(list(current_deps))

            # Write back to file
            with open(pyproject_path, "w", encoding="utf-8") as f:
                toml.dump(pyproject_data, f)

            print(f"Updated dependencies for project {project.id}: {sorted(current_deps)}")

        except Exception as e:
            print(f"Failed to update dependencies for project {project.id}: {e}")

    def _create_project_virtualenv(self, project: Project):
        """Create a virtualenv for the project."""
        project_dir = self._get_project_dir(project).resolve()
        venv_dir = project_dir / ".venv"

        if venv_dir.exists():
            print(f"Virtualenv already exists for project {project.id}")
            return

        try:
            print(f"Creating virtualenv for project {project.id}...")
            venv.create(str(venv_dir), with_pip=True)
            print(f"Created virtualenv at {venv_dir}")
        except Exception as e:
            print(f"Failed to create virtualenv for project {project.id}: {e}")

    def _install_project_dependencies(self, project: Project):
        """Install dependencies into the project's virtualenv."""
        # Skip for imported Dagster projects - they manage their own dependencies.
        # Same guard gap as _update_project_dependencies just above -- see there.
        if project.dagster_package_subdir or project.is_imported:
            print(f"⏭️  Skipping dependency installation for imported Dagster project" + (f" (code in {project.dagster_package_subdir}/)" if project.dagster_package_subdir else ""))
            return

        project_dir = self._get_project_dir(project).resolve()
        venv_dir = project_dir / ".venv"

        # Get the path to pip in the venv
        pip_path = venv_bin_path(venv_dir, "pip")

        if not pip_path.exists():
            print(f"Pip not found in virtualenv for project {project.id} at {pip_path}")
            return

        try:
            print(f"Installing dependencies for project {project.id}...")
            # Install the project in editable mode (which installs dependencies from pyproject.toml)
            result = subprocess.run(
                [str(pip_path.resolve()), "install", "-e", ".", "--quiet"],
                cwd=str(project_dir),
                capture_output=True,
                text=True, encoding="utf-8", errors="replace",
                timeout=300,  # 5 minute timeout
            )

            if result.returncode == 0:
                print(f"Successfully installed dependencies for project {project.id}")
            else:
                print(f"Failed to install dependencies for project {project.id}: {result.stderr}")
        except subprocess.TimeoutExpired:
            print(f"Timeout installing dependencies for project {project.id}")
        except Exception as e:
            print(f"Error installing dependencies for project {project.id}: {e}")

    def _get_project_python_path(self, project: Project) -> Path:
        """Get the path to python executable in the project's virtualenv."""
        project_dir = self._get_project_dir(project)
        venv_dir = project_dir / ".venv"
        return venv_bin_path(venv_dir, "python")

    def _get_project_dg_path(self, project: Project) -> Path:
        """Get the path to dg executable in the project's virtualenv."""
        project_dir = self._get_project_dir(project)
        venv_dir = project_dir / ".venv"
        return venv_bin_path(venv_dir, "dg")

    def get_project_root_module(self, project: Project) -> str:
        """The actual importable Python module name for this project.

        For a project Designer scaffolded itself, this always equals
        project.directory_name -- _patch_pyproject_for_dg sets
        [tool.dg.project].root_module to exactly that at creation time. But
        an imported existing Dagster project keeps whatever root_module its
        own pyproject.toml already declared (e.g. "orchestration_poc"),
        which has no relation to project.directory_name (Designer's own
        `project_<id>_<slug>` folder-naming convention) at all. A caller
        that assumes they're the same and does `import {directory_name}`
        gets a real, confusing "No module named 'project_68355dcd_yellow'"
        for a module that was never going to exist -- reproduced live
        against eric-thomas-dagster/Yellow_Taxi_Orchestration_PoC (real
        root_module "orchestration_poc"). Falls back to directory_name only
        when pyproject.toml doesn't declare one.
        """
        project_dir = self._get_project_dir(project)
        if project.dagster_package_subdir:
            project_dir = project_dir / project.dagster_package_subdir
        pyproject_path = project_dir / "pyproject.toml"
        if pyproject_path.exists():
            try:
                pyproject_data = toml.load(pyproject_path)
                root_module = pyproject_data.get("tool", {}).get("dg", {}).get("project", {}).get("root_module")
                if root_module:
                    return root_module
            except Exception:
                pass
        return project.directory_name

    def _ensure_hatchling_force_include_paths_exist(self, project_dir: Path) -> None:
        """Pre-creates any hatchling force-include source paths that don't exist yet.

        [tool.hatch.build.targets.wheel.force-include] maps source paths
        (relative to the project root) to their location inside the built
        wheel -- hatchling requires every source path to already exist on
        disk, even for an editable install, or the build fails outright
        with FileNotFoundError. A dg-scaffolded project with a state-backed
        dbt component commonly force-includes a `.local_defs_state`
        directory that's only ever created at runtime (the first time dg
        loads the project), so a fresh git clone -- which never had that
        runtime-only directory committed -- can't even get through `uv
        sync` before dg ever gets a chance to create it. An empty
        placeholder directory is all hatchling actually needs here; dg
        populates it normally once the project loads for real.
        """
        pyproject_path = project_dir / "pyproject.toml"
        if not pyproject_path.exists():
            return
        try:
            pyproject_data = toml.load(pyproject_path)
            force_include = (
                pyproject_data.get("tool", {})
                .get("hatch", {})
                .get("build", {})
                .get("targets", {})
                .get("wheel", {})
                .get("force-include", {})
            )
            for source in force_include.keys():
                source_path = project_dir / source
                if not source_path.exists():
                    print(f"📁 Pre-creating hatchling force-include path (doesn't exist yet on a fresh clone): {source}")
                    source_path.mkdir(parents=True, exist_ok=True)
        except Exception as e:
            print(f"⚠️  Error checking hatchling force-include paths: {e}")

    def _ensure_env_file_from_example(self, project_dir: Path) -> list[str]:
        """Bootstraps a .env from .env.example/.env.sample for a freshly
        imported project that doesn't have one yet, activating documented
        defaults for commented-out lines where it looks safe to.

        A real, hand-written Dagster project commonly reads required config
        via bare `os.getenv("SOME_VAR")` with no fallback in its own Python
        code, even when its own .env.example documents a default in a
        comment (e.g. "# ELT_REPO_BRANCH=main -- optional, defaults to
        'main'") -- the defaulting only exists as documentation, not code.
        Without any .env at all, that surfaces as a raw pydantic
        ValidationError ("Input should be a valid string", input_value=None)
        deep in the project's own component, which is a confusing dead end
        for anyone importing a real-world repo. Confirmed live importing a
        real "ELT" demo project.

        This can't reliably tell a genuine default ("main", "pipelines",
        "localhost") from an illustrative placeholder for a credential
        ("your_password", "sk_test_your_key", "/path/to/creds.json") just
        from the .env.example format -- so it only activates a commented
        default when the value doesn't look like a placeholder (a small
        denylist of common placeholder markers), and never touches a
        variable that's already uncommented (even if empty) -- those are
        already "on", intentionally blank, and up to the user to fill in via
        Designer's own env vars panel.

        Returns the list of variable names it activated, for logging.
        """
        env_path = project_dir / ".env"
        if env_path.exists():
            return []

        example_path = project_dir / ".env.example"
        if not example_path.exists():
            example_path = project_dir / ".env.sample"
        if not example_path.exists():
            return []

        placeholder_markers = [
            "your_", "you_", "example", "changeme", "change_me", "<", ">",
            "xxx", "todo", "replace", "fixme", "path/to", "sk_test_",
            "sk_live_", "ghp_your", "_here", "placeholder", "xxxx",
        ]

        activated: list[str] = []
        out_lines: list[str] = []
        try:
            for line in example_path.read_text(encoding="utf-8").splitlines():
                stripped = line.strip()
                match = re.match(r"^#\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+)$", stripped)
                if match:
                    key, value = match.group(1), re.split(r"\s+(?:--|–|—)\s", match.group(2))[0].strip()  # not the remark after it
                    if value and not any(m in value.lower() for m in placeholder_markers):
                        out_lines.append(f"{key}={value}")
                        activated.append(key)
                        continue
                out_lines.append(line)

            env_path.write_text("\n".join(out_lines) + "\n", encoding="utf-8")
            if activated:
                print(f"📝 Created .env from {example_path.name}, activated documented defaults: {', '.join(activated)}")
                print(f"   Review/edit these (and any other required variables) in the project's Environment Variables panel.")
            else:
                print(f"📝 Created .env from {example_path.name} (no safe defaults to activate -- all variables still need real values)")
        except Exception as e:
            print(f"⚠️  Error bootstrapping .env from {example_path.name}: {e}")
        return activated

    # Nearly every first step in a blank project (CSV File, Excel, a database, the recipe editor's pipelines) is one of
    # Eric's component library's components. Listing the library before the background `uv sync` installs it with
    # everything else; otherwise the first "Add data" pick installs it separately, which measured ~4 minutes on top
    # of the ~2 minute project setup (download, a second resolve, and a full copy plus bytecode compile).
    NEW_PROJECT_PACKAGES = ["dagster-community-components", "pandas"]

    def _add_library_to_new_project(self, project: Project) -> None:
        try:
            from .starter_templates_service import add_packages
            pyproject = self._get_project_dir(project) / "pyproject.toml"
            if pyproject.exists():
                added = add_packages(pyproject, self.NEW_PROJECT_PACKAGES)
                if added:
                    print(f"📦 Added {', '.join(added)} to the new project's dependencies (installed by the first sync)")
        except Exception as e:  # never block project creation on this
            print(f"⚠️  Could not add the component library to the new project: {e}")

    def _scaffold_project_with_create_dagster(self, project: Project):
        """Scaffold project using create-dagster command."""
        dir_name = _folder_name(project.id, project.name)

        # Store the directory name in the project
        project.directory_name = dir_name
        project_dir = self._get_project_dir(project)

        try:
            # cwd explicit rather than inherited -- project_dir doesn't exist
            # yet (create-dagster is what creates it), so use projects_dir,
            # the nearest ancestor guaranteed to exist. See the git clone
            # cwd fix earlier in this file for why this matters: a
            # double-click/drag-installed launch (through LaunchServices)
            # can leave the backend process with a working directory this
            # kind of child process can't resolve, even though the
            # directory is completely valid.
            result = subprocess.run(
                [find_uv_binary("uvx"), "create-dagster", "project", str(project_dir), "--no-uv-sync", "--verbose"],
                cwd=str(self.projects_dir),
                # create-dagster may itself shell out to bare "uv" --
                # see templates_registry.py's CLI install call for why
                # this matters.
                env=env_with_bundled_uv_on_path(),
                capture_output=True,
                text=True, encoding="utf-8", errors="replace",
                timeout=120,
            )

            if result.returncode != 0:
                print(f"Failed to create project with create-dagster: {result.stderr}")
                raise Exception(f"create-dagster failed: {result.stderr}")

            print(f"Successfully scaffolded project at {project_dir}")
            if offline_bundle.offline_mode_active():
                offline_bundle.narrow_requires_python(project_dir)

        except subprocess.TimeoutExpired:
            print(f"Timeout running create-dagster")
            raise
        except Exception as e:
            print(f"Error running create-dagster: {e}")
            raise

    def _scaffold_components(self, project: Project):
        """Scaffold components using dg scaffold defs commands."""
        project_dir = self._get_project_dir(project)
        venv_dir = project_dir / ".venv"

        # Get the path to dg in the project's virtualenv
        dg_path = venv_bin_path(venv_dir, "dg")

        if not dg_path.exists():
            print(f"dg not found in virtualenv at {dg_path}")
            return

        for component in project.components:
            try:
                # Skip custom components (they use YAML generation instead of dg scaffold)
                if "dagster_designer_components" in component.component_type:
                    print(f"Skipping scaffold for custom component {component.id} - will use YAML generation")
                    continue

                # Build the scaffold command based on component type
                if component.component_type == "dagster_dbt.DbtProjectComponent":
                    # Use 'project' field (the new standard) or fall back to legacy 'project_path'
                    project_path = component.attributes.get("project") or component.attributes.get("project_path", "dbt")
                    folder_name = component.id

                    # Call the venv's own dg binary directly rather than
                    # `bash -c "source venv/bin/activate && dg ..."` --
                    # bash doesn't exist on Windows at all, and "activating"
                    # is unnecessary noise anyway: a venv's own console
                    # scripts already resolve their environment correctly
                    # when invoked by full path, activated or not (same
                    # reasoning as every other venv_bin_path() call site).
                    # Passing args as a list also sidesteps the shell
                    # quoting this used to need for the default projects
                    # folder's space (~/Documents/Dagster Designer/...).
                    from ..core.uv_binary import project_subprocess_env
                    result = subprocess.run(
                        [str(dg_path.resolve()), "scaffold", "defs", "dagster_dbt.DbtProjectComponent", folder_name, "--project-path", str(project_path)],
                        cwd=str(project_dir.resolve()),
                        env=project_subprocess_env(project_dir),
                        capture_output=True,
                        text=True, encoding="utf-8", errors="replace",
                        timeout=60,
                    )

                    if result.returncode == 0:
                        print(f"Successfully scaffolded component {component.id}")

                        # Apply partition configuration if present
                        self._apply_component_partition_config(project, component)
                    else:
                        print(f"Failed to scaffold component {component.id}: {result.stderr}")

            except Exception as e:
                print(f"Error scaffolding component {component.id}: {e}")

    def _enrich_with_partition_configs(self, project: Project) -> None:
        """
        Enrich project graph nodes with partition configs read from component files.

        Args:
            project: The project to enrich
        """
        if not project.graph or not project.graph.nodes:
            return

        project_dir = self._get_project_dir(project)
        defs_dir = project_dir / "src" / self.get_project_root_module(project) / "defs"

        if not defs_dir.exists():
            return

        # Iterate through graph nodes and read partition configs
        for node in project.graph.nodes:
            # Skip if partition_config is already set
            if node.data and node.data.get("partition_config"):
                continue

            # Get component directory
            component_dir = defs_dir / node.id

            if not component_dir.exists():
                continue

            # Read partition config from component files
            partition_config = partition_service.read_partition_config(component_dir)

            if partition_config:
                # Attach to node data
                if not node.data:
                    node.data = {}
                node.data["partition_config"] = partition_config.model_dump()
                print(f"[Project Service] Loaded partition config for component: {node.id}")

    def _apply_component_partition_config(self, project: Project, component):
        """
        Apply partition configuration to a component from its node data.

        Args:
            project: The project containing the component
            component: Component instance to apply partitions to
        """
        try:
            # Find the component node in the graph to get partition_config
            if not project.graph or not project.graph.nodes:
                return

            component_node = None
            for node in project.graph.nodes:
                if node.id == component.id:
                    component_node = node
                    break

            if not component_node or not component_node.data:
                return

            # Get component directory first
            project_dir = self._get_project_dir(project)
            component_dir = project_dir / "src" / self.get_project_root_module(project) / "defs" / component.id

            if not component_dir.exists():
                print(f"[Partition] Component directory not found: {component_dir}")
                return

            # Check if partition_config exists in node data
            partition_config_data = component_node.data.get("partition_config")

            if not partition_config_data or (isinstance(partition_config_data, dict) and not partition_config_data.get("enabled", True)):
                # No partition config OR enabled=false means partitions are disabled
                # Create a disabled partition config to remove partition files
                partition_config = PartitionConfig(
                    enabled=False,
                    partition_type="daily",
                    start_date=None,
                    end_date=None,
                    timezone="UTC",
                    cron_schedule=None,
                    fmt=None,
                    partition_keys=[],
                    var_name="component_partitions_def"
                )
                print(f"[Partition] Removing partition config from {component.id} (enabled=false or null)")
            else:
                # Parse partition config from node data
                partition_config = PartitionConfig(**partition_config_data)
                print(f"[Partition] Applying partition config to {component.id} (enabled=true)")

            # Apply partition configuration (will remove if disabled)
            partition_service.apply_partition_config(component_dir, partition_config)

        except Exception as e:
            print(f"[Partition] Error applying partition config to {component.id}: {e}")

    def _apply_component_freshness_policy(self, project: Project, component, node):
        """
        Apply freshness policy configuration to a component from its node data.

        Args:
            project: The project containing the component
            component: Component instance to apply freshness policy to
            node: The graph node containing the freshness_policy data
        """
        try:
            if not node.data:
                return

            # Check if freshness_policy exists in node data
            freshness_policy_data = node.data.get("freshness_policy")
            if not freshness_policy_data:
                return

            # Parse freshness policy
            freshness_policy = FreshnessPolicy(**freshness_policy_data)

            # Get component directory
            project_dir = self._get_project_dir(project)
            component_dir = project_dir / "src" / self.get_project_root_module(project) / "defs" / component.id

            if not component_dir.exists():
                print(f"[Freshness] Component directory not found: {component_dir}")
                return

            # Extract asset_key from node data for env var naming
            asset_key = node.data.get("asset_key", node.id)

            # Apply freshness policy configuration (including .env.example generation)
            freshness_service.apply_freshness_policy(
                component_dir,
                freshness_policy,
                asset_key=asset_key,
                project_dir=project_dir
            )

        except Exception as e:
            print(f"[Freshness] Error applying freshness policy to {component.id}: {e}")

    async def install_dependencies_async(self, project: Project):
        """Install dependencies asynchronously in the background.

        This allows the project to be returned to the user immediately while
        dependencies are installed in the background. Status is tracked in _dependency_status.
        """
        # Get or create lock for this project
        if project.id not in _dependency_locks:
            _dependency_locks[project.id] = asyncio.Lock()

        async with _dependency_locks[project.id]:
            # Set status to installing
            _dependency_status[project.id] = {'status': 'installing', 'error': None, 'output': ''}
            print(f"🔄 [ASYNC] Starting dependency installation for project {project.id}...")

            try:
                # Run the synchronous install in a thread pool to not block
                loop = asyncio.get_event_loop()
                await loop.run_in_executor(None, offline_bundle.refresh_network_mode)
                output = await loop.run_in_executor(None, self._install_dependencies_with_uv, project)

                # Success!
                _dependency_status[project.id] = {'status': 'success', 'error': None, 'output': output}
                print(f"✅ [ASYNC] Dependencies installed successfully for project {project.id}")
                from . import library_forms
                await loop.run_in_executor(None, library_forms.start_for, self._get_project_dir(project))

            except Exception as e:
                error_msg = str(e)
                # Get any output that was captured before the error
                current_output = _dependency_status[project.id].get('output', '')
                _dependency_status[project.id] = {'status': 'error', 'error': error_msg, 'output': current_output}
                print(f"❌ [ASYNC] Failed to install dependencies for project {project.id}: {error_msg}")

    async def wait_until_installed(self, project_id: str) -> None:
        """Wait for a new project's first install, if one is running: adding a step before its packages are there fails."""
        lock = _dependency_locks.get(project_id)
        if lock is not None:
            async with lock:
                pass

    def still_installing(self, project_id: str) -> bool:
        lock = _dependency_locks.get(project_id)
        return lock is not None and lock.locked()

    def get_dependency_status(self, project_id: str) -> Dict[str, str]:
        """Get the current dependency installation status for a project."""
        return _dependency_status.get(project_id, {'status': 'idle', 'error': None, 'output': ''})

    def _install_dependencies_with_uv(self, project: Project) -> str:
        """Install dependencies using uv.

        Returns:
            str: Combined stdout and stderr output from all installation commands
        """
        project_dir = self._get_project_dir(project)
        output_lines = []
        # import_project() calls this directly (the status entry is otherwise created by the async
        # wrapper), and log() below writes into it -- importing a folder died with KeyError: <project id>.
        _dependency_status.setdefault(project.id, {'status': 'installing', 'error': None, 'output': ''})

        def log(msg: str):
            """Log message to both console and output buffer"""
            print(msg)
            output_lines.append(msg)
            # Update status immediately so user sees the message
            _dependency_status[project.id]['output'] = '\n'.join(output_lines)

        log(f"🔍 Starting dependency installation for project {project.id}")
        log(f"📂 Project directory: {project_dir}")
        log(f"⚙️  Using UV directly (not uvx) for faster performance")
        log(f"📦 UV cache: ~/.cache/uv/ (730+ packages cached)")

        # On Windows, directories cloned or moved from temp locations can
        # inherit restrictive ACLs that block writes (WinError 5). Fix the
        # permissions upfront so that later steps (dbt manifest generation,
        # uv venv creation, etc.) don't fail with "Access is denied".
        if sys.platform == "win32":
            try:
                result = subprocess.run(
                    ["icacls", str(project_dir), "/grant", f"{os.environ.get('USERNAME', 'Users')}:(OI)(CI)F", "/T", "/Q"],
                    capture_output=True,
                    text=True, encoding="utf-8", errors="replace",
                )
                if result.returncode != 0:
                    log(f"⚠️  icacls permission fix returned {result.returncode}: {result.stderr.strip()}")
                else:
                    log(f"✅ Fixed directory permissions on Windows")
            except Exception as e:
                log(f"⚠️  Could not fix directory permissions: {e}")

        # A project created offline was limited to the bundled Python; online again, give it back its own range.
        if not offline_bundle.offline_mode_active() and offline_bundle.restore_requires_python(project_dir):
            log("ℹ️  Restored the project's requires-python (it was narrowed while creating it offline)")

        activated_env_vars = self._ensure_env_file_from_example(project_dir)
        if activated_env_vars:
            log(f"📝 Created .env with documented defaults for: {', '.join(activated_env_vars)} (review in the project's Environment Variables panel)")

        # Universal, project-type-agnostic hook (unlike the cookiecutter-dbt
        # scaffolding call sites above, which only run for a project Designer
        # itself wraps a fresh Dagster scaffold around) -- an imported
        # project that's ALREADY a full Dagster project with an embedded dbt
        # component (confirmed live: chicago_bulls_analytics) never goes
        # through those, so it needs this fix applied here instead, keyed
        # off wherever its dbt_project.yml actually lives rather than any
        # particular import code path.
        for dbt_dir in self._find_dbt_projects_recursive(project_dir):
            self._set_dbt_indirect_selection_cautious(dbt_dir)

        try:
            # For imported Dagster projects with subdirectory structure, handle differently
            if project.is_imported and project.dagster_package_subdir:
                log(f"ℹ️  Detected imported Dagster project with package in subdirectory: {project.dagster_package_subdir}/")

                # Create venv at project root
                venv_dir = project_dir / ".venv"
                if not venv_dir.exists():
                    log(f"📦 Creating virtual environment at {venv_dir}...")
                    result = subprocess.run(
                        [find_uv_binary("uv"), "venv", ".venv"],
                        cwd=str(project_dir),
                        capture_output=True,
                        text=True, encoding="utf-8", errors="replace"
                    )
                    if result.returncode != 0:
                        raise subprocess.CalledProcessError(result.returncode, result.args, result.stdout, result.stderr)
                    log(f"✅ Virtual environment created")

                # Install dagster-dg-cli and dagster-dg-core (provides the dg CLI)
                log(f"📦 Step 1/3: Installing dagster-dg-cli and dagster-dg-core...")
                import time

                # Use uv pip install with --python flag
                venv_python = str(venv_bin_path(venv_dir, "python").absolute())
                result = subprocess.run(
                    [find_uv_binary("uv"), "pip", "install", "--python", venv_python, "dagster-dg-cli", "dagster-dg-core"],
                    cwd=str(project_dir),
                    capture_output=True,
                    text=True, encoding="utf-8", errors="replace"
                )
                if result.returncode != 0:
                    log(f"❌ Failed to install dagster-dg-cli: {result.stderr}")
                    raise subprocess.CalledProcessError(result.returncode, result.args, result.stdout, result.stderr)
                log(f"✅ dagster-dg-cli installed")

                # Install the project from subdirectory (includes all dependencies)
                log(f"📦 Step 2/3: Installing project and dependencies from {project.dagster_package_subdir}/...")
                install_dir = project_dir / project.dagster_package_subdir

                start_time = time.time()
                # Use --python flag to target the venv (same approach as Steps 1 and 3)
                process = subprocess.Popen(
                    [find_uv_binary("uv"), "pip", "install", "--python", venv_python, "-e", ".[dev]"],
                    cwd=str(install_dir),
                    stdout=subprocess.PIPE,
                    stderr=subprocess.STDOUT,
                    text=True, encoding="utf-8", errors="replace",
                    bufsize=1,
                )

                for line in process.stdout:
                    line = line.rstrip()
                    if line:
                        output_lines.append(f"   {line}")
                        _dependency_status[project.id]['output'] = '\n'.join(output_lines)

                process.wait(timeout=300)
                elapsed = time.time() - start_time
                log(f"✅ Project and dependencies installed in {elapsed:.1f}s")

                if process.returncode != 0:
                    raise subprocess.CalledProcessError(process.returncode, process.args)

                # Step 3: Install core Dagster packages explicitly with correct versions
                log(f"📦 Step 3/3: Installing core Dagster packages...")
                venv_python = str(venv_bin_path(venv_dir, "python").absolute())
                result = subprocess.run(
                    [find_uv_binary("uv"), "pip", "install", "--python", venv_python,
                     "dagster", "dagster-webserver", "dagster-cloud", "dagster-dbt"],
                    cwd=str(project_dir),
                    capture_output=True,
                    text=True, encoding="utf-8", errors="replace"
                )
                if result.returncode != 0:
                    log(f"⚠️  Warning: Failed to install some Dagster packages: {result.stderr}")
                else:
                    log(f"✅ Core Dagster packages installed")

                log("✅ Project setup complete (dg CLI available)")
                return '\n'.join(output_lines)

            # First install dagster-dbt and the detected dbt adapter if we have dbt components
            # Check for both standard and custom dbt components
            has_dbt = any(
                c.component_type == "dagster_dbt.DbtProjectComponent" or
                "DbtProject" in c.component_type
                for c in project.components
            )

            if has_dbt:
                # Detect the adapter from the cloned repo
                repo_dir = None
                if project.git_repo:
                    # Find the cloned repo directory
                    for item in project_dir.iterdir():
                        if item.is_dir() and not item.name.startswith('.') and item.name not in ['src', 'tests']:
                            repo_dir = item
                            break

                # Detect adapter type
                adapter_type = 'duckdb'  # default
                if repo_dir:
                    adapter_type = self._detect_dbt_adapter(repo_dir)

                # Map adapter type to package name
                adapter_package = f"dbt-{adapter_type}"

                # Pin dbt-core to 1.10.13 to avoid uv installation bug in 1.10.14
                # See: https://github.com/dbt-labs/dbt-core/issues/10xxx
                log(f"📦 Step 1/3: Adding dagster-dbt, dbt-core==1.10.13, and {adapter_package}...")
                log(f"⏳ This may take 1-3 minutes depending on network speed and number of dependencies...")

                # Use subprocess.Popen for real-time output streaming
                import time
                import threading  # no local `import os`: it made os local to the whole function and broke the icacls step above
                start_time = time.time()

                # Add UV_NO_WORKSPACE to prevent scanning sibling projects
                env = os.environ.copy()
                env['UV_NO_WORKSPACE'] = '1'

                # Add verbose flag to get more output from UV
                # Use UV directly (not uvx) for much faster performance
                process = subprocess.Popen(
                    [find_uv_binary("uv"), "add", "-v", "dagster-dbt", "dbt-core==1.10.13", adapter_package],
                    cwd=str(project_dir),
                    stdout=subprocess.PIPE,
                    stderr=subprocess.STDOUT,
                    text=True, encoding="utf-8", errors="replace",
                    bufsize=1,  # Line buffered
                    env=env,
                )

                # Add a progress indicator for when UV is silent
                def progress_indicator():
                    last_update = time.time()
                    while process.poll() is None:
                        time.sleep(10)
                        if time.time() - start_time > 10:
                            elapsed = int(time.time() - start_time)
                            log(f"   ... still working ({elapsed}s elapsed)")

                progress_thread = threading.Thread(target=progress_indicator, daemon=True)
                progress_thread.start()

                # Read output in real-time
                for line in process.stdout:
                    line = line.rstrip()
                    if line:
                        output_lines.append(f"   {line}")
                        _dependency_status[project.id]['output'] = '\n'.join(output_lines)

                process.wait(timeout=300)
                elapsed = time.time() - start_time
                log(f"✅ Package addition completed in {elapsed:.1f}s")

                if process.returncode != 0:
                    raise subprocess.CalledProcessError(process.returncode, process.args)

                _dependency_status[project.id]['output'] = '\n'.join(output_lines)

            # A dg-scaffolded project with a state-backed dbt component
            # (dagster-dbt's own manifest-caching mechanism) commonly ships
            # a hatchling force-include entry like "src/<pkg>/defs/
            # .local_defs_state" -- a directory that only ever gets created
            # at runtime, the first time dg actually loads the project and
            # that component initializes. It's exactly the kind of thing a
            # real repo .gitignores, so a fresh clone never has it -- but
            # hatchling's wheel builder requires every force-include SOURCE
            # path to already exist on disk, or the editable install fails
            # outright with "FileNotFoundError: Forced include not found"
            # before dg ever gets a chance to create it. Reproduced live
            # importing eric-thomas-dagster/chicago_bulls_analytics.
            # Pre-creating it empty is a safe, generic fix -- hatchling is
            # happy with an empty directory, and dg populates it normally
            # once the project actually loads.
            self._ensure_hatchling_force_include_paths_exist(project_dir)

            # Install all dependencies including dev dependencies
            # We need dagster-dg-cli (dg command) for asset introspection
            if not project.is_imported and not project.git_repo:
                from . import spare_env
                if spare_env.take(self.projects_dir, project_dir):
                    log("⚡ Using the environment Designer had ready")
            log("📥 Step 2/3: Syncing dependencies (installing packages)...")
            log("⏳ This may take 1-3 minutes for large projects...")

            # Use subprocess.Popen for real-time output streaming
            import time
            import threading  # os is the module-level import: a local `import os` here made the icacls step fail
            start_time = time.time()

            # Add UV_NO_WORKSPACE to prevent scanning sibling projects
            env = os.environ.copy()
            env['UV_NO_WORKSPACE'] = '1'
            # Precompiling (on by default, see main.py) can take longer than installing, with someone waiting. What gets
            # loaded next compiles itself; an empty project is compiled in the background (spare_env.precompile).
            env['UV_COMPILE_BYTECODE'] = '0'

            # Add verbose flag to get more output from UV
            # Use UV directly (not uvx) for much faster performance
            # Install dev dependencies too (includes dagster-dg-cli which we need for `dg list defs`)
            process = subprocess.Popen(
                [find_uv_binary("uv"), "sync", "-v"],
                cwd=str(project_dir),
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True, encoding="utf-8", errors="replace",
                bufsize=1,  # Line buffered
                env=env,
            )

            # Add a progress indicator for when UV is silent
            def progress_indicator():
                while process.poll() is None:
                    time.sleep(10)
                    if time.time() - start_time > 10:
                        elapsed = int(time.time() - start_time)
                        log(f"   ... still syncing ({elapsed}s elapsed)")

            progress_thread = threading.Thread(target=progress_indicator, daemon=True)
            progress_thread.start()

            # Read output in real-time
            for line in process.stdout:
                line = line.rstrip()
                if line:
                    output_lines.append(f"   {line}")
                    _dependency_status[project.id]['output'] = '\n'.join(output_lines)

            process.wait(timeout=180)
            elapsed = time.time() - start_time
            log(f"✅ Sync completed in {elapsed:.1f}s")

            if process.returncode != 0:
                raise subprocess.CalledProcessError(process.returncode, process.args)

            _dependency_status[project.id]['output'] = '\n'.join(output_lines)

            log("✅ Dependencies installed successfully")

            # `uv sync` above only installs what the project's OWN
            # pyproject.toml/lockfile declare. The subdirectory branch above
            # explicitly installs dagster-dg-cli/dagster-dg-core as its own
            # step because plenty of real, hand-written Dagster projects
            # never declare dg as a project dependency at all -- it's
            # normally a globally-installed dev tool (`uv tool install
            # dagster-dg-cli`), not something a project's own lockfile is
            # expected to pin. This path skipped that step and just assumed
            # `uv sync` would happen to provide it, which silently left the
            # venv without a `dg` binary for such a project (confirmed live:
            # asset introspection fell back to a system `dg` that didn't
            # exist either, so "Generating assets" failed outright with
            # "Project virtual environment not found at .../.venv/bin/dg").
            # Check first and only install if missing, so a project that
            # already declares it (the common case) isn't slowed down by a
            # redundant install.
            venv_dir = project_dir / ".venv"
            venv_dg_path = venv_bin_path(venv_dir, "dg")
            if not venv_dg_path.exists():
                log("📦 dg CLI not found in venv (project doesn't declare it as a dependency) -- installing dagster-dg-cli and dagster-dg-core...")
                venv_python = str(venv_bin_path(venv_dir, "python").absolute())
                result = subprocess.run(
                    [find_uv_binary("uv"), "pip", "install", "--python", venv_python, "dagster-dg-cli", "dagster-dg-core"],
                    cwd=str(project_dir),
                    capture_output=True,
                    text=True, encoding="utf-8", errors="replace",
                )
                if result.returncode != 0:
                    log(f"❌ Failed to install dagster-dg-cli: {result.stderr}")
                    raise subprocess.CalledProcessError(result.returncode, result.args, result.stdout, result.stderr)
                log("✅ dagster-dg-cli installed")

            # Skip dagster-webserver installation during project creation for faster setup
            # It will be installed on-demand when user opens Dagster UI
            # This saves 30-60 seconds during project creation

            # `uv sync` has already done this for a project it can build (every one Designer creates), so don't make
            # the person wait for it twice.
            if not project.dagster_package_subdir and _installed_editable(project_dir):
                log("✅ Project setup complete")
                return '\n'.join(output_lines)

            # Install project in editable mode so dg can import it
            # This is required for both scaffolded and imported projects
            log("📦 Step 3/3: Installing project in editable mode...")
            log("⏳ This allows `dg list defs` to import the project module...")
            _dependency_status[project.id]['output'] = '\n'.join(output_lines)

            # Determine install directory - use subdirectory if Dagster package is there
            install_dir = project_dir
            venv_path = ".venv"
            if project.dagster_package_subdir:
                install_dir = project_dir / project.dagster_package_subdir
                venv_path = "../.venv"  # Point back to parent's venv
                log(f"ℹ️  Installing from subdirectory: {project.dagster_package_subdir}/")

            # Use subprocess.Popen for real-time output streaming
            import time
            start_time = time.time()
            # Use UV directly (not uvx) for much faster performance. Set
            # UV_PROJECT_ENVIRONMENT via the subprocess's own env instead of
            # a `bash -c "VAR=val cmd"` shell prefix -- bash doesn't exist
            # on Windows at all (confirmed live: [WinError 2] the system
            # cannot find the file specified), and passing args as a list
            # to Popen directly handles spaces in paths (this app's own
            # install path, "/Applications/Dagster Designer.app/...",
            # contains one) without needing shell quoting in the first
            # place -- shlex.quote was only ever a workaround for the shell
            # wrapper this removes.
            install_env = os.environ.copy()
            install_env["UV_PROJECT_ENVIRONMENT"] = venv_path
            process = subprocess.Popen(
                [find_uv_binary('uv'), "pip", "install", "-e", "."],
                cwd=str(install_dir),
                env=install_env,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True, encoding="utf-8", errors="replace",
                bufsize=1,  # Line buffered
            )

            # Read output in real-time
            for line in process.stdout:
                line = line.rstrip()
                if line:
                    output_lines.append(f"   {line}")
                    _dependency_status[project.id]['output'] = '\n'.join(output_lines)

            process.wait(timeout=60)
            elapsed = time.time() - start_time
            log(f"✅ Editable install completed in {elapsed:.1f}s")

            if process.returncode != 0:
                raise subprocess.CalledProcessError(process.returncode, process.args)

            _dependency_status[project.id]['output'] = '\n'.join(output_lines)

            log("✅ Project setup complete (dagster-webserver will be installed when needed)")

            return '\n'.join(output_lines)

        except subprocess.TimeoutExpired as e:
            log("❌ Timeout installing dependencies")
            if e.stdout:
                output_lines.append(f"\nStdout before timeout:\n{e.stdout}")
            if e.stderr:
                output_lines.append(f"\nStderr before timeout:\n{e.stderr}")
            raise Exception(f"Timeout installing dependencies: {e}")
        except Exception as e:
            log(f"❌ Error installing dependencies: {e}")
            raise

    def _discover_components(self, project: Project):
        """Discover existing components from defs.yaml files in the project."""
        from ..models.component import ComponentInstance

        project_dir = self._get_project_dir(project)

        # Find the defs directory - could be in multiple locations:
        # 1. Projects created by tool: src/<project_module>/defs
        # 2. Imported projects: <project_module>/defs
        defs_dir = None

        # First try src/<module>/defs (created by this tool)
        src_dir = project_dir / "src"
        if src_dir.exists():
            for item in src_dir.iterdir():
                if item.is_dir():
                    potential_defs_dir = item / "defs"
                    if potential_defs_dir.exists():
                        # Check if this defs dir actually has component YAML files
                        yaml_files = list(potential_defs_dir.glob("*/defs.yaml"))
                        if yaml_files:
                            defs_dir = potential_defs_dir
                            break

        # If not found, try <module>/defs (imported projects)
        if not defs_dir:
            for item in project_dir.iterdir():
                if item.is_dir() and not item.name.startswith('.') and item.name not in ['src', 'tests', 'dbt_project']:
                    potential_defs_dir = item / "defs"
                    if potential_defs_dir.exists() and potential_defs_dir.is_dir():
                        # Check if this defs dir actually has component YAML files
                        yaml_files = list(potential_defs_dir.glob("*/defs.yaml"))
                        if yaml_files:
                            defs_dir = potential_defs_dir
                            break

        if not defs_dir:
            print(f"No defs directory found in project")
            return

        print(f"Scanning for components in: {defs_dir}")

        # Find all defs.yaml files
        yaml_files = list(defs_dir.glob("*/defs.yaml"))
        print(f"Found {len(yaml_files)} component YAML files")

        for yaml_file in yaml_files:
            try:
                component_id = yaml_file.parent.name
                print(f"  Processing component: {component_id}")

                # Parse the YAML file
                with open(yaml_file, 'r', encoding="utf-8") as f:
                    yaml_content = yaml.safe_load(f)

                if not yaml_content or 'type' not in yaml_content:
                    print(f"  ⚠️  Skipping {component_id}: missing 'type' field")
                    continue

                component_type = yaml_content['type']
                attributes = yaml_content.get('attributes', {}).copy()  # Make a copy to modify

                # Translation can be either at top level or nested under attributes
                translation = yaml_content.get('translation')
                if not translation and 'translation' in attributes:
                    translation = attributes.pop('translation')  # Remove from attributes

                # Store original template values before resolution
                original_attributes = {}

                # Resolve {{ project_root }} template variable to actual path
                for key, value in attributes.items():
                    if isinstance(value, str) and '{{ project_root }}' in value:
                        # Store the original template for display
                        original_attributes[f'{key}_display'] = value
                        # Replace {{ project_root }} with the absolute project directory path
                        resolved_path = value.replace('{{ project_root }}', str(project_dir.resolve()))
                        attributes[key] = resolved_path
                        print(f"    Resolved template: {key} = {resolved_path}")

                # Merge original templates into attributes for display
                attributes.update(original_attributes)

                # Keep dbt component attributes as-is (no conversion needed)
                # DbtProjectComponent now uses 'project' field directly

                # Create a label from the component ID or attributes
                label = component_id.replace('_', ' ').title()

                # Create ComponentInstance
                component = ComponentInstance(
                    id=component_id,
                    component_type=component_type,
                    label=label,
                    attributes=attributes,
                    translation=translation,
                    is_asset_factory=True,
                )

                project.components.append(component)
                print(f"  ✅ Added component: {component_type} ({component_id})")

            except Exception as e:
                print(f"  ⚠️  Failed to parse {yaml_file}: {e}")

        print(f"Discovered {len(project.components)} components")

    def _enriched_dbt_component_type(self, full_module_name: str) -> str:
        """Type string for a new EnrichedDbtProjectComponent instance.

        Replaces DbtProjectWithTranslatorComponent as the default for new
        dbt projects: a real subclass of dagster_dbt's own
        DbtProjectComponent (inherits project/select/exclude/cli_args/
        translation/... for free, plus real opt-in enrichments --
        freshness policies, contract checks, exposures, semantic layer)
        instead of a one-off Designer class exposing a single `project`
        field. Verified live against Jaffle Shop: byte-identical asset
        keys, all dbt tests passing, zero regressions.
        """
        return f"{full_module_name}.components.enriched_dbt_project.EnrichedDbtProjectComponent"

    def _prepare_dbt_mesh(self, project_dir: Path, dbt_roots: list[Path]) -> None:
        """dbt-loom, when one of the dbt projects uses another's models."""
        from . import dbt_mesh

        if any(dbt_mesh.uses(project_dir, d)[0] for d in dbt_roots):
            wrong = self.add_dbt_loom(project_dir)
            if wrong:
                print(f"[dbt] dbt-loom could not be installed: {wrong}", flush=True)

    def _enriched_dbt_attributes(self, relative_project_path, project_dir: Path | None = None, several: list[Path] | None = None) -> dict:
        """Standard attributes for a new EnrichedDbtProjectComponent instance. `several`: the dbt projects that come in together. Each gets
        its own name in front of its models and a group, as two models of the same name can't both load, and learns whose models it uses."""
        out = self._enriched_dbt_attributes_alone(relative_project_path)
        if not several or len(several) < 2 or not project_dir:
            return out
        from . import dbt_mesh
        from .dbt_on_dagster import key_rule

        me = project_dir / relative_project_path
        own, others = dbt_mesh.name_of(me), [o for o in dbt_mesh.uses(project_dir, me)[0]]
        folders = dbt_mesh.here(project_dir)
        out["translation"] = {"key": key_rule(f"{own}/", {o: f"{o}/" for o in others}, kind_first=True), "group_name": self._dbt_group(own)}
        if others:
            out["upstream_projects"] = [{"name": o, "project_dir": "{{ project_root }}/" + folders[o].relative_to(project_dir).as_posix()} for o in others]
        return out

    @staticmethod
    def _dbt_group(name: str) -> str:
        return "{{ spec.group_name or '" + (re.sub(r"\W+", "_", name).strip("_") or "dbt") + "' }}"

    def _enriched_dbt_attributes_alone(self, relative_project_path) -> dict:
        return {
            # The base DbtProjectComponent resolves a bare relative `project`
            # path against the component's OWN directory
            # (defs/<id>/), not the project root -- unlike
            # DbtProjectWithTranslatorComponent's custom resolution. The
            # project_root Jinja var (dg's own, documented in
            # DbtProjectComponent's own docstring) is the correct way to
            # express a project-root-relative path here. Confirmed live:
            # a bare path 404s with DagsterDbtProjectNotFoundError.
            "project": "{{ project_root }}/" + str(relative_project_path).replace("\\", "/"),
            # Optional[Any] fields resolve to something non-None via dg's
            # own Jinja NativeTemplate machinery even when omitted from
            # YAML entirely (same root cause as the sql_transformer.py
            # calculated_columns bug fixed earlier) -- confirmed live that
            # leaving this unset makes the component wrongly believe Cloud
            # mode was requested and raise NotImplementedError on load.
            # Must be explicit.
            "dbt_cloud_workspace": None,
            # Replicates DbtProjectWithTranslatorComponent's
            # ResourceTypePrefixTranslator (resource-type-prefixed asset
            # keys -- e.g. models/customers vs sources/customers, avoiding
            # duplicate-key errors when a model and source share a name)
            # using the real component's own native translation hook --
            # no custom Python needed. Verified live to produce
            # byte-identical asset keys to the old translator.
            # A group of its own, so the models don't all sit under "default". Groups that dbt's own files give stay.
            "translation": {"key_prefix": "{{ node['resource_type'] }}s", "group_name": self._dbt_group(Path(str(relative_project_path).replace("\\", "/")).name)},
        }

    def add_dbt_loom(self, project_dir: Path) -> str | None:
        """dbt-loom, for a dbt project that uses another one's models. What went wrong, when it did."""
        if any((project_dir / ".venv").glob("[Ll]ib/**/site-packages/dbt_loom*")):
            return None
        r = subprocess.run([find_uv_binary("uv"), "add", "dbt-loom"], cwd=str(project_dir), env=env_with_bundled_uv_on_path(project_subprocess_env(project_dir)),
                           capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=300)
        return "\n".join((r.stderr or r.stdout or "").strip().splitlines()[-8:]) if r.returncode else None

    def _install_enriched_dbt_project_component(self, project_dir: Path) -> None:
        """Install the Enriched dbt Project community component's Python
        files into a freshly scaffolded project.

        Same CLI templates_registry.py's install_component_via_cli uses
        for "Add data" — called directly here (synchronously, no HTTP
        round-trip) since project creation is itself a synchronous call
        chain. Not using --refresh: this component has existed in the
        catalog for a while, so the fast cached path is expected to
        always hit (see install_component_via_cli's own comment for when
        --refresh is actually needed).
        """
        # It also adds an example, for a dbt project that doesn't exist: with it here, nothing loads.
        examples = set(project_dir.glob("src/*/defs/enriched_dbt_project"))
        cmd = [
            find_uv_binary("uvx"),
            "--from", "dagster-community-components-cli",
            "dagster-component",
            "add", "enriched_dbt_project",
            "--auto-install",
            "--manager", "uv",
            "--force",
        ]
        result = subprocess.run(
            cmd,
            cwd=str(project_dir),
            env=env_with_bundled_uv_on_path(project_subprocess_env(project_dir)),
            capture_output=True,
            text=True, encoding="utf-8", errors="replace",
            timeout=300,
        )
        if result.returncode != 0:
            tail = (result.stderr or result.stdout or "").strip().splitlines()[-10:]
            raise Exception("Failed to install enriched_dbt_project component:\n" + "\n".join(tail))
        for example in project_dir.glob("src/*/defs/enriched_dbt_project"):
            if example not in examples:
                shutil.rmtree(example)

    def _copy_component_classes_to_project(self, project: Project):
        """Copy dagster_designer_components to the project so they can be imported."""
        import shutil

        project_dir = self._get_project_dir(project)
        if project.dagster_package_subdir:
            project_dir = project_dir / project.dagster_package_subdir
        # The real importable package: directory_name for scaffolded projects
        # in older layouts, but an imported or renamed project keeps its own
        # root_module (e.g. "synthetic_commerce" in project_<id>_synthetic_commerce).
        module_name = self.get_project_root_module(project).replace("-", "_")
        project_src_dir = project_dir / "src" / module_name

        if not project_src_dir.exists():
            print(f"Project src directory not found: {project_src_dir}")
            return

        # Source: backend/dagster_designer_components
        components_source = Path(__file__).parent.parent.parent / "dagster_designer_components"

        # Destination: project/src/<module_name>/dagster_designer_components
        components_dest = project_src_dir / "dagster_designer_components"

        try:
            # Remove existing if present
            if components_dest.exists():
                shutil.rmtree(components_dest)

            # Copy the entire directory
            shutil.copytree(components_source, components_dest)
            print(f"Copied component classes to {components_dest}")
        except Exception as e:
            print(f"Error copying component classes: {e}")

    def _update_pyproject_registry(self, project: Project):
        """Update pyproject.toml to register dagster_designer_components without .lib prefix."""
        project_dir = self._get_project_dir(project)
        pyproject_file = project_dir / "pyproject.toml"

        if not pyproject_file.exists():
            print(f"pyproject.toml not found at {pyproject_file}")
            return

        try:
            content = pyproject_file.read_text(encoding="utf-8")
            module_name = project.directory_name.replace("-", "_")

            # Replace any .lib.dagster_designer_components with .dagster_designer_components
            old_pattern = f"{module_name}.lib.dagster_designer_components"
            new_pattern = f"{module_name}.dagster_designer_components"

            if old_pattern in content:
                content = content.replace(old_pattern, new_pattern)
                pyproject_file.write_text(content, encoding="utf-8")
                print(f"✅ Updated pyproject.toml registry_modules: {old_pattern} -> {new_pattern}")
            else:
                print(f"ℹ️  No registry update needed in pyproject.toml")
        except Exception as e:
            print(f"⚠️  Error updating pyproject.toml: {e}")

    def _keep_what_is_newer_in_the_files(self, project: Project, changed: list, saved_before: dict):
        """A step's file may have been edited (by hand, `git pull`) since Designer read it. The settings this save doesn't touch stay
        as the file has them."""
        import yaml
        project_dir = self._get_project_dir(project)
        for c in changed:
            before = saved_before[c.id].get("attributes") or {}
            for path in [*project_dir.glob(f"src/*/defs/{c.id}/defs.yaml"), *project_dir.glob(f"*/defs/{c.id}/defs.yaml")][:1]:
                try:
                    doc = yaml.safe_load(path.read_text(encoding="utf-8"))
                except (OSError, yaml.YAMLError):
                    continue
                if isinstance(doc, dict) and doc.get("type") == c.component_type and isinstance(doc.get("attributes"), dict):
                    kept = keep_newer(c.attributes, before, doc["attributes"], project_dir)
                    if kept != for_file(c.attributes, project_dir):
                        c.attributes = kept

    def _generate_component_yaml_files(self, project: Project, unchanged: set[str] | frozenset[str] = frozenset()):
        """Generate YAML files for primitive components (job, schedule, sensor, asset_check).

        These components use custom Dagster component classes and are instantiated from YAML.
        The files of `unchanged` steps stay as they are: somebody may have edited one outside Designer since (an editor,
        a coding AI, a git pull), and writing every step at each save put the old settings back.
        """
        import yaml
        import sys
        from ..models.component import ComponentInstance

        print(f"\n[_generate_component_yaml_files] ====== START ======", flush=True)
        sys.stdout.flush()

        # Skip YAML generation for imported Dagster projects - they have their
        # own structure (their own defs.yaml files, own root_module, possibly
        # no subdir at all for a plain src-layout repo). dagster_package_subdir
        # alone doesn't catch that last case -- it's only set when the
        # Dagster code lives in an actual subdirectory, so a src-layout
        # import (pyproject.toml at repo root, package under src/<name>/,
        # subdir None) fell through to code below that assumes
        # project.directory_name is the real module name. It never is for an
        # imported project, so this crashed with a 500 trying to write YAML
        # into src/<wrong-name>/defs/, which doesn't exist. Reproduced live
        # importing eric-thomas-dagster/Yellow_Taxi_Orchestration_PoC.
        if project.dagster_package_subdir or project.is_imported:
            print(f"⏭️  Skipping component YAML generation for imported Dagster project" + (f" (code in {project.dagster_package_subdir}/)" if project.dagster_package_subdir else ""))
            return

        # First ensure component classes are available
        self._copy_component_classes_to_project(project)

        project_dir = self._get_project_dir(project)

        # Determine the module name from the directory (keep the full name, just replace dashes)
        module_name = project.directory_name.replace("-", "_")
        defs_dir = project_dir / "src" / module_name / "defs"

        print(f"[YAML Generation] project_dir: {project_dir}", flush=True)
        print(f"[YAML Generation] module_name: {module_name}", flush=True)
        print(f"[YAML Generation] defs_dir: {defs_dir}", flush=True)
        print(f"[YAML Generation] defs_dir.exists(): {defs_dir.exists()}", flush=True)
        sys.stdout.flush()

        if not defs_dir.exists():
            print(f"❌ Defs directory not found: {defs_dir}", flush=True)
            return

        # Map component types to their fully qualified Python class names
        # Use the project-local copy of the components (module_name already includes 'project_' prefix)
        component_type_map = {
            "job": f"{module_name}.dagster_designer_components.JobComponent",
            "schedule": f"{module_name}.dagster_designer_components.ScheduleComponent",
            "sensor": f"{module_name}.dagster_designer_components.SensorComponent",
            "asset_check": f"{module_name}.dagster_designer_components.AssetCheckComponent",
            "python_asset": f"{module_name}.dagster_designer_components.PythonAssetComponent",
            "sql_asset": f"{module_name}.dagster_designer_components.SQLAssetComponent",
            # Built-in Dagster components
            "dagster.PythonScriptComponent": "dagster.PythonScriptComponent",
            "dagster.TemplatedSqlComponent": "dagster.TemplatedSqlComponent",
            # External library components - use their original type (no project prefix needed)
            "dagster_dbt.DbtProjectComponent": "dagster_dbt.DbtProjectComponent",
            "dagster_fivetran.FivetranConnector": "dagster_fivetran.FivetranConnector",
            "dagster_sling.SlingReplication": "dagster_sling.SlingReplication",
            "dagster_dlt.DltPipeline": "dagster_dlt.DltPipeline",
            # Custom dbt component with translator (maps to itself - full path already provided)
            f"{module_name}.dagster_designer_components.DbtProjectWithTranslatorComponent": f"{module_name}.dagster_designer_components.DbtProjectWithTranslatorComponent",
            # Enriched dbt Project (new default for dbt projects created
            # from here on -- see _enriched_dbt_component_type) - also
            # maps to itself, full path already provided.
            self._enriched_dbt_component_type(module_name): self._enriched_dbt_component_type(module_name),
        }

        # Components from Eric's component library (installed as the
        # dagster-community-components package) are referenced by their own
        # type. They were missing from this map, so every new instance the
        # Add data wizard, the palette or a config form saved was skipped
        # ("not in type map") while the save still reported success: the
        # component showed in the side panel but no asset ever appeared.
        for _comp in project.components:
            _ctype = _comp.get("component_type", "") if isinstance(_comp, dict) else _comp.component_type
            if _ctype.startswith(LIBRARY_COMPONENT_PREFIX):
                component_type_map[_ctype] = _ctype

        print(f"[YAML Generation] Processing {len(project.components)} components", flush=True)
        sys.stdout.flush()

        # Convert dicts to ComponentInstance objects if needed
        # This handles the case where components were deserialized as dicts from ProjectUpdate
        components = []
        for comp in project.components:
            if isinstance(comp, dict):
                print(f"[YAML Generation] Converting dict to ComponentInstance: {comp.get('id')}", flush=True)
                components.append(ComponentInstance(**comp))
            else:
                components.append(comp)
        sys.stdout.flush()

        # A folder name made from a path can't be one; it gets a simple name instead. Every dbt component keeps its own folder, also when
        # two read the same dbt project (each can run its own part of it). Nothing on disk is deleted here: a dbt component that
        # Designer's own list doesn't know was written in an editor, by a coding AI or came with a git pull, and removing a component
        # in the app deletes its folder itself.
        named = []
        for c in components:
            is_dbt = c.component_type.startswith("dagster_dbt") or "DbtProject" in c.component_type
            where = str(c.attributes.get("project") or c.attributes.get("project_path") or "")
            if is_dbt and where and ".." in c.id:
                c = c.model_copy(update={"id": f"dbt_{Path(where).name.replace('-', '_')}"})
            named.append(c)

        all_components_to_process = [
            c.model_copy(update={"attributes": for_file(c.attributes, project_dir)})
            for c in named
        ]

        for component in all_components_to_process:
            component_type = component.component_type
            print(f"[YAML Generation] Component {component.id}: type={component_type}", flush=True)

            # Skip standard dbt components - they should be managed by dg scaffold only
            # But DO NOT skip custom dbt components - they need YAML generation
            if component_type == "dagster_dbt.DbtProjectComponent":
                print(f"[YAML Generation] Skipping standard dbt component {component.id} - managed by dg scaffold", flush=True)
                continue

            # Only generate YAML for components in the type map
            # Allow custom dbt components even if not explicitly in the map
            is_custom_dbt = "DbtProject" in component_type and "dagster_designer_components" in component_type
            if component_type not in component_type_map and not is_custom_dbt:
                print(f"[YAML Generation] Skipping {component_type} - not in type map", flush=True)
                continue

            # Components are stored in subdirectories with defs.yaml inside
            component_dir = defs_dir / component.id
            yaml_file = component_dir / "defs.yaml"

            if component.id in unchanged and yaml_file.exists():
                continue

            print(f"[YAML Generation] Will write to: {yaml_file}", flush=True)

            # Create component directory if it doesn't exist
            if not component_dir.exists():
                component_dir.mkdir(parents=True, exist_ok=True)
                print(f"[YAML Generation] Created directory: {component_dir}", flush=True)

            # Job / schedule / sensor / asset-check primitives are written as community components (no copy of
            # dagster_designer_components needed); only what the catalog can't express falls through to Designer's own.
            if component_type in ("job", "schedule", "sensor", "asset_check"):
                from .primitive_adapters import to_community
                _drop = {"deps", "label", "componentType", "component_type", "attributes"}
                converted = to_community(component_type, {k: v for k, v in component.attributes.items() if k not in _drop}, defs_dir)
                if converted:
                    with open(yaml_file, "w", encoding="utf-8") as f:
                        yaml.dump({"type": converted[0], "attributes": converted[1]}, f, default_flow_style=False, sort_keys=False)
                    print(f"✅ Generated community YAML for {component_type}: {yaml_file}", flush=True)
                    continue

            # Use 'attributes' for dbt components (they use a different format)
            # Use 'params' for other components
            is_dbt_component = (
                component_type.startswith("dagster_dbt") or
                "DbtProject" in component_type
            )
            # Library components read `attributes:` like dbt (and every current dg component).
            params_key = "attributes" if is_dbt_component or component_type.startswith(LIBRARY_COMPONENT_PREFIX) else "params"

            # For dbt components, handle special field mappings and nesting translation
            if is_dbt_component:
                # Create a copy of attributes
                dbt_attributes = dict(component.attributes)

                # Ensure 'project' path is relative (it should already be stored as relative)
                # No conversion needed - DbtProjectComponent now uses 'project' field directly

                # Add translation if present
                if hasattr(component, 'translation') and component.translation:
                    dbt_attributes["translation"] = component.translation
                    print(f"[YAML Generation] Adding translation inside attributes for {component.id}: {component.translation}", flush=True)

                # Use component_type directly for custom dbt components, otherwise lookup in map
                type_value = component_type if is_custom_dbt else component_type_map.get(component_type, component_type)
                yaml_data = {
                    "type": type_value,
                    params_key: dbt_attributes,
                }
            else:
                # For built-in Dagster components (Python, SQL, etc.), filter out UI-only fields
                # that are not valid component parameters
                filtered_attributes = dict(component.attributes)

                # Remove UI/metadata fields that shouldn't be in the YAML
                ui_only_fields = [
                    'deps',  # Dependencies are handled by Dagster, not component params
                    'label',  # UI display name
                    'componentType',  # Duplicate of component_type
                    'component_type',  # Duplicate of component_type
                    'attributes',  # Nested attributes from buggy saves
                    'description',  # This goes in translation, not params
                ]

                # A component from Eric's component library takes `description` as a real field (the asset's
                # description in the Dagster UI and catalog) whenever its schema declares it. Dropping it there
                # lost every description set in Designer or by a starter. A warehouse_* component (e.g.
                # warehouse_pipeline) reads a table rather than an asset, so its own `deps` is how it waits on the
                # asset that writes it: that stays too when the schema declares it. So does that of an agent with tools,
                # which looks things up in a knowledge base through one of them, and of the steps in WAITS_BY_DEPS. Elsewhere `deps` is drawn
                # lineage, written to post_processing instead, and `label` is Designer's display name.
                keep_deps = isinstance(filtered_attributes.get("deps"), list) and (
                    "Warehouse" in component_type or component_type.rsplit(".", 1)[-1] in WAITS_BY_DEPS or bool(filtered_attributes.get("mcp_servers")))
                if component_type.startswith(LIBRARY_COMPONENT_PREFIX) and (filtered_attributes.get("description") or keep_deps):
                    schema_props = _library_schema_props(project_dir, component_type) or {}
                    if filtered_attributes.get("description") and "description" in schema_props:
                        ui_only_fields.remove("description")
                    if keep_deps and "deps" in schema_props:
                        ui_only_fields.remove("deps")

                for field in ui_only_fields:
                    filtered_attributes.pop(field, None)

                # Note: translation is NOT added for non-dbt components as they don't support it
                # Descriptions for Python/SQL components should be set in code, not component YAML

                yaml_data = {
                    "type": component_type_map[component_type],
                    params_key: filtered_attributes,
                }
                # What else the file says about the step (`requirements`, `post_processing`, …) isn't in any form.
                if params_key == "attributes" and yaml_file.exists():
                    try:
                        said = yaml.safe_load(yaml_file.read_text(encoding="utf-8"))
                    except (OSError, yaml.YAMLError):
                        said = None
                    if isinstance(said, dict):
                        yaml_data.update({k: v for k, v in said.items() if k not in ("type", "attributes", "params")})

            try:
                # Validate configuration before writing
                if component_type not in component_type_map or component_type.startswith("dagster_dbt"):
                    # Skip validation for dbt components and unmapped types
                    with open(yaml_file, 'w', encoding="utf-8") as f:
                        yaml.dump(yaml_data, f, default_flow_style=False, sort_keys=False)
                    print(f"✅ Generated YAML for {component_type} component: {yaml_file}", flush=True)
                else:
                    # For community components, check if schema exists and validate
                    from ..api.templates_registry import validate_component_config

                    # Try to find component directory with schema
                    # Look in lib/dagster_designer_components or components subdirectories
                    potential_schema_dirs = [
                        defs_dir.parent / "lib" / "dagster_designer_components" / component.id,
                        defs_dir.parent / "components" / component.id,
                    ]

                    schema_dir = None
                    for potential_dir in potential_schema_dirs:
                        if potential_dir.exists() and (potential_dir / "schema.json").exists():
                            schema_dir = potential_dir
                            break

                    if schema_dir:
                        # Validate against schema
                        validated_attrs, validation_errors = validate_component_config(
                            schema_dir, yaml_data[params_key]
                        )

                        if validation_errors:
                            error_msg = f"Validation failed for {component.id}:\n" + "\n".join(f"  - {err}" for err in validation_errors)
                            print(f"❌ {error_msg}", flush=True)
                            # Don't write invalid YAML - skip this component
                            continue

                        # Use validated attributes
                        yaml_data[params_key] = validated_attrs

                    # Write validated YAML
                    with open(yaml_file, 'w', encoding="utf-8") as f:
                        yaml.dump(yaml_data, f, default_flow_style=False, sort_keys=False)
                    print(f"✅ Generated YAML for {component_type} component: {yaml_file}", flush=True)

                    # Apply partition configuration if present
                    self._apply_component_partition_config(project, component)
            except Exception as e:
                print(f"❌ Error generating YAML for component {component.id}: {e}", flush=True)

            sys.stdout.flush()

        # Sync dependencies after generating all component YAML files
        # This ensures any dlt destination packages are installed
        try:
            print(f"[_generate_component_yaml_files] Checking for required dependencies...", flush=True)
            dependencies_added, added_packages = dependency_manager.sync_project_dependencies(
                project.id,
                auto_install=True
            )
            if dependencies_added:
                print(f"[_generate_component_yaml_files] Added dependencies: {added_packages}", flush=True)
            else:
                print(f"[_generate_component_yaml_files] All required dependencies already present", flush=True)
        except Exception as e:
            print(f"[_generate_component_yaml_files] ⚠️  Error checking dependencies: {e}", flush=True)
            # Don't fail the whole operation if dependency check fails
            import traceback
            traceback.print_exc()

        print(f"[_generate_component_yaml_files] ====== END ======\n", flush=True)
        sys.stdout.flush()

    def _generate_definitions_with_asset_customizations(self, project: Project):
        """Generate definitions.py.

        Historically this also collected per-asset `group_name`/`description`
        overrides from dbt components using the `select: <model>` +
        `translation` split-component convention into an
        `asset_customizations.json` sidecar, applied via `map_asset_specs` at
        load time. That convention is no longer produced by the frontend --
        both AssetDetailPage and PropertyPanel now write per-asset overrides
        through `asset_field_overrides` / `_write_post_processing_defs_yaml`
        instead, which covers dbt and non-dbt assets identically. Confirmed
        no other caller still writes `select` + `translation` this way.
        """
        from pathlib import Path

        # Skip code generation for imported Dagster projects - they have their own structure.
        # Same gap as _generate_component_yaml_files had: dagster_package_subdir alone
        # misses a plain src-layout or flat-layout import with no subdir at all (e.g.
        # pyproject.toml + <package>/definitions.py at the repo root) -- module_dir below
        # unconditionally assumes a "src/<directory_name>/" layout that such a project
        # never has, so building definitions_file from it points at a path that doesn't
        # exist, confirmed live as a 500 on regenerate-assets ("No such file or directory:
        # .../src/project_<id>_<slug>/definitions.py") for exactly this kind of project.
        if project.dagster_package_subdir or project.is_imported:
            print(f"⏭️  Skipping definitions.py generation for imported Dagster project" + (f" (code in {project.dagster_package_subdir}/)" if project.dagster_package_subdir else ""))
            return

        project_dir = self._get_project_dir(project)
        module_name = project.directory_name.replace("-", "_")
        module_dir = project_dir / "src" / module_name
        definitions_file = module_dir / "definitions.py"

        # Generate definitions.py
        definitions_content = '''from pathlib import Path
import dagster as dg

# Import custom components to register them with Dagster (if they exist)
# The @component_type decorator registers them when imported
try:
    from .dagster_designer_components import (
        JobComponent,
        ScheduleComponent,
        SensorComponent,
        AssetCheckComponent,
    )
except ImportError:
    # dagster_designer_components module not yet created
    # This is normal for new projects without any primitives (jobs, schedules, sensors, checks)
    pass

# Load base definitions from components. Per-asset metadata overrides
# (group_name/owners/tags/description/kinds) and custom lineage (cross-asset
# deps drawn in the Designer UI, or declared via a DependencyGraphComponent)
# are applied natively here too -- see defs/defs.yaml's post_processing
# block, written by project_service._write_post_processing_defs_yaml. No
# separate loading/injection step is needed: load_from_defs_folder applies a
# defs.yaml's post_processing automatically, the same generic mechanism
# Dagster uses for any component's defs.yaml.
defs = dg.load_from_defs_folder(path_within_project=Path(__file__).parent)
'''

        with open(definitions_file, 'w', encoding="utf-8") as f:
            f.write(definitions_content)
        print(f"✅ Generated definitions.py")

        # Keep the root defs.yaml's post_processing block (custom lineage +
        # asset field overrides) in sync whenever definitions.py is regenerated.
        self._write_post_processing_defs_yaml(project)

    def _patch_pyproject_for_dg(self, project_path: Path, root_module: str):
        """Patch pyproject.toml to add [tool.dg] configuration if missing.

        Args:
            project_path: Path to the directory containing pyproject.toml
            root_module: Name of the root Python module (e.g., 'jaffle_shop')
        """
        pyproject_file = project_path / "pyproject.toml"
        if not pyproject_file.exists():
            print(f"⚠️  pyproject.toml not found at {pyproject_file}, skipping dg patch")
            return

        try:
            import toml
            config = toml.load(pyproject_file)

            # Check if [tool.dg] already exists
            if "tool" in config and "dg" in config["tool"]:
                print(f"✓ [tool.dg] already exists in pyproject.toml")
                return

            # Add [tool.dg] configuration
            if "tool" not in config:
                config["tool"] = {}

            config["tool"]["dg"] = {
                "directory_type": "project"
            }

            # Add [tool.dg.project] with root_module
            config["tool"]["dg"]["project"] = {
                "root_module": root_module
            }

            # Write back to file
            with open(pyproject_file, 'w', encoding="utf-8") as f:
                toml.dump(config, f)

            print(f"✅ Patched pyproject.toml with [tool.dg] configuration")
            print(f"   - directory_type = \"project\"")
            print(f"   - root_module = \"{root_module}\"")

        except Exception as e:
            print(f"⚠️  Failed to patch pyproject.toml: {e}")
            # Non-fatal error - continue with project creation

    def _detect_dbt_adapter(self, repo_dir: Path) -> str:
        """Detect the dbt adapter type from the cloned repo.

        Checks in order:
        1. requirements.txt for dbt-* packages
        2. packages.yml for dbt adapter packages
        3. existing profiles.yml
        4. Falls back to duckdb
        """
        # Check requirements.txt
        requirements_file = repo_dir / "requirements.txt"
        if requirements_file.exists():
            try:
                requirements = requirements_file.read_text(encoding="utf-8")
                # Common dbt adapters
                adapters = {
                    'dbt-snowflake': 'snowflake',
                    'dbt-bigquery': 'bigquery',
                    'dbt-redshift': 'redshift',
                    'dbt-postgres': 'postgres',
                    'dbt-duckdb': 'duckdb',
                    'dbt-databricks': 'databricks',
                    'dbt-spark': 'spark',
                }
                for package, adapter in adapters.items():
                    if package in requirements:
                        print(f"Detected dbt adapter '{adapter}' from requirements.txt")
                        return adapter
            except:
                pass

        # Check existing profiles.yml
        profiles_file = repo_dir / "profiles.yml"
        if profiles_file.exists():
            try:
                import yaml
                with open(profiles_file, 'r') as f:
                    profiles = yaml.safe_load(f)
                    # Try to find adapter type in profiles
                    for profile_name, profile_config in profiles.items():
                        if isinstance(profile_config, dict):
                            outputs = profile_config.get('outputs', {})
                            for output_name, output_config in outputs.items():
                                if isinstance(output_config, dict):
                                    adapter_type = output_config.get('type')
                                    if adapter_type:
                                        print(f"Detected dbt adapter '{adapter_type}' from existing profiles.yml")
                                        return adapter_type
            except:
                pass

        # Default to duckdb
        print("No adapter detected, defaulting to duckdb")
        return 'duckdb'

    def _render_cookiecutter_dbt_template(self, dbt_dir: Path, project_name: str) -> None:
        """Renders a cookiecutter-style dbt project template in place, if one is detected.

        Some "starter project" repos (e.g. dbt-labs/dbt-init) aren't actually
        real dbt projects -- they're Jinja templates meant to be rendered by a
        separate scaffolding tool first, using a `project.*` variable
        namespace (project.name, project.warehouse, ...). Cloned as-is, their
        dbt_project.yml isn't even valid YAML (raw `{% if ... %}` tags), so
        `DbtProject(...)` fails immediately with a YAML scanner error.

        A real dbt_project.yml never uses Jinja itself (only model/macro SQL
        does, with a completely different variable set -- ref(), source(),
        var(), ... -- never "project."), so finding `{{`/`{%` in it at all is
        already a strong, low-false-positive signal that this is one of these
        templates rather than a normal project. When detected, renders every
        text file in the directory with a best-effort set of values (derived
        from the new project's own name) so the result becomes a normal,
        loadable dbt project instead of erroring out.
        """
        import re
        import jinja2

        dbt_project_yml = dbt_dir / "dbt_project.yml"
        if not dbt_project_yml.exists():
            return
        try:
            original = dbt_project_yml.read_text(encoding="utf-8")
        except Exception:
            return
        if "{{" not in original and "{%" not in original:
            return

        print(f"🍪 Detected a cookiecutter-style dbt template at {dbt_dir} (unrendered {{{{ project.* }}}} Jinja) -- rendering it")

        slug = re.sub(r'[^a-z0-9_]', '_', project_name.lower()).strip('_') or 'my_project'
        name_lower = project_name.lower()
        warehouse = next(
            (w for w in ("snowflake", "bigquery", "postgres", "redshift") if w in name_lower),
            None,
        )
        context = {
            "project": {
                "name": slug,
                "profile_name": slug,
                "client_name": slug,
                "dir_name": slug,
                "warehouse": warehouse,
            }
        }

        env = jinja2.Environment()
        rendered_count = 0
        for path in dbt_dir.rglob("*"):
            if not path.is_file() or ".git" in path.parts:
                continue
            try:
                text = path.read_text(encoding="utf-8")
            except (UnicodeDecodeError, ValueError):
                continue  # binary file, leave it alone
            if "{{" not in text and "{%" not in text:
                continue
            try:
                new_text = env.from_string(text).render(**context)
            except jinja2.TemplateError as e:
                print(f"⚠️  Failed to render template file {path}: {e}")
                continue
            if new_text != text:
                path.write_text(new_text, encoding="utf-8")
                rendered_count += 1

        print(f"✅ Rendered {rendered_count} template file(s)" + (f" for warehouse='{warehouse}'" if warehouse else " (no specific warehouse detected from the project name -- rendered with warehouse-specific config left out, which is still valid; edit dbt_project.yml/profiles.yml by hand for your actual warehouse)"))

    def _modernize_dbt_packages_yml(self, dbt_dir: Path) -> None:
        """Bumps known-ancient dbt_utils pins in packages.yml to a version dbt can actually install.

        Old dbt projects (anything scaffolded pre-2021 or so) commonly pin an
        exact pre-1.0 dbt_utils version under its old `fishtown-analytics/`
        org name (dbt Labs' old name) -- e.g. `fishtown-analytics/dbt_utils:
        0.6.4`. `dbt deps`/`dbt parse` reject that outright against a modern
        dbt-core install ("This version of dbt is not supported with the
        'dbt_utils' package"), which blocks the project from loading at all,
        before a user ever gets a chance to see whether the project itself
        even works.

        Only touches an exact-pin version starting with "0." (pre-1.0, always
        incompatible with current dbt-core) under either the old or current
        org name -- an already-modern pin, or a version expressed as a range
        (e.g. [">=1.0.0", "<2.0.0"]), is left alone rather than guessed at.
        This can't verify the bumped version still matches how the project's
        own SQL calls dbt_utils macros (signatures did change across majors),
        but that would surface as a normal, comprehensible dbt macro error at
        `dbt run` -- strictly more debuggable than never getting past `dbt
        parse` at all, which is the alternative.
        """
        packages_yml = dbt_dir / "packages.yml"
        if not packages_yml.exists():
            return
        try:
            data = yaml.safe_load(packages_yml.read_text(encoding="utf-8"))
        except Exception:
            return
        if not isinstance(data, dict) or not isinstance(data.get("packages"), list):
            return

        changed = False
        for entry in data["packages"]:
            if not isinstance(entry, dict):
                continue
            package = entry.get("package", "")
            if package.split("/")[-1] != "dbt_utils":
                continue
            version = entry.get("version")
            if isinstance(version, str) and version.startswith("0."):
                print(f"📦 Bumping ancient pin {package}=={version} -> dbt-labs/dbt_utils >=1.1.0,<2.0.0 (packages.yml)")
                entry["package"] = "dbt-labs/dbt_utils"
                entry["version"] = [">=1.1.0", "<2.0.0"]
                changed = True

        if changed:
            packages_yml.write_text(yaml.dump(data, default_flow_style=False, sort_keys=False), encoding="utf-8")

    def _set_dbt_indirect_selection_cautious(self, dbt_dir: Path) -> None:
        """Sets `flags.indirect_selection: cautious` in dbt_project.yml if
        the project doesn't already declare one.

        dbt's default ("eager") indirect selection includes a test in a
        build the moment ANY model it touches is selected -- materializing
        just `stg_game_schedule` also pulls in a relationship test defined
        on a completely different sibling model (stg_player_tracking) that
        merely references it, and that test then fails outright ("Table
        ... does not exist") since the sibling was never selected/built.
        Confirmed live on a real project. This is a standing dbt gotcha for
        any partial/single-model build, and Designer's whole per-asset
        materialize/preview workflow IS exactly that -- a user materializing
        one asset at a time to see what happens, not "build everything."
        "cautious" is dbt's own documented fix: only include a test when
        every model it touches is either selected or already built.
        https://docs.getdbt.com/reference/node-selection/syntax#test-selection-examples

        Never overrides an indirect_selection the project already set
        explicitly -- that's a deliberate choice (e.g. "eager" specifically
        to catch cross-model integrity issues even in partial CI builds),
        not an oversight to silently correct.

        Uses ruamel.yaml's round-trip mode so this doesn't strip comments
        from a hand-written dbt_project.yml -- these demo/real-world
        projects tend to be heavily annotated.
        """
        dbt_project_yml = dbt_dir / "dbt_project.yml"
        if not dbt_project_yml.exists():
            return
        try:
            from ruamel.yaml import YAML
            ryaml = YAML()
            ryaml.preserve_quotes = True
            ryaml.indent(mapping=2, sequence=4, offset=2)

            with open(dbt_project_yml, "r") as f:
                data = ryaml.load(f)
            if not isinstance(data, dict):
                return

            flags = data.get("flags")
            if isinstance(flags, dict) and "indirect_selection" in flags:
                return

            if flags is None:
                data["flags"] = {"indirect_selection": "cautious"}
            else:
                flags["indirect_selection"] = "cautious"

            print("🎯 Setting flags.indirect_selection: cautious in dbt_project.yml (avoids cross-model test failures when materializing one asset at a time)")
            with open(dbt_project_yml, "w") as f:
                ryaml.dump(data, f)
        except Exception as e:
            print(f"⚠️  Error setting indirect_selection in dbt_project.yml: {e}")

    def _detect_project_type(self, repo_dir: Path) -> tuple[str, Path | None]:
        """Detect the type of project in the given directory.

        Args:
            repo_dir: Path to the cloned repository directory

        Returns:
            Tuple of (project_type, dagster_project_dir) where:
            - project_type: "multi-dbt", "dbt", "dagster", or "unknown"
            - dagster_project_dir: Path to the root of the Dagster project if found, otherwise None
        """
        print(f"🔍 Detecting project type in {repo_dir}...")

        # Check for Dagster project BEFORE dbt -- many Dagster projects contain
        # (one or more) dbt projects as a sub-component, e.g. a `dbt_projects/`
        # directory with several real dbt projects under it alongside the
        # project's own `src/<pkg>/definitions.py`. The multi-dbt check below
        # would otherwise short-circuit on "found >1 dbt_project.yml" before
        # this ever runs, misclassifying a real existing Dagster project as
        # raw dbt projects to scaffold a fresh wrapper for -- discarding all
        # of its actual Dagster code in the process.
        # Check for definitions.py at root
        if (repo_dir / "definitions.py").exists():
            print(f"   Found definitions.py - this is a Dagster project")
            return ("dagster", repo_dir)

        # Check for Dagster project - look in subdirectories for definitions.py or pyproject.toml
        # (common pattern: repo/project_name/definitions.py or repo/project_name/project_name/definitions.py)
        for subdir in repo_dir.iterdir():
            if subdir.is_dir():
                # Check if this subdirectory has pyproject.toml with dagster (strongest signal)
                subdir_pyproject = subdir / "pyproject.toml"
                if subdir_pyproject.exists():
                    try:
                        content = subdir_pyproject.read_text(encoding="utf-8")
                        if "dagster" in content.lower():
                            print(f"   Found 'dagster' in {subdir.name}/pyproject.toml - this is a Dagster project")
                            return ("dagster", subdir)
                    except Exception as e:
                        pass

                # Check direct subdirectory for definitions.py
                if (subdir / "definitions.py").exists():
                    print(f"   Found definitions.py in {subdir.name}/ - this is a Dagster project")
                    # Same src-layout gap as the nested-subdirectory case below:
                    # a flat layout (repo/pyproject.toml + repo/<package>/definitions.py,
                    # no subdir of its own pyproject.toml) is just as common as a
                    # subdir that owns its own pyproject.toml. Returning `subdir`
                    # unconditionally here made downstream code treat it as its own
                    # installable sub-project ("uv pip install -e ." run from
                    # <package>/, which fails outright -- confirmed live against
                    # dagster_elt_project, whose pyproject.toml lives at the repo
                    # root right next to the package directory).
                    if not (subdir / "pyproject.toml").exists() and (repo_dir / "pyproject.toml").exists():
                        print(f"   ({subdir.name}/ has no pyproject.toml of its own -- using repo root instead, standard src-layout)")
                        return ("dagster", repo_dir)
                    return ("dagster", subdir)

                # Check nested subdirectory (e.g., jaffle_shop/jaffle_shop/definitions.py)
                # But return the parent with pyproject.toml as the project root
                try:
                    for nested_subdir in subdir.iterdir():
                        if nested_subdir.is_dir() and (nested_subdir / "definitions.py").exists():
                            print(f"   Found definitions.py in {subdir.name}/{nested_subdir.name}/ - this is a Dagster project")
                            # The comment above assumes `subdir` itself has the
                            # pyproject.toml (e.g. repo/project_name/pyproject.toml
                            # + repo/project_name/project_name/definitions.py) --
                            # but the equally common standard "src layout"
                            # (repo/pyproject.toml + repo/src/<package>/definitions.py)
                            # instead has pyproject.toml at the true repo root,
                            # with `subdir` (src/) never containing one at all.
                            # Returning `subdir` there makes downstream code treat
                            # src/ as its own installable sub-project, which it
                            # isn't -- `uv pip install -e .` run from src/ fails
                            # outright ("does not appear to be a Python project").
                            # Prefer whichever of the two actually has one.
                            if not (subdir / "pyproject.toml").exists() and (repo_dir / "pyproject.toml").exists():
                                print(f"   ({subdir.name}/ has no pyproject.toml of its own -- using repo root instead, standard src-layout)")
                                return ("dagster", repo_dir)
                            return ("dagster", subdir)  # Return parent dir with pyproject.toml
                except Exception:
                    pass

        # Check pyproject.toml at root for dagster dependencies
        pyproject_file = repo_dir / "pyproject.toml"
        if pyproject_file.exists():
            try:
                content = pyproject_file.read_text(encoding="utf-8")
                # Simple check - if "dagster" appears in dependencies
                if "dagster" in content.lower():
                    print(f"   Found 'dagster' in pyproject.toml - this is a Dagster project")
                    return ("dagster", repo_dir)
            except Exception as e:
                print(f"   Could not read pyproject.toml: {e}")

        # Only check for (multiple or standalone) dbt projects AFTER confirming
        # it's not a Dagster project.
        dbt_projects = self._find_dbt_projects_recursive(repo_dir)
        if len(dbt_projects) > 1:
            print(f"   Found {len(dbt_projects)} dbt projects in subdirectories - this is a multi-dbt project")
            return ("multi-dbt", None)

        if (repo_dir / "dbt_project.yml").exists():
            print(f"   Found dbt_project.yml - this is a dbt project")
            return ("dbt", None)

        print(f"   No dbt or Dagster project markers found - unknown project type")
        return ("unknown", None)

    def _find_dbt_projects_recursive(self, repo_dir: Path, max_depth: int = 3) -> list[Path]:
        """Recursively search for dbt projects (dbt_project.yml files) in subdirectories.

        Args:
            repo_dir: Path to the root directory to search
            max_depth: Maximum depth to search (default 3)

        Returns:
            List of Path objects pointing to directories containing dbt_project.yml files
        """
        dbt_projects = []

        def search_dir(current_dir: Path, depth: int):
            if depth > max_depth:
                return

            # Don't search hidden directories or common non-project directories
            if current_dir.name.startswith('.') or current_dir.name in {'node_modules', '__pycache__', 'venv', '.venv'}:
                return

            try:
                # Check if current directory has dbt_project.yml
                if (current_dir / "dbt_project.yml").exists():
                    dbt_projects.append(current_dir)
                    print(f"   Found dbt project at: {current_dir.relative_to(repo_dir)}")
                    # Don't search subdirectories of a dbt project
                    return

                # Search subdirectories
                for item in current_dir.iterdir():
                    if item.is_dir():
                        search_dir(item, depth + 1)
            except (PermissionError, OSError) as e:
                # Skip directories we can't access
                pass

        print(f"🔍 Searching for dbt projects in subdirectories...")
        search_dir(repo_dir, 0)

        if dbt_projects:
            print(f"✅ Found {len(dbt_projects)} dbt project(s)")
        else:
            print(f"   No dbt projects found in subdirectories")

        return dbt_projects

    def _create_dbt_profiles(self, dbt_dir: Path, project_root: Path):
        """Create or enhance profiles.yml for dbt introspection.

        Args:
            dbt_dir: Path to the dbt project directory
            project_root: Path to the Dagster project root (where .env file goes)

        Checks for existing profiles in common locations:
        1. profiles.yml in root (standard location)
        2. profile/profiles.yml (some projects use this)
        3. profiles/profiles.yml (alternative naming)

        If found in a subdirectory:
        - Copies it to root
        - Extracts env vars and creates .env file at project root
        - Adds a dev target with DuckDB for local development

        Otherwise, creates a minimal profiles.yml.
        """
        import shutil
        import yaml
        import re

        profiles_file = dbt_dir / "profiles.yml"

        # Check if profiles.yml already exists in root
        if profiles_file.exists():
            print(f"ℹ️  Using existing profiles.yml in root")
            return

        # Check for profiles.yml in common subdirectories
        possible_locations = [
            dbt_dir / "profile" / "profiles.yml",
            dbt_dir / "profiles" / "profiles.yml",
        ]

        existing_profiles_path = None
        for location in possible_locations:
            if location.exists():
                existing_profiles_path = location
                break

        if existing_profiles_path:
            print(f"✅ Found existing profiles.yml at {existing_profiles_path.relative_to(dbt_dir)}")

            # Read the existing profiles
            try:
                with open(existing_profiles_path, 'r') as f:
                    profiles_content = f.read()
                    profiles_data = yaml.safe_load(profiles_content)

                # Extract environment variables from the profiles
                env_vars = re.findall(r"env_var\(['\"]([^'\"]+)['\"]\)", profiles_content)
                if env_vars:
                    # Create .env file at the PROJECT ROOT (where the env var editor expects it)
                    env_file = project_root / ".env"
                    env_lines = ["# Environment variables for dbt project", ""]
                    for var in sorted(set(env_vars)):
                        # Add placeholder with descriptive comment
                        env_lines.append(f"# TODO: Set your {var}")
                        env_lines.append(f"{var}=")
                        env_lines.append("")

                    env_file.write_text("\n".join(env_lines), encoding="utf-8")
                    print(f"📝 Created .env file at project root with {len(set(env_vars))} environment variable placeholders")

                # Find the profile name (first non-config key in the profiles)
                # Skip 'config' key as that's dbt settings, not a profile
                profile_keys = [k for k in profiles_data.keys() if k != 'config']
                profile_name = profile_keys[0] if profile_keys else "default"

                # Add a dev target with DuckDB if it doesn't exist
                if profile_name in profiles_data:
                    profile_config = profiles_data[profile_name]
                    outputs = profile_config.get('outputs', {})

                    # Only add dev target if it doesn't exist
                    if 'dev' not in outputs:
                        # Add dev target with DuckDB
                        outputs['dev'] = {
                            'type': 'duckdb',
                            'path': '../data.duckdb'
                        }

                        # Change default target to dev for local development
                        profile_config['target'] = 'dev'
                        profile_config['outputs'] = outputs

                        # Write the modified profiles back
                        with open(profiles_file, 'w') as f:
                            yaml.dump(profiles_data, f, default_flow_style=False, sort_keys=False)
                        print(f"📋 Enhanced profiles.yml with dev target (DuckDB) for local development")
                    else:
                        # Just copy as-is if dev target exists
                        shutil.copy(existing_profiles_path, profiles_file)
                        print(f"📋 Copied profiles.yml to root")
                else:
                    # Couldn't parse properly, just copy
                    shutil.copy(existing_profiles_path, profiles_file)
                    print(f"📋 Copied profiles.yml to root")

            except Exception as e:
                print(f"⚠️  Error processing profiles.yml: {e}")
                # Fall back to simple copy
                shutil.copy(existing_profiles_path, profiles_file)
                print(f"📋 Copied profiles.yml to root (fallback)")

            return

        # No existing profiles found - create a minimal one
        # Extract profile name from dbt_project.yml if it exists
        # Note: dbt_project.yml has both 'name' (project name) and 'profile' (which profile to use)
        # We need to use the 'profile' field, not 'name'
        dbt_project_file = dbt_dir / "dbt_project.yml"
        profile_name = "default"

        if dbt_project_file.exists():
            try:
                with open(dbt_project_file, 'r') as f:
                    dbt_config = yaml.safe_load(f)
                    # Use the 'profile' field if it exists, otherwise fall back to 'name'
                    profile_name = dbt_config.get('profile', dbt_config.get('name', 'default'))
            except:
                pass

        # Detect the adapter type
        adapter_type = self._detect_dbt_adapter(dbt_dir)

        # Create minimal profiles.yml with detected adapter
        # Note: path is relative to the dbt project directory (dbt_dir)
        # The data.duckdb file is in the parent directory (Dagster project root)
        profiles_content = f"""{profile_name}:
  target: dev
  outputs:
    dev:
      type: {adapter_type}
      path: ../data.duckdb
"""
        profiles_file.write_text(profiles_content, encoding="utf-8")
        print(f"📝 Created profiles.yml for profile '{profile_name}' with adapter: {adapter_type}")

    async def publish_local_project_serverless(
        self, project_id: str, org: str, token: str, deployment: str, location_name: str | None,
    ) -> dict:
        """Publish a plain LOCAL project (no Dagster+ connection at all —
        that's the point) straight to a Serverless deployment, skipping
        git entirely. The sandbox has its own version of this
        (designer_loc_service.publish_serverless) that reads
        org/token/deployment off the project record, because a sandbox
        only exists for a project that's already Dagster+-connected. A
        local project has none of that stored, so the caller supplies it
        here instead — same underlying mechanism
        (serverless_publish_service.run_serverless_deploy), just pointed
        at this project's own directory instead of a sandbox's.
        """
        import asyncio as _asyncio
        from . import serverless_publish_service

        project = self.get_project(project_id)
        if project is None:
            raise RuntimeError("Project not found")
        if not org or not token or not deployment:
            raise RuntimeError("Organization, API token, and deployment are all required.")

        project_dir = self._get_project_dir(project)
        if not (project_dir / ".venv").exists():
            raise RuntimeError("Project has no virtual environment yet — open it in Designer first so dependencies install.")

        from . import github_publish, system_tools
        if tools := await github_publish.tools_for(project):
            names = " and ".join(t["name"] for t in system_tools.how(tools)["tools"])
            raise RuntimeError(f"This project's steps need {names}, which this quick way can't send along. Publish through GitHub instead: that builds an image with it.")

        loc_name = location_name or f"designer-{project.directory_name}"
        module_name = project.directory_name.replace("-", "_")

        loop = _asyncio.get_event_loop()
        tail = await loop.run_in_executor(
            None,
            serverless_publish_service.run_serverless_deploy,
            project_dir, module_name, org, token, deployment, loc_name,
            print,
        )
        return {"location_name": loc_name, "deployment": deployment, "log_tail": tail}


# Global service instance
project_service = ProjectService()
