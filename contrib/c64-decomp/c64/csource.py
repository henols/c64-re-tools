"""
Name:        csource.py
Description: the C source helpers the checks share: functions apart (brace matching, an array's
               initializer is not a function), the control-flow statements of a function, and the
               token skeleton a function reduces to when comments and names are set apart — the thing
               select_scenarios hashes. Used by check_structure.py, noise_report.py and
               select_scenarios.py.
Phase:       3 (shared by the C8 checks).
"""
from __future__ import annotations

import re
from dataclasses import dataclass

KEYWORDS = {
    "if", "else", "for", "while", "do", "switch", "case", "default", "break", "continue",
    "return", "goto", "struct", "union", "enum", "const", "static", "void", "char", "short",
    "int", "long", "float", "double", "unsigned", "signed", "sizeof", "typedef",
}

_COMMENT = re.compile(r"/\*.*?\*/|//[^\n]*", re.S)
_CONTROL = re.compile(r"\b(if|for|while|do|switch|goto)\b")
_TOKEN = re.compile(r"0[xX][0-9a-fA-F]+|\d+|[A-Za-z_][A-Za-z0-9_]*|[^\s]")


@dataclass
class Function:
    name: str
    start_line: int
    end_line: int
    body: str  # the text from its '{' to its '}' inclusive


def _line_of(text: str, index: int) -> int:
    return text.count("\n", 0, index) + 1


def split_functions(text: str) -> dict[str, Function]:
    """The functions of a C file, by name. A function's '{' follows a ')'; the braces of arrays and
    initializers are skipped, not functions. Names repeat when a file has two of one name: the last
    wins, as the checks only need each function once."""
    functions: dict[str, Function] = {}
    i = 0
    n = len(text)
    while i < n:
        ch = text[i]
        if ch == "/" and text[i:i + 2] in ("/*", "//"):
            m = _COMMENT.match(text, i)
            i = m.end()
            continue
        if ch == "{":
            end = _match_brace(text, i)
            if end < 0:
                break
            name = _name_before_brace(text, i)
            if name is not None:
                functions[name] = Function(
                    name=name,
                    start_line=_line_of(text, i),
                    end_line=_line_of(text, end),
                    body=text[i:end + 1],
                )
            i = end + 1
            continue
        i += 1
    return functions


def _match_brace(text: str, open_index: int) -> int:
    """The index of the '}' matching the '{' at open_index, or -1."""
    depth = 0
    i = open_index
    n = len(text)
    while i < n:
        ch = text[i]
        if ch == "/" and text[i:i + 2] in ("/*", "//"):
            m = _COMMENT.match(text, i)
            i = m.end()
            continue
        if ch in "\"'":
            quote = ch
            i += 1
            while i < n and text[i] != quote:
                if text[i] == "\\":
                    i += 1
                i += 1
            i += 1
            continue
        if ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                return i
        i += 1
    return -1


def _name_before_brace(text: str, brace_index: int) -> str | None:
    """The function name before a '{', when the '{' closes a parameter list: scan left over
    whitespace and comments to a ')', then over the '(' to the identifier before it."""
    i = brace_index - 1
    while i >= 0 and (text[i].isspace() or text[i:i + 2] in ("/*", "//")):
        if text[i:i + 2] in ("/*", "//"):
            m = _COMMENT.match(text, i)
            i = m.start()
        else:
            i -= 1
    if i < 0 or text[i] != ")":
        return None
    depth = 0
    while i >= 0:
        ch = text[i]
        if ch == ")":
            depth += 1
        elif ch == "(":
            depth -= 1
            if depth == 0:
                break
        i -= 1
    if i < 0:
        return None
    j = i - 1
    while j >= 0 and (text[j].isspace() or text[j] in "_"):
        j -= 1
    end = j + 1
    start = j
    while start > 0 and (text[start - 1].isalnum() or text[start - 1] == "_"):
        start -= 1
    name = text[start:end]
    return name if name and name not in KEYWORDS else None


def control_flow(body: str) -> list[tuple[str, int]]:
    """The control-flow statements of a function: ('if'|'for'|'while'|'do'|'switch'|'goto', line)."""
    out = []
    for number, line in enumerate(body.splitlines(), 1):
        code = _COMMENT.sub("", line)
        for match in _CONTROL.finditer(code):
            out.append((match.group(1), number))
    return out


def token_skeleton(body: str) -> str:
    """The function with comments and names set apart: keywords and numbers stay, every other
    identifier becomes 'id', whitespace collapses. Two functions that differ only in names or
    comments have the same skeleton."""
    code = _COMMENT.sub(" ", body)
    out = []
    for token in _TOKEN.findall(code):
        if re.match(r"[A-Za-z_]", token):
            out.append(token if token in KEYWORDS else "id")
        else:
            out.append(token)
    return " ".join(out)