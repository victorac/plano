"""plano: home (default) | init | open | run | status | lake push/pull"""

import argparse
import sys
import webbrowser
from pathlib import Path

from . import scaffold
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
    p.add_argument("--lake", help="lake URL (default: the project's)")

    p = sub.add_parser("status", help="show each node's state")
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
        rec = run(project, _lake(project, a.lake), a.nodes or None, a.force, on_event=show)
        print(f"run {rec['id']}: {'ok' if rec['ok'] else 'failed'}")
        sys.exit(0 if rec["ok"] else 1)
    elif a.cmd == "status":
        project = Project(a.path)
        st = node_status(project, _lake(project, None).manifest()["tables"])
        for nid in project.order():
            print(f"  {st[nid]:6} {nid}")
    elif a.cmd == "lake":
        project = Project(a.path)
        local, cloud = _lake(project, None), _cloud_lake(project, a.to)
        src, dst = (local, cloud) if a.direction == "push" else (cloud, local)
        print(f"copied {src.copy_to(dst)} files from {src.url} to {dst.url}")


if __name__ == "__main__":
    main()
