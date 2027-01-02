"""Projects made with an older component library, opened with this Designer: real backend, real packages, no browser.

For each old version: the project opens as it is, a step's form comes up, adding something the version lacks brings the library up to
date, and everything still loads. And a project that can't load with the newest version keeps the one it has.

Run:   python e2e/old_projects.py            (needs: uv, the backend's deps)
"""
from __future__ import annotations

import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

from smoke import BACKEND, BACKEND_PYTHON, FIXTURE, api, free_port, wait_http

# The oldest one that can still be installed, and one from the middle.
VERSIONS = ["0.10.226", "0.10.300"]
STEPS = {
    "slack": ("SlackResourceComponent", "  resource_key: slack\n  token_env_var: SLACK_BOT_TOKEN\n"),
    "nightly": ("CronScheduleComponent", "  schedule_name: nightly\n  cron_expression: 0 3 * * *\n  asset_keys: [raw_orders]\n"),
    "orders_file": ("FileIngestionComponent", "  asset_name: orders_file\n  file_path: orders.csv\n  format: csv\n"),
}
# A component that came after both versions.
NEWER = {"component_id": "branding_resource", "instance_name": "branding", "attributes": {"company_name": "Copper and Clay"}}
ONLY_WITH = '''from importlib.metadata import version

if version("dagster-community-components") != "{v}":
    raise RuntimeError("these steps only run with {v}")
'''
failures: list[str] = []


def check(ok: bool, what: str) -> bool:
    print(("  PASS  " if ok else "  FAIL  ") + what, flush=True)
    if not ok:
        failures.append(what)
    return ok


def made_with(version: str, at: Path, stuck: bool) -> Path:
    shutil.copytree(FIXTURE, at)
    toml = at / "pyproject.toml"
    toml.write_text(toml.read_text().replace('"dagster-webserver"]', f'"dagster-webserver", "dagster-community-components"]')
                    + f'\n[tool.uv]\nconstraint-dependencies = ["dagster-community-components=={version}"]\n')
    subprocess.run(["uv", "lock"], cwd=at, check=True, capture_output=True)
    # What picked the old version goes again: the project's own lock holds it, as in one made back then.
    toml.write_text(toml.read_text().split("\n[tool.uv]")[0] + "\n")
    defs = at / "src" / "smoke_fixture" / "defs"
    steps = dict(STEPS)
    if version == VERSIONS[0]:  # a setting that was taken out in 0.10.281, and is read again since 0.10.354
        steps["slack"] = ("SlackResourceComponent", "  resource_key: slack\n  connection_uri_env_var: SLACK_SIGN_IN\n")
    for name, (kind, attributes) in steps.items():
        (defs / name).mkdir()
        (defs / name / "defs.yaml").write_text(f"type: dagster_community_components.{kind}\nattributes:\n{attributes}")
    if stuck:
        (defs / "stuck.py").write_text(ONLY_WITH.format(v=version))
    return at


def go_through(base: str, version: str, work: Path, stuck: bool) -> None:
    name = f"{version}{' that only loads with it' if stuck else ''}"
    try:
        code, project, _ = api(base, "POST", "/projects/import", {"path": str(made_with(version, work / f"src-{version}-{stuck}", stuck))})
        if not check(code == 201, f"{name}: imports"):
            return
        pid = project["id"]

        def status():
            return (api(base, "GET", f"/templates/library-version/{pid}")[1] or {})

        def loads() -> bool:
            code, got, _ = api(base, "POST", f"/projects/{pid}/regenerate-assets")
            keys = {n["data"].get("asset_key") for n in (got or {}).get("graph", {}).get("nodes", [])}
            return code == 200 and {"raw_orders", "orders_file"} <= keys

        check(loads(), f"{name}: loads as it is")
        check(status().get("installed") == version, f"{name}: opening it changes nothing ({status().get('installed')})")
        latest = status().get("latest")
        if stuck:
            code, _, took = api(base, "POST", f"/templates/library-version/{pid}/upgrade")
            check(code == 409 and status().get("installed") == version, f"{name}: the upgrade is undone ({took:.0f}s, now {status().get('installed')})")
            check(loads(), f"{name}: still loads after that")
            return
        code, form, _ = api(base, "GET", f"/components/dagster_community_components.CronScheduleComponent?project_id={pid}")
        check(code == 200 and "cron_expression" in str(form), f"{name}: a step's form comes up")
        code, added, took = api(base, "POST", "/templates/install-batch", {"project_id": pid, "items": [NEWER]})
        check(code == 200 and (added or {}).get("valid") is True, f"{name}: something newer can be added ({took:.0f}s) {(added or {}).get('error') or ''}")
        check(status().get("installed") == latest, f"{name}: which brings the library to {latest} ({status().get('installed')})")
        check(loads(), f"{name}: everything older still loads with it")
    except Exception as e:  # noqa: BLE001
        check(False, f"{name}: {type(e).__name__}: {str(e)[:300]}")


def main() -> int:
    work = Path(tempfile.mkdtemp(prefix="designer-old-projects-"))
    (work / "data").mkdir()
    (work / "projects").mkdir()
    port = free_port()
    base = f"http://127.0.0.1:{port}/api/v1"
    env = {**os.environ, "DATA_DIR": str(work / "data"), "PROJECTS_DIR": str(work / "projects"), "DESIGNER_NO_SPARE_ENV": "1"}
    started = time.time()
    with open(work / "backend.log", "w") as log:
        backend = subprocess.Popen([BACKEND_PYTHON, "-m", "uvicorn", "app.main:app", "--port", str(port)], cwd=BACKEND, env=env, stdout=log, stderr=subprocess.STDOUT)
        try:
            if check(wait_http(f"{base}/projects/summary", 60), "backend starts"):
                each = [threading.Thread(target=go_through, args=(base, v, work, stuck)) for v, stuck in [*((v, False) for v in VERSIONS), (VERSIONS[-1], True)]]
                for t in each:
                    t.start()
                for t in each:
                    t.join()
        finally:
            backend.terminate()
            backend.wait(20)
    print(f"\n{'FAILED' if failures else 'All good'} in {time.time() - started:.0f}s")
    if failures:
        print((work / "backend.log").read_text(errors="replace")[-6000:])
    elif not os.environ.get("SMOKE_KEEP"):
        shutil.rmtree(work, ignore_errors=True)
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
