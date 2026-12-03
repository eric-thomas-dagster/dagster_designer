"""Run the real planner on pipeline_cases and report which component(s) it picked. Needs an API key in the env."""
import asyncio, os, sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).parent))

from pipeline_cases import CASES  # noqa: E402
from app.services import genie_service  # noqa: E402

MODEL = os.getenv("EVAL_MODEL") or genie_service.DEFAULT_MODEL


async def run(case, sem):
    async with sem:
        try:
            r = await genie_service.plan(case["ask"], model=MODEL)
            types = [p.component_type.split(".")[-1] for p in r.picks]
            q = bool(getattr(r, "clarifying_question", None))
        except Exception as e:  # noqa: BLE001
            return case, [f"ERROR {type(e).__name__}: {str(e)[:80]}"], False
        return case, types, q


def to_id(t):  # SomeNameComponent -> some_name
    import re
    return re.sub(r"(?<!^)(?=[A-Z])", "_", t.replace("Component", "")).lower()


async def main():
    sem = asyncio.Semaphore(3)
    results = await asyncio.gather(*(run(c, sem) for c in CASES))
    ok = 0
    for case, types, q in results:
        ids = [to_id(t) for t in types]
        if "expect" in case:
            good = case["expect"] in ids
        else:
            good = not any(f in ids for f in case["forbid"])
        ok += good
        print(f"{'PASS' if good else 'FAIL'}  {case.get('expect') or 'no pipeline':32} -> {ids}{'  (asked a question)' if q else ''}\n      {case['ask'][:90]}")
    print(f"\n{ok}/{len(CASES)} as expected with {MODEL}")


asyncio.run(main())
