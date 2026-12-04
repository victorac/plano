"""The home page's project list: projects this user has opened, newest first.

Kept in ~/.plano/projects.json (or $PLANO_HOME/projects.json). Removing a
project from the list never touches its folder.
"""

import json
import os
import re
import subprocess
import time
from pathlib import Path

from . import gitutil, scaffold
from .project import Project


def home_dir() -> Path:
    return Path(os.environ.get("PLANO_HOME") or Path.home() / ".plano")


def default_folder() -> Path:
    """Where new and cloned projects go unless the user picks a folder."""
    return Path(os.environ.get("PLANO_PROJECTS") or Path.home() / "Plano")


def _file() -> Path:
    return home_dir() / "projects.json"


def _load() -> list[dict]:
    try:
        return json.loads(_file().read_text())
    except (FileNotFoundError, ValueError):
        return []


def _save(items: list[dict]) -> None:
    _file().parent.mkdir(parents=True, exist_ok=True)
    _file().write_text(json.dumps(items, indent=1))


def remember(root: Path) -> None:
    root = Path(root).resolve()
    items = [i for i in _load() if i["path"] != str(root)]
    _save([{"path": str(root), "opened": time.time()}, *items])


def forget(path: str) -> None:
    _save([i for i in _load() if i["path"] != str(Path(path).resolve())])


def projects() -> list[dict]:
    out = []
    for i in _load():
        root = Path(i["path"])
        info = {"path": i["path"], "opened": i["opened"], "name": root.name, "exists": False}
        try:
            p = Project(root)
            kinds: dict[str, int] = {}
            for n in p.nodes.values():
                kinds[n.kind] = kinds.get(n.kind, 0) + 1
            info.update(exists=True, name=p.name, nodes=len(p.nodes), kinds=kinds,
                        description=p.config.get("description") or "")
            if gitutil.is_repo(root):
                st = gitutil.status(root)
                remote = gitutil._git(root, "remote", "get-url", "origin", check=False)
                info.update(branch=st.get("branch"), changes=len(st.get("changed") or []),
                            remote=re.sub(r"^https?://[^@/]*@", "https://", remote) if remote and "fatal" not in remote else None)
        except Exception:
            pass
        out.append(info)
    return out


def _slug(name: str) -> str:
    s = re.sub(r"[^a-z0-9]+", "-", name.strip().lower()).strip("-")
    if not s:
        raise ValueError("give the project a name")
    return s


def create(name: str, folder: str | None = None, example: str | None = None) -> Path:
    root = Path(folder).expanduser() if folder else default_folder() / _slug(name)
    if root.exists() and any(root.iterdir()):
        raise FileExistsError(f"{root} already exists and is not empty")
    if example:
        scaffold.init_example(root, name or None)
    else:
        scaffold.init(root, name)
    remember(root)
    return root.resolve()


def clone(url: str, folder: str | None = None) -> Path:
    url = url.strip()
    if not re.match(r"^(https://|git@|ssh://)", url):
        raise ValueError("use an https:// or SSH Git URL")
    name = re.sub(r"\.git$", "", url.rstrip("/").rsplit("/", 1)[-1].rsplit(":", 1)[-1])
    root = Path(folder).expanduser() if folder else default_folder() / _slug(name)
    if root.exists():
        raise FileExistsError(f"{root} already exists")
    root.parent.mkdir(parents=True, exist_ok=True)
    p = subprocess.run(["git", "clone", "--quiet", url, str(root)], capture_output=True, text=True, timeout=600)
    if p.returncode:
        raise RuntimeError(p.stderr.strip() or "git clone failed")
    if not (root / "plano.yaml").exists():
        raise ValueError(f"cloned into {root}, but it has no plano.yaml: it is not a Plano project")
    remember(root)
    return root.resolve()


def open_existing(path: str) -> Path:
    root = Path(path).expanduser().resolve()
    Project(root)  # raises if not a project
    remember(root)
    return root
