import json

from app.services.asset_introspection_service import find_installed_component_schema


def _install(project_dir, package, folder, component_type, io):
    pkg = project_dir / ".venv" / "lib" / "python3.12" / "site-packages" / package / folder
    pkg.mkdir(parents=True)
    (pkg / "schema.json").write_text(json.dumps({"component_type": component_type, "x-dagster-io": io}))
    return pkg / "schema.json"


def test_finds_a_packaged_community_schema_by_class_name(tmp_path):
    expected = _install(tmp_path, "dagster_community_components", "assets/transforms/auto_field",
                        "dagster_component_templates.AutoFieldComponent", {"inputs": {"type": "dataframe"}})
    assert find_installed_component_schema(tmp_path, "dagster_community_components.AutoFieldComponent") == expected


def test_unknown_class_or_missing_venv_returns_none(tmp_path):
    assert find_installed_component_schema(tmp_path, "dagster_community_components.AutoFieldComponent") is None
    _install(tmp_path, "dagster_community_components", "a", "x.OtherComponent", {})
    assert find_installed_component_schema(tmp_path, "dagster_community_components.AutoFieldComponent") is None
    assert find_installed_component_schema(tmp_path, "NoDots") is None


def test_finds_it_in_a_windows_venv(tmp_path):
    pkg = tmp_path / ".venv" / "Lib" / "site-packages" / "dagster_community_components"
    step = pkg / "assets" / "ingestion" / "dataframe_from_csv"
    step.mkdir(parents=True)
    (step / "schema.json").write_text(json.dumps({"component_type": "x.DataframeFromCsvComponent"}), encoding="utf-8")
    # Without the registry the files are scanned; with it the class is looked up.
    assert find_installed_component_schema(tmp_path, "dagster_community_components.DataframeFromCsvComponent") == step / "schema.json"
    (pkg / "__init__.py").write_text(
        '_CLASS_PATHS = {\n    "DataframeFromCsvComponent": "assets/ingestion/dataframe_from_csv/component.py",\n}\n', encoding="utf-8")
    assert find_installed_component_schema(tmp_path, "dagster_community_components.DataframeFromCsvComponent") == step / "schema.json"


def test_saved_nodes_get_the_types_they_were_missing(tmp_path):
    from types import SimpleNamespace
    from app.services.component_type_resolver import fill_missing_io
    pkg = tmp_path / ".venv" / "Lib" / "site-packages" / "dagster_community_components"
    (pkg / "assets" / "csv").mkdir(parents=True)
    (pkg / "assets" / "csv" / "schema.json").write_text(json.dumps({"x-dagster-io": {"outputs": {"type": "dataframe"}}}), encoding="utf-8")
    (pkg / "__init__.py").write_text('_CLASS_PATHS = {\n    "CsvComponent": "assets/csv/component.py",\n}\n', encoding="utf-8")
    csv = SimpleNamespace(data={"component_type": "dagster_community_components.CsvComponent", "io_output_type": None})
    known = SimpleNamespace(data={"component_type": "dagster_community_components.CsvComponent", "io_output_type": "sink"})
    other = SimpleNamespace(data={"component_type": None})
    fill_missing_io(tmp_path, [csv, known, other])
    assert csv.data["io_output_type"] == "dataframe" and csv.data["io_input_type"] is None
    assert known.data["io_output_type"] == "sink" and other.data == {"component_type": None}
