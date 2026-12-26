"""Change settings in a YAML file and leave every other line as it was written, so a pull request shows only the change."""
from typing import Any

import yaml


def _text(value: Any, column: int) -> str:
    """`value` as it goes after its key or dash, with further lines indented to `column`."""
    said = yaml.safe_dump(value, sort_keys=False, allow_unicode=True, width=120).rstrip()
    if said.endswith("\n..."):
        said = said[:-4]
    return said.replace("\n", "\n" + " " * column)


def _edits(node: yaml.Node, old: Any, new: Any, text: str) -> list[tuple[int, int, str]]:
    if old == new and type(old) is type(new):
        return []
    end = node.start_mark.index + len(text[node.start_mark.index:node.end_mark.index].rstrip())
    column = node.start_mark.column
    if isinstance(node, yaml.MappingNode) and not node.flow_style and isinstance(new, dict) and node.value and all(k in new for k in old):
        parts = {k.value: v for k, v in node.value}
        out = [e for k in old for e in _edits(parts[str(k)], old[k], new[k], text)]
        for k in new:
            if k not in old:
                out.append((end, end, "\n" + " " * column + _text({k: new[k]}, column)))
        return out
    if isinstance(node, yaml.SequenceNode) and not node.flow_style and isinstance(new, list) and len(new) == len(old):
        return [e for n, a, b in zip(node.value, old, new) for e in _edits(n, a, b, text)]
    return [(node.start_mark.index, end, _text(new, column))]


def patched(text: str, new: Any) -> str:
    """`text` changed to say `new`. When that can't be done line by line, the whole file is written afresh."""
    text = text.replace("\r\n", "\n")
    try:
        out = text
        edits = _edits(yaml.compose(text, Loader=yaml.SafeLoader), yaml.safe_load(text), new, text)
        # From the last to the first, so the places before stay right; added keys share one place and keep their order.
        for _, (start, end, said) in sorted(enumerate(edits), key=lambda e: (e[1][0], e[0]), reverse=True):
            out = out[:start] + said + out[end:]
        if yaml.safe_load(out) == new:
            return out
    except (yaml.YAMLError, KeyError, AttributeError):
        pass
    return yaml.safe_dump(new, sort_keys=False, allow_unicode=True, width=120)
