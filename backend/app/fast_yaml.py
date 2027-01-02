"""Reads YAML with the C parser PyYAML ships, which is about ten times as fast.

`yaml.safe_load` uses the parser written in Python even when the C one is there. A project with 200 steps has 200 settings
files, and most requests read them all, so that was seconds on every page. Importing this module switches `yaml.safe_load`
and `yaml.safe_load_all` over for the whole app. What a file means is the same; a file that can't be read goes through the
Python parser once more, because its message shows the line that is wrong.
"""
import yaml

_loader = getattr(yaml, "CSafeLoader", None)
_slow_load, _slow_load_all = yaml.safe_load, yaml.safe_load_all


def _again(stream):
    """The text itself, so that it can be read twice: a file that was read once is at its end."""
    return stream.read() if hasattr(stream, "read") else stream


def safe_load(stream):
    text = _again(stream)
    try:
        return yaml.load(text, Loader=_loader)
    except (yaml.YAMLError, ValueError):
        return _slow_load(text)


def safe_load_all(stream):
    text = _again(stream)
    try:
        return iter(list(yaml.load_all(text, Loader=_loader)))
    except (yaml.YAMLError, ValueError):
        return _slow_load_all(text)


if _loader is not None:
    yaml.safe_load, yaml.safe_load_all = safe_load, safe_load_all
