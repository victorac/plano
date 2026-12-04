"""A Plano project: a folder (usually a Git repository) of node files.

    plano.yaml            settings
    plano.canvas.json     canvas layout (node positions)
    sources/<name>.yaml   source nodes: Excel, CSV, ...
    steps/<name>.sql      SQL nodes (DuckDB); header comments declare inputs/output
    steps/<name>.py       Python nodes; module-level `inputs` / `outputs` lists
    charts/<name>.yaml    chart and table nodes
    exports/<name>.yaml   export nodes: write a table to a file (Excel, CSV, Parquet)
    templates/<name>.*    reusable nodes with {{param}} placeholders:
                          .sql, .py, .source.yaml, .chart.yaml, .export.yaml

A node made from a template is a .yaml file in its kind's folder with
`uses: templates/<file>` and `params:`; it follows later edits of the template.

Edges are data dependencies: a node that lists a table among its inputs
depends on the node that outputs it. The files are the only source of truth.
"""

import ast
import hashlib
import json
import os
import re
from dataclasses import asdict, dataclass, field
from pathlib import Path

import yaml

NODE_DIRS = {"sources": ".yaml", "steps": (".sql", ".py", ".yaml"), "charts": ".yaml", "exports": ".yaml"}
TEMPLATES = "templates"
KIND_DIR = {"source": "sources", "sql": "steps", "python": "steps", "chart": "charts", "export": "exports"}
KIND_EXT = {"sql": ".sql", "python": ".py"}  # the rest are .yaml
YAML_KINDS = ("source", "chart", "export")


def template_kind(rel: str) -> str | None:
    """The node kind a template file makes, from its name."""
    n = Path(rel).name
    for kind in YAML_KINDS:
        if n.endswith(f".{kind}.yaml"):
            return kind
    return {".sql": "sql", ".py": "python"}.get(Path(rel).suffix)


def template_name(rel: str) -> str:
    return Path(rel).name.split(".")[0]
PLACEHOLDER = re.compile(r"\{\{\s*([a-z_][a-z0-9_]*)\s*\}\}")
NAME = re.compile(r"^[a-z_][a-z0-9_]*$")


@dataclass
class Node:
    id: str            # path relative to the project, e.g. steps/clean_sales.sql
    kind: str          # source | sql | python | chart | export
    name: str
    inputs: list[str] = field(default_factory=list)
    outputs: list[str] = field(default_factory=list)
    doc: str = ""
    config: dict = field(default_factory=dict)  # sources and charts: the parsed YAML
    error: str | None = None
    runs_on: str = "any"  # any | local | cloud
    uses: str | None = None  # the template this node is made from
    params: dict = field(default_factory=dict)

    def to_dict(self) -> dict:
        return asdict(self)


def _names(value) -> list[str]:
    if isinstance(value, str):
        value = [v.strip() for v in value.split(",")]
    return [v for v in (value or []) if v]


def render(template: str, params: dict) -> str:
    """Fill {{param}} placeholders; raises KeyError for a missing one."""
    def sub(m):
        if params.get(m.group(1)) in (None, ""):
            raise KeyError(f"missing parameter '{m.group(1)}'")
        return str(params[m.group(1)])
    return PLACEHOLDER.sub(sub, template)


PARAM_LINE = re.compile(r"^\s*(?:--|#)\s*param\s+([a-z_][a-z0-9_]*)\s*:\s*([^=\n]*?)\s*(?:=\s*(.*?))?\s*$", re.M)


def library_params(text: str) -> list[dict]:
    """A template's parameters in order: {name, description, default}, described by
    header lines like `-- param n: rows to keep = 5` (or `# param ...` in Python)."""
    meta = {m.group(1): (m.group(2), m.group(3)) for m in PARAM_LINE.finditer(text)}
    names = list(dict.fromkeys(PLACEHOLDER.findall(text)))
    return [{"name": n, "description": meta.get(n, ("", None))[0], "default": meta.get(n, ("", None))[1]}
            for n in names]


def library_doc(text: str) -> str:
    """First comment line (SQL) or docstring line (Python) that isn't wiring."""
    for line in text.splitlines():
        s = line.strip()
        if s.startswith(("--", "#")):
            body = s.lstrip("-#").strip()
            if body and not re.match(r"^(params?|inputs?|outputs?)\b", body):
                return body
        elif m := re.match(r"^(description|title)\s*:\s*(.+)$", s):
            return m.group(2).strip().strip("\"'")
        elif s.startswith(('"""', "'''")):
            return s.strip("\"' ")
        elif s:
            break
    return ""


def parse_node(rel: str, text: str, root: Path | None = None) -> Node:
    """Parse a node file's text (without running it). root resolves templates."""
    path = Path(rel)
    name = path.stem
    try:
        cfg = (yaml.safe_load(text) or {}) if path.suffix == ".yaml" else {}
        if not isinstance(cfg, dict):
            raise ValueError("expected a YAML mapping")
        if cfg.get("uses"):
            uses, params = cfg["uses"], cfg.get("params") or {}
            kind = template_kind(uses)
            if kind is None:
                raise ValueError(f"{uses} is not a template (.sql, .py, .source.yaml, .chart.yaml, .export.yaml)")
            own_outputs = [] if kind in ("chart", "export") else [name]
            if root is None:
                return Node(rel, kind, name, [], own_outputs, cfg.get("description", ""), cfg, uses=uses, params=params)
            inner = parse_node(f"{KIND_DIR[kind]}/{name}{KIND_EXT.get(kind, '.yaml')}",
                               render((root / uses).read_text(), params))
            if inner.error:
                raise ValueError(inner.error)
            return Node(rel, inner.kind, name, inner.inputs, own_outputs, cfg.get("description") or inner.doc,
                        inner.config if kind in YAML_KINDS else cfg, runs_on=inner.runs_on, uses=uses, params=params)
        if rel.startswith("steps/") and path.suffix == ".yaml":
            raise ValueError("a .yaml step needs `uses: templates/<file>`")
        if rel.startswith("exports/"):
            return Node(rel, "export", name, _names(cfg.get("table")), [], cfg.get("description", ""), cfg,
                        runs_on="local")
        if rel.startswith("sources/"):
            return Node(rel, "source", name, [], [name], cfg.get("description", ""), cfg,
                        runs_on=cfg.get("runs_on", "local" if cfg.get("kind") in ("excel", "csv") else "any"))
        if rel.startswith("charts/"):
            return Node(rel, "chart", name, _names(cfg.get("table")), [], cfg.get("title", ""), cfg)
        if path.suffix == ".sql":
            inputs, outputs, doc = [], [], []
            for line in text.splitlines():
                if m := re.match(r"^\s*--\s*inputs?\s*:(.*)$", line):
                    inputs += _names(m.group(1))
                elif m := re.match(r"^\s*--\s*outputs?\s*:(.*)$", line):
                    outputs += _names(m.group(1))
                elif PARAM_LINE.match(line):
                    continue
                elif m := re.match(r"^\s*--\s?(.*)$", line):
                    doc.append(m.group(1))
                elif line.strip():
                    break
            return Node(rel, "sql", name, inputs, outputs or [name], "\n".join(doc).strip())
        if path.suffix == ".py":
            tree = ast.parse(text)
            found = {"inputs": [], "outputs": [], "runs_on": "any"}
            for stmt in tree.body:
                if isinstance(stmt, ast.Assign) and len(stmt.targets) == 1 and isinstance(stmt.targets[0], ast.Name):
                    key = stmt.targets[0].id
                    if key in found:
                        found[key] = ast.literal_eval(stmt.value)
            outputs = _names(found["outputs"])
            return Node(rel, "python", name, _names(found["inputs"]), outputs,
                        ast.get_docstring(tree) or "", runs_on=found["runs_on"])
    except Exception as e:  # a broken file is still a node, shown with its error
        kind = {"sources": "source", "charts": "chart", "exports": "export"}.get(path.parts[0], path.suffix[1:])
        cfg = {}
        if path.suffix == ".yaml":
            try:
                cfg = yaml.safe_load(text) or {}
                cfg = cfg if isinstance(cfg, dict) else {}
            except Exception:
                pass
            if cfg.get("uses"):
                kind = template_kind(cfg["uses"]) or kind
        return Node(rel, {"py": "python", "yaml": "sql"}.get(kind, kind), name, outputs=[name] if kind == "yaml" else [],
                    config=cfg, error=f"{type(e).__name__}: {e}", uses=cfg.get("uses"), params=cfg.get("params") or {})
    raise ValueError(f"not a node file: {rel}")


def is_node_path(rel: str) -> bool:
    parts = Path(rel).parts
    if len(parts) != 2 or parts[0] not in NODE_DIRS:
        return False
    exts = NODE_DIRS[parts[0]]
    return Path(rel).suffix in (exts if isinstance(exts, tuple) else (exts,))


class Project:
    def __init__(self, root: str | Path):
        self.root = Path(root).resolve()
        cfg = self.root / "plano.yaml"
        if not cfg.exists():
            raise FileNotFoundError(f"{self.root} is not a Plano project (no plano.yaml)")
        self.config = yaml.safe_load(cfg.read_text()) or {}
        self.nodes: dict[str, Node] = {}
        for d in NODE_DIRS:
            for p in sorted((self.root / d).glob("*")):
                rel = p.relative_to(self.root).as_posix()
                if p.is_file() and is_node_path(rel):
                    self.nodes[rel] = parse_node(rel, p.read_text(), self.root)

    @property
    def name(self) -> str:
        return self.config.get("name", self.root.name)

    @property
    def lake_url(self) -> str:
        return os.environ.get("PLANO_LAKE") or self.config.get("lake") or f"file://{self.root / '.lake'}"

    def producers(self) -> dict[str, str]:
        """table -> id of the node that outputs it."""
        return {t: n.id for n in self.nodes.values() for t in n.outputs}

    def edges(self) -> list[dict]:
        prod = self.producers()
        return [{"source": prod[t], "target": n.id, "table": t}
                for n in self.nodes.values() for t in n.inputs if t in prod]

    def problems(self) -> dict[str, list[str]]:
        """node id -> problems with its wiring (unknown inputs, duplicate outputs, bad names)."""
        out: dict[str, list[str]] = {}
        prod, seen = self.producers(), {}
        for n in self.nodes.values():
            msgs = [f"input '{t}' is not produced by any node" for t in n.inputs if t not in prod]
            for t in n.outputs:
                if not NAME.match(t):
                    msgs.append(f"table name '{t}' must be lowercase letters, digits and _")
                if t in seen:
                    msgs.append(f"'{t}' is also produced by {seen[t]}")
                seen.setdefault(t, n.id)
            if n.error:
                msgs.insert(0, n.error)
            if msgs:
                out[n.id] = msgs
        return out

    def order(self, targets: list[str] | None = None) -> list[str]:
        """Node ids in dependency order; with targets, only them and their upstream."""
        prod = self.producers()
        deps = {n.id: [prod[t] for t in n.inputs if t in prod] for n in self.nodes.values()}
        out, state = [], {}

        def visit(i: str) -> None:
            if state.get(i) == 2:
                return
            if state.get(i) == 1:
                raise ValueError(f"cycle through {i}")
            state[i] = 1
            for d in deps[i]:
                visit(d)
            state[i] = 2
            out.append(i)

        for i in (targets or sorted(self.nodes)):
            visit(i)
        return out

    def fingerprint(self, node: Node, tables: dict) -> str | None:
        """Identity of what a node would produce: its code (and source data) plus
        the versions of its inputs. None if an input has never been built."""
        h = hashlib.sha256((self.root / node.id).read_bytes())
        if node.uses and (self.root / node.uses).exists():
            h.update((self.root / node.uses).read_bytes())
        if node.kind == "source":
            f = self.source_file(node)
            if f is None or not f.exists():  # file not here (e.g. a cloud run): keep the snapshot
                current = [tables.get(o, {}).get("fingerprint") for o in node.outputs]
                return current[0] if current and current[0] else None
            h.update(f.read_bytes())
        for t in sorted(node.inputs):
            if t not in tables:
                return None
            h.update(f"{t}={tables[t]['key']}".encode())
        return h.hexdigest()[:16]

    def code(self, node: Node) -> str | None:
        """The code a node runs: its template filled with its params, else None (its own file)."""
        return render((self.root / node.uses).read_text(), node.params) if node.uses else None

    def templates(self) -> list[dict]:
        out = []
        for p in sorted((self.root / TEMPLATES).glob("*")):
            rel = p.relative_to(self.root).as_posix()
            kind = template_kind(rel)
            if not p.is_file() or kind is None:
                continue
            text = p.read_text()
            out.append({"id": rel, "name": template_name(rel), "kind": kind,
                        "doc": library_doc(text), "params": library_params(text),
                        "used_by": [n.id for n in self.nodes.values() if n.uses == rel]})
        return out

    def source_file(self, node: Node) -> Path | None:
        p = node.config.get("path")
        return (self.root / p).resolve() if p else None

    # canvas layout
    def layout(self) -> dict:
        p = self.root / "plano.canvas.json"
        return json.loads(p.read_text()) if p.exists() else {"positions": {}}

    def save_layout(self, layout: dict) -> None:
        (self.root / "plano.canvas.json").write_text(json.dumps(layout, indent=1, sort_keys=True) + "\n")

    def safe_path(self, rel: str) -> Path:
        p = (self.root / rel).resolve()
        if not p.is_relative_to(self.root) or ".git" in p.relative_to(self.root).parts:
            raise ValueError(f"path outside the project: {rel}")
        return p


def edit_inputs(rel: str, text: str, add: str | None = None, remove: str | None = None) -> str:
    """Return a node file's text with an input table added or removed (canvas edges)."""
    node = parse_node(rel, text)
    new = [t for t in node.inputs if t != remove] + ([add] if add and add not in node.inputs else [])
    if node.kind == "sql":
        lines = text.splitlines(keepends=True)
        idx = [i for i, l in enumerate(lines) if re.match(r"^\s*--\s*inputs?\s*:", l)]
        line = f"-- inputs: {', '.join(new)}\n"
        for i in reversed(idx[1:]):
            del lines[i]
        if idx:
            lines[idx[0]] = line
        else:
            lines.insert(0, line)
        return "".join(lines)
    if node.kind == "python":
        pat = re.compile(r"^inputs\s*=\s*\[[^\]]*\]", re.M)
        if not pat.search(text):
            raise ValueError("this Python node has no `inputs = [...]` line to edit")
        return pat.sub(lambda _: f"inputs = {json.dumps(new)}", text, count=1)
    if node.kind in ("chart", "export"):
        if len(new) > 1:
            raise ValueError(f"a {node.kind} reads one table; remove its current input first")
        pat = re.compile(r"^table\s*:.*$", re.M)
        line = f"table: {new[0] if new else ''}"
        return pat.sub(line, text, count=1) if pat.search(text) else text.rstrip("\n") + f"\n{line}\n"
    raise ValueError(f"a {node.kind} node has no inputs")


def edit_inputs_any(rel: str, text: str, **kw) -> str:
    if rel.endswith(".yaml") and re.search(r"^uses\s*:", text, re.M):
        raise ValueError("this node comes from a template: change its input in Parameters")
    return edit_inputs(rel, text, **kw)


def downstream(project: "Project", ids: list[str]) -> list[str]:
    """The given nodes plus every node that (transitively) reads their tables."""
    out, todo = set(ids), list(ids)
    while todo:
        n = project.nodes[todo.pop()]
        for m in project.nodes.values():
            if m.id not in out and set(n.outputs) & set(m.inputs):
                out.add(m.id)
                todo.append(m.id)
    return sorted(out)


def rename_node(project: "Project", nid: str, new: str) -> str:
    """Rename a node: its file, the table it makes, every reader of that table and its canvas spot.
    Returns the new id."""
    node = project.nodes[nid]
    new = re.sub(r"[^a-z0-9_]", "_", new.strip().lower()).strip("_")
    if not new or new[0].isdigit():
        raise ValueError("a name must start with a letter and use letters, digits and _")
    old = node.name
    f = project.root / nid
    rel = str(Path(nid).with_name(new + "".join(Path(nid).suffixes)))
    if (project.root / rel).exists():
        raise ValueError(f"{rel} already exists")
    owner = project.producers().get(new)
    if owner and owner != nid:
        raise ValueError(f"the table {new} is already made by {owner}")
    renames_table = old in node.outputs
    if renames_table:
        word = re.compile(rf"(?<![\w.]){re.escape(old)}(?![\w])")
        text = f.read_text()
        text = re.sub(rf"(--\s*outputs?:[^\n]*?)\b{re.escape(old)}\b", rf"\g<1>{new}", text)
        text = re.sub(rf"(outputs\s*=\s*\[[^\]]*?)([\"']){re.escape(old)}\2", rf"\g<1>\g<2>{new}\g<2>", text)
        f.write_text(text)
        for m in project.nodes.values():
            if m.id != nid and old in m.inputs and not m.id.startswith("templates/"):
                g = project.root / m.id
                g.write_text(word.sub(new, g.read_text()))
    f.rename(project.root / rel)
    lay = project.layout()
    pos = lay.get("positions") or {}
    if nid in pos:
        pos[rel] = pos.pop(nid)
        project.save_layout(lay)
    return rel
