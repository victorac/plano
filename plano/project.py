"""A Plano project: a folder (usually a Git repository) of node files.

    plano.yaml            settings
    plano.canvas.json     canvas layout (node positions)
    sources/<name>.yaml   source nodes: Excel, CSV, ...
    steps/<name>.sql      SQL nodes (DuckDB); header comments declare inputs/output
    steps/<name>.py       Python nodes; module-level `inputs` / `outputs` lists
    steps/<name>.yaml     a node made from a library step: `uses: library/x.sql` + `params`
    library/<name>.sql|py reusable steps with {{param}} placeholders
    views/<name>.yaml     chart and table nodes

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

NODE_DIRS = {"sources": ".yaml", "steps": (".sql", ".py", ".yaml"), "views": ".yaml"}
LIBRARY = "library"
PLACEHOLDER = re.compile(r"\{\{\s*([a-z_][a-z0-9_]*)\s*\}\}")
NAME = re.compile(r"^[a-z_][a-z0-9_]*$")


@dataclass
class Node:
    id: str            # path relative to the project, e.g. steps/clean_sales.sql
    kind: str          # source | sql | python | view
    name: str
    inputs: list[str] = field(default_factory=list)
    outputs: list[str] = field(default_factory=list)
    doc: str = ""
    config: dict = field(default_factory=dict)  # sources and views: the parsed YAML
    error: str | None = None
    runs_on: str = "any"  # any | local | cloud
    uses: str | None = None  # the library step this node is made from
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
    """A library step's parameters in order: {name, description, default}, described by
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
        elif s.startswith(('"""', "'''")):
            return s.strip("\"' ")
        elif s:
            break
    return ""


def parse_node(rel: str, text: str, root: Path | None = None) -> Node:
    """Parse a node file's text (without running it). root resolves library steps."""
    path = Path(rel)
    name = path.stem
    try:
        if rel.startswith("steps/") and path.suffix == ".yaml":
            cfg = yaml.safe_load(text) or {}
            uses, params = cfg.get("uses"), cfg.get("params") or {}
            if not uses:
                raise ValueError("a .yaml step needs `uses: library/<step>`")
            kind = "sql" if str(uses).endswith(".sql") else "python"
            if root is None:
                return Node(rel, kind, name, [], [name], cfg.get("description", ""), cfg, uses=uses, params=params)
            inner = parse_node(f"steps/{name}{Path(uses).suffix}", render((root / uses).read_text(), params))
            if inner.error:
                raise ValueError(inner.error)
            return Node(rel, inner.kind, name, inner.inputs, [name], cfg.get("description") or inner.doc, cfg,
                        runs_on=inner.runs_on, uses=uses, params=params)
        if rel.startswith("sources/"):
            cfg = yaml.safe_load(text) or {}
            return Node(rel, "source", name, [], [name], cfg.get("description", ""), cfg,
                        runs_on=cfg.get("runs_on", "local" if cfg.get("kind") in ("excel", "csv") else "any"))
        if rel.startswith("views/"):
            cfg = yaml.safe_load(text) or {}
            return Node(rel, "view", name, _names(cfg.get("table")), [], cfg.get("title", ""), cfg)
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
        kind = "source" if rel.startswith("sources/") else "view" if rel.startswith("views/") else path.suffix[1:]
        cfg = {}
        if path.suffix == ".yaml":
            try:
                cfg = yaml.safe_load(text) or {}
            except Exception:
                pass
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
        """The code a node runs: its library step filled with its params, else None (its own file)."""
        return render((self.root / node.uses).read_text(), node.params) if node.uses else None

    def library(self) -> list[dict]:
        out = []
        for p in sorted((self.root / LIBRARY).glob("*")):
            if p.suffix not in (".sql", ".py"):
                continue
            rel, text = p.relative_to(self.root).as_posix(), p.read_text()
            out.append({"id": rel, "name": p.stem, "kind": "sql" if p.suffix == ".sql" else "python",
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
    if node.kind == "view":
        if len(new) > 1:
            raise ValueError("a view reads one table; remove its current input first")
        pat = re.compile(r"^table\s*:.*$", re.M)
        line = f"table: {new[0] if new else ''}"
        return pat.sub(line, text, count=1) if pat.search(text) else text.rstrip("\n") + f"\n{line}\n"
    raise ValueError(f"a {node.kind} node has no inputs")


def edit_inputs_any(rel: str, text: str, **kw) -> str:
    if rel.startswith("steps/") and rel.endswith(".yaml"):
        raise ValueError("this node comes from the step library: change its input in Parameters")
    return edit_inputs(rel, text, **kw)
