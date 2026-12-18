"""Windows: keep console control events (Ctrl+C / Ctrl+Break) inside the process tree that caused them.

Every process started without its own console shares its parent's, and Windows delivers a console control event to
every process attached to that console. Dagster sends one when it stops a child (dagster_shared.ipc's
interrupt_ipc_subprocess_pid sends CTRL_BREAK_EVENT); aimed at a pid that is not a process-group leader, it goes to
the whole console. Once, on Windows 11, one such event stopped a running `dg launch` AND this backend's uvicorn at the
same instant, leaving the desktop app dead until restart.

Two defences, both no-ops off Windows:

- isolated_console_kwargs(): Popen kwargs that start a project subprocess (dg dev, dg launch, dg list defs, ...) with
  its own hidden console (CREATE_NO_WINDOW), so whatever happens inside a project's tree stays there. With
  new_process_group=True it is also the leader of its own process group (CREATE_NEW_PROCESS_GROUP). Designer stops
  these with terminate()/kill()/taskkill, which do not use console events, so this changes no stop path.
- ignore_stray_console_events(): makes the backend itself ignore Ctrl+Break, and Ctrl+C when nobody is at a terminal
  to press it (stdin is not a TTY: the desktop app starts the backend with no console window and stops it with
  child.kill()/taskkill). A developer running uvicorn in a terminal can still Ctrl+C it.
"""

from __future__ import annotations

import os
import signal
import sys
from typing import Any

# Same values as subprocess.CREATE_NO_WINDOW / CREATE_NEW_PROCESS_GROUP, which exist only on Windows builds of Python.
CREATE_NO_WINDOW = 0x08000000
CREATE_NEW_PROCESS_GROUP = 0x00000200

# DESIGNER_IGNORE_CONSOLE_CTRL=1 always ignores Ctrl+C too, =0 turns ignore_stray_console_events() off entirely.
_ENV_SWITCH = "DESIGNER_IGNORE_CONSOLE_CTRL"


def _is_windows() -> bool:
    return sys.platform == "win32"


def isolated_console_flags(new_process_group: bool = False) -> int:
    """The creationflags for a project subprocess: 0 off Windows."""
    if not _is_windows():
        return 0
    flags = CREATE_NO_WINDOW
    if new_process_group:
        flags |= CREATE_NEW_PROCESS_GROUP
    return flags


def isolated_console_kwargs(new_process_group: bool = False) -> dict[str, Any]:
    """`**isolated_console_kwargs()` for subprocess.run/Popen/asyncio.create_subprocess_exec. Empty off Windows, so it
    never passes creationflags where Python would reject a non-zero value."""
    flags = isolated_console_flags(new_process_group)
    return {"creationflags": flags} if flags else {}


def _stdin_is_tty() -> bool:
    try:
        return bool(sys.stdin) and sys.stdin.isatty()
    except (AttributeError, ValueError, OSError):
        return False


def ignore_stray_console_events() -> list[str]:
    """Install ignore handlers for console control events this process did not ask for. Call it from the main thread
    AFTER uvicorn has installed its own handlers (a FastAPI startup hook runs then). Returns the signal names it now
    ignores; [] off Windows, when switched off, or when it cannot (not the main thread). Never raises."""
    if not _is_windows():
        return []
    switch = os.environ.get(_ENV_SWITCH, "").strip()
    if switch == "0":
        return []
    names = ["SIGBREAK"]
    if switch == "1" or not _stdin_is_tty():
        names.append("SIGINT")
    ignored: list[str] = []
    for name in names:
        sig = getattr(signal, name, None)
        if sig is None:
            continue
        try:
            signal.signal(sig, _log_and_ignore)
            ignored.append(name)
        except (ValueError, OSError):  # not the main thread
            pass
    return ignored


def _log_and_ignore(signum, frame) -> None:  # pragma: no cover - only runs when Windows delivers an event
    try:
        name = signal.Signals(signum).name
    except ValueError:
        name = str(signum)
    print(f"[console] ignored a stray {name} console event (the desktop app stops the backend by killing it)", flush=True)
