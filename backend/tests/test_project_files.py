import os

from app.core import project_files as pf


def test_finds_the_projects_own_folder_not_one_in_the_environment(tmp_path):
    (tmp_path / ".venv/Lib/site-packages/pkg/defs/orders").mkdir(parents=True)
    assert pf.find_defs_dir(tmp_path, "orders") is None
    (tmp_path / "src/my_project/defs/orders").mkdir(parents=True)
    assert pf.find_defs_dir(tmp_path, "orders") == tmp_path / "src/my_project/defs/orders"
    (tmp_path / "src/my_project/defs/a/b").mkdir(parents=True)
    assert pf.find_defs_dir(tmp_path, "a/b") == tmp_path / "src/my_project/defs/a/b"


def test_the_environment_is_never_entered(tmp_path, monkeypatch):
    (tmp_path / ".venv/deep/er").mkdir(parents=True)
    (tmp_path / "src").mkdir()
    (tmp_path / "src/x.yml").write_text("", encoding="utf-8")
    seen = []
    real = os.walk
    monkeypatch.setattr(pf.os, "walk", lambda root: (seen.append(t[0]) or t for t in real(root)))
    assert list(pf.find_files(tmp_path, "x.yml")) == [tmp_path / "src/x.yml"]
    assert not [s for s in seen if ".venv" in s]


def test_where_checks_are_written_is_found_without_the_environment_or_dbts_copies(tmp_path):
    from app.api.primitives import _build_asset_check_index

    for folder, text in ((".venv/pkg", "name: theirs"), ("src/p/defs/orders", "type: x\nattributes:\n  name: 'no_doubles'")):
        (tmp_path / folder).mkdir(parents=True)
        (tmp_path / folder / "defs.yaml").write_text(text, encoding="utf-8")
    for folder in ("shop/models", "shop/dbt_packages/other", "src/p/defs/.local_defs_state/shop/models"):
        (tmp_path / folder).mkdir(parents=True)
        name = "theirs" if "packages" in folder else "sales"
        (tmp_path / folder / "schema.yml").write_text(f"models:\n  - name: {name}", encoding="utf-8")
    assert _build_asset_check_index(tmp_path) == {"no_doubles": ("src/p/defs/orders/defs.yaml", 3), "_model_sales": ("shop/models/schema.yml", 1)}
