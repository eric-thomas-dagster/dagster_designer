from app.services.genie_service import GeniePick, _per_row_partition_misuse


def pick(ctype, ops):
    return GeniePick(component_type=ctype, asset_name="a", upstream_asset_names=[], config={"steps": [{"op": o} for o in ops]}, reason="")


def test_flags_agentic_chain_of_per_row_ops():
    assert _per_row_partition_misuse([pick("agentic_pipeline", ["classify", "llm_call"])])


def test_does_not_flag_other_pipelines_whose_ops_are_not_llm_ops():
    for ctype in ("polars_pipeline", "pandas_pipeline", "warehouse_pipeline", "ml_pipeline"):
        assert not _per_row_partition_misuse([pick(ctype, ["filter", "join", "aggregate"])])


def test_writing_one_thing_about_a_whole_table_is_what_it_is_for():
    for ops in (["llm_call"], ["extract"], ["extract", "llm_call"]):
        assert not _per_row_partition_misuse([pick("agentic_pipeline", ops)])


def test_the_question_names_what_is_still_open():
    from app.services.genie_service import _what_is_missing
    p = GeniePick(component_type="x", asset_name="a", upstream_asset_names=[], config={"url": "TODO: the address of your shop", "steps": [{"channel": "TODO"}]}, reason="")
    assert _what_is_missing([p]) == "Still open: the address of your shop; channel. What should I use?"
