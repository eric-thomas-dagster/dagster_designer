"""The AI box on the Activate page: it knows what is sent out and never sees a setting's value."""
from types import SimpleNamespace

import pytest

from app.api import projects, templates_registry
from app.services import ingestion_history


@pytest.mark.asyncio
async def test_what_the_assistant_is_told(monkeypatch, tmp_path):
    async def manifest():
        return SimpleNamespace(components=[SimpleNamespace(component_type="x.HubspotSyncComponent", name="HubSpot sync", category="reverse_etl"),
                                           SimpleNamespace(component_type="x.CsvComponent", name="CSV", category="ingestion")])
    monkeypatch.setattr(templates_registry, "get_manifest", manifest)
    monkeypatch.setattr(ingestion_history, "read_events", lambda root, limit: [
        {"asset_key": "to_crm", "type": "materialize", "status": "failure", "ts": "2026-12-27T07:00:00", "rows": None}])
    monkeypatch.setattr(projects.project_service, "_get_project_dir", lambda p: tmp_path)
    project = SimpleNamespace(is_dagster_plus=False, components=[
        SimpleNamespace(id="s1", component_type="x.HubspotSyncComponent", attributes={"asset_name": "to_crm", "upstream_asset_key": "customers", "api_key": "secret-value", "portal": "TODO"}),
        SimpleNamespace(id="s2", component_type="x.CsvComponent", attributes={})])
    (line,) = await projects._activation_lines(project)
    assert "to_crm" in line and "HubSpot sync" in line and "1 failed of 1" in line and "not filled in: portal" in line
    assert "secret-value" not in line
