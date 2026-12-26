from types import SimpleNamespace

from scripts.query_local_runs import _run_assets


def _run(*keys, **tags):
    return SimpleNamespace(tags={k.replace("__", "/"): v for k, v in tags.items()}, asset_selection=[SimpleNamespace(path=k.split("/")) for k in keys] if keys else None)


def test_a_run_lists_its_first_assets_and_the_full_count():
    assert _run_assets(_run("b", "raw/a")) == {"assets": ["b", "raw/a"], "asset_count": 2, "partition": None}
    many = _run_assets(_run(*[f"a{i}" for i in range(9)]))
    assert len(many["assets"]) == 5 and many["asset_count"] == 9


def test_a_job_run_lists_none():
    assert _run_assets(_run()) == {"assets": [], "asset_count": 0, "partition": None}


def test_a_run_says_which_day_it_was_for():
    assert _run_assets(_run("a", dagster__partition="2026-12-23"))["partition"] == "2026-12-23"
    span = _run("a", dagster__asset_partition_range_start="2026-12-01", dagster__asset_partition_range_end="2026-12-07")
    assert _run_assets(span)["partition"] == "2026-12-01 to 2026-12-07"
