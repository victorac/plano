"""Small Git helpers (the git CLI; the user's own credentials)."""

import subprocess
from pathlib import Path


def _git(root: Path, *args: str, check: bool = True) -> str:
    p = subprocess.run(["git", *args], cwd=root, capture_output=True, text=True)
    if check and p.returncode:
        raise RuntimeError(p.stderr.strip() or f"git {args[0]} failed")
    return p.stdout.strip()


def is_repo(root: Path) -> bool:
    return (root / ".git").exists()


def head(root: Path) -> str | None:
    return _git(root, "rev-parse", "--short", "HEAD", check=False) or None if is_repo(root) else None


def status(root: Path) -> dict:
    if not is_repo(root):
        return {"repo": False}
    changed = [line[3:] for line in _git(root, "status", "--porcelain").splitlines()
               if line[3:] not in ("uv.lock",)]
    return {"repo": True, "branch": _git(root, "branch", "--show-current", check=False), "head": head(root),
            "changed": changed}


def log(root: Path, n: int = 20) -> list[dict]:
    if not is_repo(root) or not head(root):
        return []
    out = _git(root, "log", f"-{n}", "--format=%h%x1f%s%x1f%an%x1f%cI")
    return [dict(zip(("hash", "message", "author", "date"), line.split("\x1f"))) for line in out.splitlines()]


def init(root: Path) -> None:
    if not is_repo(root):
        _git(root, "init", "-q", "-b", "main")


def commit(root: Path, message: str, paths: list[str] | None = None) -> str | None:
    """Commit the given paths (or everything); returns the new head, or None if nothing changed."""
    if not is_repo(root):
        return None
    _git(root, "add", "-A", "--", *(paths or ["."]))
    if not _git(root, "diff", "--cached", "--name-only"):
        return None
    _git(root, "commit", "-q", "-m", message)
    return head(root)
