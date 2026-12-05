"""plano: home (default) | init | open | run | check | tables | describe | query | inspect | agents | lake push/pull"""

import argparse
import json
import sys
import webbrowser
from pathlib import Path

from . import guide, scaffold
from .data import Tables, inspect_file
from .lake import Lake
from .project import Project
from .runner import node_status, run


def _lake(project: Project, url: str | None) -> Lake:
    return Lake(url or project.lake_url)


def _cloud_lake(project: Project, url: str | None) -> Lake:
    url = url or (project.config.get("cloud") or {}).get("lake")
    if not url:
        sys.exit("no cloud lake: set cloud.lake in plano.yaml or pass --to")
    return Lake(url)


def _print_rows(cols: list[str], rows: list[list]) -> None:
    import pandas as pd
    with pd.option_context("display.max_columns", None, "display.width", 200, "display.max_colwidth", 40):
        print(pd.DataFrame(rows, columns=cols).to_string(index=False))


def main(argv: list[str] | None = None) -> None:
    ap = argparse.ArgumentParser(prog="plano", description=__doc__)
    sub = ap.add_subparsers(dest="cmd")

    p = sub.add_parser("home", help="the project list (the default)")
    p.add_argument("--port", type=int, default=8765)
    p.add_argument("--no-browser", action="store_true")

    p = sub.add_parser("init", help="create a project")
    p.add_argument("path", nargs="?", default=".")
    p.add_argument("--example", choices=["retail"], help="start from an example project")

    p = sub.add_parser("open", help="open the canvas in the browser")
    p.add_argument("path", nargs="?", default=".")
    p.add_argument("--port", type=int, default=8765)
    p.add_argument("--no-browser", action="store_true")

    p = sub.add_parser("run", help="run stale nodes (or the given ones and their upstream)")
    p.add_argument("nodes", nargs="*", help="node ids, e.g. steps/forecast.py")
    p.add_argument("--path", default=".")
    p.add_argument("--force", action="store_true", help="rerun even if up to date")
    p.add_argument("--only", action="store_true", help="run just the given nodes, not their upstream")
    p.add_argument("--downstream", action="store_true", help="also rerun the nodes that read them")
    p.add_argument("--lake", help="lake URL (default: the project's)")

    for name, hlp in (("check", "each node's state, with wiring and syntax problems"), ("status", "same as check")):
        p = sub.add_parser(name, help=hlp)
        p.add_argument("path", nargs="?", default=".")

    p = sub.add_parser("tables", help="tables in the lake, with row counts and columns")
    p.add_argument("--path", default=".")

    p = sub.add_parser("describe", help="a table's columns, statistics and sample rows")
    p.add_argument("table")
    p.add_argument("--path", default=".")
    p.add_argument("--rows", type=int, default=10, help="sample rows (0 for none)")

    p = sub.add_parser("query", help="a read-only DuckDB query over the lake tables")
    p.add_argument("sql")
    p.add_argument("--path", default=".")
    p.add_argument("--limit", type=int, default=50)

    p = sub.add_parser("inspect", help="the raw top of a spreadsheet or CSV (every sheet), to choose source settings")
    p.add_argument("file")
    p.add_argument("--rows", type=int, default=15)

    p = sub.add_parser("agents", help="write AGENTS.md and CLAUDE.md, so coding agents know how the project works")
    p.add_argument("path", nargs="?", default=".")

    p = sub.add_parser("lake", help="copy the lake to or from the cloud lake")
    p.add_argument("direction", choices=["push", "pull"])
    p.add_argument("--path", default=".")
    p.add_argument("--to", help="cloud lake URL (default: cloud.lake in plano.yaml)")

    a = ap.parse_args(argv)
    if a.cmd is None:
        a = ap.parse_args(["home", *(argv if argv is not None else sys.argv[1:])])

    if a.cmd == "init":
        root = Path(a.path)
        (scaffold.init_example if a.example else scaffold.init)(root)
        from . import home
        home.remember(root)
        print(f"created {'the ' + a.example + ' example' if a.example else 'a project'} in {root.resolve()}")
        print(f"next: plano open {a.path}")
    elif a.cmd in ("open", "home"):
        import uvicorn

        from . import home
        from .server import create_app
        url = f"http://127.0.0.1:{a.port}"
        if a.cmd == "open":
            project = Project(a.path)
            home.remember(project.root)
            print(f"Plano: {project.name} at {url}")
            app = create_app(project.root)
        else:
            print(f"Plano at {url}")
            url += "/#/home"
            app = create_app(None)
        if not a.no_browser:
            webbrowser.open(url)
        uvicorn.run(app, host="127.0.0.1", port=a.port, log_level="warning")
    elif a.cmd == "run":
        project = Project(a.path)

        def show(e: dict) -> None:
            if e["type"] == "node_finished":
                extra = e.get("note") or (f"{e['seconds']}s" if e.get("seconds") is not None else "")
                print(f"  {e['status']:8} {e['node']}  {extra}")
                if e.get("error"):
                    print("    " + e["error"].strip().replace("\n", "\n    "))
        rec = run(project, _lake(project, a.lake), a.nodes or None, a.force, on_event=show,
                  only=a.only, downstream=a.downstream)
        print(f"run {rec['id']}: {'ok' if rec['ok'] else 'failed'}")
        sys.exit(0 if rec["ok"] else 1)
    elif a.cmd in ("check", "status"):
        project = Project(a.path)
        problems = project.problems()
        st = node_status(project, _lake(project, None).manifest()["tables"], problems)
        bad = 0
        for nid in project.order():
            n = project.nodes[nid]
            ins = f"  <- {', '.join(n.inputs)}" if n.inputs else ""
            print(f"  {st[nid]:6} {nid}{ins}")
            for msg in ([n.error] if n.error else []) + problems.get(nid, []):
                bad += 1
                print("         ! " + str(msg).strip().replace("\n", "\n           "))
        print(f"{len(project.nodes)} nodes, {bad} problem{'s' if bad != 1 else ''}")
        sys.exit(1 if bad else 0)
    elif a.cmd == "tables":
        project = Project(a.path)
        for t, v in sorted(_lake(project, None).manifest()["tables"].items()):
            cols = ", ".join(c["name"] if isinstance(c, dict) else str(c) for c in v.get("columns", []))
            print(f"  {t}  ({v['rows']} rows, from {v.get('node')})\n      {cols}")
    elif a.cmd in ("describe", "query"):
        project = Project(a.path)
        tb = Tables(_lake(project, None))
        try:
            out = tb.describe(a.table, a.rows) if a.cmd == "describe" else tb.query(a.sql, a.limit)
        except Exception as e:
            sys.exit(f"{type(e).__name__}: {e}")
        if a.cmd == "describe":
            sample = out.pop("sample", None)
            print(json.dumps(out, indent=1, default=str))
            if sample:
                print("sample:")
                _print_rows([c["column_name"] for c in out["columns"]], sample)
        else:
            _print_rows([c["name"] for c in out["columns"]], out["rows"])
            if out["truncated"]:
                print(f"(first {a.limit} rows)")
    elif a.cmd == "inspect":
        out = inspect_file(Path(a.file), a.rows)
        for sheet, v in out.items():
            if sheet == "top_lines":
                print("\n".join(v))
                continue
            print(f"sheet {sheet!r} ({v['columns']} columns):")
            for i, r in enumerate(v["top_rows"], 1):
                print(f"  {i:>3} | " + " | ".join("" if str(x) in ("nan", "None") else str(x) for x in r))
    elif a.cmd == "agents":
        print(scaffold.write_agent_docs(Path(a.path), overwrite=True))
    elif a.cmd == "lake":
        project = Project(a.path)
        local, cloud = _lake(project, None), _cloud_lake(project, a.to)
        src, dst = (local, cloud) if a.direction == "push" else (cloud, local)
        print(f"copied {src.copy_to(dst)} files from {src.url} to {dst.url}")


if __name__ == "__main__":
    main()
