"""Run a project's nodes in dependency order, each in its own process.

A node is skipped when its outputs are already built from the same code and
the same input versions (its fingerprint), unless the run is forced.
"""

import json
import os
import secrets
import shutil
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable

from . import gitutil
from .lake import Lake
from .project import Node, Project

NODE_SCRIPT = Path(__file__).with_name("_node.py")
LOG_LIMIT = 20_000  # characters of node output kept per run


def python_cmd(root: Path) -> list[str]:
    """The project's own environment when it has a pyproject.toml, else Plano's."""
    if (root / "pyproject.toml").exists() and shutil.which("uv") and not os.environ.get("PLANO_NO_UV"):
        return ["uv", "run", "--quiet", "--project", str(root), "python"]
    return [sys.executable]


def execute(project: Project, node: Node, lake: Lake, tables: dict, *, code: str | None = None,
            dry: bool = False, params: dict | None = None, timeout: int = 3600) -> dict:
    """Run one node in a subprocess. Returns {ok, outputs | error, seconds, log}."""
    if code is None and node.uses:
        code = project.code(node)
    with tempfile.TemporaryDirectory() as tmp:
        res_path = Path(tmp) / "result.json"
        req = {
            "root": str(project.root), "lake": lake.url, "node": node.to_dict(), "config": node.config,
            "tables": {t: tables[t] for t in node.inputs if t in tables},
            "code": code, "dry": dry, "params": {**project.config.get("params", {}), **(params or {})},
            "result": str(res_path),
        }
        env = {**os.environ, "PYTHONUNBUFFERED": "1", "PYTHONDONTWRITEBYTECODE": "1"}
        try:
            p = subprocess.run([*python_cmd(project.root), str(NODE_SCRIPT)], input=json.dumps(req),
                               capture_output=True, text=True, cwd=project.root, env=env, timeout=timeout)
            log = (p.stdout + p.stderr)[-LOG_LIMIT:]
        except subprocess.TimeoutExpired:
            return {"ok": False, "error": f"timed out after {timeout}s", "seconds": timeout, "log": ""}
        if not res_path.exists():
            return {"ok": False, "error": f"the node process failed (exit {p.returncode})\n{log[-3000:]}",
                    "seconds": 0, "log": log}
        out = json.loads(res_path.read_text())
        out["log"] = log
        return out


EXPORT_FORMATS = ("xlsx", "csv", "parquet")


def export_path(project: Project, node: Node) -> Path:
    cfg = node.config
    fmt = cfg.get("format") or (Path(cfg["path"]).suffix.lstrip(".") if cfg.get("path") else "xlsx")
    return project.safe_path(cfg.get("path") or f"output/{node.name}.{fmt}")


def write_table_file(df, path: Path, fmt: str, sheet: str = "Sheet1", sep: str = ",") -> None:
    """Write a DataFrame as xlsx, csv or parquet."""
    if fmt not in EXPORT_FORMATS:
        raise ValueError(f"unknown format {fmt!r}: use one of {', '.join(EXPORT_FORMATS)}")
    path.parent.mkdir(parents=True, exist_ok=True)
    if fmt == "xlsx":
        for c in df.columns:  # Excel has no time zones
            if hasattr(df[c].dtype, "tz") and df[c].dtype.tz is not None:
                df[c] = df[c].dt.tz_localize(None)
        df.to_excel(path, sheet_name=sheet[:31], index=False)
    elif fmt == "csv":
        df.to_csv(path, index=False, sep=sep)
    else:
        df.to_parquet(path, index=False)


def run_export(project: Project, node: Node, lake: Lake, tables: dict) -> dict:
    t0 = time.time()
    try:
        (table,) = node.inputs or [None]
        if table not in tables:
            raise ValueError(f"table {table!r} has not been built")
        path = export_path(project, node)
        fmt = node.config.get("format") or path.suffix.lstrip(".")
        write_table_file(lake.read_table(tables[table]["key"]), path, fmt, str(node.config.get("sheet") or table),
                         node.config.get("sep") or ",")
        return {"ok": True, "seconds": round(time.time() - t0, 2), "log": f"wrote {path.relative_to(project.root)}"}
    except Exception as e:
        return {"ok": False, "error": f"{type(e).__name__}: {e}", "seconds": round(time.time() - t0, 2), "log": ""}


def node_status(project: Project, tables: dict, problems: dict | None = None,
                exports: dict | None = None) -> dict[str, str]:
    """node id -> new | stale | fresh | error (wiring problems)."""
    problems = project.problems() if problems is None else problems
    if exports is None and any(n.kind == "export" for n in project.nodes.values()):
        exports = Lake(project.lake_url).manifest().get("exports", {})
    out = {}
    for nid in project.order():
        n = project.nodes[nid]
        if nid in problems:
            out[nid] = "error"
        elif n.kind == "chart":
            out[nid] = "fresh" if all(t in tables for t in n.inputs) else "new"
        elif n.kind == "export":
            done = (exports or {}).get(nid)
            fp = project.fingerprint(n, tables)
            up = [out.get(e["source"]) for e in project.edges() if e["target"] == nid]
            if not done or not export_path(project, n).exists():
                out[nid] = "new"
            else:
                out[nid] = "stale" if fp is None or done.get("fingerprint") != fp or "stale" in up else "fresh"
        elif not all(o in tables for o in n.outputs):
            out[nid] = "new"
        else:
            fp = project.fingerprint(n, tables)
            up = [out.get(e["source"]) for e in project.edges() if e["target"] == nid]
            stale = fp is None or any(tables[o].get("fingerprint") != fp for o in n.outputs) or "stale" in up
            out[nid] = "stale" if stale else "fresh"
    return out


def run(project: Project, lake: Lake, targets: list[str] | None = None, force: bool = False,
        params: dict | None = None, on_event: Callable[[dict], None] = lambda e: None,
        only: bool = False, downstream: bool = False) -> dict:
    """Run stale nodes in dependency order: all, or the targets and their upstream.
    With only=True, just the targets (always rerun; their inputs must be built).
    With downstream=True, the targets' downstream nodes are targets too."""
    if downstream and targets:
        from .project import downstream as _down
        targets = _down(project, targets)
    run_id = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ") + "-" + secrets.token_hex(2)
    m = lake.manifest()
    tables = m["tables"]
    problems = project.problems()
    record = {"id": run_id, "started": time.time(), "commit": gitutil.head(project.root),
              "lake": lake.url, "targets": targets, "force": force, "nodes": {}}
    failed: set[str] = set()
    prod = project.producers()
    on_event({"type": "run_started", "run": run_id})

    for nid in (targets if only and targets else project.order(targets)):
        node = project.nodes[nid]
        if node.kind == "chart":
            continue
        res: dict
        if nid in problems:
            res = {"status": "error", "error": "; ".join(problems[nid])}
        elif any(prod.get(t) in failed for t in node.inputs):
            res = {"status": "blocked", "error": "an upstream node failed"}
        else:
            fp = project.fingerprint(node, tables)
            src = project.source_file(node) if node.kind == "source" else None
            if node.kind == "source" and (src is None or not src.exists()):
                res = ({"status": "skipped", "note": "source file not here; using the lake snapshot"} if fp
                       else {"status": "error", "error": f"source file not found: {node.config.get('path')}"})
            elif fp is None:
                res = {"status": "error", "error": "an input has not been built"}
            elif node.kind == "export":
                done = m.setdefault("exports", {}).get(nid) or {}
                if not force and not only and done.get("fingerprint") == fp and export_path(project, node).exists():
                    res = {"status": "skipped", "note": "up to date"}
                else:
                    on_event({"type": "node_started", "node": nid})
                    out = run_export(project, node, lake, tables)
                    res = {"status": "ok" if out["ok"] else "error", "seconds": out.get("seconds"),
                           "log": out.get("log", ""), "error": out.get("error")}
                    if out["ok"]:
                        m["exports"][nid] = {"fingerprint": fp, "updated": time.time(), "run": run_id}
                        lake.save_manifest(m)
            elif not force and not only and all(tables.get(o, {}).get("fingerprint") == fp for o in node.outputs):
                res = {"status": "skipped", "note": "up to date"}
            else:
                on_event({"type": "node_started", "node": nid})
                out = execute(project, node, lake, tables, params=params)
                res = {"status": "ok" if out["ok"] else "error", "seconds": out.get("seconds"),
                       "log": out.get("log", ""), "error": out.get("error")}
                if out["ok"]:
                    now = time.time()
                    for name, info in out["outputs"].items():
                        tables[name] = {**info, "fingerprint": fp, "node": nid, "run": run_id, "updated": now}
                    lake.save_manifest(m)
        if res["status"] in ("error", "blocked"):
            failed.add(nid)
        record["nodes"][nid] = res
        on_event({"type": "node_finished", "node": nid, **res})

    record["finished"] = time.time()
    record["ok"] = not failed
    lake.write_json(f"runs/{run_id}.json", record)
    on_event({"type": "run_finished", "run": run_id, "ok": record["ok"]})
    return record
