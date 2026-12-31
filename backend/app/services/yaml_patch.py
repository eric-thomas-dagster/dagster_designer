"""Change settings in a YAML file and leave every other line as it was written, so a pull request shows only the change."""
import difflib
import re
from typing import Any

import yaml


def _text(value: Any, column: int) -> str:
    """`value` as it goes after its key or dash, with further lines indented to `column`."""
    said = yaml.safe_dump(value, sort_keys=False, allow_unicode=True, width=120).rstrip()
    if said.endswith("\n..."):
        said = said[:-4]
    return said.replace("\n", "\n" + " " * column)


def _block(written: str, value: str) -> str | None:
    """`value` as a text block (after a |) laid out like `written`, so the lines that stay are the same lines. None when it can't be."""
    head = re.match(r"\|[-+]?([ \t]*(?:#[^\n]*)?)\n", written)
    first = next((x for x in written.split("\n")[1:] if x.strip()), "")
    lines = value.rstrip("\n").split("\n")
    ends = len(value) - len(value.rstrip("\n"))
    if not head or not first or ends > 1 or not lines[0].strip() or lines[0][0] in " \t":
        return None
    indent = first[: len(first) - len(first.lstrip(" "))]
    return "|" + ("" if ends else "-") + head[1] + "".join("\n" + (indent + x if x.strip() else x) for x in lines)


def _end(node: yaml.Node, text: str) -> int:
    """Where what it says ends, before any comment or empty line that comes after."""
    if isinstance(node, yaml.CollectionNode) and not node.flow_style and node.value:
        last = node.value[-1]
        return _end(last[1] if isinstance(last, tuple) else last, text)
    return node.start_mark.index + len(text[node.start_mark.index:node.end_mark.index].rstrip())


def _line_end(node: yaml.Node, text: str) -> int:
    found = text.find("\n", _end(node, text))
    return len(text) if found < 0 else found


def _gone(start: int, before: yaml.Node | None, node: yaml.Node, text: str) -> tuple[int, int, str] | None:
    """Leaves out what starts at `start` and ends with `node`, with the comments above it. None when something else is on its first line."""
    if before:
        return _line_end(before, text), _line_end(node, text), ""
    line = text.rfind("\n", 0, start) + 1
    return None if text[line:start].strip() else (line, min(_line_end(node, text) + 1, len(text)), "")


def _items(node: yaml.SequenceNode, old: list, new: list, text: str) -> list[tuple[int, int, str]] | None:
    """The edits that add, take away and move items. None when it's simpler to write the list again."""
    def name(item: Any) -> str:
        return f"id {item['id']}" if isinstance(item, dict) and item.get("id") else repr(item)

    column, start = node.start_mark.column, node.start_mark.index
    if text[start:start + 1] != "-":
        return None

    def said(item: Any) -> str:
        same = next((n for n, o in zip(node.value, old) if o == item and n.start_mark.column == column + 2), None)
        return "- " + (text[same.start_mark.index:_line_end(same, text)] if same else _text(item, column + 2))

    edits, added, gone, kept = [], [], [], 0
    for what, a, b, c, d in difflib.SequenceMatcher(None, [name(x) for x in old], [name(x) for x in new], autojunk=False).get_opcodes():
        both = min(b - a, d - c)
        kept += both
        for i, j in zip(range(a, a + both), range(c, c + both)):
            edits += _edits(node.value[i], old[i], new[j], text)
        for item in new[c + both:d]:
            at = _line_end(node.value[a + both - 1], text) if a + both else start
            added.append((at, at, "\n" + " " * column + said(item) if a + both else said(item) + "\n" + " " * column))
        for i in range(a + both, b):
            left = _gone(text.rfind("-", 0, node.value[i].start_mark.index), node.value[i - 1] if i else None, node.value[i], text)
            if left is None:
                return None
            gone.append(left)
    return edits + added + gone if kept else None


def _edits(node: yaml.Node, old: Any, new: Any, text: str, under: int | None = None) -> list[tuple[int, int, str]]:
    """`under`: how far the further lines of a text go in, when it's the value of a setting."""
    if old == new and type(old) is type(new):
        return []
    end = _end(node, text)
    column = node.start_mark.column
    if isinstance(node, yaml.MappingNode) and not node.flow_style and isinstance(new, dict) and any(k in new for k in old):
        names = {k.value: (k, v) for k, v in node.value}
        parts = [(k, *names[str(k)]) for k in old]
        out = [e for k, _, v in parts if k in new for e in _edits(v, old[k], new[k], text, column)]
        at = _line_end([v for k, _, v in parts if k in new][-1], text)
        out += [(at, at, "\n" + " " * column + _text({k: new[k]}, column)) for k in new if k not in old]
        gone = [_gone(at_key.start_mark.index, parts[i - 1][2] if i else None, v, text) for i, (k, at_key, v) in enumerate(parts) if k not in new]
        if None not in gone:
            return out + gone
    if isinstance(node, yaml.SequenceNode) and not node.flow_style and isinstance(new, list) and new and (found := _items(node, old, new, text)) is not None:
        return found
    if isinstance(node, yaml.ScalarNode) and node.style == "|" and isinstance(new, str) and (block := _block(text[node.start_mark.index:end], new)):
        return [(node.start_mark.index, end, block)]
    return [(node.start_mark.index, end, _text(new, under if under is not None and isinstance(node, yaml.ScalarNode) and isinstance(new, str) else column))]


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
