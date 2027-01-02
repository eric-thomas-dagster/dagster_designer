"""Reading settings files fast, looking at a file before it is added, and saving a step without reading the whole project."""
import asyncio
import time
from types import SimpleNamespace

import httpx
import pytest
import yaml

import app  # noqa: F401  (switches yaml.safe_load)
from app.api import assets, runs
from app.models.graph import GraphNode, PipelineGraph
from app.services import file_peek


@pytest.mark.parametrize("text", ["a: 1\nb: [x, 'y']\n", "when: 2026-01-02\non: yes\nn: 0123\n", "", "t: |\n  Köln\n  {{ env.X }}\n", "a: &x {b: 1}\nc: *x\n"])
def test_fast_yaml_reads_the_same(text):
    assert yaml.safe_load(text) == yaml.load(text, Loader=yaml.SafeLoader)


def test_fast_yaml_says_the_same_about_a_mistake():
    bad = "a: 1\n b: 2\n"
    with pytest.raises(yaml.YAMLError) as fast:
        yaml.safe_load(bad)
    with pytest.raises(yaml.YAMLError) as plain:
        yaml.load(bad, Loader=yaml.SafeLoader)
    assert str(fast.value) == str(plain.value)


@pytest.mark.parametrize("data, needs", [
    ("a,b\n1,2\n".encode(), {}),
    ("Ort;Betrag\nKöln;12,50\n".encode("cp1252"), {"delimiter": ";", "encoding": "cp1252"}),
    ("Ort;Betrag\nKöln;12,50\n".encode(), {"delimiter": ";"}),
    ("\ufeffOrt;Betrag\nKöln;1\n".encode(), {"delimiter": ";"}),
    ("a\tb\n1\t2\n".encode("utf-16"), {"delimiter": "\t", "encoding": "utf-16"}),
    (b"name\nAna\nBen; the second\n", {}),               # one column: a stray semicolon is no separator
    (b'a,b\n"x; y",2\n"z; w",3\n', {}),                  # semicolons inside the values
    (b'a,note\n1,"two\nlines"\n2,x\n', {}),              # a value over two lines
])
def test_how_a_file_has_to_be_read(tmp_path, data, needs):
    (tmp_path / "f.csv").write_bytes(data)
    assert file_peek.read_as(tmp_path / "f.csv") == needs


def test_a_letter_cut_in_two_is_no_other_alphabet(tmp_path, monkeypatch):
    text = "a,b\n" + "1,Köln\n" * 20
    raw = text.encode()
    (tmp_path / "f.csv").write_bytes(raw)
    monkeypatch.setattr(file_peek, "START", raw.index("ö".encode(), 60) + 1)
    assert file_peek.read_as(tmp_path / "f.csv") == {}


def test_looking_at_a_file(tmp_path):
    look = lambda p, **k: assets.get_sample_rows("p", str(p), 5, find_out=True, **k)
    (tmp_path / "g.csv").write_bytes("Ort;PLZ\nKöln;01234\n".encode("cp1252"))
    (tmp_path / "e.csv").write_bytes(b"")
    assert look(tmp_path / "g.csv") == {"columns": ["Ort", "PLZ"], "rows": [{"Ort": "Köln", "PLZ": "01234"}], "read_as": {"delimiter": ";", "encoding": "cp1252"}}
    # What somebody chose is used, and isn't said to have been found.
    assert look(tmp_path / "g.csv", delimiter=",")["read_as"] == {"encoding": "cp1252"}
    assert "empty" in look(tmp_path / "e.csv")["error"] and "folder" in look(tmp_path)["error"] and "no file" in look(tmp_path / "x.csv")["error"]


def test_ops_are_read_from_the_installed_library(tmp_path):
    python = tmp_path / "Scripts" / "python.exe"
    folder = tmp_path / "Lib" / "site-packages" / "dagster_community_components" / "assets" / "transforms" / "polars_pipeline"
    assert assets._ops_written_in(python, "polars") is None
    folder.mkdir(parents=True)
    (folder / "component.py").write_text('X = 1\n_VALID_OPS = {"sort", "filter",\n    "drop"}  # all\n', encoding="utf-8")
    assert assets._ops_written_in(python, "polars") == ["drop", "filter", "sort"]
    (folder / "component.py").write_text('_VALID_OPS = {"sort"}\n_VALID_OPS |= MORE\n', encoding="utf-8")
    assert assets._ops_written_in(python, "polars") is None


def test_a_new_step_is_on_the_map_at_once():
    graph = PipelineGraph(nodes=[GraphNode(id="n1", type="asset", node_kind="asset", data={"asset_key": "orders"}, position={"x": 0, "y": 0})])
    assets._put_on_the_map(SimpleNamespace(graph=graph), "clean", "x.Polars", {"group_name": "shop"}, "orders")
    assert graph.nodes[1].data["provisional"] and graph.nodes[1].data["group_name"] == "shop"
    assert [(e.source, e.target) for e in graph.edges] == [("n1", "clean")]


def test_runs_do_not_wait_for_a_dagster_that_is_off():
    import socket
    with socket.socket() as s:  # a port that was free a moment ago
        s.bind(("127.0.0.1", 0))
        free = s.getsockname()[1]
    for port in (0, free):
        began = time.monotonic()
        with pytest.raises(httpx.ConnectError):
            asyncio.run(runs._run_local_query(port, "{ version }"))
        assert time.monotonic() - began < 1.5
