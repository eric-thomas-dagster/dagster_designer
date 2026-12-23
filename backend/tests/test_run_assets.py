from types import SimpleNamespace

from scripts.query_local_runs import _run_assets


def _run(*keys):
    return SimpleNamespace(asset_selection=[SimpleNamespace(path=k.split("/")) for k in keys] if keys else None)


def test_a_run_lists_its_first_assets_and_the_full_count():
    assert _run_assets(_run("b", "raw/a")) == {"assets": ["b", "raw/a"], "asset_count": 2}
    many = _run_assets(_run(*[f"a{i}" for i in range(9)]))
    assert len(many["assets"]) == 5 and many["asset_count"] == 9


def test_a_job_run_lists_none():
    assert _run_assets(_run()) == {"assets": [], "asset_count": 0}
