from app.services.genie_service import GeniePick, _per_row_partition_misuse


def pick(ctype, ops):
    return GeniePick(component_type=ctype, asset_name="a", upstream_asset_names=[], config={"steps": [{"op": o} for o in ops]}, reason="")


def test_flags_agentic_chain_of_per_row_ops():
    assert _per_row_partition_misuse([pick("agentic_pipeline", ["classify", "llm_call"])])


def test_does_not_flag_other_pipelines_whose_ops_are_not_llm_ops():
    for ctype in ("polars_pipeline", "pandas_pipeline", "warehouse_pipeline", "ml_pipeline"):
        assert not _per_row_partition_misuse([pick(ctype, ["filter", "join", "aggregate"])])
