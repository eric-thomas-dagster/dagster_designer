import json
from pathlib import Path
from unittest.mock import patch

from app.services import component_dependencies as cd

REGISTRY = '''
_CLASS_PATHS = {
    "AgenticPipelineComponent": "assets/ai/agentic_pipeline/component.py",
    "OpenAIAgentComponent": "assets/ai/openai_agent/component.py",
    "DataFrameTransformerComponent": "assets/transforms/dataframe_transformer/component.py",
}
'''


def _project(tmp_path):
    pkg = tmp_path / ".venv/lib/python3.12/site-packages/dagster_community_components"
    pkg.mkdir(parents=True)
    (pkg / "__init__.py").write_text(REGISTRY)
    for cid, cat, reqs in [("agentic_pipeline", "ai", "# comment\nlitellm>=1.30.0\nmcp>=1.0.0\n"), ("openai_agent", "ai", "openai>=1.0\n"),
                           ("dataframe_transformer", "transforms", "")]:
        d = pkg / "assets" / cat / cid
        d.mkdir(parents=True)
        (d / "requirements.txt").write_text(reqs)
    return tmp_path


def _use(p, folder, cls):
    f = p / "src/mod/defs" / folder / "defs.yaml"
    f.parent.mkdir(parents=True, exist_ok=True)
    f.write_text(f"type: dagster_community_components.{cls}\nattributes:\n  asset_name: {folder}\n")


def test_requirements_come_from_the_installed_package_and_skip_comments(tmp_path):
    p = _project(tmp_path)
    assert cd.requirements_for_component(p, "agentic_pipeline") == ["litellm>=1.30.0", "mcp>=1.0.0"]
    assert cd.requirements_for_component(p, "dataframe_transformer") == []
    assert cd.requirements_for_component(p, "unknown") == []


def test_used_component_ids_resolve_class_names_through_the_registry(tmp_path):
    p = _project(tmp_path)
    _use(p, "pr_review", "AgenticPipelineComponent")
    _use(p, "a", "OpenAIAgentComponent")
    _use(p, "b", "OpenAIAgentComponent")
    (p / "src/mod/defs/other").mkdir(parents=True)
    (p / "src/mod/defs/other/defs.yaml").write_text("type: dagster_dbt.DbtProjectComponent\n")
    assert cd.used_component_ids(p) == {"agentic_pipeline", "openai_agent"}


def test_only_missing_requirements_are_installed(tmp_path):
    p = _project(tmp_path)
    with patch.object(cd, "missing_requirements", lambda proj, reqs: [r for r in reqs if r.startswith("mcp")]) as _m, \
         patch.object(cd, "install_requirements", lambda proj, reqs, timeout=900: (True, "")) as _i:
        out = cd.ensure_dependencies(p, {"agentic_pipeline"})
    assert out == {"checked": ["agentic_pipeline"], "installed": ["mcp>=1.0.0"], "failed": None}


def test_nothing_is_installed_when_everything_is_present_and_failures_are_reported(tmp_path):
    p = _project(tmp_path)
    calls = []
    with patch.object(cd, "missing_requirements", lambda proj, reqs: []), \
         patch.object(cd, "install_requirements", lambda *a, **k: calls.append(1) or (True, "")):
        assert cd.ensure_dependencies(p, {"agentic_pipeline"})["installed"] == []
    assert calls == []
    with patch.object(cd, "missing_requirements", lambda proj, reqs: list(reqs)), \
         patch.object(cd, "install_requirements", lambda *a, **k: (False, "no network")):
        out = cd.ensure_dependencies(p, {"openai_agent"})
    assert out["installed"] == [] and out["failed"] == "no network"


def test_missing_requirements_in_a_real_venv_python(tmp_path):
    """The check really runs in the project's interpreter: use this test env's python as a stand-in 'project venv'."""
    import sys
    if sys.platform == "win32":  # a link there needs an administrator, a junction doesn't
        import _winapi
        _winapi.CreateJunction(sys.prefix, str(tmp_path / ".venv"))
    else:
        (tmp_path / ".venv").symlink_to(Path(sys.prefix))      # this test env stands in for a project venv
    got = cd.missing_requirements(tmp_path, ["pytest>=1", "definitely-not-installed-xyz>=1", "pytest<0.0001", "colorama; sys_platform=='nonexistent'"])
    assert got == ["definitely-not-installed-xyz>=1", "pytest<0.0001"]


def test_requirements_found_for_checks_and_sensors_that_do_not_live_under_assets(tmp_path):
    p = _project(tmp_path)
    pkg = p / ".venv/lib/python3.12/site-packages/dagster_community_components"
    for folder, cid, reqs in [("asset_checks", "pandera_asset_check", "dagster-pandera>=0.1\n"), ("sensors", "s3_sensor", "boto3\n")]:
        d = pkg / folder / cid
        d.mkdir(parents=True)
        (d / "requirements.txt").write_text(reqs)
    assert cd.requirements_for_component(p, "pandera_asset_check") == ["dagster-pandera>=0.1"]
    assert cd.requirements_for_component(p, "s3_sensor") == ["boto3"]


def test_options_that_need_a_package_name_it():
    need = cd.requirements_for_config
    kb = lambda *steps, **kw: need("context_engineering_pipeline", {"steps": list(steps), **kw})  # noqa: E731
    # what the "Build a Knowledge Base" form sends by default
    assert kb({"op": "chunk"}, {"op": "embed"}, {"op": "write_vector_store"}) == ["sentence-transformers", "chromadb"]
    assert kb({"op": "embed", "provider": "openai"}, {"op": "write_vector_store", "provider": "qdrant"}) == ["openai", "qdrant-client"]
    assert kb({"op": "classify", "mode": "llm"}) == ["litellm"]
    assert kb({"op": "embed"}, execution_mode="sql") == []

    graph = [{"op": "chunk"}, {"op": "extract", "method": "llm"}, {"op": "resolve"}, {"op": "write_graph", "provider": "networkx"}]
    assert need("knowledge_graph_builder", {"steps": graph}) == ["litellm"]
    assert need("knowledge_graph_builder", {"steps": [{"op": "write_graph", "provider": "memgraph"}]}) == ["neo4j"]

    ask = {"retrievers": {"kb": {"kind": "chromadb", "embedding": {"provider": "sentence_transformers"}}}}
    assert need("rag_pipeline", ask) == ["chromadb", "sentence-transformers"]


def test_options_are_read_safely():
    for attrs in (None, {}, {"steps": "{{ env.X }}"}, {"steps": ["x"]}, {"retrievers": []}, {"retrievers": {"kb": None}}):
        for cid in ("context_engineering_pipeline", "knowledge_graph_builder", "rag_pipeline", "other"):
            assert cd.requirements_for_config(cid, attrs) == []


def test_packages_for_the_chosen_options_are_installed_too(tmp_path):
    p = _project(tmp_path)
    with patch.object(cd, "missing_requirements", lambda proj, reqs: reqs), \
         patch.object(cd, "install_requirements", lambda proj, reqs, timeout=900: (True, "")):
        out = cd.ensure_dependencies(p, {"openai_agent"}, [("knowledge_graph_builder", {"steps": [{"op": "extract"}]})])
    assert out["installed"] == ["openai>=1.0", "litellm"]


def test_used_components_come_with_their_settings(tmp_path):
    p = _project(tmp_path)
    _use(p, "a", "OpenAIAgentComponent")
    assert cd.used_components(p) == [("openai_agent", {"asset_name": "a"})]


def test_a_step_is_known_by_the_installed_library(tmp_path):
    from app.services.component_type_resolver import type_for_component_id
    p = _project(tmp_path)
    assert type_for_component_id(p, "dataframe_transformer") == "dagster_community_components.DataFrameTransformerComponent"
    assert type_for_component_id(p, "not_there") is None
    assert type_for_component_id(tmp_path / "empty", "openai_agent") is None


def test_a_requirement_with_a_note_behind_it_is_still_a_requirement(tmp_path):
    p = _project(tmp_path)
    f = p / ".venv/lib/python3.12/site-packages/dagster_community_components/assets/ai/openai_agent/requirements.txt"
    f.write_text("networkx>=2.8  # for graphs, the default – always\n  # only a note\nx @ https://e.x/a#egg=x\n", encoding="utf-8")
    assert cd.requirements_for_component(p, "openai_agent") == ["networkx>=2.8", "x @ https://e.x/a#egg=x"]


def test_a_search_tool_needs_only_what_it_searches_with(tmp_path):
    p = _project(tmp_path)
    d = p / ".venv/lib/python3.12/site-packages/dagster_community_components/assets/ai/knowledge_search_server"
    d.mkdir()
    (d / "requirements.txt").write_text("sentence-transformers\nchromadb\nmcp\n", encoding="utf-8")
    needs = lambda *configs: (cd.ensure_dependencies(p, {"knowledge_search_server"}, list(configs)), missing.call_args[0][1])[1]
    with patch.object(cd, "missing_requirements", return_value=[]) as missing:
        assert needs(("knowledge_search_server", {"provider": "qdrant", "embed_provider": "litellm"})) == ["mcp", "litellm", "qdrant-client"]
        assert "litellm" in needs(("knowledge_search_server", {"rerank_model": "llm/gpt-5.4-mini"}))
        assert set(needs(("knowledge_search_server", {}))) == {"mcp", "sentence-transformers", "chromadb"}
        assert needs() == ["mcp"]  # added before its settings are known: they come with the settings


def test_an_agent_with_tools_can_reach_them():
    assert cd.requirements_for_config("litellm_agent", {"mcp_servers": [{"server_resource_key": "docs"}]}) == ["mcp>=1.30,<3"]
    assert cd.requirements_for_config("litellm_agent", {"mcp_servers": []}) == []
    assert cd.requirements_for_config("knowledge_graph_search_server", {"provider": "neo4j"}) == ["neo4j"]


def test_a_bucket_address_brings_what_opens_it():
    from app.services.component_dependencies import requirements_for_config
    assert requirements_for_config("file_ingestion", {"file_path": "s3://shop/in.csv"}) == ["s3fs"]
    assert requirements_for_config("dataframe_to_excel", {"file_path": "gs://shop/out.xlsx"}) == ["gcsfs"]
    assert requirements_for_config("object_store_copy_asset", {"source_url": "az://a/b", "dest_url": "s3://c/d"}) == ["adlfs", "s3fs"]
    assert requirements_for_config("file_ingestion", {"file_path": "C:/x/in.csv", "description": "from s3://shop"}) == []
    assert requirements_for_config("something_else", {"url": "s3://shop"}) == []


def test_a_requirement_in_quotes_is_still_one(tmp_path):
    p = _project(tmp_path)
    (p / ".venv/lib/python3.12/site-packages/dagster_community_components/assets/ai/openai_agent/requirements.txt").write_text('"flaml[automl]"\nopenai>=1.0\n', encoding="utf-8")
    assert cd.requirements_for_component(p, "openai_agent") == ["flaml[automl]", "openai>=1.0"]


def test_what_an_extra_adds_has_to_be_there_too(tmp_path):
    """flaml without lightgbm is installed, and still can't do what flaml[automl] is for."""
    import subprocess
    import sys
    for name, needs in (("shop", 'Requires-Dist: boxes; extra == "all"\nRequires-Dist: winbox; extra == "all" and sys_platform == "none"\n'), ("full", 'Requires-Dist: shop; extra == "all"\n')):
        d = tmp_path / f"{name}-1.0.dist-info"
        d.mkdir()
        (d / "METADATA").write_text(f"Metadata-Version: 2.1\nName: {name}\nVersion: 1.0\nProvides-Extra: all\n{needs}", encoding="utf-8")
    code = f"import sys; sys.path.insert(0, {str(tmp_path)!r})\n" + cd._CHECK_SCRIPT
    r = subprocess.run([sys.executable, "-c", code, json.dumps(["shop", "shop[all]", "full[all]", "gone"])], capture_output=True, text=True, encoding="utf-8")
    assert json.loads(r.stdout) == ["shop[all]", "gone"], r.stderr


def test_a_step_that_writes_to_a_database_gets_its_driver(tmp_path):
    p = _project(tmp_path)
    (p / ".env").write_text("SHOP_DB=postgresql://u:p@h/d\nMY=mysql+pymysql://u:p@h/d\nSECRET=abc\n", encoding="utf-8")
    needs = lambda config: (cd.ensure_dependencies(p, set(), [("dataframe_to_table", config)]), missing.call_args[0][1])[1]
    both = ["psycopg2-binary", "psycopg[binary]"]
    with patch.object(cd, "missing_requirements", return_value=[]) as missing:
        assert needs({"database_url_env_var": "SHOP_DB", "table": "orders"}) == both
        assert needs({"database_url": "{{ env.SHOP_DB }}"}) == both == needs({"database_url": "{{ env('SHOP_DB', '') }}"})
        assert needs({"steps": [{"to": {"url": "postgresql+psycopg://h/d"}}]}) == ["psycopg[binary]"]
        assert needs({"database_url_env_var": "MY"}) == ["pymysql"]
        assert needs({"file_path": "https://a.example/x.csv", "key": "SECRET", "other": "NOT_THERE", "n": 3}) == []
    assert cd.requirements_for_config("postgres_resource", {}) == both


def test_a_withdrawn_package_does_not_keep_the_others_out(tmp_path):
    p = _project(tmp_path)
    calls = []

    def add(_dir, requirements, **_):
        calls.append(requirements)
        bad = "mcp>=1.0.0" in requirements
        return not bad, "cause: Because mcp>=1.0.0 was yanked (reason: No longer supported) and your project depends on mcp>=1.0.0" if bad else ""

    with patch.object(cd, "missing_requirements", lambda _d, wanted: wanted), patch.object(cd, "install_requirements", add):
        out = cd.ensure_dependencies(p, {"agentic_pipeline", "openai_agent"})
    assert calls[1] == ["litellm>=1.30.0", "openai>=1.0"] == out["installed"]
    assert out["failed"] == 'The makers of "mcp" have withdrawn it, so "agentic pipeline" can\'t run yet. The rest of the project works.'
