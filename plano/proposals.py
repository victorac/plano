"""Proposed changes to node files (from the assistant), reviewed before they land.

A proposal is a set of whole-file changes plus a message. Accepting it writes
the files and commits them; rejecting it deletes it. Pending proposals live
in .plano/proposals/ (not in Git).
"""

import difflib
import json
import secrets
import time
from pathlib import Path

from .project import Project, is_node_path, parse_node

EDITABLE = ("plano.yaml", "pyproject.toml")


def _dir(project: Project) -> Path:
    d = project.root / ".plano" / "proposals"
    d.mkdir(parents=True, exist_ok=True)
    return d


def check_path(project: Project, rel: str) -> str:
    rel = Path(rel).as_posix().lstrip("./")
    project.safe_path(rel)
    lib = rel.startswith("library/") and Path(rel).suffix in (".sql", ".py") and len(Path(rel).parts) == 2
    if not (is_node_path(rel) or lib or rel in EDITABLE):
        raise ValueError(f"{rel}: only node files (sources/*.yaml, steps/*.sql|py|yaml, views/*.yaml), "
                         "library/*.sql|py, plano.yaml and pyproject.toml can be changed here")
    return rel


def create(project: Project, message: str, files: list[dict]) -> dict:
    """files: [{path, content}] (content None deletes the file)."""
    if not files:
        raise ValueError("a proposal needs at least one file")
    changes = []
    for f in files:
        rel = check_path(project, f["path"])
        p = project.root / rel
        changes.append({"path": rel, "old": p.read_text() if p.exists() else None, "new": f.get("content")})
    prop = {"id": secrets.token_hex(4), "message": message.strip() or "Update pipeline",
            "created": time.time(), "files": changes}
    (_dir(project) / f"{prop['id']}.json").write_text(json.dumps(prop, indent=1))
    return prop


def pending(project: Project) -> list[dict]:
    props = [json.loads(p.read_text()) for p in _dir(project).glob("*.json")]
    return sorted(props, key=lambda p: p["created"])


def get(project: Project, pid: str) -> dict:
    p = _dir(project) / f"{pid}.json"
    if not p.exists():
        raise KeyError(pid)
    return json.loads(p.read_text())


def summary(project: Project, prop: dict) -> dict:
    """For the canvas: which nodes it touches, and the nodes it would create (parsed)."""
    touched, new_nodes = [], []
    for f in prop["files"]:
        if not is_node_path(f["path"]):
            continue
        touched.append(f["path"])
        if f["new"] is not None:
            n = parse_node(f["path"], f["new"], project.root).to_dict()
            n["change"] = "add" if f["old"] is None else "edit"
            new_nodes.append(n)
        else:
            new_nodes.append({"id": f["path"], "change": "delete"})
    return {"id": prop["id"], "message": prop["message"], "created": prop["created"],
            "nodes": touched, "proposed": new_nodes}


def diff(prop: dict) -> list[dict]:
    out = []
    for f in prop["files"]:
        d = difflib.unified_diff((f["old"] or "").splitlines(keepends=True), (f["new"] or "").splitlines(keepends=True),
                                 f"a/{f['path']}", f"b/{f['path']}")
        out.append({"path": f["path"], "status": "added" if f["old"] is None else "deleted" if f["new"] is None else "modified",
                    "diff": "".join(d)})
    return out


def accept(project: Project, pid: str) -> list[str]:
    """Apply a proposal's files. They become ordinary changes, saved with the commit flow."""
    prop = get(project, pid)
    for f in prop["files"]:
        p = project.safe_path(f["path"])
        cur = p.read_text() if p.exists() else None
        if cur != f["old"]:
            raise RuntimeError(f"{f['path']} changed since this was proposed; ask for a new proposal")
    for f in prop["files"]:
        p = project.root / f["path"]
        if f["new"] is None:
            p.unlink(missing_ok=True)
        else:
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(f["new"])
    reject(project, pid)
    paths = [f["path"] for f in prop["files"]]
    from .changes import mark_assistant
    mark_assistant(project, paths, prop["message"])
    return paths


def reject(project: Project, pid: str) -> None:
    (_dir(project) / f"{pid}.json").unlink(missing_ok=True)
