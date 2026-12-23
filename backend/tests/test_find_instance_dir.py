from app.api.projects import _find_instance_dir


def test_finds_the_projects_own_folder_not_one_in_the_environment(tmp_path):
    (tmp_path / ".venv/Lib/site-packages/pkg/defs/orders").mkdir(parents=True)
    assert _find_instance_dir(tmp_path, "orders") is None
    (tmp_path / "src/my_project/defs/orders").mkdir(parents=True)
    assert _find_instance_dir(tmp_path, "orders") == tmp_path / "src/my_project/defs/orders"
