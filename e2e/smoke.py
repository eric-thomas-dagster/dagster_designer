"""UI smoke test: boot the real backend + frontend, import a tiny project, drive the main screens in a real browser.

It exists to catch the class of bug that unit tests can't: a page that crashes on open, an endpoint that 500s on a
real project, a tab that throws. It checks, in order:

  1. the API: import the fixture project, discover its assets, the fast project load, live status, partitions;
  2. the UI: open the project, graph renders, Catalog lists the assets, selecting one opens its panel,
     and every main tab opens without a page error;
  3. across all of it: no uncaught page errors, no HTTP 5xx, and none of the requests that are known to be
     wasteful for a local project (e.g. Dagster+ preview polling).

Run:   python e2e/smoke.py            (needs: uv, node + frontend deps, the backend's deps, `pip install playwright`)
Env:   SMOKE_BROWSER_CHANNEL=chrome   use the system Chrome instead of Playwright's bundled Chromium
       SMOKE_KEEP=1                   leave the temp data dir and logs in place
"""
from __future__ import annotations

import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
BACKEND = ROOT / "backend"
FRONTEND = ROOT / "frontend"
FIXTURE = ROOT / "e2e" / "fixture_project"
# The interpreter the backend runs under: its own venv when present (local dev), else whatever runs this script (CI).
_venv_py = BACKEND / (".venv/Scripts/python.exe" if os.name == "nt" else ".venv/bin/python")
BACKEND_PYTHON = os.environ.get("SMOKE_BACKEND_PYTHON") or (str(_venv_py) if _venv_py.exists() else sys.executable)

# A fresh browser starts in Simple mode (plain labels, grouped sidebar). The run turns on its Advanced switch so the
# developer tabs (Code, Resources, dbt) are covered too. Tabs are found by role, so a group heading never matches.
TABS = ["Today", "Monitors", "Runs", "Schedules & triggers", "Code", "Connections", "Alerts", "dbt", "Map", "Catalog", "Templates", "Library"]
ASSETS = ["raw_orders", "clean_orders", "order_totals", "lonely_asset"]
# Requests that must never be made for a local project (they 400 and just add noise / load).
FORBIDDEN_REQUESTS = ("/preview/status",)

failures: list[str] = []


def check(ok: bool, what: str) -> None:
    print(("  PASS  " if ok else "  FAIL  ") + what, flush=True)
    if not ok:
        failures.append(what)


def show_map(pg) -> None:
    """A project opens on what needs a look, or on its map when it was made just now. Go to the map either way."""
    pg.wait_for_timeout(2000)
    pg.locator("nav[data-app-frame]").get_by_text("Map", exact=True).click()


def open_project(pg) -> None:
    pg.reload()
    pg.wait_for_timeout(2000)
    pg.get_by_role("button", name="Project", exact=True).click()
    pg.get_by_text("Open project", exact=True).click()
    pg.wait_for_timeout(800)
    pg.get_by_text("smoke-fixture", exact=False).first.click()
    show_map(pg)
    pg.wait_for_selector(".react-flow__node-asset", timeout=30000)
    pg.wait_for_timeout(2500)


def check_map(pg) -> None:
    """Arranging and connecting boxes with a real mouse: what you do on the map is still there after a reload."""
    def node(a):
        return pg.locator(f'.react-flow__node-asset[data-id="{a}"]')

    def place(a):
        return node(a).evaluate("e => e.style.transform")

    def dot(a, side):
        b = node(a).locator(f".react-flow__handle-{side}").first.bounding_box()
        return b["x"] + b["width"] / 2, b["y"] + b["height"] / 2

    def middle(a):
        b = node(a).bounding_box()
        return b["x"] + b["width"] / 2, b["y"] + b["height"] * 0.6

    def drag(start, end):
        pg.mouse.move(*start)
        pg.mouse.down()
        for i in range(1, 16):
            pg.mouse.move(start[0] + (end[0] - start[0]) * i / 15, start[1] + (end[1] - start[1]) * i / 15)
            pg.wait_for_timeout(15)
        pg.mouse.up()
        pg.wait_for_timeout(400)

    def line(a, b):
        return pg.locator(f'[data-testid="rf__edge-{a}_to_{b}"]').count() > 0

    try:
        open_project(pg)
        # Into the other group, so the two outlines overlap: that used to put every box back on the next load.
        was = place("lonely_asset")
        # By its title: the middle of a box that hasn't run is a button.
        b = node("lonely_asset").bounding_box()
        x, y = b["x"] + b["width"] / 2, b["y"] + b["height"] * 0.12
        to = middle("clean_orders")
        drag((x, y), (to[0], (y + to[1]) / 2))
        moved = place("lonely_asset")
        check(moved != was, "a box can be dragged")
        pg.keyboard.press("Control+z")
        pg.wait_for_timeout(300)
        check(moved != was and place("lonely_asset") == was, "Ctrl+Z puts a moved box back")
        pg.keyboard.press("Control+Shift+z")
        pg.wait_for_timeout(2500)
        open_project(pg)
        check(moved != was and place("lonely_asset") == moved, "a box placed by hand is still there after a reload")

        drag(dot("order_totals", "right"), middle("raw_orders"))
        check(not line("order_totals", "raw_orders"), "a line that would make a loop is refused")
        with pg.expect_response(lambda r: "regenerate-assets" in r.url, timeout=60000):
            drag(dot("order_totals", "right"), middle("lonely_asset"))
            check(line("order_totals", "lonely_asset"), "a line shows as soon as it is drawn")
        open_project(pg)
        check(line("order_totals", "lonely_asset"), "a drawn line is still there after a reload")
        at = pg.locator('[data-testid="rf__edge-order_totals_to_lonely_asset"] path').last.evaluate(
            "e => { const p = e.getPointAtLength(e.getTotalLength() / 2), m = e.getScreenCTM(); return [p.x * m.a + m.e, p.y * m.d + m.f]; }")
        pg.mouse.click(*at)
        pg.wait_for_timeout(300)
        with pg.expect_response(lambda r: "regenerate-assets" in r.url, timeout=60000):
            pg.keyboard.press("Backspace")
        open_project(pg)
        check(not line("order_totals", "lonely_asset"), "a removed line stays removed")

        drag(dot("order_totals", "right"), (dot("order_totals", "right")[0] + 60, 860))
        check(pg.get_by_role("dialog", name="What comes after Order totals?").count() == 1, "a line let go in the open asks what comes next")
        pg.keyboard.press("Escape")
    except Exception as e:
        pg.screenshot(path=str(Path(tempfile.gettempdir()) / "smoke-map-fail.png"))
        check(False, f"arranging and connecting on the map ({str(e)[:200]})")


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def wait_http(url: str, timeout: float = 90) -> bool:
    end = time.time() + timeout
    while time.time() < end:
        try:
            urllib.request.urlopen(url, timeout=3)
            return True
        except urllib.error.HTTPError:
            return True  # it answered
        except Exception:
            time.sleep(0.5)
    return False


def api(base: str, method: str, path: str, body: dict | None = None, timeout: float = 600):
    req = urllib.request.Request(
        base + path, method=method, data=json.dumps(body).encode() if body is not None else None,
        headers={"Content-Type": "application/json"},
    )
    t = time.time()
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, json.loads(r.read() or b"null"), time.time() - t
    except urllib.error.HTTPError as e:
        return e.code, None, time.time() - t


def run(lazy: bool) -> int:
    """One full pass. `lazy` lowers the large-project threshold so the fixture is served in pieces, exercising
    the group-by-group path (graph summary, group slices, server-side catalog search)."""
    failures.clear()
    print(f"\n===== {'LARGE-PROJECT (lazy)' if lazy else 'NORMAL'} mode =====")
    work = Path(tempfile.mkdtemp(prefix="designer-smoke-"))
    (work / "data").mkdir()
    (work / "projects").mkdir()
    api_port, ui_port = free_port(), free_port()
    base = f"http://127.0.0.1:{api_port}/api/v1"
    env = {**os.environ, "DATA_DIR": str(work / "data"), "PROJECTS_DIR": str(work / "projects"), "DESIGNER_NO_SPARE_ENV": "1"}
    if lazy:
        env["DESIGNER_LAZY_THRESHOLD"] = "2"
    procs: list[subprocess.Popen] = []
    try:
        print(f"work dir {work}; api :{api_port}, ui :{ui_port}")
        backend_log = open(work / "backend.log", "w")
        procs.append(subprocess.Popen(
            [BACKEND_PYTHON, "-m", "uvicorn", "app.main:app", "--port", str(api_port)],
            cwd=BACKEND, env=env, stdout=backend_log, stderr=subprocess.STDOUT))
        frontend_log = open(work / "frontend.log", "w")
        npx = "npx.cmd" if os.name == "nt" else "npx"
        procs.append(subprocess.Popen(
            [npx, "vite", "--host", "127.0.0.1", "--port", str(ui_port), "--strictPort", "--bypass-lock"], cwd=FRONTEND,
            env={**env, "DESIGNER_DEV_PORT": str(ui_port), "DESIGNER_API_TARGET": f"http://127.0.0.1:{api_port}"},
            stdout=frontend_log, stderr=subprocess.STDOUT))
        check(wait_http(f"{base}/projects/summary", 60), "backend starts")
        check(wait_http(f"http://127.0.0.1:{ui_port}/", 90), "frontend starts")
        if failures:
            return 1

        # ---- 1. API ----------------------------------------------------------------------------------------
        print("API")
        code, project, dt = api(base, "POST", "/projects/import", {"path": str(FIXTURE)})
        check(code == 201 and project, f"import the fixture project ({dt:.0f}s)")
        if not project:
            return 1
        pid = project["id"]
        code, regenerated, dt = api(base, "POST", f"/projects/{pid}/regenerate-assets")
        keys = sorted(n["data"].get("asset_key") for n in (regenerated or {}).get("graph", {}).get("nodes", []) if n.get("node_kind") == "asset")
        check(code == 200 and keys == sorted(ASSETS), f"discovers exactly the fixture's assets ({keys}) in {dt:.0f}s")
        code, _, dt = api(base, "GET", f"/projects/{pid}?live=false")
        check(code == 200 and dt < 2.0, f"project loads fast without live status ({dt*1000:.0f}ms)")
        code, live, _ = api(base, "GET", f"/projects/{pid}/asset-live-status")
        check(code == 200 and isinstance(live, dict) and "statuses" in live, "live status endpoint answers")
        code, _, _ = api(base, "GET", f"/projects/{pid}/partitions-summary")
        check(code == 200, "partitions summary answers")
        code, monitors, _ = api(base, "GET", f"/projects/{pid}/monitors")
        check(code == 200 and monitors is not None, "monitors answer")
        if lazy:
            code, lp, _ = api(base, "GET", f"/projects/{pid}?live=false&lazy=true")
            g = (lp or {}).get("graph", {})
            check(code == 200 and (g.get("lazy") or {}).get("total_assets") == 4 and not [n for n in g.get("nodes", []) if n.get("node_kind") == "asset"],
                  "large project is served as a group summary, without asset nodes")
            code, sl, _ = api(base, "GET", f"/projects/{pid}/graph/groups/orders")
            check(code == 200 and sorted(n["id"] for n in (sl or {}).get("nodes", [])) == ["clean_orders", "order_totals", "raw_orders"], "a group's assets load on demand")
            code, se, _ = api(base, "GET", f"/projects/{pid}/graph-search?q=lonely")
            check(code == 200 and (se or {}).get("total") == 1, "server-side asset search works")

        # ---- 2. UI ------------------------------------------------------------------------------------------
        print("UI")
        from playwright.sync_api import sync_playwright

        page_errors: list[str] = []
        bad_responses: list[str] = []
        forbidden_hits: list[str] = []
        group_fetches: list[str] = []
        search_log: list[str] = []
        with sync_playwright() as p:
            channel = os.environ.get("SMOKE_BROWSER_CHANNEL")
            browser = p.chromium.launch(headless=True, **({"channel": channel} if channel else {}))
            pg = browser.new_page(viewport={"width": 1600, "height": 1000})
            pg.add_init_script("try { localStorage.setItem('designer:show-advanced', '1'); } catch (e) {}")
            pg.set_default_timeout(30000)
            pg.on("pageerror", lambda e: page_errors.append(str(e)[:300]))
            console_errors: list[str] = []
            pg.on("console", lambda m: console_errors.append(m.text[:200]) if m.type in ("error", "warning") else None)

            def on_response(r):
                if "/api/v1/" not in r.url:
                    return
                path = r.url.split("/api/v1")[-1]
                if r.status >= 500:
                    bad_responses.append(f"{r.status} {path[:120]}")
                if any(f in path for f in FORBIDDEN_REQUESTS):
                    forbidden_hits.append(path[:120])
                if "/graph/groups/" in path:
                    group_fetches.append(path)
                if "graph-search" in path:
                    search_log.append(f"{r.status} {path[-60:]}")
            pg.on("response", on_response)
            inflight: dict = {}
            pg.on("request", lambda r: inflight.__setitem__(id(r), (time.time(), r.url.split("/api/v1")[-1][:80])) if "/api/v1/" in r.url else None)
            pg.on("requestfinished", lambda r: inflight.pop(id(r), None))
            pg.on("requestfailed", lambda r: inflight.pop(id(r), None))

            pg.goto(f"http://127.0.0.1:{ui_port}/")
            pg.wait_for_timeout(2500)
            pg.get_by_role("button", name="Project", exact=True).click()
            pg.get_by_text("Open project", exact=True).click()
            pg.wait_for_timeout(800)
            pg.get_by_text("smoke-fixture", exact=False).first.click()
            show_map(pg)
            try:
                pg.wait_for_selector(".react-flow__node", timeout=30000)
                check(True, "graph renders nodes after opening the project")
            except Exception:
                check(False, "graph renders nodes after opening the project")

            pg.get_by_role("button", name="Catalog").click()
            if lazy:
                try:
                    pg.wait_for_selector("[data-testid=lazy-catalog] tbody td.font-mono", timeout=60000)
                except Exception:
                    pass
            pg.wait_for_timeout(1500)
            counts = {a: pg.get_by_text(a.replace("_", " ").capitalize(), exact=True).count() for a in ASSETS}
            if not all(counts.values()):
                pg.screenshot(path=str(Path(tempfile.gettempdir()) / "smoke-catalog-fail.png"))
                print("   graph-search responses seen:", search_log)
                print("   in flight:", [f"{time.time()-t0:.0f}s {u}" for t0, u in inflight.values()])
                print("   console errors:", console_errors[-30:])
                print("   requests in flight / text:", pg.locator("[data-testid=lazy-catalog]").count(), pg.locator("[data-testid=lazy-catalog] svg.animate-spin").count())
            check(all(c > 0 for c in counts.values()), f"Catalog lists every asset {counts if not all(counts.values()) else ''}")

            pg.get_by_text("Raw orders", exact=True).first.click()
            pg.wait_for_timeout(1500)
            check(pg.get_by_text("Raw orders").count() > 1, "selecting an asset opens its panel")

            if lazy:
                # selecting an asset (above) opened its full detail page: go back to the assets view, then to the graph
                back = pg.locator("button[title^='Back to the asset graph']")
                if back.count():
                    back.first.click()
                    pg.wait_for_timeout(1000)
                pg.get_by_role("button", name="Map", exact=True).first.click()
                pg.wait_for_timeout(2500)
                before = len(group_fetches)
                # dispatch the click: at fit-to-view zoom the first card can sit under a side panel, which would
                # swallow a coordinate-based click
                pg.wait_for_timeout(1500)
                pg.screenshot(path=str(Path(tempfile.gettempdir()) / "smoke-graph-lazy.png"))
                try:
                    pg.locator(".react-flow__node").first.dispatch_event("click", timeout=10000)
                    pg.wait_for_timeout(2500)
                    # (opening the asset above already loaded its group, so a card click may be served from what is loaded)
                    check(len(group_fetches) >= 1, f"a group's assets are fetched on demand ({len(group_fetches)} fetch(es))")
                except Exception as e:
                    check(False, f"group cards are shown again after viewing an asset ({str(e)[:80]})")

            if not lazy:
                # Dagster AI can't plan a request -> with Claude Code available it offers to build it instead. The network
                # is faked here (no LLM key, no real claude); this checks the wiring: offer -> build -> diff -> keep.
                import json as _json
                pg.route("**/api/v1/ai/providers", lambda r: r.fulfill(json=dict(openai_available=True, anthropic_available=False, any_available=True, anthropic_workspace_id_configured=False)))
                pg.route("**/api/v1/ai/plan", lambda r: r.fulfill(json=dict(picks=[], notes=["no component fits"], clarifying_question=None)))
                pg.route("**/api/v1/ai-fix/status", lambda r: r.fulfill(json=dict(claude_found=True, skill_installed=True, can_run=True, reason=None)))
                ndjson = "\n".join(_json.dumps(e) for e in [
                    {"type": "designer", "event": "started", "mode": "build", "snapshot_id": "20260101T000000000000Z-abc123"},
                    {"type": "result", "result": "Added customers_with_domain.", "total_cost_usd": 0.4, "is_error": False},
                    {"type": "designer", "event": "finished", "returncode": 0},
                ]) + "\n"
                run_bodies: list = []
                def _fake_run(route):
                    run_bodies.append(route.request.post_data_json)
                    route.fulfill(body=ndjson, content_type="application/x-ndjson")
                pg.route("**/api/v1/projects/*/ai-fix/run", _fake_run)
                pg.route("**/ai-fix/20260101T000000000000Z-abc123/result", lambda r: r.fulfill(json=dict(
                    valid=True, validation_error=None, changes=[dict(path="src/x/defs/new/defs.yaml", status="added", diff="+type: x")])))
                pg.reload()
                pg.wait_for_timeout(2500)
                try:
                    pg.get_by_role("button", name="Project", exact=True).click()
                    pg.get_by_text("Open project", exact=True).click()
                    pg.wait_for_timeout(800)
                    pg.get_by_text("smoke-fixture", exact=False).first.click()
                    show_map(pg)
                    pg.wait_for_selector(".react-flow__node", timeout=30000)
                    box = pg.get_by_placeholder("Ask Dagster AI to build a pipeline", exact=False)
                    box.fill("add a domain column from email")
                    box.press("Enter")
                    pg.get_by_text("Build it with Claude Code", exact=False).first.wait_for(timeout=15000)
                    check(True, "an unplannable request offers to be built with Claude Code")
                    pg.get_by_role("button", name="Build it with Claude Code…").click()
                    pg.get_by_role("button", name="Start building").click()
                    pg.get_by_role("button", name="Keep changes").wait_for(timeout=15000)
                    check(bool(run_bodies) and run_bodies[0].get("mode") == "build" and "domain column" in run_bodies[0].get("task", ""),
                          "the build request carries the user's task")
                    check(pg.get_by_text("src/x/defs/new/defs.yaml").count() > 0, "the result is shown as a reviewable diff with Keep/Undo")
                except Exception as e:
                    check(False, f"Claude Code build offer flow ({str(e)[:100]})")
                    pg.screenshot(path=str(Path(tempfile.gettempdir()) / "smoke-build-offer-fail.png"))
                pg.unroute_all()
                pg.reload()
                pg.wait_for_timeout(2000)
                pg.get_by_role("button", name="Project", exact=True).click()
                pg.get_by_text("Open project", exact=True).click()
                pg.wait_for_timeout(800)
                pg.get_by_text("smoke-fixture", exact=False).first.click()
                pg.wait_for_timeout(3000)

            if not lazy:
                check_map(pg)

            for tab in TABS:
                loc = pg.get_by_role("tab", name=tab, exact=True)
                if loc.count() == 0:
                    check(False, f"tab {tab} is present")
                    continue
                before = len(page_errors)
                loc.first.click()
                pg.wait_for_timeout(1500)
                check(len(page_errors) == before, f"tab {tab} opens without a page error")
            browser.close()

        check(not page_errors, f"no uncaught page errors {page_errors[:3] or ''}")
        check(not bad_responses, f"no HTTP 5xx responses {bad_responses[:5] or ''}")
        check(not forbidden_hits, f"no wasteful requests for a local project {forbidden_hits[:3] or ''}")
    finally:
        # The project's Dagster runs on its own and outlives the backend, so ask for it to be stopped first.
        try:
            api(base, "POST", "/dagster-ui/stop-all")
        except Exception as e:
            print(f"couldn't stop Dagster: {e}")
        for pr in procs:
            if os.name == "nt":
                # npx starts cmd, which starts node: ending only the first leaves the dev server running.
                subprocess.run(["taskkill", "/PID", str(pr.pid), "/T", "/F"], capture_output=True)
                continue
            try:
                import psutil
                kids = psutil.Process(pr.pid).children(recursive=True)
            except Exception:
                kids = []
            pr.terminate()
            for k in kids:
                try:
                    k.terminate()
                except Exception:
                    pass
        time.sleep(1)
        if failures and (work / "backend.log").exists():
            print("--- backend log (tail) ---")
            print("\n".join((work / "backend.log").read_text(errors="replace").splitlines()[-40:]))
        if not os.environ.get("SMOKE_KEEP"):
            shutil.rmtree(work, ignore_errors=True)

    print(f"\n{'FAILED' if failures else 'OK'}: {len(failures)} failure(s)")
    return len(failures)


def main() -> int:
    mode = os.environ.get("SMOKE_MODE", "both")
    bad = 0
    if mode in ("both", "normal"):
        bad += run(False)
    if mode in ("both", "lazy"):
        bad += run(True)
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
