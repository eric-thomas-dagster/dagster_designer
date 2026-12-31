"""Settings as they belong in a defs.yaml, from settings as Designer keeps them while a project is open."""
from pathlib import Path

ROOT = "{{ project_root }}"

# What Designer keeps about a step itself. Most components have no such setting, so its file doesn't say it: that's no change.
KEPT_HERE = ("description", "deps", "label", "componentType", "component_type", "attributes")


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


def keep_newer(sent: dict, opened_with: dict, in_file: dict, project_dir: Path) -> dict:
    """What to save when the file may have changed since the form was opened: a setting the person left alone is what the file says
    now, and one they changed is theirs."""
    was, now, out = for_file(opened_with, project_dir), for_file(in_file, project_dir), for_file(sent, project_dir)
    for key in was.keys() | now.keys():
        if key in KEPT_HERE and key not in now:
            continue
        if (now.get(key) or None) != (was.get(key) or None) and (out.get(key) or None) == (was.get(key) or None):
            if key in now:
                out[key] = now[key]
            else:
                out.pop(key, None)
    return out
