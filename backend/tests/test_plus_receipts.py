import asyncio
import json
from types import SimpleNamespace

import dagster as dg
import pytest
import yaml

from app.services import plus_change, plus_knowledge, plus_receipts


class Store:
    def __init__(self):
        self.receipts, self.said, self.events = {}, [], []

    def add(self, rid, run, name="help_docs"):
        self.receipts[rid] = {"receipt_id": rid, "dagster_run_id": run, "context_name": name, "created_at": "2999-01-01", "dagster_asset_key": None, "items": [{"item_id": "p1"}]}

    def read_since(self, r, e, limit=1000):
        new, events = list(self.receipts.values())[r:], self.events[e:]
        return {"receipts": new, "receipt_cursor": r + len(new), "events": events, "event_cursor": e + len(events)}

    def get_receipt(self, rid):
        return self.receipts.get(rid)

    def record_retrieval(self, receipt_id, dagster_asset_key, **kw):
        self.receipts[receipt_id] = {"receipt_id": receipt_id, "dagster_asset_key": dagster_asset_key, "created_at": "2999-01-01", **kw}

    def _on(self, rid):
        if rid not in self.receipts:
            raise KeyError(rid)

    def record_outcome(self, rid, *, signal, source, outcome_ref):
        self._on(rid)
        self.said.append((rid, signal, outcome_ref))

    def retract_outcome(self, rid, ref, *, actor):
        self._on(rid)
        self.said.append((rid, "retracted", ref))


def test_the_sensor_moves_ratings_in_and_lookups_out_once():
    space: dict = {}
    exec(compile(plus_receipts.sensor("receipts"), "designer_receipts.py", "exec"), space)  # the file as it goes in the repository
    made = space["designer_receipts_sensor"]

    @dg.asset(kinds={"agent"})
    def inbox():
        return 1

    store = Store()
    defs = dg.Definitions(assets=[inbox], sensors=[made], resources={"receipts": dg.ResourceDefinition.hardcoded_resource(store)})
    with dg.DagsterInstance.ephemeral() as instance:
        run = dg.materialize([inbox], instance=instance).run_id
        store.add("r1", run)

        def rate(good, ids="", of=run):
            instance.report_runless_asset_event(dg.AssetObservation("inbox", metadata={"designer/run": of, "designer/good": good, **({"designer/receipt_id": ids} if ids else {})}))

        def tick(cursor):
            with dg.build_sensor_context(instance=instance, cursor=cursor, repository_def=defs.get_repository_def(), resources={"receipts": store}) as context:
                return made.evaluate_tick(context)

        rate("yes", "r1,gone")
        first = tick(None)
        [event] = first.asset_events or []
        assert event.metadata["designer/receipts"].value == "r1"
        assert json.loads(json.dumps(event.metadata["designer/lookups"].value))[0]["passages"] == ["p1"]
        assert store.said == [("r1", "thumbs_up", f"designer:{run}")]
        rate("taken back", "r1")
        rate("no", of="older")  # a run without receipts gets one of its own
        second = tick(first.cursor)
        assert not second.asset_events
        assert store.said[1:] == [("r1", "retracted", f"designer:{run}"), ("designer-inbox-older", "thumbs_down", "designer:older")]
        # A thumbs down in Slack, on both receipts of the answer, is told once, and isn't taken for one of Designer's.
        slack = json.dumps({"signal": "thumbs_down", "source": "slack_reaction", "outcome_ref": "slack:1"})
        store.events += [{"receipt_id": "r1", "event_type": "outcome", "occurred_at": "2999-01-01", "payload_json": p} for p in (slack, slack, slack.replace("slack:1", "designer:x"))]
        third = tick(second.cursor)
        [event] = third.asset_events or []
        assert {k: v.value for k, v in event.metadata.items()} == {"designer/run": run, "designer/good": "no", "designer/from": "slack_reaction"}
        instance.report_runless_asset_event(event)
        assert not tick(third.cursor).asset_events
        assert len(store.said) == 3


def test_lookups_wait_for_their_run_to_finish():
    space: dict = {}
    exec(compile(plus_receipts.sensor("receipts"), "designer_receipts.py", "exec"), space)
    store = Store()
    store.add("r1", "going")
    runs = {"going": SimpleNamespace(status=dg.DagsterRunStatus.STARTED)}
    key = dg.AssetKey("inbox")
    context = SimpleNamespace(instance=SimpleNamespace(get_run_by_id=runs.get, all_logs=lambda *a, **k: [SimpleNamespace(dagster_event=SimpleNamespace(asset_key=key))]))
    state: dict = {}
    assert space["_looked_up"](context, store.read_since(0, 0), state, {key}) == [] and "receipts" not in state
    runs["going"].status = dg.DagsterRunStatus.SUCCESS
    assert len(space["_looked_up"](context, store.read_since(0, 0), state, {key})) == 1 and state["receipts"] == 1


def test_what_it_said_about_a_run_is_read_back(monkeypatch):
    async def ask(project, gql, deployment=None, variables=None, timeout=30):
        entries = [{"label": "designer/run", "text": "r"}, {"label": "designer/lookups", "jsonString": '[{"knowledge": "k", "at": "1"}]'}, {"label": "designer/receipts", "text": "a,b"}]
        return {"assetNodes": [{"assetObservations": [{"metadataEntries": []}, {"metadataEntries": entries}]}]}
    monkeypatch.setattr(plus_change, "_ask", ask)
    assert asyncio.run(plus_receipts.told(None, ["inbox"], "r")) == {"lookups": [{"knowledge": "k", "at": "1"}], "receipts": ["a", "b"]}
    assert asyncio.run(plus_receipts.told(None, ["inbox"], "other")) == {"lookups": [], "receipts": []}


def test_connecting_is_one_new_file_in_a_pull_request(monkeypatch):
    from app.services import dagster_plus_token, plus_live, promotion_service
    from app.services.drafts_service import Draft
    home = SimpleNamespace(owner_repo="me/shop", default_branch="main", defs_subdir="src/shop/defs")
    there: dict[str, str] = {}
    sent = []

    class GitHub:
        def __init__(self, repo):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *a):
            pass

        async def read(self, path, ref):
            return there.get(path)

    async def steps(gh, folder, ref):
        # The store shares its file with another step, so the file as a whole isn't one document.
        shared = "type: x.Kb\nattributes: {asset_name: docs_kb}\n---\ntype: x.ContextReceiptStoreComponent\nattributes: {resource_key: context_receipts, backend: sql}\n"
        return {"docs_kb": {"path": "src/shop/defs/docs_kb/defs.yaml", "doc": None, "text": shared}, "broken": {"path": "b", "doc": None, "text": "a: ["}}

    async def send(home, files, title, body, **kw):
        sent.append(files)
        return {"pull_request": "https://github.com/me/shop/pull/1", "branch": "b"}

    async def same(value):
        return value
    monkeypatch.setattr(plus_change, "GitHub", GitHub)
    monkeypatch.setattr(plus_change, "home_of", lambda *a: same(home))
    monkeypatch.setattr(plus_change, "send", send)
    monkeypatch.setattr(plus_live, "_steps", steps)
    monkeypatch.setattr(promotion_service, "_resolve_target_git_branch", lambda *a: same("main"))
    monkeypatch.setattr(promotion_service, "update_draft", lambda *a, **k: None)
    monkeypatch.setattr(dagster_plus_token, "project_token", lambda p: "t")
    project = SimpleNamespace(dagster_plus_org="o", dagster_plus_deployment="prod", dagster_plus_region=None)
    for text, why in (("type: x.Kb\n", "no receipt store"), ("type: x.ContextReceiptStoreComponent\nattributes: {resource_key: r}\n", "is a file")):
        only = {"it": {"path": "it", "text": text}}
        with monkeypatch.context() as m, pytest.raises(plus_change.ChangeError, match=why):
            m.setattr(plus_live, "_steps", lambda *a: same(only))
            asyncio.run(plus_receipts.plan(project, "shop"))
    # Its own sensor is turned on where the store is set up, and the step beside it stays as it was.
    on = asyncio.run(plus_knowledge.plan(project, "shop"))
    assert on["path"] == "src/shop/defs/docs_kb/defs.yaml" and on["after"].startswith(on["before"].split("---")[0] + "---\n")
    assert list(yaml.safe_load_all(on["after"]))[1]["attributes"] == {"resource_key": "context_receipts", "backend": "sql", "usage_sensor_enabled": True}
    edit = asyncio.run(plus_receipts.plan(project, "shop"))
    assert edit["path"] == "src/shop/defs/designer_receipts.py" and 'STORE = "context_receipts"' in edit["after"]
    draft = Draft(project_id="p", location_name="shop", component_type="Sensor", component_id="s", attributes="+", edit=edit)
    asyncio.run(promotion_service._promote_edit("p", draft, home, "main"))
    assert sent == [{edit["path"]: edit["after"]}]
    there[edit["path"]] = "somebody's"
    with pytest.raises(RuntimeError, match="was changed on GitHub"):
        asyncio.run(promotion_service._promote_edit("p", draft, home, "main"))
    with pytest.raises(plus_change.ChangeError, match="has this already"):
        asyncio.run(plus_receipts.plan(project, "shop"))
