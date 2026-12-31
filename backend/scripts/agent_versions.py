"""Which version each of these settings of an agent is, in the words the library itself puts on every run.

In the project's own Python, because the library reads the settings in its own way before it names them.
"""
import json
import logging
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from try_agent import module_of  # noqa: E402
from read_knowledge_base import fill_env, library_class  # noqa: E402

PREFIX = "@@VERSIONS "


def version(cls, attributes):
    try:
        made = cls(**{k: v for k, v in fill_env(attributes).items() if k in cls.model_fields})
        steps = [s if isinstance(s, dict) else s.model_dump(exclude_unset=True, by_alias=True) for s in made.steps]
        return {k: v["version"] for k, v in module_of(cls)["prompt_versions"]({"steps": steps, "personas": made.personas}).items()}
    except Exception:  # noqa: BLE001 -- settings this library can't read, or a library that names no versions
        return None


def main():
    request = json.loads(sys.stdin.buffer.read().decode("utf-8"))
    logging.disable(logging.CRITICAL)
    cls = library_class("AgenticPipelineComponent")
    sys.__stdout__.write(PREFIX + json.dumps([version(cls, a) for a in request["each"]]) + "\n")


if __name__ == "__main__":
    main()
