"""Windows console isolation: project subprocesses get their own console, and the backend ignores console control
events it did not ask for (a stray Ctrl+Break inside a project's tree once shut uvicorn down). See
app/core/console_isolation.py."""
import signal
import subprocess
import sys
from pathlib import Path

import pytest

from app.core import console_isolation as ci

BACKEND = Path(__file__).resolve().parents[1]
REAL_PLATFORM = sys.platform  # ci.sys IS sys: tests below patch the global sys.platform


def test_no_creationflags_off_windows(monkeypatch):
    monkeypatch.setattr(ci.sys, "platform", "linux")
    assert ci.isolated_console_kwargs() == {}
    assert ci.isolated_console_kwargs(new_process_group=True) == {}


def test_windows_gets_its_own_hidden_console(monkeypatch):
    monkeypatch.setattr(ci.sys, "platform", "win32")
    assert ci.isolated_console_kwargs() == {"creationflags": 0x08000000}
    assert ci.isolated_console_kwargs(new_process_group=True) == {"creationflags": 0x08000000 | 0x00000200}
    if REAL_PLATFORM == "win32":  # the constants match the stdlib's
        assert ci.CREATE_NO_WINDOW == subprocess.CREATE_NO_WINDOW
        assert ci.CREATE_NEW_PROCESS_GROUP == subprocess.CREATE_NEW_PROCESS_GROUP


def test_dev_server_spawn_passes_the_flags_on_windows(monkeypatch, tmp_path):
    from app.api import dagster_webserver as dw

    seen = {}

    def fake_popen(cmd, **kwargs):
        seen.update(kwargs)
        return object()

    monkeypatch.setattr(ci.sys, "platform", "win32")
    monkeypatch.setattr(dw.subprocess, "Popen", fake_popen)
    dw._spawn_dev_server(["dg", "dev"], str(tmp_path), {}, tmp_path / "home" / "dg-dev.log")
    assert seen["creationflags"] == 0x08000000 | 0x00000200


def test_dev_server_spawn_passes_no_flags_elsewhere(monkeypatch, tmp_path):
    from app.api import dagster_webserver as dw

    seen = {}
    monkeypatch.setattr(ci.sys, "platform", "darwin")
    monkeypatch.setattr(dw.subprocess, "Popen", lambda cmd, **kw: seen.update(kw) or object())
    dw._spawn_dev_server(["dg", "dev"], str(tmp_path), {}, tmp_path / "home" / "dg-dev.log")
    assert "creationflags" not in seen and seen["start_new_session"] is True


@pytest.mark.parametrize("path", [
    "app/api/dagster_webserver.py",       # dg dev
    "app/api/projects.py",                # dg launch (materialize), dg list defs (validate)
    "app/api/pipelines.py",               # dg launch (job)
    "app/api/assets.py",                  # preview_asset
    "app/services/asset_introspection_service.py",  # dg list defs
    "app/services/designer_loc_service.py",         # dg dev
    "app/services/preview_runtime_service.py",      # preview runtime
])
def test_long_lived_project_subprocesses_use_the_helper(path):
    assert "**isolated_console_kwargs(" in (BACKEND / path).read_text(encoding="utf-8")


def _record_signals(monkeypatch):
    calls = []
    monkeypatch.setattr(ci.signal, "signal", lambda sig, handler: calls.append(sig))
    return calls


def test_backend_handler_is_a_no_op_off_windows(monkeypatch):
    calls = _record_signals(monkeypatch)
    monkeypatch.setattr(ci.sys, "platform", "linux")
    assert ci.ignore_stray_console_events() == [] and calls == []


def test_backend_ignores_break_and_ctrl_c_with_no_terminal(monkeypatch):
    calls = _record_signals(monkeypatch)
    monkeypatch.setattr(ci.sys, "platform", "win32")
    monkeypatch.setattr(ci.signal, "SIGBREAK", 21, raising=False)
    monkeypatch.setattr(ci, "_stdin_is_tty", lambda: False)
    monkeypatch.delenv("DESIGNER_IGNORE_CONSOLE_CTRL", raising=False)
    assert ci.ignore_stray_console_events() == ["SIGBREAK", "SIGINT"]
    assert calls == [21, signal.SIGINT]


def test_a_developer_at_a_terminal_can_still_ctrl_c(monkeypatch):
    calls = _record_signals(monkeypatch)
    monkeypatch.setattr(ci.sys, "platform", "win32")
    monkeypatch.setattr(ci.signal, "SIGBREAK", 21, raising=False)
    monkeypatch.setattr(ci, "_stdin_is_tty", lambda: True)
    monkeypatch.delenv("DESIGNER_IGNORE_CONSOLE_CTRL", raising=False)
    assert ci.ignore_stray_console_events() == ["SIGBREAK"] and calls == [21]


def test_env_switch_turns_it_off(monkeypatch):
    calls = _record_signals(monkeypatch)
    monkeypatch.setattr(ci.sys, "platform", "win32")
    monkeypatch.setenv("DESIGNER_IGNORE_CONSOLE_CTRL", "0")
    assert ci.ignore_stray_console_events() == [] and calls == []


def test_off_the_main_thread_it_does_not_raise(monkeypatch):
    def refuse(sig, handler):
        raise ValueError("signal only works in main thread")

    monkeypatch.setattr(ci.signal, "signal", refuse)
    monkeypatch.setattr(ci.sys, "platform", "win32")
    monkeypatch.setattr(ci.signal, "SIGBREAK", 21, raising=False)
    monkeypatch.delenv("DESIGNER_IGNORE_CONSOLE_CTRL", raising=False)
    assert ci.ignore_stray_console_events() == []


@pytest.mark.skipif(REAL_PLATFORM != "win32", reason="real CREATE_NO_WINDOW spawn")
def test_an_isolated_child_still_runs_and_its_output_is_captured():
    r = subprocess.run(
        [sys.executable, "-c", "import sys; print('hi'); print('err', file=sys.stderr); sys.exit(4)"],
        capture_output=True, text=True, timeout=30, **ci.isolated_console_kwargs(new_process_group=True),
    )
    assert (r.returncode, r.stdout.strip(), r.stderr.strip()) == (4, "hi", "err")
