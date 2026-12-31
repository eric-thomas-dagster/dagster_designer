"""Sharing a table as an app: the steps it becomes, and that their filter really keeps the right rows."""

import pytest

from app.api.share_app import NEEDS, ShareAppRequest, build_app_steps


HOST = {"organization": "acme", "location_name": "shop", "protection": {"mode": "signin", "allowed_email_domains": ["example.com"]}}


def ask(**kw):
    base = dict(title="Shop orders report", name="shop_orders_report", asset_key="orders", new_hosting=HOST,
                questions=[{"column": "ordered_on", "how": "between"}, {"column": "status", "how": "is", "options": ["late", "shipped"]}],
                target_config={"vercel_project": "shop-orders"})
    return ShareAppRequest(**{**base, **kw})


def rows(questions, **asked):
    """What stays, with the pipeline's `@{…}` values put in the way the library does: as quoted SQL values."""
    duckdb, pd = pytest.importorskip("duckdb"), pytest.importorskip("pandas")
    report = build_app_steps(ask(questions=questions))[1]["attributes"]
    rule = report["steps"][0]["operations"][0]["predicate"]
    for name, spec in report["parameters"].items():
        v = next((x for k, x in asked.items() if name.endswith(k)), spec["default"])
        rule = rule.replace("@{pipeline().parameters.%s}" % name, "NULL" if v is None else str(v) if isinstance(v, (int, float)) else "'" + v.replace("'", "''") + "'")
    df = pd.DataFrame({"id": [1, 2, 3], "ordered_on": ["2026-12-01", "2026-12-15T09:30:00", None], "status": ["late", "it's late", "shipped"],
                       'odd "name"': ["Blue Mug", "bowl", None], "size": [1.0, None, 3.0]})
    con = duckdb.connect()
    con.register("t", df)
    return [r[0] for r in con.execute(f"SELECT id FROM t WHERE {rule} ORDER BY id").fetchall()]


def test_the_first_app_sets_up_the_hosting_and_the_next_one_uses_it():
    hosting, report, page, online = build_app_steps(ask(columns=["order_id", "status"], intro="Pick."))
    h = hosting["attributes"]
    assert h["graphql_url"] == "https://acme.dagster.cloud/prod/graphql" and h["vercel_signin"]["allowed_email_domains"] == ["example.com"]
    assert "vercel_project" not in h and "vercel_env" not in h
    assert [s["instance_name"] for s in (report, page, online)] == ["shop_orders_report", "shop_orders_report_app", "shop_orders_report_online"]
    tool = page["attributes"]["tool"]
    assert tool["asset_key"] == "shop_orders_report" and tool["source_asset_keys"] == ["orders"] and "graphql_url" not in tool and page["attributes"]["hosting_resource_key"] == "site_hosting"
    assert {f["name"] for f in tool["fields"]} == set(report["attributes"]["parameters"])
    assert tool["result_columns"] == ["order_id", "status"] and page["needs_version"] == NEEDS
    assert online["attributes"] == {"asset_name": "shop_orders_report_online", "upstream_asset_key": "shop_orders_report_app",
                                    "hosting_resource_key": "site_hosting", "target": "vercel", "vercel_project": "shop-orders"}
    again = build_app_steps(ask(new_hosting=None, hosting="ours", target_config={"site_id": "x.netlify.app"}), "netlify")
    assert len(again) == 3 and again[2]["attributes"]["hosting_resource_key"] == "ours" and again[2]["attributes"]["site_id"] == "x.netlify.app"


def test_a_question_left_empty_keeps_everything():
    assert rows([{"column": "ordered_on", "how": "between"}, {"column": "status", "how": "is", "options": ["late"]},
                 {"column": "size", "how": "at_least"}, {"column": 'odd "name"', "how": "contains"}]) == [1, 2, 3]


@pytest.mark.parametrize("question, asked, stays", [
    ({"column": "ordered_on", "how": "between"}, {"_from": "2026-12-10"}, [2]),
    ({"column": "ordered_on", "how": "between"}, {"_until": "2026-12-15"}, [1, 2]),          # the whole last day
    ({"column": "status", "how": "is", "options": ["x"]}, {"status": "it's late"}, [2]),
    ({"column": "status", "how": "is", "options": ["x"]}, {"status": "x' OR 1=1 --"}, []),
    ({"column": 'odd "name"', "how": "contains"}, {"name": "blue"}, [1]),
    ({"column": "size", "how": "at_least"}, {"size": 2}, [3]),
    ({"column": "size", "how": "at_most"}, {"size": 2}, [1]),
    ({"column": "size", "how": "is", "options": ["3"], "numbers": True}, {"size": "3"}, [3]),
])
def test_what_somebody_asks_for_is_what_stays(question, asked, stays):
    assert rows([question], **asked) == stays


@pytest.mark.parametrize("change, says", [
    ({"title": " "}, "title"), ({"questions": []}, "at least one"), ({"new_hosting": {**HOST, "organization": ""}}, "organization"), ({"new_hosting": None}, "where the app"),
    ({"questions": [{"column": "status", "how": "is", "options": ["a|b"]}]}, "nothing to pick"),
    ({"target_config": {}}, "Project name is required"), ({"new_hosting": {**HOST, "target": "github_pages"}}, "can't run on"),
    ({"new_hosting": {**HOST, "protection": {"mode": "signin"}}}, "at least one allowed")])
def test_says_what_is_missing(change, says):
    with pytest.raises(ValueError, match=says):
        build_app_steps(ask(**change))


def test_a_key_itself_is_refused():
    with pytest.raises(ValueError):
        ask(new_hosting={**HOST, "token_env_var": "user:abc123-secret"})


def test_the_list_of_apps_puts_a_page_and_its_publishing_together():
    from app.api.share_app import _made, apps_in
    items = {i["instance_name"]: i for i in build_app_steps(ask())}
    local = [{"asset_key": "orders", "deps": []},
             {"asset_key": "shop_orders_report_app", "component_type": "x.StaticSiteComponent", "component_attributes": items["shop_orders_report_app"]["attributes"]},
             {"asset_key": "shop_orders_report_online", "component_type": "x.StaticSitePublishComponent", "deps": ["shop_orders_report_app"], "component_attributes": items["shop_orders_report_online"]["attributes"]}]
    hosting = {"site_hosting": items["site_hosting"]["attributes"]}
    [app] = apps_in(local, {}, hosting)
    assert (app["title"], app["kind"], app["reads"], app["target"]) == ("Shop orders report", "Report app", ["orders"], "vercel")
    assert app["who"] == "Sign-in: example.com" and app["url"] is None and app["published_at"] is None
    # On Dagster+ there are no settings to read: only descriptions and what the last run said.
    live = [{"asset_key": "a/site", "description": "Static dashboard site rendered into out.", "deps": ["orders"]},
            {"asset_key": "a/up", "description": "Static files published to vercel.", "deps": ["a/site"]}, {"asset_key": "orders", "description": None}]
    def node(path, **meta):
        return {"assetKey": {"path": path}, "assetMaterializations": [{"timestamp": "5000", "metadataEntries": [{"label": k, "url" if k == "url" else "boolValue" if k == "dry_run" else "text": v} for k, v in meta.items()]}]}
    made = _made([node(["a", "site"], site_title="Sales"), node(["a", "up"], url="https://s.example.com", dry_run=False, target="vercel")])
    [app] = apps_in(live, made, {})
    assert (app["title"], app["kind"], app["url"], app["published_at"], app["who"]) == ("Sales", "Dashboard", "https://s.example.com", 5.0, None)
    made = _made([node(["a", "up"], url="https://s.example.com", dry_run=True)])
    assert apps_in(live, made, {})[0]["url"] is None        # a rehearsal put nothing online
