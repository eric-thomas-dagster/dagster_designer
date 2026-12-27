"""A guided form's save that is checked afterwards, taking it back, and knowing whether a step's settings changed since its run."""
import asyncio
import json
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from app.api import results, templates_registry as tr
from app.models.component import ComponentInstance
from app.services.step_settings import fingerprint


def _step(name, **attributes):
    return ComponentInstance(id=name, component_type="x.Step", label=name, attributes=attributes)


@pytest.fixture
def project(monkeypatch):
    p = SimpleNamespace(id="p", components=[_step("a", n=2), _step("b")], saved=0)
    monkeypatch.setattr(tr.project_service, "get_project", lambda _id: p)
    monkeypatch.setattr(tr.project_service, "_save_project", lambda _p: setattr(p, "saved", p.saved + 1))
    return p


def _undo(token):
    return asyncio.run(tr.undo_save(tr.UndoSaveRequest(project_id="p", token=token)))


def _file(tmp_path, name, text):
    (tmp_path / name).mkdir()
    f = tmp_path / name / "defs.yaml"
    f.write_text(text, encoding="utf-8")
    return f


def test_an_edit_goes_back(project, tmp_path):
    f = _file(tmp_path, "a", "n: 2\n")
    assert _undo(tr._keep_undo("p", "a", f, "n: 1  # é\n", _step("a", n=1))) == {"undone": True}
    assert f.read_text(encoding="utf-8") == "n: 1  # é\n"
    assert project.components[0].attributes == {"n": 1} and len(project.components) == 2 and project.saved


def test_a_new_step_goes_away(project, tmp_path):
    f = _file(tmp_path, "a", "n: 2\n")
    _undo(tr._keep_undo("p", "a", f, None, None))
    assert not f.parent.exists() and [c.id for c in project.components] == ["b"]


def test_a_later_change_stays(project, tmp_path):
    f = _file(tmp_path, "a", "n: 2\n")
    token = tr._keep_undo("p", "a", f, "n: 1\n", _step("a", n=1))
    f.write_text("n: 3\n", encoding="utf-8")
    assert _undo(token) == {"undone": False}
    assert f.read_text(encoding="utf-8") == "n: 3\n" and not project.saved
    with pytest.raises(HTTPException):
        _undo(token)


def _graph(**attributes):
    return SimpleNamespace(components=[_step("s", **attributes)], graph=SimpleNamespace(nodes=[SimpleNamespace(id="k", data={"asset_key": "k", "component_id": "s"})]))


def test_settings_changed_since_the_run(tmp_path):
    then = fingerprint(_graph(prompt="a", description="x"), "k")
    assert then == fingerprint(_graph(description="y", prompt="a", tags=None), "k")
    now = fingerprint(_graph(prompt="b"), "k")
    assert now != then and fingerprint(_graph(), "other") is None
    from app.services.ingestion_history import record_event
    record_event(tmp_path, event_type="materialize", asset_key="k", settings=then)
    assert results.latest_run(tmp_path, "k", then).settings_changed is False
    assert results.latest_run(tmp_path, "k", now).settings_changed is True
    # A run with the new settings that failed made nothing new.
    record_event(tmp_path, event_type="materialize", asset_key="k", settings=now, status="failure")
    failed = results.latest_run(tmp_path, "k", now)
    assert failed.status == "failure" and failed.settings_changed is True
    # A schedule ran it since: which settings that used isn't known.
    kept = tmp_path / ".designer_dagster_home" / "storage" / "k"
    kept.parent.mkdir(parents=True)
    kept.touch()
    import os
    import time
    os.utime(kept, (time.time() + 60, time.time() + 60))
    assert results.latest_run(tmp_path, "k", now).settings_changed is None
    assert json.loads((tmp_path / "data" / "ingestion_events.jsonl").read_text(encoding="utf-8").splitlines()[0])["settings"] == then


def test_a_run_counts_for_each_step_it_was_for(tmp_path):
    from app.services.ingestion_history import record_event
    from app.services.step_settings import steps_run
    node = lambda k: SimpleNamespace(id=k, data={"asset_key": k})  # noqa: E731
    edge = lambda a, b: SimpleNamespace(source=a, target=b)  # noqa: E731
    p = SimpleNamespace(graph=SimpleNamespace(nodes=[node(k) for k in "abcd"], edges=[edge("a", "b"), edge("b", "c"), edge("c", "d"), edge("a", "c")]))
    assert sorted(steps_run(p, ["+c"], True)) == ["a", "b", "c"]
    assert steps_run(p, ["+c"], False) == ["c"] and steps_run(p, ["c", "a"], True) == ["c", "a"]
    record_event(tmp_path, event_type="materialize", asset_key="+c")
    assert results.latest_run(tmp_path, "c").status == "success"


def test_undoing_an_imported_edit_takes_out_what_it_added(tmp_path, monkeypatch):
    from app.api import projects
    f = _file(tmp_path, "a", "type: x.Step\n# keep me\nattributes:\n  n: 1\n")
    monkeypatch.setattr(projects.project_service, "get_project", lambda _id: SimpleNamespace(id="p"))
    monkeypatch.setattr(projects.project_service, "_get_project_dir", lambda _p: tmp_path)

    def save(**kw):
        return asyncio.run(projects.update_component_source_yaml("p", projects.ComponentSourceYamlUpdate(source_path="a/defs.yaml", **kw)))

    before, text = {"n": 1}, f.read_text(encoding="utf-8")
    assert save(attributes={"n": 2, "é": "ü"}, original_attributes=before)["changed_keys"] == ["n", "é"]
    save(attributes=before, original_attributes={"n": 2, "é": "ü"}, remove=["é"])
    assert f.read_text(encoding="utf-8") == text
