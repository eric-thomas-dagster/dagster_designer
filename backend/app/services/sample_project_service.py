"""A ready-made project for first-time users: a small pipeline that runs offline with nothing to set up.

It is plain Dagster code (assets, an asset check, a schedule) so it shows what the graph, the asset pages, materializing and checks
look like straight away -- and everything in it is safe to edit or delete.
"""

from __future__ import annotations

from pathlib import Path

SAMPLE_NAME = "Coffee Shop Sample"
SAMPLE_DESCRIPTION = "A tiny sample pipeline. Everything in it runs offline: open an asset and press Materialize."

SAMPLE_ASSETS_PY = '''"""Sample pipeline: a coffee shop's orders, cleaned up and summarised. Edit anything, or delete this folder."""

import random
from datetime import date, timedelta

import dagster as dg
import pandas as pd

PRODUCTS = {"espresso": 3.0, "latte": 4.5, "cappuccino": 4.25, "cold brew": 5.0, "croissant": 3.5}


@dg.asset(group_name="coffee_shop", kinds={"python"}, description="Orders as they arrive from the till (some rows are messy on purpose).")
def raw_orders() -> dg.Output[pd.DataFrame]:
    rng = random.Random(42)
    rows = []
    for days_ago in range(28, 0, -1):  # the last four weeks, up to yesterday
        day = date.today() - timedelta(days=days_ago)
        for _ in range(rng.randint(9, 13) if day.weekday() >= 5 else rng.randint(5, 8)):  # weekends are busier
            product = rng.choice([p for p in PRODUCTS if p != "cold brew" or days_ago > 7 or rng.random() < 0.3])  # cold brew sells less this week
            i = len(rows) + 1
            rows.append({
                "order_id": i,
                "ordered_on": pd.Timestamp(day),
                "product": product.upper() if i % 7 == 0 else product,  # inconsistent casing
                "quantity": rng.randint(1, 4),
                "unit_price": None if i % 29 == 0 else PRODUCTS[product],  # a few missing prices
            })
    return dg.Output(pd.DataFrame(rows), metadata={"rows": len(rows)})


@dg.asset(group_name="coffee_shop", kinds={"python"}, description="Orders with consistent product names and missing prices filled in.")
def cleaned_orders(raw_orders: pd.DataFrame) -> dg.Output[pd.DataFrame]:
    orders = raw_orders.assign(product=raw_orders["product"].str.lower())
    missing = int(orders["unit_price"].isna().sum())
    orders["unit_price"] = orders["unit_price"].fillna(orders["product"].map(PRODUCTS))
    return dg.Output(orders, metadata={"rows": len(orders), "fixed_prices": missing})


@dg.asset(group_name="coffee_shop", kinds={"python"}, description="Revenue and units sold for each product.")
def revenue_by_product(cleaned_orders: pd.DataFrame) -> dg.Output[pd.DataFrame]:
    orders = cleaned_orders.assign(revenue=cleaned_orders["quantity"] * cleaned_orders["unit_price"])
    totals = orders.groupby("product", as_index=False).agg(units=("quantity", "sum"), revenue=("revenue", "sum")).round(2)
    totals = totals.sort_values("revenue", ascending=False, ignore_index=True)
    return dg.Output(totals, metadata={"best_seller": str(totals["product"][0]), "total_revenue": round(float(totals["revenue"].sum()), 2)})


@dg.asset_check(asset=cleaned_orders, description="Every order has a product, a quantity and a price.")
def orders_are_complete(cleaned_orders: pd.DataFrame) -> dg.AssetCheckResult:
    bad = cleaned_orders["product"].isna() | (cleaned_orders["quantity"] < 1) | cleaned_orders["unit_price"].isna()
    return dg.AssetCheckResult(passed=not bad.any(), metadata={"bad_rows": int(bad.sum())})


daily_refresh = dg.ScheduleDefinition(
    name="daily_refresh",
    cron_schedule="0 7 * * *",
    execution_timezone="UTC",
    target=dg.AssetSelection.groups("coffee_shop"),
    default_status=dg.DefaultScheduleStatus.STOPPED,
)
'''


def add_sample_files(defs_dir: Path, timezone: str | None = None) -> Path:
    """Writes the sample pipeline under ``<defs_dir>/coffee_shop`` and returns that folder. Its schedule runs on the person's own clock."""
    from .starter_templates_service import safe_timezone
    target = defs_dir / "coffee_shop"
    target.mkdir(parents=True, exist_ok=True)
    (target / "__init__.py").write_text("", encoding="utf-8")
    (target / "assets.py").write_text(SAMPLE_ASSETS_PY.replace('execution_timezone="UTC"', f'execution_timezone="{safe_timezone(timezone)}"'), encoding="utf-8")
    return target


def unique_name(existing: list[str], base: str = SAMPLE_NAME) -> str:
    """The sample's name, numbered when the person already has one (so creating it twice never collides)."""
    taken = {n.strip().lower() for n in existing}
    if base.lower() not in taken:
        return base
    n = 2
    while f"{base} {n}".lower() in taken:
        n += 1
    return f"{base} {n}"


def preview() -> tuple[list, list]:
    """The sample's boxes for the canvas while its packages install; the real definitions replace them afterwards."""
    from types import SimpleNamespace
    from .starter_templates_service import steps_preview
    steps = [("raw_orders", None), ("cleaned_orders", "raw_orders"), ("revenue_by_product", "cleaned_orders")]
    return steps_preview([
        SimpleNamespace(id=name, component_type="python", attributes={
            "asset_name": name, "group_name": "coffee_shop", "kinds": ["python"], **({"upstream_asset_key": up} if up else {}),
        }) for name, up in steps
    ])
