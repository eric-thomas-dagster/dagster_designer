import asyncio
import json

from app.services import plus_change, plus_knowledge

NOW, DAY = 1_800_000_000.0, 86400


def _event(at, **says):
    return {"timestamp": str(int(at * 1000)), "metadataEntries": [
        {"label": "context_receipts/" + k, **({"intValue": v} if isinstance(v, int) else {"jsonString": json.dumps(v)})} for k, v in says.items()]}


def _rating(receipt, value, who="web:1", items=("c1",), at="2027-01-14T00:00:00+00:00"):
    return {"receipt_id": receipt, "occurred_at": at, "value": value, "outcome_ref": who, "item_ids": list(items)}


def _node(**more):
    return {"assetKey": {"path": ["help", "docs"]}, "repository": {"location": {"name": "shop"}, "sensors": []}, "built": [], "used": [], "rated": [], **more}


def test_the_parts_of_a_knowledge_base_are_not_knowledge_bases():
    def node(kinds=(), tags=(), run=True):
        return {"isMaterializable": run, "kinds": list(kinds), "tags": [{"key": t} for t in tags]}
    base, stage, kind = "dagster-community/knowledge-base", "dagster-community/knowledge-base-stage", "context-engineering"
    assert plus_knowledge.is_knowledge(node([kind])) and plus_knowledge.is_knowledge(node([], [base, stage]))
    assert not any(map(plus_knowledge.is_knowledge, (node(["agent"]), node([kind], [stage]), node([kind], run=False))))


def test_each_event_counts_only_what_is_new_so_they_are_added_up():
    ratings = {"schema_version": 1, "ratings": [
        _rating("r3", 1.0), _rating("r2", -1.0), _rating("r2", 1.0), _rating("r1", -0.5, "web:2"), _rating("r0", 1.0, at="2020-01-01T00:00:00Z")]}
    k = plus_knowledge.of(_node(
        used=[_event(NOW - 60, receipts=2, retrievals=9, outcomes=1), {"timestamp": str(int((NOW - 90) * 1000)), "metadataEntries": [{"label": "other"}]},
              _event(NOW - DAY, receipts=3, retrievals=9, outcomes=2), _event(NOW - 40 * DAY, receipts=50, retrievals=99, outcomes=9)],
        # The newest event is of something else, and says no ratings.
        rated=[{"metadataEntries": [{"label": "other"}]}, _event(NOW - 60, recent_ratings=ratings)]), 30, NOW)
    assert (k["asset"], k["code_location"], k["lookups"], k["ratings"], k["last"], k["since"]) == ("help/docs", "shop", 5, 3, NOW - 60, None)
    assert k["counted"] and not k["all"]
    # Somebody changed their mind about r2: only the last word counts. The one from years ago is too old.
    assert [r["good"] for r in k["recent"]] == [True, False, False]
    # c1 was in a good answer too, so it isn't to blame.
    assert k["wrong"] == []


def test_a_passage_that_keeps_going_wrong_is_named_when_the_last_build_says_what_it_is():
    built = [{"timestamp": "1", "metadataEntries": [
        {"label": "chunks_indexed", "intValue": 12}, {"label": "broken", "jsonString": "{"},
        {"label": "sample_chunks", "jsonString": json.dumps([{"chunk_id": "c9", "chunk_text": "Returns take 30 days"}])},
        {"label": "receipts_feedback", "jsonString": json.dumps({
            "worst": [{"chunk_id": "c7", "mean_outcome": -0.8, "rated": 4}, {"chunk_id": "c1", "mean_outcome": 0.5, "rated": 3}],
            "rewrite_candidates": [{"chunk_id": "c7", "source_id": "shipping.md"}]})}]}]
    bad = {"ratings": [_rating("a", -1.0, items=("c9", "c2")), _rating("b", -1.0, items=("c9",))]}
    k = plus_knowledge.of(_node(built=built, rated=[_event(NOW, recent_ratings=bad)]), 30, NOW)
    assert k["passages"] == 12 and k["built"] and not k["learns"]
    assert k["wrong"] == [{"passage": "c7", "says": "shipping.md", "rated": 4}, {"passage": "c9", "says": "Returns take 30 days", "rated": 2}]


def test_the_first_count_has_everything_from_before_it():
    k = plus_knowledge.of(_node(used=[_event(NOW - 60, receipts=2), _event(NOW - DAY, receipts=30)]), 30, NOW)
    assert k["lookups"] == 32 and k["all"]
    never = plus_knowledge.of(_node(), 30, NOW)
    assert not never["counted"] and not never["all"]


def test_counts_that_may_not_go_all_the_way_back_say_since_when():
    used = [_event(NOW - i * 60, receipts=1, outcomes=0) for i in range(plus_knowledge._MOST)]
    k = plus_knowledge.of(_node(used=used), 30, NOW)
    assert k["lookups"] == plus_knowledge._MOST and k["since"] == NOW - (plus_knowledge._MOST - 1) * 60 and k["recent"] is None and not k["all"]


def test_it_says_which_sensor_counts_and_whether_it_is_on(monkeypatch):
    asked = []

    async def ask(project, gql, deployment=None, variables=None, timeout=30):
        asked.append(variables)
        if not variables:
            return {"assetNodes": [{"assetKey": {"path": ["help", "docs"]}, "isMaterializable": True, "kinds": ["context-engineering"], "tags": []},
                                   {"assetKey": {"path": ["inbox"]}, "isMaterializable": True, "kinds": ["agent"], "tags": []}]}
        sensors = [{"name": "designer_receipts_sensor", "sensorState": {"status": "RUNNING"}}, {"name": "context_receipts_usage_sensor", "sensorState": {"status": "STOPPED"}}]
        return {"assetNodes": [_node(repository={"location": {"name": "shop"}, "sensors": sensors})]}
    monkeypatch.setattr(plus_change, "_ask", ask)
    said = asyncio.run(plus_knowledge.use(None))
    assert asked[1]["keys"] == [{"path": ["help", "docs"]}]
    assert said["sensors"] == {"shop": {"name": "context_receipts_usage_sensor", "on": False}} and said["knowledge"][0]["asset"] == "help/docs"
