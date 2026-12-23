"""Windows pipes default to cp1252: project tools must be told to write UTF-8, and their output read tolerantly."""
from pathlib import Path

from app.core.uv_binary import project_subprocess_env
from app.services.asset_introspection_service import decode_tool_output


def test_project_tools_write_utf8(tmp_path: Path):
    env = project_subprocess_env(tmp_path)
    assert env["PYTHONUTF8"] == "1"
    assert env["PYTHONIOENCODING"] == "utf-8"


def test_decode_tool_output_reads_utf8_and_stray_cp1252():
    assert decode_tool_output("pipeline — polars".encode("utf-8")) == "pipeline — polars"
    # An em dash written by a tool still on the ANSI code page (byte 0x97) used to fail `dg list defs --json`.
    assert decode_tool_output(b'{"description": "single asset \x97 pandas"}') == '{"description": "single asset — pandas"}'
