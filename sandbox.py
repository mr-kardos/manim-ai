"""Static safety check for AI-generated scene code.

This is a guard rail, not a real sandbox: it blocks the obvious ways generated
code could touch files, processes or the network. Renders additionally run in a
separate process with a stripped environment (no API key) and a timeout.
"""
from __future__ import annotations

import ast
from dataclasses import dataclass, field

ALLOWED_MODULES = {
    "manim", "numpy", "math", "random", "itertools", "functools", "collections",
    "fractions", "cmath", "statistics", "colorsys", "typing", "dataclasses",
    "copy", "operator", "enum", "string", "re", "__future__",
}

BLOCKED_NAMES = {
    # builtins that execute code, touch files or poke at internals
    "open", "exec", "eval", "compile", "__import__", "globals", "locals", "vars",
    "getattr", "setattr", "delattr", "breakpoint", "input", "memoryview", "help",
    "__builtins__", "__loader__", "__spec__",
    # names leaked by `from manim import *` that reach outside the scene
    "config", "open_file", "SceneFileWriter", "get_full_sound_file_path",
    "tempconfig",
}

# Dunder attributes that are fine (and common) in normal Python classes.
ALLOWED_DUNDER_ATTRS = {"__init__", "__name__", "__class__", "__len__", "__doc__"}

# numpy attributes that do file I/O or load native code.
BLOCKED_ATTRS = {
    "load", "loadtxt", "genfromtxt", "fromfile", "tofile", "save", "savez",
    "savez_compressed", "savetxt", "memmap", "ctypeslib", "ctypes", "DataSource",
    "add_sound", "f_globals", "f_locals", "f_back", "gi_frame", "tb_frame",
    "cr_frame",
}

SCENE_CLASS = "MainScene"


@dataclass
class CheckResult:
    ok: bool
    problems: list[str] = field(default_factory=list)

    def message(self) -> str:
        return "\n".join(f"- {p}" for p in self.problems)


def check_code(code: str) -> CheckResult:
    problems: list[str] = []
    try:
        tree = ast.parse(code)
    except SyntaxError as e:
        return CheckResult(False, [f"SyntaxError on line {e.lineno}: {e.msg}"])

    scene_classes = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                root = alias.name.split(".")[0]
                if root not in ALLOWED_MODULES:
                    problems.append(f"line {node.lineno}: import of '{alias.name}' is not allowed")
        elif isinstance(node, ast.ImportFrom):
            root = (node.module or "").split(".")[0]
            if node.level or root not in ALLOWED_MODULES:
                problems.append(f"line {node.lineno}: import from '{node.module}' is not allowed")
        elif isinstance(node, ast.Name) and node.id in BLOCKED_NAMES:
            problems.append(f"line {node.lineno}: use of '{node.id}' is not allowed")
        elif isinstance(node, ast.Attribute):
            a = node.attr
            if a.startswith("__") and a not in ALLOWED_DUNDER_ATTRS:
                problems.append(f"line {node.lineno}: attribute '{a}' is not allowed")
            elif a in BLOCKED_ATTRS:
                problems.append(f"line {node.lineno}: attribute '{a}' is not allowed")
        elif isinstance(node, ast.ClassDef) and node.name == SCENE_CLASS:
            scene_classes.append(node)

    if not scene_classes:
        problems.append(f"no class named '{SCENE_CLASS}' found; the scene class must be called {SCENE_CLASS}")
    elif len(scene_classes) > 1:
        problems.append(f"'{SCENE_CLASS}' is defined more than once")

    return CheckResult(not problems, problems)
