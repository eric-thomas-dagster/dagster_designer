"""Layering puts every asset to the right of all its inputs."""
from app.services.asset_introspection_service import AssetIntrospectionService


def test_join_goes_in_the_column_after_its_inputs():
    assets = [
        {"key": "customers", "deps": []},
        {"key": "orders", "deps": []},
        {"key": "orders_with_customers", "deps": ["customers", "orders"]},
        {"key": "report", "deps": ["orders_with_customers"]},
    ]
    layers = AssetIntrospectionService()._calculate_dag_layers(assets)
    assert [[a["key"] for a in layer] for layer in layers] == [
        ["customers", "orders"], ["orders_with_customers"], ["report"],
    ]


def test_cycle_still_terminates():
    layers = AssetIntrospectionService()._calculate_dag_layers([{"key": "a", "deps": ["b"]}, {"key": "b", "deps": ["a"]}])
    assert sorted(a["key"] for layer in layers for a in layer) == ["a", "b"]
