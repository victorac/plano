"""The local server behind the canvas: project, runs, tables, assistant, Git."""

import json
import platform
import queue
import shutil
import subprocess
import threading
from pathlib import Path

from fastapi import Body, FastAPI, HTTPException
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles

from . import changes, gitutil, home, proposals, runner
from .agent import Agent
from .data import Tables
from .lake import Lake
from .project import (KIND_DIR, KIND_EXT, TEMPLATES, YAML_KINDS, Project, edit_inputs_any, is_node_path,
                      library_params, parse_node, rename_node, render, template_kind)

WEB_DIST = Path(__file__).with_name("web_dist")

AGGS = ("sum", "avg", "count", "min", "max", "median")


def chart_agg(cfg: dict) -> str | None:
    a = cfg.get("agg") or ("sum" if cfg.get("sum") else None)
    return a if a in AGGS else None


def clean_chart(cfg: dict) -> dict:
    """Keep only the settings that mean something for the chart's type, in a stable order."""
    mark = cfg.get("mark", "table")
    keep = ["title", "description", "table", "mark"]
    if mark == "table":
        keep += ["limit"]
    else:
        keep += ["x", "y", "agg", "color", "fx"] + (["sort"] if mark == "bar" else [])
    out = {k: cfg[k] for k in keep if k in cfg}
    if mark != "table" and "agg" not in out and cfg.get("sum"):
        out["agg"] = "sum"
    if out.get("agg") not in AGGS:
        out.pop("agg", None)
    return out


NEW_NODE = {
    "sql": "-- {doc}\n-- inputs: {inputs}\n-- output: {name}\nselect *\nfrom {first}\n",
    "python": '"""{doc}"""\n\ninputs = {inputs_list}\noutputs = ["{name}"]\n\n\ndef run(ctx):\n    df = ctx.read("{first}")\n    return df\n',
    "chart": "title: {doc}\ntable: {first}\nmark: table\n",
    "export": "description: {doc}\ntable: {first}\nformat: xlsx\npath: output/{name}.xlsx\n",
    "source": "description: {doc}\nkind: excel\npath: data/{name}.xlsx\nsheet: 0\nheader_row: 1\n",
}


class RunState:
    def __init__(self):
        self.lock = threading.Lock()
        self.active = False
        self.events: list[dict] = []
        self.last: dict | None = None


def chat_path(root: Path, key: str) -> Path:
    """Where a conversation is kept: .plano/chats/project.json, or one file per node id."""
    return root / ".plano" / "chats" / (key.replace("/", "__") + ".json")


class ProjectCtx:
    """What the server keeps per open project: its run, assistant and chat lock."""
    def __init__(self, root: Path, provider):
        self.root = root
        self.state = RunState()
        self.provider = provider
        self.threads: dict[str, tuple[Agent, threading.Lock]] = {}

    def thread(self, key: str | None) -> tuple[Agent, threading.Lock]:
        """One conversation per scope: "project" (the canvas) or a node id (its page)."""
        key = key or "project"
        if key not in self.threads:
            self.threads[key] = (Agent(lambda: Project(self.root), self.provider,
                                       focus=None if key == "project" else key,
                                       path=chat_path(self.root, key)), threading.Lock())
        return self.threads[key]


def create_app(root: Path | None = None, provider=None) -> FastAPI:
    """The app for one project (root), or the home page (root None) from which projects are opened."""
    app = FastAPI(title="Plano", docs_url="/api/docs", openapi_url="/api/openapi.json")
    ctxs: dict[str, ProjectCtx] = {}
    current: dict = {"ctx": None}

    def switch(r: Path) -> ProjectCtx:
        r = Path(r).resolve()
        Project(r)  # must be a project
        current["ctx"] = ctxs.setdefault(str(r), ProjectCtx(r, provider))
        return current["ctx"]

    if root is not None:
        switch(root)

    def cur() -> ProjectCtx:
        if current["ctx"] is None:
            raise HTTPException(409, "no project is open")
        return current["ctx"]

    def project() -> Project:
        return Project(cur().root)

    @app.middleware("http")
    async def local_only(request, call_next):
        # This server can run code, so only the Plano UI itself may call it: the Host must be
        # local (no DNS rebinding) and changes need a custom header (other sites can't send one
        # without a CORS preflight, which this server never allows).
        host = (request.headers.get("host") or "").rsplit(":", 1)[0]
        if host not in ("127.0.0.1", "localhost", "testserver"):
            return JSONResponse({"detail": "forbidden host"}, status_code=403)
        if request.method not in ("GET", "HEAD", "OPTIONS") and request.headers.get("x-plano") != "1":
            return JSONResponse({"detail": "missing X-Plano header"}, status_code=403)
        return await call_next(request)

    def lake(p: Project | None = None) -> Lake:
        return Lake((p or project()).lake_url)

    def bad(e: Exception, code: int = 400):
        raise HTTPException(code, f"{type(e).__name__}: {e}")

    @app.get("/api/project")
    def get_project():
        p = project()
        tables = lake(p).manifest()["tables"]
        problems = p.problems()
        status = runner.node_status(p, tables, problems)
        state = cur().state
        last = (state.last or {}).get("nodes", {})
        nodes = []
        for n in p.nodes.values():
            d = n.to_dict()
            d.update(state=status.get(n.id), problems=problems.get(n.id, []),
                     rows={o: tables[o]["rows"] for o in n.outputs if o in tables},
                     last_run={k: v for k, v in last.get(n.id, {}).items() if k != "log"} or None)
            nodes.append(d)
        return {
            "name": p.name, "root": str(p.root), "lake": p.lake_url,
            "cloud_lake": (p.config.get("cloud") or {}).get("lake"),
            "llm": {k: v for k, v in (p.config.get("llm") or {}).items() if "key" not in k},
            "nodes": nodes, "edges": p.edges(), "layout": p.layout(),
            "proposals": [proposals.summary(p, x) for x in proposals.pending(p)],
            "git": {**gitutil.status(p.root), **(changes.sync_status(p) if gitutil.is_repo(p.root) else {})},
            "running": state.active, "editor": p.config.get("editor"),
        }

    @app.put("/api/layout")
    def put_layout(layout: dict = Body(...)):
        project().save_layout(layout)
        return {"ok": True}

    @app.get("/api/file")
    def get_file(path: str):
        p = project()
        try:
            f = p.safe_path(path)
            return {"path": path, "content": f.read_text() if f.exists() else None}
        except Exception as e:
            bad(e)

    @app.put("/api/file")
    def put_file(body: dict = Body(...)):
        """The user's own edit of a node file (committed with /api/git/commit)."""
        p = project()
        try:
            rel = proposals.check_path(p, body["path"])
            f = p.safe_path(rel)
            if body.get("content") is None:
                f.unlink(missing_ok=True)
            else:
                f.parent.mkdir(parents=True, exist_ok=True)
                f.write_text(body["content"])
            return {"ok": True}
        except Exception as e:
            bad(e)

    @app.post("/api/nodes")
    def new_node(body: dict = Body(...)):
        """Create a node file from a template: {kind, name, inputs, doc}."""
        p = project()
        kind, name = body["kind"], body["name"].strip().lower().replace(" ", "_").replace("-", "_")
        inputs = [i for i in body.get("inputs", []) if i]
        rel = f"{KIND_DIR[kind]}/{name}{KIND_EXT.get(kind, '.yaml')}"
        if (p.root / rel).exists():
            raise HTTPException(409, f"{rel} already exists")
        text = NEW_NODE[kind].format(doc=body.get("doc") or name.replace("_", " ").capitalize(), name=name,
                                     inputs=", ".join(inputs), inputs_list=json.dumps(inputs),
                                     first=inputs[0] if inputs else "some_table")
        (p.root / rel).parent.mkdir(exist_ok=True)
        (p.root / rel).write_text(text)
        return {"id": rel}

    @app.post("/api/nodes/rename")
    def rename(body: dict = Body(...)):
        """Rename a node: {id, name}. Its table and the nodes reading it follow."""
        p = project()
        if body["id"] not in p.nodes:
            raise HTTPException(404, "no such node")
        try:
            new = rename_node(p, body["id"], body["name"])
            # the node's conversation follows it
            old_chat = chat_path(p.root, body["id"])
            if old_chat.exists():
                old_chat.replace(chat_path(p.root, new))
            cur().threads.pop(body["id"], None)
            return {"id": new}
        except Exception as e:
            bad(e)

    @app.post("/api/connect")
    def connect(body: dict = Body(...)):
        """Draw or delete an edge: {target, table, remove?} edits the target node's inputs."""
        p = project()
        try:
            rel = proposals.check_path(p, body["target"])
            f = p.safe_path(rel)
            kw = {"remove": body["table"]} if body.get("remove") else {"add": body["table"]}
            f.write_text(edit_inputs_any(rel, f.read_text(), **kw))
            return {"ok": True}
        except Exception as e:
            bad(e)

    # tables and charts
    @app.get("/api/tables/{name}")
    def table(name: str, limit: int = 100):
        try:
            return Tables(lake()).preview(name, limit)
        except KeyError as e:
            bad(e, 404)

    @app.post("/api/query")
    def query(body: dict = Body(...)):
        try:
            return Tables(lake()).query(body["sql"], int(body.get("limit", 1000)))
        except Exception as e:
            bad(e)

    @app.get("/api/charts/{name}")
    def chart(name: str):
        p = project()
        node = p.nodes.get(f"charts/{name}.yaml")
        if node is None:
            raise HTTPException(404, "no such chart")
        cfg = node.config
        t = Tables(lake(p))
        try:
            agg = chart_agg(cfg)
            if cfg.get("mark", "table") != "table" and agg:
                keys = [k for k in (cfg.get("x"), cfg.get("color"), cfg.get("fx")) if k]
                k = ", ".join(f'"{c}"' for c in keys)
                y = cfg.get("y") or "count"
                val = "count(*)" if agg == "count" else f'{agg}("{cfg["y"]}")'
                data = t.query(f'select {k}, {val} as "{y}" from "{cfg["table"]}" group by all order by {k}')
            else:
                data = t.query(f'select * from "{cfg["table"]}"', int(cfg.get("limit", 5000)))
        except Exception as e:
            return {"spec": cfg, "error": str(e)}
        return {"spec": cfg, **data}

    # runs
    @app.post("/api/run")
    def start_run(body: dict = Body(default={})):
        ctx = cur()
        state = ctx.state
        with state.lock:
            if state.active:
                raise HTTPException(409, "a run is already in progress")
            state.active, state.events = True, []

        def work():
            try:
                p = Project(ctx.root)
                state.last = runner.run(p, lake(p), body.get("nodes") or None, bool(body.get("force")),
                                        on_event=state.events.append, only=bool(body.get("only")),
                                        downstream=bool(body.get("downstream")))
            except Exception as e:
                state.events.append({"type": "run_finished", "ok": False, "error": str(e)})
            finally:
                state.active = False

        threading.Thread(target=work, daemon=True).start()
        return {"ok": True}

    @app.get("/api/run")
    def run_status():
        state = cur().state
        return {"active": state.active, "events": state.events, "last": state.last}

    @app.get("/api/runs")
    def runs():
        lk = lake()
        ids = sorted((k for k in lk.list("runs/") if k.endswith(".json")), reverse=True)[:30]
        out = []
        for k in ids:
            r = lk.read_json(k) or {}
            out.append({k2: r.get(k2) for k2 in ("id", "started", "finished", "ok", "commit", "lake")}
                       | {"nodes": {n: v.get("status") for n, v in r.get("nodes", {}).items()}})
        return out

    @app.get("/api/node-log")
    def node_log(node: str):
        last = (cur().state.last or {}).get("nodes", {}).get(node)
        return last or {}

    # proposals
    @app.get("/api/proposals/{pid}")
    def get_proposal(pid: str):
        p = project()
        try:
            prop = proposals.get(p, pid)
        except KeyError:
            raise HTTPException(404, "no such proposal")
        return {**proposals.summary(p, prop), "files": proposals.diff(prop)}

    @app.post("/api/proposals/{pid}/accept")
    def accept(pid: str):
        try:
            return {"paths": proposals.accept(project(), pid)}
        except Exception as e:
            bad(e, 409)

    @app.post("/api/proposals/{pid}/reject")
    def reject(pid: str):
        proposals.reject(project(), pid)
        return {"ok": True}

    # assistant
    @app.get("/api/chat")
    def chat_history(thread: str = "project"):
        agent, lock = cur().thread(thread)
        return {"events": agent.transcript, "busy": lock.locked()}

    @app.post("/api/chat")
    def chat(body: dict = Body(...)):
        text = (body.get("message") or "").strip()
        ctx = body.get("context") or []
        if not text:
            raise HTTPException(400, "empty message")
        agent, chat_lock = cur().thread(body.get("thread"))
        if not chat_lock.acquire(blocking=False):
            raise HTTPException(409, "the assistant is still working")
        q: queue.Queue = queue.Queue()

        def work():
            try:
                for ev in agent.send(text, ctx):
                    q.put(ev)
            finally:
                chat_lock.release()
                q.put(None)

        threading.Thread(target=work, daemon=True).start()

        def stream():
            while (ev := q.get()) is not None:
                yield json.dumps(ev, default=str) + "\n"

        return StreamingResponse(stream(), media_type="application/x-ndjson")

    @app.delete("/api/chat")
    def chat_reset(thread: str = "project"):
        agent, _ = cur().thread(thread)
        agent.reset()
        agent._provider = provider  # pick up llm settings changes
        return {"ok": True}

    # git
    @app.get("/api/git/log")
    def git_log():
        return gitutil.log(project().root)

    @app.post("/api/git/commit")
    def git_commit(body: dict = Body(...)):
        try:
            return {"commit": gitutil.commit(project().root, body.get("message") or "Update pipeline")}
        except Exception as e:
            bad(e)

    @app.post("/api/lake/push")
    def lake_push():
        p = project()
        url = (p.config.get("cloud") or {}).get("lake")
        if not url:
            raise HTTPException(400, "set cloud.lake in plano.yaml first")
        try:
            return {"copied": lake(p).copy_to(Lake(url)), "to": url}
        except Exception as e:
            bad(e)

    # files, library, review
    @app.get("/api/files")
    def files():
        return changes.file_tree(project())

    @app.post("/api/open")
    def open_file(body: dict = Body(...)):
        """Open a project file in the user's editor (`editor` in plano.yaml, else VS Code, else the OS)."""
        p = project()
        f = p.safe_path(body["path"])
        cmd = p.config.get("editor")
        if cmd:
            args = [*cmd.split(), str(f)]
        elif shutil.which("code"):
            args = ["code", "--goto", f"{f}:{int(body.get('line') or 1)}"] if f.is_file() else ["code", str(f)]
        else:
            args = {"Darwin": ["open"], "Windows": ["cmd", "/c", "start", ""]}.get(platform.system(), ["xdg-open"]) + [str(f)]
        try:
            subprocess.Popen(args, cwd=p.root, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        except Exception as e:
            bad(e)
        return {"ok": True, "with": args[0]}

    @app.delete("/api/nodes")
    def delete_node(id: str):
        p = project()
        if id not in p.nodes:
            raise HTTPException(404, "no such node")
        p.safe_path(id).unlink()
        return {"ok": True}

    @app.get("/api/tables/{name}/page")
    def table_page(name: str, offset: int = 0, limit: int = 50, where: str | None = None,
                   order: str | None = None, desc: bool = False):
        try:
            return Tables(lake()).page(name, offset, min(limit, 1000), where, order, desc)
        except KeyError as e:
            bad(e, 404)
        except Exception as e:
            bad(e)

    @app.get("/api/tables/{name}/stats")
    def table_stats(name: str):
        try:
            return Tables(lake()).stats(name)
        except KeyError as e:
            bad(e, 404)

    @app.get("/api/tables/{name}/download")
    def table_download(name: str, format: str = "xlsx"):
        import tempfile
        lk = lake()
        info = lk.manifest()["tables"].get(name)
        if info is None:
            raise HTTPException(404, f"no table {name}")
        if format not in runner.EXPORT_FORMATS:
            raise HTTPException(400, f"format must be one of {', '.join(runner.EXPORT_FORMATS)}")
        with tempfile.TemporaryDirectory() as tmp:
            f = Path(tmp) / f"{name}.{format}"
            runner.write_table_file(lk.read_table(info["key"]), f, format, name)
            data = f.read_bytes()
        mime = {"xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                "csv": "text/csv", "parquet": "application/vnd.apache.parquet"}[format]
        return Response(data, media_type=mime, headers={"Content-Disposition": f'attachment; filename="{name}.{format}"'})

    @app.get("/api/tables/{name}/columns")
    def table_columns(name: str):
        try:
            return Tables(lake()).page(name, 0, 1)["columns"]
        except KeyError as e:
            bad(e, 404)

    @app.put("/api/node-config")
    def node_config(body: dict = Body(...)):
        """Replace a source, chart or export node's settings: {id, config}."""
        import yaml
        p = project()
        node = p.nodes.get(body["id"])
        if node is None or node.kind not in YAML_KINDS or node.uses:
            raise HTTPException(400, "only source, chart and export nodes have settings (template nodes: use Parameters)")
        cfg = {k: v for k, v in (body.get("config") or {}).items() if v not in (None, "", [])}
        if node.kind == "chart":
            cfg = clean_chart(cfg)
        p.safe_path(node.id).write_text(yaml.safe_dump(cfg, sort_keys=False, allow_unicode=True))
        return {"ok": True}

    @app.get("/api/templates")
    def templates():
        return project().templates()

    def _clean(name: str) -> str:
        return name.strip().lower().replace(" ", "_").replace("-", "_")

    @app.post("/api/templates/use")
    def template_use(body: dict = Body(...)):
        """Make a node from a template: {template, name, params, copy, description}."""
        import yaml
        p = project()
        tpl = body["template"]
        kind = template_kind(tpl)
        f = p.safe_path(tpl)
        if kind is None or not f.exists():
            raise HTTPException(404, "no such template")
        name = _clean(body["name"])
        params = {k: v for k, v in (body.get("params") or {}).items() if v not in (None, "")}
        if body.get("copy"):
            rel = f"{KIND_DIR[kind]}/{name}{KIND_EXT.get(kind, '.yaml')}"
            try:
                text = render(f.read_text(), params)
            except KeyError as e:
                bad(e)
        else:
            rel = f"{KIND_DIR[kind]}/{name}.yaml"
            text = yaml.safe_dump({"description": body.get("description") or None, "uses": tpl, "params": params},
                                  sort_keys=False, allow_unicode=True).replace("description: null\n", "")
        if (p.root / rel).exists() or any(n.name == name for n in p.nodes.values()):
            raise HTTPException(409, f"a node named {name} already exists")
        (p.root / rel).parent.mkdir(exist_ok=True)
        (p.root / rel).write_text(text)
        return {"id": rel}

    @app.put("/api/node-params")
    def node_params(body: dict = Body(...)):
        """Set a template node's parameters: {id, params}."""
        import yaml
        p = project()
        node = p.nodes.get(body["id"])
        if node is None or not node.uses:
            raise HTTPException(400, "not a node made from a template")
        f = p.safe_path(node.id)
        cfg = yaml.safe_load(f.read_text()) or {}
        params = {}
        for k, v in (body.get("params") or {}).items():
            if v in (None, ""):
                continue
            try:
                params[k] = yaml.safe_load(str(v)) if isinstance(v, str) and v.strip() else v
            except Exception:
                params[k] = v
        cfg["params"] = params
        f.write_text(yaml.safe_dump(cfg, sort_keys=False, allow_unicode=True))
        return {"ok": True}

    @app.post("/api/templates/save")
    def template_save(body: dict = Body(...)):
        """Save a node as a template: {node, name}. A single input table becomes the {{table}} parameter."""
        import re
        p = project()
        node = p.nodes.get(body["node"])
        if node is None or node.uses:
            raise HTTPException(400, "pick a node that isn't already made from a template")
        name = _clean(body.get("name") or node.name)
        rel = f"{TEMPLATES}/{name}{KIND_EXT.get(node.kind) or '.' + node.kind + '.yaml'}"
        if (p.root / rel).exists() and not body.get("dry"):
            raise HTTPException(409, f"{rel} already exists")
        text = (p.root / node.id).read_text()
        if len(node.inputs) == 1 and body.get("param", True):
            t = node.inputs[0]
            text = re.sub(rf"\b{re.escape(t)}\b", "{{table}}", text)
            text = f"{'--' if node.kind == 'sql' else '#'} param table: table to read = {t}\n" + text
        if body.get("dry"):
            return {"id": rel, "text": text, "params": library_params(text), "exists": (p.root / rel).exists()}
        (p.root / TEMPLATES).mkdir(exist_ok=True)
        (p.root / rel).write_text(text)
        return {"id": rel, "params": library_params(text)}

    # home: the project list
    @app.get("/api/home")
    def get_home():
        c = current["ctx"]
        return {"current": str(c.root) if c else None, "projects": home.projects(),
                "folder": str(home.default_folder())}

    def _opened(r: Path) -> dict:
        switch(r)
        return {"path": str(r), "name": Project(r).name}

    @app.post("/api/home/open")
    def home_open(body: dict = Body(...)):
        try:
            return _opened(home.open_existing(body["path"]))
        except Exception as e:
            bad(e)

    @app.post("/api/home/create")
    def home_create(body: dict = Body(...)):
        try:
            return _opened(home.create(body.get("name") or "", body.get("folder") or None, body.get("example")))
        except Exception as e:
            bad(e)

    @app.post("/api/home/clone")
    def home_clone(body: dict = Body(...)):
        try:
            return _opened(home.clone(body["url"], body.get("folder") or None))
        except Exception as e:
            bad(e)

    @app.post("/api/home/forget")
    def home_forget(body: dict = Body(...)):
        home.forget(body["path"])
        c = current["ctx"]
        if c and str(c.root) == str(Path(body["path"]).resolve()):
            current["ctx"] = None
        return {"ok": True}

    @app.get("/api/changes")
    def get_changes():
        return changes.changes(project())

    @app.get("/api/changes/diff")
    def get_diff(path: str):
        try:
            return changes.diff(project(), path)
        except Exception as e:
            bad(e)

    @app.post("/api/changes/checks")
    def get_checks(body: dict = Body(...)):
        return changes.checks(project(), body.get("paths") or [])

    @app.post("/api/changes/suggest")
    def suggest(body: dict = Body(...)):
        return {"message": changes.suggest_message(project(), body.get("paths") or [])}

    @app.post("/api/changes/commit")
    def do_commit(body: dict = Body(...)):
        p = project()
        try:
            head = changes.commit(p, body.get("paths") or [], body.get("message") or "", body.get("details") or "")
        except Exception as e:
            bad(e)
        pushed = None
        if head and body.get("push"):
            try:
                pushed = changes.push(p)
            except Exception as e:
                return {"commit": head, "push_error": str(e)}
        return {"commit": head, "pushed": pushed}

    @app.post("/api/git/push")
    def git_push():
        try:
            return {"result": changes.push(project())}
        except Exception as e:
            bad(e)

    @app.post("/api/git/pull")
    def git_pull():
        try:
            return {"result": changes.pull(project())}
        except Exception as e:
            bad(e)

    @app.get("/api/history")
    def get_history(path: str | None = None, n: int = 30):
        return changes.history(project(), path, n)

    # the built UI
    if WEB_DIST.exists():
        app.mount("/assets", StaticFiles(directory=WEB_DIST / "assets"), name="assets")

        @app.get("/{path:path}")
        def spa(path: str):
            f = WEB_DIST / path
            return FileResponse(f if path and f.is_file() else WEB_DIST / "index.html")

    return app


__all__ = ["create_app", "is_node_path", "parse_node"]
