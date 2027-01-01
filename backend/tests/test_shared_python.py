from pathlib import Path

from app.services import shared_python as sp
from app.services.migration_import_service import stage_input


def _write(root: Path, files: dict[str, str]):
    for name, text in files.items():
        (root / name).parent.mkdir(parents=True, exist_ok=True)
        (root / name).write_text(text, encoding="utf-8")


def _bring(src: Path, tmp_path: Path):
    staged = stage_input(src, tmp_path / "work")
    return (*sp.bring_along(src, staged), staged)


REPO = {
    ".git/HEAD": "", "airflow/requirements.txt": "kafka-python==2\nrequests\n",
    "airflow/dags/news.py": "import json\nimport requests\nfrom airflow import DAG\nfrom ops.feed import Feed\nfrom retry import again\nimport pendulum\n",
    "airflow/dags/ops/feed.py": "from . import x\nfrom news_lib.export import go\n",
    "airflow/modules/retry/__init__.py": "from log import log\n", "airflow/modules/retry/notes.json": "{}", "airflow/modules/retry/tests/test_it.py": "",
    "airflow/modules/log.py": "", "airflow/modules/unused/__init__.py": "",
    "news_lib/readme.md": "", "shared/news_lib/export.py": "", "shared/news_lib/q.sql": "select 1",
}


def test_brings_the_code_the_dags_import_and_what_that_code_imports(tmp_path):
    _write(tmp_path / "repo", REPO)
    found, unknown, staged = _bring(tmp_path / "repo/airflow/dags", tmp_path)
    assert found == {"retry": "modules/retry", "news_lib": "../shared/news_lib", "log": "modules/log.py"}
    assert unknown == ["pendulum"]
    assert sorted(p.relative_to(staged).as_posix() for p in staged.rglob("*") if p.is_file()) == [
        "log.py", "news.py", "news_lib/export.py", "news_lib/q.sql", "ops/feed.py", "requirements.txt", "retry/__init__.py"]
    assert "`retry`" in sp.note(found, unknown, "pkg") and "`pendulum`" in sp.note(found, unknown, "pkg")
    assert sp.told(found).endswith("Bringing it along: ../shared/news_lib, modules/retry, modules/log.py")


def test_without_a_repository_it_looks_only_in_the_folder_around(tmp_path):
    _write(tmp_path / "a", {"b/dags/d.py": "import near\nimport far\n", "b/plugins/near.py": "", "far.py": ""})
    found, unknown, _ = _bring(tmp_path / "a/b/dags", tmp_path)
    assert found == {"near": "plugins/near.py"} and unknown == ["far"]


def test_never_looks_through_the_home_folder(tmp_path, monkeypatch):
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    _write(tmp_path, {".git/HEAD": "", "dags/d.py": "import mine\n", "mine.py": ""})
    assert sp.bring_along(tmp_path / "dags", stage_input(tmp_path / "dags", tmp_path / "work")) == ({}, ["mine"])


def test_an_export_that_has_everything_stays_as_it_is(tmp_path):
    _write(tmp_path / "repo", {".git/HEAD": "", "dags/d.py": "from lib.x import y\n", "dags/lib/x.py": "", "lib/x.py": "other"})
    found, unknown, staged = _bring(tmp_path / "repo/dags", tmp_path)
    assert (found, unknown) == ({}, []) and (staged / "lib/x.py").read_text(encoding="utf-8") == ""
    assert sp.note(found, unknown, "pkg") == ""


def test_python_2_files_are_read_too():
    assert sp.imported("print 'a'\nfrom x.y import z\nimport q\n") == {"x.y", "q"}


def test_brings_plugins_that_airflow_1_gave_names_of_its_own(tmp_path):
    _write(tmp_path / "repo", {
        ".git/HEAD": "", "dags/d.py": "from airflow.operators.mine import Mine\nfrom helpers import q\n",
        "plugins/__init__.py": "class P(AirflowPlugin):\n    name = 'mine'\n", "plugins/helpers/__init__.py": "", "plugins/operators/mine.py": "import util\n", "util.py": "",
    })
    found, unknown, staged = _bring(tmp_path / "repo/dags", tmp_path)
    assert found == {"plugins": "plugins", "util": "util.py"} and unknown == [] and (staged / "plugins/operators/mine.py").is_file()


def test_a_module_inside_another_package_is_not_taken_for_one_of_its_own(tmp_path):
    _write(tmp_path / "repo", {".git/HEAD": "", "dags/d.py": "import kubernetes\n", "big/__init__.py": "", "big/kubernetes.py": "", "big/ops/kubernetes.py": ""})
    found, unknown, _ = _bring(tmp_path / "repo/dags", tmp_path)
    assert (found, unknown) == ({}, ["kubernetes"])


def test_finds_code_anywhere_in_the_repository_and_takes_the_nearest(tmp_path):
    _write(tmp_path / "repo", {
        ".git/HEAD": "", "team/airflow/dags/d.py": "import deep\nimport both\n", "libs/python/company/src/deep/__init__.py": "",
        "libs/both.py": "far", "team/airflow/a/b/c/both.py": "near",
    })
    found, unknown, staged = _bring(tmp_path / "repo/team/airflow/dags", tmp_path)
    assert unknown == [] and found["deep"] == "../../libs/python/company/src/deep"
    assert (staged / "both.py").read_text(encoding="utf-8") == "near"
