"""Manual edits without the model (no API tokens).

`extract(code)` finds the literal values in a scene that a user may want to adjust: texts,
formulas, colours, sizes and timings. `apply(code, changes)` writes new values back. Positions come
from the AST, and only the literal's own characters are replaced (or a `run_time=` is inserted),
so every other byte of the code stays identical and the model can keep editing it afterwards.
"""
from __future__ import annotations

import ast
import hashlib
import math
import re

TEXT_CLASSES = {"Text": "Szöveg", "MarkupText": "Szöveg", "Paragraph": "Bekezdés", "Title": "Cím",
                "BulletedList": "Felsorolás"}
FORMULA_CLASSES = {"MathTex": "Képlet", "SingleStringMathTex": "Képlet", "Tex": "LaTeX-szöveg"}
COLOR_KWARGS = {"color": "szín", "fill_color": "kitöltés", "stroke_color": "vonal", "dot_color": "pont"}
COLOR_METHODS = {"set_color": 0, "set_fill": 0, "set_stroke": 0, "set_color_by_tex": 1}
# name: (label, step, min, max)
NUMBER_KWARGS = {
    "font_size": ("betűméret", 1, 6, 200),
    "stroke_width": ("vonalvastagság", 0.5, 0, 40),
    "stroke_opacity": ("vonal fedése", 0.05, 0, 1),
    "buff": ("távolság", 0.05, 0, 5),
    "radius": ("sugár", 0.05, 0.01, 10),
    "width": ("szélesség", 0.1, 0.05, 20),
    "height": ("magasság", 0.1, 0.05, 20),
    "corner_radius": ("sarkok lekerekítése", 0.05, 0, 5),
    "tip_length": ("nyílhegy hossza", 0.05, 0.05, 2),
    "fill_opacity": ("kitöltés fedése", 0.05, 0, 1),
    "opacity": ("fedés", 0.05, 0, 1),
}
SCALE = ("nagyítás", 0.05, 0.05, 10)
OPACITY = ("fedés", 0.05, 0, 1)
DURATION = (0.05, 0, 120)   # step, min, max (seconds)

# Manim CE's named colours (manim.utils.color.manim_colors), so the editor can show them.
_SHADES = {
    "BLUE": ("#C7E9F1", "#9CDCEB", "#58C4DD", "#29ABCA", "#236B8E"),
    "TEAL": ("#ACEAD7", "#76DDC0", "#5CD0B3", "#55C1A7", "#49A88F"),
    "GREEN": ("#C9E2AE", "#A6CF8C", "#83C167", "#77B05D", "#699C52"),
    "YELLOW": ("#FFF1B6", "#FFEA94", "#F7D96F", "#F4D345", "#E8C11C"),
    "GOLD": ("#F7C797", "#F9B775", "#F0AC5F", "#E1A158", "#C78D46"),
    "RED": ("#F7A1A3", "#FF8080", "#FC6255", "#E65A4C", "#CF5044"),
    "MAROON": ("#ECABC1", "#EC92AB", "#C55F73", "#A24D61", "#94424F"),
    "PURPLE": ("#CAA3E8", "#B189C6", "#9A72AC", "#715582", "#644172"),
    "GRAY": ("#DDDDDD", "#BBBBBB", "#888888", "#444444", "#222222"),
}
MANIM_COLORS = {"WHITE": "#FFFFFF", "BLACK": "#000000", "PINK": "#D147BD", "LIGHT_PINK": "#DC75CD",
                "ORANGE": "#FF862F", "LIGHT_BROWN": "#CD853F", "DARK_BROWN": "#8B4513",
                "GRAY_BROWN": "#736357", "GREY_BROWN": "#736357", "PURE_RED": "#FF0000",
                "PURE_GREEN": "#00FF00", "PURE_BLUE": "#0000FF", "LIGHT_GRAY": "#BBBBBB",
                "LIGHTER_GRAY": "#DDDDDD", "DARK_GRAY": "#444444", "DARKER_GRAY": "#222222"}
for _name, _vals in _SHADES.items():
    for _letter, _hex in zip("ABCDE", _vals):
        MANIM_COLORS[f"{_name}_{_letter}"] = _hex
    MANIM_COLORS[_name] = _vals[2]
for _k in [k for k in MANIM_COLORS if "GRAY" in k]:
    MANIM_COLORS[_k.replace("GRAY", "GREY")] = MANIM_COLORS[_k]

_HEX = re.compile(r"^#?([0-9a-fA-F]{6})$")
_HEX_STRICT = re.compile(r"^#[0-9a-fA-F]{6}$")

# Plain Hungarian names for the objects a scene creates, so the editor can say "Kör" instead of
# "line 42". Classes and Axes methods; anything else falls back to its variable name.
OBJECT_NAMES = {
    "Text": "Szöveg", "MarkupText": "Szöveg", "Paragraph": "Bekezdés", "Title": "Cím",
    "BulletedList": "Felsorolás", "MathTex": "Képlet", "SingleStringMathTex": "Képlet", "Tex": "Szöveg",
    "Circle": "Kör", "Dot": "Pont", "Dot3D": "Pont", "SmallDot": "Kis pont", "LabeledDot": "Pont felirattal",
    "Line": "Szakasz", "DashedLine": "Szaggatott vonal", "Arrow": "Nyíl", "Vector": "Vektor",
    "DoubleArrow": "Kétirányú nyíl", "CurvedArrow": "Ívelt nyíl", "CurvedDoubleArrow": "Ívelt nyíl",
    "TangentLine": "Érintő", "Elbow": "Derékszög jel", "Underline": "Aláhúzás",
    "Square": "Négyzet", "Rectangle": "Téglalap", "RoundedRectangle": "Lekerekített téglalap",
    "Polygon": "Sokszög", "Polygram": "Sokszög", "Triangle": "Háromszög", "RegularPolygon": "Szabályos sokszög",
    "Star": "Csillag", "Ellipse": "Ellipszis", "Arc": "Körív", "ArcBetweenPoints": "Körív",
    "Sector": "Körcikk", "AnnularSector": "Körgyűrűcikk", "Annulus": "Körgyűrű",
    "Angle": "Szögjel", "RightAngle": "Derékszög jel", "Cross": "Áthúzás",
    "Axes": "Koordináta-rendszer", "ThreeDAxes": "Koordináta-rendszer", "NumberPlane": "Koordináta-rács",
    "ComplexPlane": "Komplex számsík", "PolarPlane": "Polárkoordináta-rács", "NumberLine": "Számegyenes",
    "UnitInterval": "Számegyenes", "FunctionGraph": "Függvénygrafikon", "ParametricFunction": "Görbe",
    "ImplicitFunction": "Görbe", "Brace": "Kapcsos zárójel", "BraceLabel": "Kapcsos zárójel felirattal",
    "BraceBetweenPoints": "Kapcsos zárójel", "SurroundingRectangle": "Keret", "BackgroundRectangle": "Háttérsáv",
    "DecimalNumber": "Számkijelző", "Integer": "Egész szám kijelző", "Variable": "Változó kijelzője",
    "ValueTracker": "Értékkövető", "VGroup": "Csoport", "Group": "Csoport", "Table": "Táblázat",
    "MathTable": "Táblázat", "Matrix": "Mátrix", "BarChart": "Oszlopdiagram", "Sphere": "Gömb",
    "Cube": "Kocka", "Prism": "Hasáb", "Cone": "Kúp", "Cylinder": "Henger", "Surface": "Felület",
    "DashedVMobject": "Szaggatott vonal", "TracedPath": "Nyomvonal", "Square3D": "Négyzet",
    # Axes / NumberPlane methods that create objects
    "plot": "Függvénygrafikon", "plot_parametric_curve": "Görbe", "plot_polar_graph": "Görbe",
    "plot_implicit_curve": "Görbe", "plot_line_graph": "Vonaldiagram", "get_graph_label": "Grafikon felirata",
    "get_area": "Terület", "get_riemann_rectangles": "Téglalapok (Riemann-összeg)",
    "get_vertical_line": "Függőleges segédvonal", "get_horizontal_line": "Vízszintes segédvonal",
    "get_lines_to_point": "Segédvonalak", "get_secant_slope_group": "Szelő", "get_axis_labels": "Tengelyfeliratok",
    "get_x_axis_label": "x tengely felirata", "get_y_axis_label": "y tengely felirata", "get_T_label": "Jelölés",
    "add_coordinates": "Tengelyszámok", "get_axes": "Tengelyek", "get_x_axis": "x tengely", "get_y_axis": "y tengely",
    "copy": None,   # x.copy() is described as x
}
ANIMATIONS = {
    "Create": "Kirajzolás", "Write": "Kiírás", "AddTextLetterByLetter": "Kiírás", "DrawBorderThenFill": "Kirajzolás",
    "FadeIn": "Megjelenés", "FadeOut": "Eltűnés", "GrowFromCenter": "Kinövés", "GrowFromPoint": "Kinövés",
    "GrowFromEdge": "Kinövés", "GrowArrow": "Nyíl kinövése", "SpinInFromNothing": "Bepörgés",
    "Transform": "Átalakítás", "ReplacementTransform": "Átalakítás", "TransformFromCopy": "Átalakítás másolatból",
    "TransformMatchingTex": "Képlet átalakítása", "TransformMatchingShapes": "Átalakítás", "FadeTransform": "Átúsztatás",
    "Indicate": "Kiemelés", "Circumscribe": "Körberajzolás", "Flash": "Felvillanás", "Wiggle": "Rezgés",
    "FocusOn": "Ráközelítés", "ShowPassingFlash": "Fényvillanás", "ApplyWave": "Hullámzás",
    "MoveAlongPath": "Mozgás pályán", "Rotate": "Forgatás", "Rotating": "Forgatás", "MoveToTarget": "Mozgatás",
    "Uncreate": "Visszatörlés", "Unwrite": "Kitörlés", "ShrinkToCenter": "Összezsugorodás", "Restore": "Visszaállítás",
    "AnimationGroup": "Együtt", "LaggedStart": "Egymás után", "Succession": "Sorban", "Wait": "Szünet",
    "ChangeDecimalToValue": "Számláló", "Homotopy": "Torzítás", "ApplyMethod": "Változtatás",
}
COLOR_HOLDERS = {"ManimColor", "from_hex"}   # ManimColor("#...") is one colour item, not two


class TweakError(Exception):
    """A change that cannot be applied (code changed meanwhile, bad value)."""


def code_hash(code: str) -> str:
    return hashlib.sha1(code.encode("utf-8")).hexdigest()[:12]


class _Source:
    """Converts AST positions (line, UTF-8 byte column) into indexes of the str."""

    def __init__(self, code: str):
        self.lines = re.findall(r"[^\n]*\n|[^\n]+$", code)
        self.starts = [0]
        for line in self.lines:
            self.starts.append(self.starts[-1] + len(line))

    def idx(self, lineno: int, col: int) -> int:
        line = self.lines[lineno - 1] if lineno - 1 < len(self.lines) else ""
        return self.starts[lineno - 1] + len(line.encode("utf-8")[:col].decode("utf-8", "ignore"))

    def span(self, node: ast.AST) -> tuple[int, int]:
        return self.idx(node.lineno, node.col_offset), self.idx(node.end_lineno, node.end_col_offset)


def _call_name(node: ast.Call) -> str | None:
    f = node.func
    if isinstance(f, ast.Name):
        return f.id
    if isinstance(f, ast.Attribute):
        return f.attr
    return None


def _number(node: ast.AST) -> float | None:
    if isinstance(node, ast.Constant) and type(node.value) in (int, float):
        return float(node.value)
    if isinstance(node, ast.UnaryOp) and isinstance(node.op, (ast.USub, ast.UAdd)):
        v = _number(node.operand)
        return None if v is None else (-v if isinstance(node.op, ast.USub) else v)
    return None


def _color(node: ast.AST) -> tuple[str, str] | None:
    """(hex, style) of a literal colour, style = 'name' | 'str' | 'call'."""
    if isinstance(node, ast.Name) and node.id in MANIM_COLORS:
        return MANIM_COLORS[node.id], "name"
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        m = _HEX.match(node.value)
        return ("#" + m.group(1).upper(), "str") if m else None
    if isinstance(node, ast.Call) and _call_name(node) in ("ManimColor", "from_hex") and node.args:
        inner = _color(node.args[0])
        return (inner[0], "call") if inner else None
    return None


def _short(text: str, n: int = 60) -> str:
    text = " ".join(text.split())
    return text if len(text) <= n else text[: n - 1] + "…"


# Translates common English/snake_case variable tokens into plain Hungarian for readable labels.
VAR_WORDS = {
    "title": "Cím", "subtitle": "Alcím", "heading": "Fejléc", "header": "Fejléc", "footer": "Lábléc",
    "caption": "Felirat", "cap": "Felirat", "text": "Szöveg", "txt": "Szöveg", "note": "Megjegyzés",
    "label": "Címke", "lbl": "Címke", "labels": "Címkék", "lbls": "Címkék",
    "eq": "Képlet", "eqn": "Képlet", "formula": "Képlet", "expr": "Kifejezés",
    "result": "Eredmény", "ans": "Eredmény", "answer": "Eredmény", "solution": "Megoldás",
    "summary": "Összegzés", "conclusion": "Összegzés", "recap": "Összegzés", "intro": "Bevezető",
    "step": "Lépés", "proof": "Bizonyítás", "def": "Definíció", "theorem": "Tétel",
    "axes": "Koordináta-rendszer", "ax": "Tengelyek", "axis": "Tengely", "plane": "Számsík", "grid": "Rács",
    "graph": "Grafikon", "curve": "Görbe", "func": "Függvény", "fn": "Függvény", "plot": "Grafikon",
    "tangent": "Érintő", "secant": "Szelő", "slope": "Meredekség", "deriv": "Derivált", "integral": "Integrál",
    "area": "Terület", "rects": "Téglalapok", "riemann": "Riemann-összeg", "shade": "Kitöltés",
    "dot": "Pont", "point": "Pont", "pt": "Pont", "pts": "Pontok", "origin": "Origó", "center": "Középpont",
    "line": "Vonal", "seg": "Szakasz", "segment": "Szakasz", "dashed": "Szaggatott", "hline": "Vízszintes vonal",
    "vline": "Függőleges vonal", "guide": "Segédvonal", "helper": "Segédvonal",
    "arrow": "Nyíl", "arr": "Nyíl", "vec": "Vektor", "vector": "Vektor",
    "circle": "Kör", "circ": "Kör", "arc": "Körív", "angle": "Szög", "ang": "Szög", "radius": "Sugár",
    "square": "Négyzet", "sq": "Négyzet", "rect": "Téglalap", "box": "Keret", "frame": "Keret",
    "tri": "Háromszög", "triangle": "Háromszög", "poly": "Sokszög", "polygon": "Sokszög",
    "side": "Oldal", "base": "Alap", "height": "Magasság", "width": "Szélesség",
    "hyp": "Átfogó", "hypotenuse": "Átfogó", "leg": "Befogó",
    "brace": "Kapcsos zárójel", "group": "Csoport", "grp": "Csoport", "vg": "Csoport",
    "highlight": "Kiemelés", "hl": "Kiemelés", "focus": "Kiemelés", "accent": "Kiemelés",
    "main": "Fő", "primary": "Fő", "sec": "Másodlagos", "secondary": "Másodlagos",
    "bg": "Háttér", "background": "Háttér", "color": "szín", "col": "szín",
    "left": "bal", "right": "jobb", "top": "felső", "bottom": "alsó", "upper": "felső", "lower": "alsó",
    "first": "1.", "second": "2.", "third": "3.", "final": "végső", "new": "új", "old": "régi",
    "bar": "Oszlop", "bars": "Oszlopok", "table": "Táblázat", "matrix": "Mátrix", "num": "Szám", "val": "Érték",
}
EDGE_NAMES = {
    "UP": "felső", "DOWN": "alsó", "LEFT": "bal", "RIGHT": "jobb",
    "UL": "bal felső", "UR": "jobb felső", "DL": "bal alsó", "DR": "jobb alsó",
}
WRAPPER_CLASSES = {
    "SurroundingRectangle": "Keret", "BackgroundRectangle": "Háttérsáv",
    "Brace": "Kapcsos zárójel", "BraceLabel": "Kapcsos zárójel",
    "Underline": "Aláhúzás", "Cross": "Áthúzás",
}


def _humanize_var(name: str) -> str:
    """Turns 'tangent_line_2' or 'eqStep1' into a clean Hungarian label like 'Érintő vonal 2'."""
    name = name.removeprefix("self.").strip("_")
    if not name or re.fullmatch(r"[a-z]\d?", name):
        return name
    # split snake_case and camelCase
    raw = re.sub(r"([a-z])([A-Z])", r"\1_\2", name)
    raw = re.sub(r"([a-zA-Z])(\d+)", r"\1_\2", raw)
    tokens = [t for t in raw.split("_") if t]
    out: list[str] = []
    for tok in tokens:
        low = tok.lower()
        if low in VAR_WORDS:
            w = VAR_WORDS[low]
            out.append(w.lower() if out and w[0].isupper() and not w.endswith(".") else w)
        elif tok.isdigit():
            if out:
                out[-1] = f"{out[-1]} {tok}"
            else:
                out.append(f"{tok}.")
        else:
            out.append(tok)
    res = " ".join(out).strip()
    return res[:1].upper() + res[1:] if res else name


class _Extractor:
    def __init__(self, code: str):
        self.code = code
        self.src = _Source(code)
        self.tree = ast.parse(code)
        self.parents: dict[ast.AST, ast.AST] = {}
        for node in ast.walk(self.tree):
            for child in ast.iter_child_nodes(node):
                self.parents[child] = node
        self.items: list[dict] = []
        self._comments: dict[int, str] = {}
        for i, raw in enumerate(self.src.lines, 1):
            m = re.search(r"#\s*(.+)$", raw)
            if m:
                txt = m.group(1).strip(" -–—=#")
                if len(txt) >= 3 and not txt.startswith(("noqa", "type:", "pylint")):
                    self._comments[i] = _short(txt, 46)
        self._sections: list[tuple[int, str]] = []
        self._var_uses_desc: dict[str, list[str]] = {}
        self._last_play_by_line: dict[int, str] = {}

    def seg(self, node: ast.AST) -> str:
        a, b = self.src.span(node)
        return self.code[a:b]

    def section_at(self, line: int) -> str:
        name = ""
        for ln, sec in self._sections:
            if ln <= line:
                name = sec
            else:
                break
        return name

    def comment_for(self, line: int) -> str:
        if line in self._comments:
            return self._comments[line]
        # Only use an immediately preceding comment line if it is a standalone comment
        for prev in (line - 1, line - 2):
            if prev >= 1 and prev in self._comments and self.src.lines[prev - 1].lstrip().startswith("#"):
                return self._comments[prev]
            if prev >= 1 and self.src.lines[prev - 1].strip():
                break
        return ""

    def owner(self, node: ast.AST) -> str:
        """The variable the expression ends up in (`title = Text(...)...`), or the statement itself."""
        n = node
        while n in self.parents:
            p = self.parents[n]
            if isinstance(p, (ast.Assign, ast.AnnAssign)):
                target = p.targets[0] if isinstance(p, ast.Assign) else p.target
                return _short(self.seg(target), 30)
            if isinstance(p, ast.stmt):
                return _short(self.seg(p).splitlines()[0], 50)
            n = p
        return ""

    def add(self, kind: str, node: ast.AST, value, label: str, *, fmt: str, start: int | None = None,
            end: int | None = None, group: str | None = None, **extra) -> None:
        if start is None:
            start, end = self.src.span(node)
        sec = self.section_at(node.lineno)
        if sec and "section" not in extra:
            extra["section"] = sec
        self.items.append({
            "id": f"{kind}:{node.lineno}:{node.col_offset}:{len(self.items)}",
            "kind": kind, "line": node.lineno, "label": label, "context": self.owner(node),
            "value": value, "group": group, "_start": start, "_end": end, "_fmt": fmt, **extra})

    def run(self) -> list[dict]:
        self.assigns: dict[str, list[tuple[int, ast.AST]]] = {}
        self.loads: dict[str, int] = {}
        play_wait_calls: list[tuple[int, str, ast.Call]] = []
        for node in ast.walk(self.tree):
            if isinstance(node, (ast.Assign, ast.AnnAssign)) and node.value is not None:
                for target in (node.targets if isinstance(node, ast.Assign) else [node.target]):
                    key = self.key(target)
                    if key:
                        self.assigns.setdefault(key, []).append((node.lineno, node.value))
            elif isinstance(node, ast.Name) and isinstance(node.ctx, ast.Load):
                self.loads[node.id] = self.loads.get(node.id, 0) + 1
            elif isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute):
                attr = node.func.attr
                if attr == "next_section" and node.args and isinstance(node.args[0], ast.Constant) and isinstance(node.args[0].value, str):
                    self._sections.append((node.lineno, _short(node.args[0].value, 44)))
                elif attr in ("play", "wait"):
                    play_wait_calls.append((node.lineno, attr, node))
        self._sections.sort(key=lambda x: x[0])
        play_wait_calls.sort(key=lambda x: x[0])
        last_play = ""
        for ln, attr, node in play_wait_calls:
            if attr == "play":
                desc = _short("; ".join(filter(None, (self.animation(a) for a in node.args))), 64)
                if desc:
                    last_play = desc
            elif attr == "wait" and last_play:
                self._last_play_by_line[ln] = last_play
        # Track what objects reference each top-level/color variable for clearer variable labels
        for node in ast.walk(self.tree):
            if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Load) and node.id in self.assigns:
                p = self.parents.get(node)
                if isinstance(p, ast.keyword) and p.arg in COLOR_KWARGS:
                    parent_call = self.parents.get(p)
                    if isinstance(parent_call, ast.Call):
                        d = self.describe(parent_call, node.lineno)
                        if d and d not in self._var_uses_desc.setdefault(node.id, []):
                            self._var_uses_desc[node.id].append(d)
        for node in ast.walk(self.tree):
            if isinstance(node, ast.Call):
                self.call(node)
            self.color(node)
        self.items.sort(key=lambda i: (i["_start"], i["_end"]))
        return self.items

    # --- plain names for objects -----------------------------------------------
    def key(self, target: ast.AST) -> str | None:
        """Variable key of an assignment target or a use: "circle", "self.title"."""
        if isinstance(target, ast.Name):
            return target.id
        if isinstance(target, ast.Attribute) and isinstance(target.value, ast.Name) and target.value.id == "self":
            return "self." + target.attr
        return None

    def assigned(self, key: str, line: int) -> ast.AST | None:
        found = self.assigns.get(key) or []
        before = [v for ln, v in found if ln <= line]
        return (before[-1] if before else found[0][1]) if found else None

    def _edge_hint(self, node: ast.AST) -> str:
        """If node is wrapped in .to_edge(UP) / .to_corner(UL), returns 'Felső' / 'Bal felső' etc."""
        n = node
        for _ in range(5):
            p = self.parents.get(n)
            if isinstance(p, ast.Attribute) and p.attr in ("to_edge", "to_corner"):
                call = self.parents.get(p)
                if isinstance(call, ast.Call) and call.args and isinstance(call.args[0], ast.Name):
                    e = EDGE_NAMES.get(call.args[0].id)
                    if e:
                        return e
            if p is None or isinstance(p, ast.stmt):
                break
            n = p
        return ""

    def describe(self, node: ast.AST, line: int | None = None, depth: int = 0) -> str:
        """Hungarian name of the object an expression stands for, e.g. 'Kör – Érintő',
        'Cím: „A derivált”', 'Keret → Képlet: „a^2+b^2”'. Empty when unknown."""
        if depth > 6 or node is None:
            return ""
        line = line or getattr(node, "lineno", 0)
        key = self.key(node)
        if key:
            value = self.assigned(key, line)
            inner = self.describe(value, line, depth + 1) if value is not None else ""
            hvar = _humanize_var(key)
            if inner:
                if hvar and hvar.lower() not in inner.lower() and len(hvar) > 1:
                    # Avoid redundant "Képlet: „x” (Képlet)" when humanized var is same generic word
                    first_word = inner.split(":")[0].split("–")[0].strip().lower()
                    if hvar.lower() != first_word:
                        return f"{inner} ({hvar})"
                return inner
            return hvar or key.removeprefix("self.")
        if isinstance(node, ast.Subscript):
            base = self.describe(node.value, line, depth + 1)
            idx = _number(node.slice)
            part = f"{int(idx) + 1}. része" if idx is not None and idx >= 0 else "része"
            return f"{base} – {part}" if base else ""
        if isinstance(node, ast.Call):
            name = _call_name(node)
            if name in WRAPPER_CLASSES:
                wlabel = WRAPPER_CLASSES[name]
                target = self.describe(node.args[0], line, depth + 1) if node.args else ""
                return f"{wlabel} → {target}" if target else wlabel
            if name in ("VGroup", "Group") and node.args:
                kids = [self.describe(a, line, depth + 1) for a in node.args[:2] if not isinstance(a, ast.Starred)]
                kids = [k for k in kids if k]
                if kids:
                    more = ", …" if len(node.args) > 2 else ""
                    return f"Csoport ({', '.join(kids)}{more})"
                return "Csoport"
            if name in OBJECT_NAMES:
                label = OBJECT_NAMES[name]
                if label is None:   # .copy()
                    return self.describe(node.func.value, line, depth + 1) if isinstance(node.func, ast.Attribute) else ""
                if name in TEXT_CLASSES or name in FORMULA_CLASSES:
                    text = "".join(a.value for a in node.args if isinstance(a, ast.Constant) and isinstance(a.value, str))
                    if text.strip():
                        return f"{label}: „{_short(text, 38)}”"
                if name in ("plot", "FunctionGraph") and node.args and isinstance(node.args[0], ast.Lambda):
                    return f"{label}: {_short(self.seg(node.args[0].body), 30)}"
                return label
            if isinstance(node.func, ast.Attribute):   # Text(...).to_edge(UP), circle.copy().shift(...)
                return self.describe(node.func.value, line, depth + 1)
        if isinstance(node, ast.Attribute):
            return self.describe(node.value, line, depth + 1)
        return ""

    def holder(self, node: ast.AST) -> tuple[str, str]:
        """For a value inside a call: (what it sets, which object), e.g. ('kitöltés', 'Kör (Érintő)')."""
        child, parent = node, self.parents.get(node)
        prop = ""
        while parent is not None and not isinstance(parent, ast.stmt):
            if isinstance(parent, ast.keyword) and not prop:
                arg = parent.arg or ""
                prop = COLOR_KWARGS.get(arg) or NUMBER_KWARGS.get(arg, (None,))[0] or \
                    ("kitöltés" if "fill" in arg else "vonal" if "stroke" in arg else "szín" if "color" in arg else arg)
            if isinstance(parent, ast.Call) and _call_name(parent) not in COLOR_HOLDERS:
                name = _call_name(parent)
                if isinstance(parent.func, ast.Attribute) and name in COLOR_METHODS | {"scale": 0, "set_opacity": 0}:
                    prop = prop or {"set_fill": "kitöltés", "set_stroke": "vonal", "scale": "nagyítás",
                                    "set_opacity": "fedés"}.get(name, "szín")
                    if name == "set_color_by_tex" and parent.args and isinstance(parent.args[0], ast.Constant):
                        prop = f"„{_short(str(parent.args[0].value), 16)}” színe"
                    return prop, self.describe(parent.func.value)
                # Layout positioning methods: clarify what buff= actually spaces apart
                if isinstance(parent.func, ast.Attribute) and prop == "távolság":
                    if name == "next_to" and parent.args:
                        ref = self.describe(parent.args[0], parent.lineno)
                        prop = f"távolság ettől: {ref}" if ref else "távolság a szomszédtól"
                    elif name == "to_edge":
                        edge = EDGE_NAMES.get(parent.args[0].id, "") if parent.args and isinstance(parent.args[0], ast.Name) else ""
                        prop = f"{edge} margó" if edge else "margó a szélétől"
                    elif name == "to_corner":
                        prop = "sarokmargó"
                    elif name == "arrange":
                        prop = "elemek közötti térköz"
                if name in ("interpolate_color", "average_color"):
                    prop = prop or "színkeverék"
                    child, parent = parent, self.parents.get(parent)
                    continue
                obj, own = self.describe(parent), self.owner(parent)
                if own and re.fullmatch(r"[\w.]+", own):
                    hvar = _humanize_var(own)
                    if hvar and hvar.lower() not in obj.lower():
                        first_word = obj.split(":")[0].split("–")[0].strip().lower() if obj else ""
                        if hvar.lower() != first_word:
                            obj = f"{obj} ({hvar})" if obj else hvar
                if not obj:
                    obj = self.comment_for(parent.lineno)
                return prop, obj
            child, parent = parent, self.parents.get(parent)
        if isinstance(parent, (ast.Assign, ast.AnnAssign)):
            target = parent.targets[0] if isinstance(parent, ast.Assign) else parent.target
            key = self.key(target)
            if key:
                raw_var = key.removeprefix("self.")
                hvar = _humanize_var(key)
                uses = self.loads.get(raw_var, 0) if not key.startswith("self.") else 0
                used_by = self._var_uses_desc.get(raw_var) or []
                if used_by:
                    who = ", ".join(used_by[:2]) + ("…" if len(used_by) > 2 else "")
                    return prop or "színváltozó", f"{hvar} – használja: {who}"
                return prop or "színváltozó", f"{hvar}" + (f" ({uses} helyen használva)" if uses > 1 else "")
        return prop, self.comment_for(getattr(node, "lineno", 0))

    def color(self, node: ast.AST) -> None:
        """Any colour written in the code: color=BLUE, set_fill(RED), MAIN = ManimColor("#58C4DD"),
        colors=[BLUE, GREEN], interpolate_color(BLUE, RED, .5) ..."""
        parent = self.parents.get(node)
        if isinstance(parent, ast.Call) and _call_name(parent) in COLOR_HOLDERS and node is not parent.func:
            return   # the ManimColor(...) call around it is the item
        if isinstance(node, ast.Name):
            if not isinstance(node.ctx, ast.Load) or node.id not in MANIM_COLORS:
                return
        elif isinstance(node, ast.Constant):
            if not (isinstance(node.value, str) and _HEX_STRICT.match(node.value)):
                return
            if isinstance(parent, ast.Call) and (_call_name(parent) in TEXT_CLASSES or _call_name(parent) in FORMULA_CLASSES):
                return
        elif not (isinstance(node, ast.Call) and _call_name(node) in COLOR_HOLDERS):
            return
        c = _color(node)
        if not c:
            return
        prop, obj = self.holder(node)
        self.add("color", node, c[0], prop or "szín", fmt="color_" + c[1], object=obj)

    def call(self, node: ast.Call) -> None:
        name = _call_name(node)
        method = isinstance(node.func, ast.Attribute)
        group = f"g{node.lineno}:{node.col_offset}"

        # texts and formulas: every string literal among the positional arguments
        if name in TEXT_CLASSES or name in FORMULA_CLASSES:
            strings = [a for a in node.args if isinstance(a, ast.Constant) and isinstance(a.value, str)]
            kind = "text" if name in TEXT_CLASSES else "formula"
            label = TEXT_CLASSES.get(name) or FORMULA_CLASSES[name]
            owner = self.owner(node)
            role = _humanize_var(owner) if owner and re.fullmatch(r"[\w.]+", owner) else ""
            edge = self._edge_hint(node)
            comment = self.comment_for(node.lineno)
            # Pick the most informative non-redundant object name for the user
            if role and role.lower() != label.lower():
                obj = f"{role}" if label.lower() in role.lower() else f"{role} ({label.lower()})"
            elif edge:
                obj = f"{edge.capitalize()} {label.lower()}"
            elif comment:
                obj = f"{comment} ({label.lower()})"
            else:
                obj = label
            for i, a in enumerate(strings):
                part = f" ({i + 1}/{len(strings)}. rész)" if len(strings) > 1 and kind == "formula" else ""
                self.add(kind, a, a.value, label + part, fmt="tex" if kind == "formula" else "str",
                         group=group if len(strings) > 1 else None, object=obj)

        # sizes
        for kw in node.keywords:
            if kw.arg in NUMBER_KWARGS and _number(kw.value) is not None:
                base_label, step, lo, hi = NUMBER_KWARGS[kw.arg]
                prop, obj = self.holder(kw.value)
                self.add("number", kw.value, _number(kw.value), prop or base_label, fmt="num", step=step, min=lo, max=hi,
                         object=obj)
        if method and name == "scale" and node.args and _number(node.args[0]) is not None:
            label, step, lo, hi = SCALE
            self.add("number", node.args[0], _number(node.args[0]), label, fmt="num", step=step, min=lo, max=hi,
                     object=self.describe(node.func.value))
        if method and name == "set_opacity" and node.args and _number(node.args[0]) is not None:
            label, step, lo, hi = OPACITY
            self.add("number", node.args[0], _number(node.args[0]), label, fmt="num", step=step, min=lo, max=hi,
                     object=self.describe(node.func.value))

        # timing: self.play(..., run_time=x) and self.wait(x)
        if method and name in ("play", "wait"):
            self.timing(node, name)

    def timing(self, node: ast.Call, name: str) -> None:
        step, lo, hi = DURATION
        key = "run_time" if name == "play" else "duration"
        if name == "play":
            label = _short(", ".join(self.seg(a) for a in node.args), 70) or "animáció"
            obj = _short("; ".join(filter(None, (self.animation(a) for a in node.args))), 90)
            if not obj:
                obj = self.comment_for(node.lineno) or "Animációs lépés"
        else:
            prev = self._last_play_by_line.get(node.lineno)
            cmt = self.comment_for(node.lineno)
            label = "kivárás"
            obj = f"Szünet ezután: {prev}" if prev else (f"Szünet – {cmt}" if cmt else "Szünet")
        literal = next((kw.value for kw in node.keywords if kw.arg == key), None)
        if literal is None and name == "wait" and node.args:
            literal = node.args[0]
        if literal is not None:
            v = _number(literal)
            if v is not None:
                a, b = self.src.span(literal)
                self.add("duration", node, v, label, fmt="num", start=a, end=b, step=step, min=lo, max=hi,
                         action=name, object=obj)
            return
        if any(kw.arg in (None, key) for kw in node.keywords):   # **kwargs or a non-literal value
            return
        # no duration given: inserting one is allowed
        last = (node.args + node.keywords)[-1] if (node.args or node.keywords) else None
        if last is not None:
            pos = self.src.idx(last.end_lineno, last.end_col_offset)
            fmt = "insert_kw:" + key
        else:
            pos = self.src.idx(node.end_lineno, node.end_col_offset) - 1   # just before ")"
            fmt = "insert_arg"
        self.add("duration", node, None, label, fmt=fmt, start=pos, end=pos, step=step, min=lo, max=hi,
                 action=name, object=obj)

    def animation(self, node: ast.AST) -> str:
        """'Kirajzolás: Kör (circle)' for Create(circle); 'Változtatás: Pont (dot)' for dot.animate...."""
        if isinstance(node, ast.Starred):
            return "Több animáció"
        if isinstance(node, ast.Call):
            name = _call_name(node)
            if name in ANIMATIONS:
                if name in ("AnimationGroup", "LaggedStart", "Succession"):
                    parts = [self.animation(a) for a in node.args[:3]]
                    return ", ".join(filter(None, parts)) or ANIMATIONS[name]
                target = self.describe(node.args[0]) if node.args else ""
                if name in ("Transform", "ReplacementTransform", "TransformMatchingTex", "FadeTransform",
                            "TransformMatchingShapes", "TransformFromCopy") and len(node.args) > 1:
                    to = self.describe(node.args[1])
                    return f"{ANIMATIONS[name]}: {target or '?'} → {to or '?'}"
                return f"{ANIMATIONS[name]}: {target}" if target else ANIMATIONS[name]
            # x.animate.shift(...) chains
            f = node.func
            while isinstance(f, (ast.Attribute, ast.Call)):
                if isinstance(f, ast.Attribute) and f.attr == "animate":
                    target = self.describe(f.value)
                    return f"Változtatás: {target}" if target else "Változtatás"
                f = f.func if isinstance(f, ast.Call) else f.value
            if name in ("set_value", "increment_value"):
                return "Értékváltozás"
        return ""


def _items(code: str) -> list[dict]:
    return _Extractor(code).run()


def extract(code: str, timeline: list[dict] | None = None) -> dict:
    """Editable values of a scene, for the UI (private `_` keys removed)."""
    try:
        items = _items(code)
    except SyntaxError as e:
        return {"hash": code_hash(code), "items": [], "error": f"A kód most nem értelmezhető ({e.msg}, {e.lineno}. sor)."}
    out = []
    for it in items:
        pub = {k: v for k, v in it.items() if not k.startswith("_")}
        pub["t"], pub["actual"] = _time_of(it, timeline or [])
        out.append(pub)
    return {"hash": code_hash(code), "items": out, "error": None}


def _time_of(item: dict, timeline: list[dict]) -> tuple[float | None, float | None]:
    """When the item shows up in the video, from the render's timeline: the end of the first
    animation at or after the item's line (start of its own step for timings)."""
    entries = [e for e in timeline if e.get("line")]
    if item["kind"] == "duration":
        own = [e for e in entries if e["line"] == item["line"]]
        if not own:
            return None, None
        first = min(own, key=lambda e: e["start"])
        return round(first["start"], 2), round(first["duration"], 2)
    later = [e for e in entries if e["line"] >= item["line"]]
    if not later:
        return None, None
    first = min(later, key=lambda e: e["start"])
    return round(first["start"] + first["duration"], 2), None


def _py_str(value: str, raw: bool) -> str:
    plain = "\n" not in value and "\r" not in value and '"' not in value
    if raw and plain and not value.endswith("\\"):
        return 'r"' + value + '"'
    if not raw and plain and "\\" not in value:
        return '"' + value + '"'
    return repr(value)


def _fmt_num(v: float) -> str:
    if abs(v - round(v)) < 1e-9:
        return str(int(round(v)))
    return repr(round(v, 4))


def _render(item: dict, value) -> str | None:
    """Source text for the new value; None = leave unchanged."""
    fmt = item["_fmt"]
    if fmt in ("str", "tex"):
        if not isinstance(value, str):
            raise TweakError("Szöveget várok.")
        return _py_str(value, raw=(fmt == "tex"))
    if fmt.startswith("color_"):
        m = _HEX.match(str(value or ""))
        if not m:
            raise TweakError(f"Érvénytelen szín: {value}")
        hexv = "#" + m.group(1).upper()
        return f'"{hexv}"' if fmt == "color_str" else f'ManimColor("{hexv}")'
    if value is None or value == "":
        return None
    try:
        v = float(value)
    except (TypeError, ValueError):
        raise TweakError(f"Érvénytelen szám: {value}") from None
    if not math.isfinite(v):
        raise TweakError(f"Érvénytelen szám: {value}")
    v = min(max(v, item.get("min", -1e9)), item.get("max", 1e9))
    if item["kind"] == "duration" and item.get("action") == "play":
        v = max(v, 0.05)
    if fmt == "num":
        return _fmt_num(v)
    if fmt.startswith("insert_kw:"):
        return f", {fmt.split(':', 1)[1]}={_fmt_num(v)}"
    if fmt == "insert_arg":
        return _fmt_num(v)
    raise TweakError(f"Ismeretlen mező: {fmt}")


def apply(code: str, changes: list[dict]) -> tuple[str, list[str]]:
    """New code with the changes applied, plus one short line per change (for the model's notes)."""
    items = {it["id"]: it for it in _items(code)}
    edits = []
    for ch in changes:
        it = items.get(ch.get("id"))
        if it is None:
            raise TweakError("A kód közben megváltozott. Nyisd meg újra a szerkesztőt.")
        text = _render(it, ch.get("value"))
        if text is None:
            continue
        old = code[it["_start"]:it["_end"]]
        if text == old:
            continue
        edits.append((it["_start"], it["_end"], text, it, old))
    edits.sort(key=lambda e: (e[0], e[1]), reverse=True)
    for (s1, e1, *_), (s2, e2, *_) in zip(edits, edits[1:]):
        if e2 > s1:
            raise TweakError("Két módosítás ugyanarra a helyre esik.")
    new = code
    notes = []
    for start, end, text, it, old in edits:
        new = new[:start] + text + new[end:]
        what = f"{it['label']}" + (f" of {it['context']}" if it.get("context") else "")
        notes.append(f"line {it['line']}: {_short(what, 50)}: {_short(old or '(default)', 50)} → {_short(text.lstrip(', '), 50)}")
    ast.parse(new)   # never write code that no longer parses
    notes.reverse()
    return new, notes
