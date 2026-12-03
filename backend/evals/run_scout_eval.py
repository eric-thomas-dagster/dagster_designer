"""Compare how often each retrieval method puts a correct component in front of the planner. Needs an API key in the env."""
import asyncio, json, os, sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(Path(__file__).parent))

from scout_cases import CASES  # noqa: E402
from app.services import genie_scout, genie_service  # noqa: E402

PROVIDER = os.getenv("EVAL_PROVIDER", "openai")


def load_components():
    return json.loads((ROOT / ".manifest_cache.json").read_text())["components"]


def stage_hits(stages, ids):
    return [any(i in ids for i in stage) for stage in stages]


async def main():
    comps = load_components()
    known = {c["id"] for c in comps}
    bad = [i for case in CASES for st in case["stages"] for i in st if i not in known]
    if bad:
        print("UNKNOWN IDS in eval set:", sorted(set(bad)))
    totals = {"keyword": [0, 0], "scout": [0, 0], "both": [0, 0]}
    for case in CASES:
        kw, _, _ = genie_service._keyword_prefilter(comps, case["ask"], cap=200 if PROVIDER == "openai" else 350)
        kw_ids = {c["id"] for c in kw}
        sc_ids = set(await genie_scout.scout(case["ask"], comps, PROVIDER))
        row = {}
        for name, ids in (("keyword", kw_ids), ("scout", sc_ids), ("both", kw_ids | sc_ids)):
            h = stage_hits(case["stages"], ids)
            totals[name][0] += sum(h); totals[name][1] += len(h)
            row[name] = f"{sum(h)}/{len(h)}"
        print(f"{row['keyword']:>4} {row['scout']:>4} {row['both']:>4}  {case['ask'][:70]}")
    print("\nstages found:  keyword  scout  both")
    print("               " + "  ".join(f"{t[0]}/{t[1]}".rjust(6) for t in totals.values()))


asyncio.run(main())
