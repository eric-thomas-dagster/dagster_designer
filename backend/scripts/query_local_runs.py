"""Direct-instance replacement for the local half of runs.py's GraphQL
calls (see that file's module docstring for the cloud half, which is
untouched -- Dagster+ has no file-level instance access at all, so
GraphQL remains the only option there).

Every "local" Dagster feature EXCEPT Runs/Partitions already reads
straight from the project's own persistent instance (.designer_dagster_home)
via a short-lived subprocess -- see extract_run_metadata.py. Runs and
Partitions were the two exceptions, built against a live
`dg dev` GraphQL endpoint instead, which meant they (and only they)
stopped working the moment that process wasn't running -- confirmed
directly responsible for a string of real, reported issues this
session (empty Runs page, "none" partition info, a genuinely stuck-but-
invisible-why run). This script closes that gap for every READ path.
Re-execution is the one piece left on GraphQL (see runs.py) -- it has no
`dg launch` CLI equivalent and would need full in-process repository
loading, a materially bigger and riskier lift than everything else here.

Usage: python -m scripts.query_local_runs <dagster_home> <mode> <json_args>
Prints one JSON object to stdout. Never raises past main() -- errors
come back as {"error": "..."} so the caller gets a clean message instead
of a stack trace mixed into stdout.
"""
import sys
import json
import warnings

warnings.filterwarnings('ignore')


_FAILURE_EVENTS = {"STEP_FAILURE", "RUN_FAILURE", "ASSET_FAILED_TO_MATERIALIZE"}


def failure_detail(de, max_chars: int = 800) -> str:
    """The REASON a step/run failed. Dagster's failure events read just 'Execution of step "x" failed.' -- the actual
    error (e.g. `ModuleNotFoundError: No module named 'mcp'`) lives on the event's `error` and its `cause` chain, which
    this viewer used to drop, leaving a failed run with no explanation. Returns '' when there is nothing to add."""
    if de is None or getattr(de, "event_type_value", None) not in _FAILURE_EVENTS:
        return ""
    err = getattr(getattr(de, "event_specific_data", None), "error", None)
    parts: list[str] = []
    depth = 0
    while err is not None and depth < 6:
        msg = (getattr(err, "message", "") or "").strip()
        lines = [l for l in msg.splitlines() if l.strip()]
        if lines:
            # the first line names the error class; for a wrapper ("Error occurred while executing op ...") it's boilerplate,
            # but still cheap -- the cause below carries the specific reason
            parts.append(lines[-1].strip() if len(lines) > 1 and lines[0].startswith("dagster._core.errors.") else lines[0].strip())
        err = getattr(err, "cause", None)
        depth += 1
    text = " <- ".join(dict.fromkeys(parts))  # drop repeats, keep order: outermost first, root cause last
    return text[:max_chars]


def failure_stacks(de) -> list[list[str]]:
    """The lines of code a failure went through, its cause's after its own."""
    if de is None or getattr(de, "event_type_value", None) not in _FAILURE_EVENTS:
        return []
    err, out = getattr(getattr(de, "event_specific_data", None), "error", None), []
    while err is not None and len(out) < 6:
        out.append([str(line) for line in getattr(err, "stack", None) or []])
        err = getattr(err, "cause", None)
    return out


def _event_type_label(event_type_value: str | None) -> str:
    """'STEP_SUCCESS' -> 'StepSuccessEvent', matching the GraphQL
    __typename convention closely enough for display (the frontend only
    ever shows this as a label, see RunsPanel.tsx's `.replace(/Event$/, '')`
    -- never branches logic on exact value)."""
    if not event_type_value:
        return "LogMessageEvent"
    return "".join(w.capitalize() for w in event_type_value.split("_")) + "Event"


def _pid_alive(pid: int, since: float | None) -> bool:
    """True if `pid` is a live process that plausibly IS the run's process.
    `since` (the run's start/creation epoch) guards against PID reuse: a
    process that started after the run did can't be the run's own."""
    import os
    import sys

    if sys.platform == "win32":
        # os.kill(pid, 0) doesn't ask anything there: signal 0 is Ctrl+C, and for an ended process it raises WinError 87.
        if not _windows_process(pid)[0]:
            return False
    else:
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return False
        except PermissionError:
            # The pid exists but belongs to another user (e.g. a root-owned system
            # process that reused it) -- still subject to the start-time check below.
            pass
    if since is None:
        return True
    created = _process_start_time(pid)
    # Unknown start time -> assume alive rather than wrongly failing a live run.
    return created is None or created <= since + 5


def _windows_process(pid: int) -> tuple[bool, float | None]:
    """(is it running, when it started), asked from Windows itself: psutil may not be in the project's venv."""
    import ctypes
    from ctypes import wintypes

    k = ctypes.WinDLL("kernel32", use_last_error=True)
    k.OpenProcess.restype = wintypes.HANDLE
    k.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    k.GetExitCodeProcess.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
    k.GetProcessTimes.argtypes = [wintypes.HANDLE] + [ctypes.POINTER(wintypes.FILETIME)] * 4
    k.CloseHandle.argtypes = [wintypes.HANDLE]
    handle = k.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
    if not handle:
        return ctypes.get_last_error() != 87, None  # 87: no such process. Anything else: it exists, but isn't ours to look at.
    try:
        code = wintypes.DWORD()
        if k.GetExitCodeProcess(handle, ctypes.byref(code)) and code.value != 259:  # STILL_ACTIVE
            return False, None
        times = [wintypes.FILETIME() for _ in range(4)]
        if not k.GetProcessTimes(handle, *map(ctypes.byref, times)):
            return True, None
        return True, ((times[0].dwHighDateTime << 32) + times[0].dwLowDateTime) / 1e7 - 11644473600
    finally:
        k.CloseHandle(handle)


def _process_start_time(pid: int) -> float | None:
    """Epoch start time of `pid`, or None if it can't be determined. psutil
    isn't guaranteed to be in a project's venv, so fall back to `ps` (POSIX)."""
    try:
        import psutil

        return psutil.Process(pid).create_time()
    except Exception:
        pass
    try:
        import sys

        if sys.platform == "win32":
            return _windows_process(pid)[1]
    except Exception:
        return None
    try:
        import os
        import subprocess
        import time

        out = subprocess.run(
            ["ps", "-o", "lstart=", "-p", str(pid)],
            capture_output=True, text=True, timeout=5,
            env={**os.environ, "LC_ALL": "C", "LANG": "C"},
        ).stdout.strip()
        return time.mktime(time.strptime(out, "%a %b %d %H:%M:%S %Y")) if out else None
    except Exception:
        return None


def _run_process_pid(instance, run_id: str) -> int | None:
    """The run process's PID, from the engine events Dagster logs when it starts
    executing ("... parent process (pid: N)" / "Started process for run (pid: N)")."""
    import re
    from dagster import DagsterEventType

    conn = instance.get_records_for_run(run_id, of_type=DagsterEventType.ENGINE_EVENT, limit=20, ascending=True)
    for rec in conn.records:
        entry = rec.event_log_entry
        msg = (entry.dagster_event.message if entry.dagster_event else None) or entry.user_message or ""
        m = re.search(r"pid[:=]\s*(\d+)", msg)
        if m:
            return int(m.group(1))
    return None


# A run younger than this (since it STARTED) is never judged dead.
_DEAD_RUN_GRACE_SECONDS = 30


def run_process_is_gone(status: str, start_time: float | None, pid: int | None, now: float | None = None) -> bool:
    """True only if a run that really started has a recorded process that is no longer running.

    Deliberately conservative -- a wrong 'yes' fails a healthy run (24 of 34 runs in one real backfill
    were failed this way):
      * Only STARTED / CANCELING runs. A queued or STARTING run has not got a worker to lose yet.
      * `start_time` must exist. The first version fell back to the run's CREATION time when it was
        empty; but a backfill's runs wait in the queue, so by the time their process existed it had been
        created 30+ seconds earlier, the 'is this pid newer than the run?' reuse check read the brand-new
        process as an unrelated later one, and the run was failed 2 seconds after it started.
      * `start_time` -- written after the worker booted, so the real process is always older than it --
        is the only reference for the pid-reuse check."""
    import time

    if status not in ("STARTED", "CANCELING") or start_time is None or pid is None:
        return False
    if (now if now is not None else time.time()) - start_time < _DEAD_RUN_GRACE_SECONDS:
        return False
    return not _pid_alive(pid, start_time)


def reconcile_dead_runs(instance, dry_run: bool = False) -> list[dict]:
    """Close out runs whose process is gone.

    Runs Designer launches via `dg launch` execute inside that subprocess, with
    no daemon watching them (run monitoring is off for a local instance), so if
    the process dies -- app quit, sleep/wake, a crash, a restart -- the run
    stays STARTED forever and the Runs page shows it as running indefinitely
    (confirmed: runs from days ago still "running"). If the recorded process is
    no longer alive, mark the run failed (or canceled, if it was CANCELING) so
    the page and per-asset statuses stop reporting a ghost.
    """
    from dagster._core.storage.dagster_run import DagsterRunStatus, RunsFilter

    in_flight = [DagsterRunStatus.STARTED, DagsterRunStatus.CANCELING]
    fixed: list[dict] = []
    for rec in instance.get_run_records(RunsFilter(statuses=in_flight), limit=50):
        run = rec.dagster_run
        if rec.start_time is None:  # never started -- see run_process_is_gone
            continue
        pid = _run_process_pid(instance, run.run_id)
        if not run_process_is_gone(run.status.value, rec.start_time, pid):
            continue
        entry = {"run_id": run.run_id, "was": run.status.value, "pid": pid}
        if not dry_run:
            msg = (
                f"The run's process (pid {pid}) is no longer running -- it was interrupted "
                f"(for example the app was closed or the machine slept) before the run could finish."
            )
            if run.status == DagsterRunStatus.CANCELING:
                instance.report_run_canceled(run, message=msg)
            else:
                instance.report_run_failed(run, message=msg)
        fixed.append(entry)
    return fixed


def mode_reconcile_runs(instance, args: dict) -> dict:
    return {"reconciled": reconcile_dead_runs(instance, dry_run=bool(args.get("dry_run")))}


def _run_assets(run) -> dict:
    """The assets a run was asked to make, so the UI can name it ("__ASSET_JOB" says nothing). A run of everything can
    hold thousands, so only the first few are sent, with the full count."""
    keys = sorted("/".join(k.path) for k in (run.asset_selection or []))
    tags = getattr(run, "tags", None) or {}
    start, end = tags.get("dagster/asset_partition_range_start"), tags.get("dagster/asset_partition_range_end")
    return {"assets": keys[:5], "asset_count": len(keys),
            "partition": tags.get("dagster/partition") or (f"{start} to {end}" if start and end else None)}


def mode_list_runs(instance, args: dict) -> dict:
    reconcile_dead_runs(instance)
    from datetime import datetime, timezone
    from dagster._core.storage.dagster_run import RunsFilter, DagsterRunStatus

    # RunsFilter's real shape differs from the GraphQL RunsFilter this
    # replaces in three ways, all confirmed by reading RunsFilter's own
    # source rather than guessing: statuses are enum members (not plain
    # strings), tags is a Dict[str, str] (not a [{key,value}] list), and
    # the date filters are `datetime` objects (not unix timestamps).
    statuses = []
    for s in (args.get("statuses") or []):
        try:
            statuses.append(DagsterRunStatus[s.upper()])
        except KeyError:
            continue

    tags_list = args.get("tags") or []
    tags = {t["key"]: t["value"] for t in tags_list if t.get("key")}

    def _dt(ts):
        return datetime.fromtimestamp(ts, tz=timezone.utc) if ts is not None else None

    filters = RunsFilter(
        job_name=args.get("job_name") or None,
        statuses=statuses or None,
        tags=tags or None,
        created_after=_dt(args.get("created_after")),
        created_before=_dt(args.get("created_before")),
        updated_after=_dt(args.get("updated_after")),
    )
    limit = args.get("limit") or 25
    cursor = args.get("cursor")
    records = instance.get_run_records(filters=filters, limit=limit, cursor=cursor)

    runs = []
    for r in records:
        run = r.dagster_run
        try:
            stats = instance.get_run_stats(run.run_id)
        except Exception:
            stats = None
        runs.append({
            "run_id": run.run_id,
            "job_name": run.job_name,
            "status": run.status.value if hasattr(run.status, "value") else str(run.status),
            "start_time": getattr(stats, "start_time", None),
            "end_time": getattr(stats, "end_time", None),
            "steps_succeeded": getattr(stats, "steps_succeeded", None),
            "steps_failed": getattr(stats, "steps_failed", None),
            "materializations": getattr(stats, "materializations", None),
            **_run_assets(run),
        })
    next_cursor = runs[-1]["run_id"] if runs else None
    return {"runs": runs, "next_cursor": next_cursor}


def mode_run_detail(instance, args: dict) -> dict:
    reconcile_dead_runs(instance)
    import yaml
    from dagster._core.storage.dagster_run import DagsterRunStatus

    run_id = args["run_id"]
    run = instance.get_run_by_id(run_id)
    if run is None:
        return {"error": "not_found", "message": f"Run {run_id} not found"}

    try:
        stats = instance.get_run_stats(run_id)
    except Exception:
        stats = None

    # Steps + retry-chain expansion -- same shape/semantics as runs.py's
    # existing GraphQL-based logic (step_edges built below reuse the exact
    # same first/last-attempt-key bridging approach).
    steps = []
    first_attempt_key: dict[str, str] = {}
    last_attempt_key: dict[str, str] = {}
    retry_edges: list[dict] = []
    try:
        step_stats = instance.get_run_step_stats(run_id)
        for s in step_stats:
            key = s.step_key
            # `attempts` is just a COUNT (an int) -- the actual per-attempt
            # records (with their own start/end times) are in
            # `attempts_list`, confirmed live (the int tripped up an
            # earlier version of this that assumed `attempts` was the list).
            attempts = list(getattr(s, "attempts_list", None) or [])
            final_status = s.status.value if hasattr(s.status, "value") else str(s.status)
            if len(attempts) <= 1:
                steps.append({"step_key": key, "status": final_status,
                              "start_time": s.start_time, "end_time": s.end_time})
                first_attempt_key[key] = key
                last_attempt_key[key] = key
            else:
                node_keys = []
                for i, a in enumerate(attempts):
                    is_last = (i == len(attempts) - 1)
                    node_key = key if is_last else f"{key}#attempt-{i}"
                    node_keys.append(node_key)
                    steps.append({
                        "step_key": node_key,
                        "status": final_status if is_last else "RETRIED",
                        "start_time": getattr(a, "start_time", None),
                        "end_time": getattr(a, "end_time", None),
                    })
                first_attempt_key[key] = node_keys[0]
                last_attempt_key[key] = node_keys[-1]
                for a, b in zip(node_keys, node_keys[1:]):
                    retry_edges.append({"from_step": a, "to_step": b})
    except Exception as e:
        print(f"[query_local_runs] step stats failed: {e}", file=sys.stderr, flush=True)

    # Execution plan -- step dependency DAG, same dynamic-fanout handling
    # (base-name stripping + expansion) as runs.py's GraphQL version.
    step_edges = list(retry_edges)
    plan_keys: list[str] = []
    if not steps:
        # Fallback: no runtime stats yet -- derive placeholder steps from
        # the plan snapshot alone (no timings), same as the GraphQL path's
        # own fallback.
        try:
            if run.execution_plan_snapshot_id:
                plan = instance.get_execution_plan_snapshot(run.execution_plan_snapshot_id)
                for s in plan.steps:
                    steps.append({"step_key": s.key, "status": "UNKNOWN"})
        except Exception:
            pass

    try:
        if run.execution_plan_snapshot_id:
            import re
            dyn_suffix = re.compile(r"\[[^\]]*\]$")
            def base(k: str) -> str:
                return dyn_suffix.sub("", k)

            plan = instance.get_execution_plan_snapshot(run.execution_plan_snapshot_id)
            plan_keys = [s.key for s in plan.steps]
            original_keys = set(first_attempt_key.keys())
            by_base: dict[str, list[str]] = {}
            for k in original_keys:
                by_base.setdefault(base(k), []).append(k)

            for step in plan.steps:
                to_key = step.key
                to_base = base(to_key)
                to_instances = by_base.get(to_base) or ([to_key] if to_key in original_keys else [])
                if not to_instances:
                    continue
                for inp in (step.inputs or []):
                    for handle in (inp.upstream_output_handles or []):
                        from_key = handle.step_key
                        from_base = base(from_key)
                        from_instances = by_base.get(from_base) or (
                            [from_key] if from_key in original_keys else []
                        )
                        for f in from_instances:
                            for t in to_instances:
                                if f != t:
                                    step_edges.append({
                                        "from_step": last_attempt_key.get(f, f),
                                        "to_step": first_attempt_key.get(t, t),
                                    })
    except Exception as e:
        print(f"[query_local_runs] execution plan failed: {e}", file=sys.stderr, flush=True)

    seen = set()
    deduped = []
    for e in step_edges:
        k = (e["from_step"], e["to_step"])
        if k in seen:
            continue
        seen.add(k)
        deduped.append(e)
    step_edges = deduped

    # Materializations -- direct event-log read, not a per-asset fetch.
    mats = []
    try:
        from dagster import DagsterEventType
        conn = instance.get_records_for_run(run_id, of_type=DagsterEventType.ASSET_MATERIALIZATION)
        for rec in conn.records:
            mat = rec.asset_materialization
            if mat is None:
                continue
            entries = []
            for label, mv in (mat.metadata or {}).items():
                entries.append({
                    "label": label,
                    "description": None,
                    "type": type(mv).__name__,
                })
            mats.append({
                "asset_key": "/".join(mat.asset_key.path) if mat.asset_key else "",
                "partition": rec.partition_key,
                "timestamp": rec.timestamp,
                "metadata": entries,
            })
    except Exception as e:
        print(f"[query_local_runs] materializations failed: {e}", file=sys.stderr, flush=True)

    run_config_yaml = None
    try:
        run_config_yaml = yaml.dump(run.run_config or {})
    except Exception:
        pass

    return {
        "run_id": run.run_id,
        "job_name": run.job_name,
        **_run_assets(run),
        "status": run.status.value if hasattr(run.status, "value") else str(run.status),
        "start_time": getattr(stats, "start_time", None),
        "end_time": getattr(stats, "end_time", None),
        "run_config_yaml": run_config_yaml,
        "tags": dict(run.tags or {}),
        "steps": steps,
        "step_edges": step_edges,
        "materializations": mats,
        "steps_succeeded": getattr(stats, "steps_succeeded", None),
        "steps_failed": getattr(stats, "steps_failed", None),
    }


def mode_run_logs(instance, args: dict) -> dict:
    import logging

    run_id = args["run_id"]
    cursor = args.get("cursor")
    limit = args.get("limit") or 200

    conn = instance.get_records_for_run(run_id, cursor=cursor, limit=limit)
    events = []
    for rec in conn.records:
        entry = rec.event_log_entry
        de = entry.dagster_event
        # entry.level is a plain logging int constant (10/20/30/...), not
        # already a name -- confirmed live (every event came back with
        # level: null until this conversion was added). GraphQL's `level`
        # field returns the name (DEBUG/INFO/...), so convert the same way
        # here for the frontend's existing level-based styling to work.
        level_name = entry.level if isinstance(entry.level, str) else (
            logging.getLevelName(entry.level) if entry.level is not None else None
        )
        # Dagster logs a failed asset check at DEBUG, and its own UI colors
        # the row by the check's result instead -- surface the same signal
        # so the viewer can show a failed check as a failure.
        outcome = None
        if de is not None and de.event_type_value == "ASSET_CHECK_EVALUATION":
            ev = de.event_specific_data
            if ev is not None and getattr(ev, "passed", True) is False:
                severity = str(getattr(getattr(ev, "severity", None), "value", getattr(ev, "severity", "")) or "")
                outcome = "warning" if severity.upper() == "WARN" else "failed"
        message = entry.user_message or (de.message if de else None)
        detail = failure_detail(de)
        if detail:
            message = f"{message}\n{detail}" if message else detail
        events.append({
            "type_name": _event_type_label(de.event_type_value if de else None),
            "message": message,
            "level": level_name,
            "timestamp": entry.timestamp,
            "step_key": entry.step_key,
            "outcome": outcome,
            "stacks": failure_stacks(de),
        })
    return {
        "events": events,
        "cursor": str(conn.cursor) if conn.cursor is not None else None,
        "has_more": bool(conn.has_more),
    }


def mode_run_status(instance, args: dict) -> dict:
    reconcile_dead_runs(instance)
    run = instance.get_run_by_id(args["run_id"])
    if run is None:
        return {"status": "UNKNOWN", "message": "Run not found"}
    return {"status": run.status.value if hasattr(run.status, "value") else str(run.status)}


def mode_terminate(instance, args: dict) -> dict:
    run_id = args["run_id"]
    run = instance.get_run_by_id(run_id)
    if run is None:
        return {"success": False, "message": "Run not found"}
    record = instance.get_run_record_by_id(run_id)
    run_started = record.start_time if record else None
    try:
        ok = instance.run_launcher.terminate(run_id)
    except Exception as e:
        return {"success": False, "message": str(e)}
    if not ok:
        # Dagster only stops runs its own server launched. One from `dg launch` says which process it is, so Designer can end it.
        return {"success": False, "message": "Termination failed", "pid": _run_process_pid(instance, run_id),
                "started_at": run_started}
    updated = instance.get_run_by_id(run_id)
    status = updated.status.value if updated and hasattr(updated.status, "value") else "CANCELING"
    return {"success": True, "status": status}


def mode_mark_canceled(instance, args: dict) -> dict:
    run = instance.get_run_by_id(args["run_id"])
    if run is not None and not run.is_finished:
        instance.report_run_canceled(run, message="Stopped from Designer.")
    updated = instance.get_run_by_id(args["run_id"])
    return {"success": updated is not None, "status": updated.status.value if updated else None}


def mode_tag_keys(instance, args: dict) -> dict:
    # No direct "distinct tag keys" API -- scan tags off a reasonably
    # large recent window instead (matches the GraphQL path's own
    # practical scope: dropdown population, not exhaustive history).
    records = instance.get_run_records(limit=args.get("scan_limit") or 500)
    keys: set[str] = set()
    for r in records:
        keys.update((r.dagster_run.tags or {}).keys())
    return {"tag_keys": sorted(k for k in keys if k)}


def mode_tag_values(instance, args: dict) -> dict:
    key = args["key"]
    records = instance.get_run_records(limit=args.get("scan_limit") or 500)
    values: set[str] = set()
    for r in records:
        v = (r.dagster_run.tags or {}).get(key)
        if v:
            values.add(v)
    return {"values": sorted(values)}


def mode_job_names(instance, args: dict) -> dict:
    # Distinct job_name across recent runs -- cheap, no repository/
    # workspace load needed (unlike the GraphQL path, which enumerated
    # the whole workspace; this project's own run history already names
    # every job that's ever actually been launched, which is what the
    # filter dropdown needs).
    records = instance.get_run_records(limit=args.get("scan_limit") or 500)
    names: set[str] = set()
    for r in records:
        n = r.dagster_run.job_name
        if n and not n.startswith("__"):
            names.add(n)
    return {"job_names": sorted(names)}


def mode_reexecute_info(instance, args: dict) -> dict:
    """What a local re-execute needs from the parent run. Runs launched by
    `dg launch` are reconstructed in-process and carry no remote_job_origin,
    so GraphQL's launchPipelineReexecution can't re-execute them (it does
    check.not_none(parent_run.remote_job_origin)). Instead we hand the
    parent's asset selection / partition / run config back to the caller to
    relaunch via `dg launch`, plus which assets already materialized so
    FROM_FAILURE can skip them."""
    import yaml
    from dagster import DagsterEventType

    run_id = args["run_id"]
    run = instance.get_run_by_id(run_id)
    if run is None:
        return {"error": f"Run {run_id} not found"}

    selection = sorted("/".join(k.path) for k in (run.asset_selection or []))

    materialized = set()
    conn = instance.get_records_for_run(run_id, of_type=DagsterEventType.ASSET_MATERIALIZATION)
    for rec in conn.records:
        mat = rec.asset_materialization
        if mat is not None and mat.asset_key is not None:
            materialized.add("/".join(mat.asset_key.path))

    config = run.run_config or {}
    return {
        "asset_keys": selection,
        "materialized": sorted(materialized),
        "partition": (run.tags or {}).get("dagster/partition"),
        "run_config": config,
        "run_config_yaml": yaml.dump(config) if config else None,
    }


def pick_started_run(candidates: list[dict], since: float, wanted: set[str] | None = None) -> dict | None:
    """Choose the run a just-clicked "Materialize" created. `dg launch` can't be
    told a run id or tag, so correlate by time (created at/after `since`) and, when
    several runs appeared, prefer the newest whose asset selection overlaps the
    assets that were requested. Each candidate: {run_id, status, created, assets}."""
    fresh = [c for c in candidates if c["created"] >= since]
    if not fresh:
        return None
    if wanted:
        overlapping = [c for c in fresh if c["assets"] & wanted]
        if overlapping:
            fresh = overlapping
    return max(fresh, key=lambda c: c["created"])


def mode_latest_run_since(instance, args: dict) -> dict:
    """The run created at/after `since` (epoch seconds) -- used to find the run a
    just-started `dg launch` created, while that launch is still blocking."""
    since = float(args["since"])
    wanted = {k for k in (args.get("asset_keys") or []) if k}
    candidates = []
    for r in instance.get_run_records(limit=20):
        run = r.dagster_run
        candidates.append({
            "run_id": run.run_id,
            "status": run.status.value,
            "created": r.create_timestamp.timestamp() if r.create_timestamp else 0,
            "assets": {"/".join(k.path) for k in (run.asset_selection or [])},
        })
    best = pick_started_run(candidates, since, wanted)
    if best is None:
        return {"run_id": None}
    return {"run_id": best["run_id"], "status": best["status"]}


MODES = {
    "list_runs": mode_list_runs,
    "run_detail": mode_run_detail,
    "run_logs": mode_run_logs,
    "run_status": mode_run_status,
    "terminate": mode_terminate,
    "mark_canceled": mode_mark_canceled,
    "tag_keys": mode_tag_keys,
    "tag_values": mode_tag_values,
    "job_names": mode_job_names,
    "reexecute_info": mode_reexecute_info,
    "reconcile_runs": mode_reconcile_runs,
    "latest_run_since": mode_latest_run_since,
}


SERVE_PREFIX = "@@QLR "


def serve(dagster_home: str) -> None:
    """Long-lived worker: imports dagster and opens the instance once, then answers one request per stdin line
    ({"mode": ..., "args": {...}}) with one stdout line, SERVE_PREFIX + JSON. Starting a process per query cost
    8-17s on Windows (the dagster import alone is ~7s); a warm worker answers in milliseconds. The prefix keeps any
    stray library output on stdout from being read as an answer."""
    def reply(obj) -> None:
        sys.stdout.write(SERVE_PREFIX + json.dumps(obj) + "\n")
        sys.stdout.flush()

    try:
        from dagster import DagsterInstance
        instance = DagsterInstance.from_config(dagster_home)
    except Exception as e:
        reply({"error": f"Failed to open instance at {dagster_home}: {e}", "traceback": "", "fatal": True})
        return
    reply({"ready": True})
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
            mode = req.get("mode")
            if mode not in MODES:
                reply({"error": f"Unknown mode '{mode}'"})
                continue
            reply(MODES[mode](instance, req.get("args") or {}))
        except Exception as e:
            import traceback
            reply({"error": str(e), "traceback": traceback.format_exc()})


def main():
    if len(sys.argv) == 3 and sys.argv[2] == "--serve":
        serve(sys.argv[1])
        return
    if len(sys.argv) < 3:
        print(json.dumps({"error": "Usage: query_local_runs.py <dagster_home> <mode> [json_args]"}))
        sys.exit(1)

    dagster_home = sys.argv[1]
    mode = sys.argv[2]
    args = json.loads(sys.argv[3]) if len(sys.argv) > 3 and sys.argv[3] else {}

    if mode not in MODES:
        print(json.dumps({"error": f"Unknown mode '{mode}'"}))
        sys.exit(1)

    try:
        from dagster import DagsterInstance
    except Exception as e:
        print(json.dumps({"error": f"Could not import dagster: {e}"}))
        sys.exit(1)

    try:
        instance = DagsterInstance.from_config(dagster_home)
    except Exception as e:
        print(json.dumps({"error": f"Failed to open instance at {dagster_home}: {e}"}))
        sys.exit(1)

    try:
        result = MODES[mode](instance, args)
    except Exception as e:
        import traceback
        print(json.dumps({"error": str(e), "traceback": traceback.format_exc()}))
        sys.exit(1)

    print(json.dumps(result))


if __name__ == "__main__":
    main()
