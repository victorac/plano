"""Reviewing and saving changes: Git status grouped by pipeline node, diffs,
plain-language summaries, pre-commit checks, commit and sync.
"""

import difflib
import json
import re
import subprocess
from pathlib import Path

from . import gitutil
from .gitutil import _git
from .lake import Lake
from .project import Project, is_node_path, parse_node
from .runner import node_status

ASSISTANT_TRAILER = "Proposed-by: Plano assistant"
AUTO = ("uv.lock",)  # Plano's own bookkeeping: saved with every version, never shown as a change
KIND_WORD = {"source": "Source", "sql": "SQL step", "python": "Python step", "chart": "Chart"}


def _assistant_file(project: Project) -> Path:
    return project.root / ".plano" / "assistant.json"


def assistant_paths(project: Project) -> dict:
    """Paths changed by accepted assistant proposals and not committed yet: path -> message."""
    p = _assistant_file(project)
    return json.loads(p.read_text()) if p.exists() else {}


def mark_assistant(project: Project, paths: list[str], message: str) -> None:
    d = assistant_paths(project)
    d.update({p: message for p in paths})
    _assistant_file(project).parent.mkdir(exist_ok=True)
    _assistant_file(project).write_text(json.dumps(d, indent=1))


def head_text(project: Project, path: str) -> str | None:
    if not gitutil.head(project.root):
        return None
    out = subprocess.run(["git", "show", f"HEAD:{path}"], cwd=project.root, capture_output=True, text=True)
    return out.stdout if out.returncode == 0 else None


def _status(project: Project) -> list[tuple[str, str]]:
    """[(status, path)] with status added | modified | deleted."""
    out = []
    for line in _git(project.root, "status", "--porcelain", "-uall").splitlines():
        code, path = line[:2], line[3:]
        if " -> " in path:
            path = path.split(" -> ", 1)[1]
        path = path.strip('"')
        if path in AUTO:
            continue
        st = "added" if code in ("??", "A ", "AM") else "deleted" if "D" in code else "modified"
        out.append((st, path))
    return out


def summarize(project: Project, path: str, status: str, old: str | None, new: str | None) -> str:
    """One or two plain sentences about what a change does to the pipeline."""
    if not is_node_path(path):
        return {"plano.canvas.json": "Node positions on the canvas.", "plano.yaml": "Project settings.",
                "pyproject.toml": "Libraries the steps use.", "uv.lock": "Exact library versions."}.get(
            path, "Template." if path.startswith("templates/") else "Project file.")
    n_new = parse_node(path, new, project.root) if new is not None else None
    n_old = parse_node(path, old, project.root) if old is not None else None
    n = n_new or n_old
    what = KIND_WORD.get(n.kind, "Node")
    if status == "deleted":
        return f"{what} removed. Nodes that read {', '.join(n.outputs) or 'it'} will break."
    parts = []
    if status == "added":
        parts.append(f"New {what.lower()}.")
        if n.doc:
            parts.append(n.doc.split("\n")[0].rstrip(".") + ".")
        if n.inputs:
            parts.append(f"Reads {', '.join(n.inputs)}.")
        if n.outputs:
            parts.append(f"Produces {', '.join(n.outputs)}.")
        return " ".join(parts)
    parts.append(f"{what} edited.")
    if n_old and n_new:
        added = sorted(set(n_new.inputs) - set(n_old.inputs))
        removed = sorted(set(n_old.inputs) - set(n_new.inputs))
        if added:
            parts.append(f"Now also reads {', '.join(added)}.")
        if removed:
            parts.append(f"No longer reads {', '.join(removed)}.")
        if n_new.params != n_old.params:
            diff = {k: v for k, v in n_new.params.items() if n_old.params.get(k) != v}
            parts.append("Parameters: " + ", ".join(f"{k} = {v}" for k, v in diff.items()) + ".")
    if n.outputs:
        parts.append(f"{', '.join(n.outputs)} will be rebuilt on the next run.")
    return " ".join(parts)


def changes(project: Project) -> dict:
    if not gitutil.is_repo(project.root):
        return {"repo": False, "groups": []}
    mine = assistant_paths(project)
    status = node_status(project, Lake(project.lake_url).manifest()["tables"])
    nodes, templates, other = [], [], []
    for st, path in _status(project):
        p = project.root / path
        new = p.read_text(errors="replace") if p.exists() and p.stat().st_size < 2_000_000 else None
        old = head_text(project, path)
        item = {"path": path, "status": st, "by_assistant": path in mine,
                "summary": summarize(project, path, st, old, new if st != "deleted" else None)}
        if is_node_path(path):
            n = project.nodes.get(path) or parse_node(path, old or "", project.root)
            item.update(node={"id": path, "name": n.name, "kind": n.kind, "outputs": n.outputs,
                              "state": status.get(path)})
            nodes.append(item)
        elif path.startswith("templates/"):
            templates.append(item)
        else:
            item["label"] = {"plano.canvas.json": "Canvas layout", "plano.yaml": "Project settings",
                             "pyproject.toml": "Libraries"}.get(path, path)
            item["default"] = path not in ("uv.lock",)
            other.append(item)
    groups = [g for g in (
        {"id": "pipeline", "title": "Pipeline", "items": nodes},
        {"id": "templates", "title": "Templates", "items": templates},
        {"id": "project", "title": "Project", "items": other}) if g["items"]]
    return {"repo": True, **sync_status(project), "groups": groups}


def sync_status(project: Project) -> dict:
    root = project.root
    out = {"branch": _git(root, "branch", "--show-current", check=False), "head": gitutil.head(root),
           "remote": bool(_git(root, "remote", check=False)), "upstream": None, "ahead": 0, "behind": 0}
    up = _git(root, "rev-parse", "--abbrev-ref", "@{u}", check=False)
    if up and "fatal" not in up:
        out["upstream"] = up
        counts = _git(root, "rev-list", "--left-right", "--count", "@{u}...HEAD", check=False).split()
        if len(counts) == 2:
            out["behind"], out["ahead"] = int(counts[0]), int(counts[1])
    elif out["head"]:
        out["ahead"] = int(_git(root, "rev-list", "--count", "HEAD", check=False) or 0)
    return out


def diff(project: Project, path: str) -> dict:
    project.safe_path(path)
    old = head_text(project, path)
    p = project.root / path
    new = p.read_text(errors="replace") if p.exists() else None
    lines = list(difflib.unified_diff((old or "").splitlines(), (new or "").splitlines(), lineterm="", n=3))[2:]
    return {"path": path, "old": old, "new": new, "lines": lines,
            "added": sum(1 for l in lines if l.startswith("+")), "removed": sum(1 for l in lines if l.startswith("-"))}


def checks(project: Project, paths: list[str]) -> list[dict]:
    tables = Lake(project.lake_url).manifest()["tables"]
    problems = project.problems()
    status = node_status(project, tables, problems)
    out = []
    node_paths = [p for p in paths if p in project.nodes]
    broken = [p for p in node_paths if p in problems]
    out.append({"ok": not broken, "text": "No broken connections or errors" if not broken else
                f"{len(broken)} changed node{'s' if len(broken) > 1 else ''} with problems", "nodes": broken})
    unrun = [p for p in node_paths if status.get(p) in ("new", "stale") and project.nodes[p].kind != "chart"]
    out.append({"ok": not unrun, "text": "Changed nodes ran on the current data" if not unrun else
                f"{len(unrun)} changed node{'s' if len(unrun) > 1 else ''} not run since the change", "nodes": unrun,
                "action": "run" if unrun else None})
    downstream = [n for n, s in status.items() if s == "stale" and n not in node_paths and project.nodes[n].kind != "chart"]
    if downstream:
        out.append({"ok": False, "warning": True, "text": f"{len(downstream)} other node{'s are' if len(downstream) > 1 else ' is'} out of date",
                    "nodes": downstream, "action": "run"})
    return out


def suggest_message(project: Project, paths: list[str]) -> str:
    adds, edits, dels, other = [], [], [], []
    st = dict((p, s) for s, p in _status(project))
    for p in paths:
        if is_node_path(p):
            name = Path(p).stem.replace("_", " ")
            {"added": adds, "deleted": dels}.get(st.get(p), edits).append(name)
        else:
            other.append(p)
    mine = assistant_paths(project)
    msgs = list(dict.fromkeys(mine[p] for p in paths if p in mine))
    if len(msgs) == 1 and set(paths) - set(mine) <= {"plano.canvas.json"}:
        return msgs[0]
    parts = []
    for verb, names in (("Add", adds), ("Update", edits), ("Remove", dels)):
        if names:
            parts.append(f"{verb} {_join(names)}")
    if not parts:
        parts.append("Update " + _join([{"plano.canvas.json": "canvas layout"}.get(p, p) for p in other]))
    s = "; ".join(parts)
    return s[0].upper() + s[1:]


def _join(xs: list[str]) -> str:
    return xs[0] if len(xs) == 1 else ", ".join(xs[:-1]) + " and " + xs[-1]


def commit(project: Project, paths: list[str], message: str, details: str = "") -> str | None:
    if not paths:
        raise ValueError("choose at least one change")
    mine = assistant_paths(project)
    body = message.strip()
    if details.strip():
        body += "\n\n" + details.strip()
    if any(p in mine for p in paths):
        body += "\n\n" + ASSISTANT_TRAILER
    auto = [p for p in AUTO if (project.root / p).exists() or head_text(project, p) is not None]
    head = gitutil.commit(project.root, body, paths + auto)
    if head:
        left = {p: m for p, m in mine.items() if p not in paths}
        if left or _assistant_file(project).exists():
            _assistant_file(project).parent.mkdir(exist_ok=True)
            _assistant_file(project).write_text(json.dumps(left, indent=1))
    return head


def push(project: Project) -> str:
    s = sync_status(project)
    if not s["remote"]:
        raise RuntimeError("this project has no remote: add one with `git remote add origin <url>`")
    args = ["push"] if s["upstream"] else ["push", "-u", "origin", s["branch"]]
    _git(project.root, *args)
    return "pushed"


def pull(project: Project) -> str:
    return _git(project.root, "pull", "--ff-only") or "up to date"


def history(project: Project, path: str | None = None, n: int = 30) -> list[dict]:
    root = project.root
    if not gitutil.head(root):
        return []
    fmt = "%h%x1f%s%x1f%an%x1f%cI%x1f%b%x1e"
    out = _git(root, "log", f"-{n}", f"--format={fmt}", *(["--", path] if path else []))
    s = sync_status(project)
    unpushed = set(_git(root, "rev-list", "--abbrev-commit", "@{u}..HEAD", check=False).split()) if s["upstream"] else None
    res = []
    for rec in out.split("\x1e"):
        rec = rec.strip("\n")
        if not rec:
            continue
        h, subj, author, date, body = (rec.split("\x1f") + [""] * 5)[:5]
        res.append({"hash": h, "message": subj, "author": author, "date": date,
                    "assistant": ASSISTANT_TRAILER in body,
                    "pushed": None if unpushed is None else h not in unpushed})
    return res


def file_tree(project: Project) -> list[dict]:
    skip = {".git", ".lake", ".plano", ".venv", "__pycache__", "node_modules", ".pytest_cache"}
    status = {p: s for s, p in _status(project)} if gitutil.is_repo(project.root) else {}
    out = []
    for p in sorted(project.root.rglob("*")):
        rel = p.relative_to(project.root)
        if skip & set(rel.parts) or re.match(r"^\.DS_Store$", p.name):
            continue
        r = rel.as_posix()
        out.append({"path": r, "dir": p.is_dir(), "git": status.get(r), "node": r in project.nodes,
                    "size": p.stat().st_size if p.is_file() else None})
    return out
