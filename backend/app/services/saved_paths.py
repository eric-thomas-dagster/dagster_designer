"""Settings as they belong in a defs.yaml, from settings as Designer keeps them while a project is open."""
from pathlib import Path

ROOT = "{{ project_root }}"


def for_file(attributes: dict, project_dir: Path) -> dict:
    """Reading a project fills in `{{ project_root }}` and keeps what the file said as `<setting>_display`.
    Written back like that, the project can't load (no component knows the extra setting) and its paths only
    work on this computer. A path somebody changed since stays as they wrote it."""
    out = dict(attributes)
    for key, said in attributes.items():
        setting = key.removesuffix("_display")
        if setting == key or not isinstance(said, str) or ROOT not in said:
            continue
        del out[key]
        if setting not in attributes or attributes[setting] == said.replace(ROOT, str(project_dir.resolve())):
            out[setting] = said
    return out
