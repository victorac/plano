import json
import os

import pytest
from fastapi.testclient import TestClient

from plano import gitutil, proposals, scaffold
from plano.agent import Agent, OpenAICompatible
from plano.lake import Lake
from plano.project import Project, parse_node
from plano.runner import node_status, run
from plano.server import create_app

os.environ["PLANO_NO_UV"] = "1"  # run nodes with this interpreter (faster, no network)
os.environ.setdefault("GIT_AUTHOR_NAME", "test")
os.environ.setdefault("GIT_AUTHOR_EMAIL", "test@example.com")
os.environ.setdefault("GIT_COMMITTER_NAME", "test")
os.environ.setdefault("GIT_COMMITTER_EMAIL", "test@example.com")


@pytest.fixture
def proj(tmp_path):
    root = tmp_path / "retail"
    scaffold.init_example(root)
    return Project(root)


def test_parse_nodes():
    n = parse_node("steps/a.sql", "-- Clean it\n-- inputs: x, y\n-- output: z\nselect 1")
    assert (n.kind, n.inputs, n.outputs, n.doc) == ("sql", ["x", "y"], ["z"], "Clean it")
    n = parse_node("steps/b.py", '"""Doc."""\ninputs = ["z"]\noutputs = ["w"]\ndef run(ctx): pass\n')
    assert (n.kind, n.inputs, n.outputs, n.doc) == ("python", ["z"], ["w"], "Doc.")
    assert parse_node("steps/c.py", "def (").error


def test_graph(proj):
    assert proj.order()[:2] == ["sources/vendas.yaml", "steps/clean_sales.sql"]
    assert {"source": "steps/monthly.sql", "target": "steps/forecast.py", "table": "monthly"} in proj.edges()
    assert not proj.problems()


def test_run_and_staleness(proj):
    lake = Lake(proj.lake_url)
    rec = run(proj, lake)
    assert rec["ok"], rec
    tables = lake.manifest()["tables"]
    assert tables["clean_sales"]["rows"] == 4 * 8 * 35  # stores x products x months; totals row dropped
    assert set(node_status(proj, tables).values()) == {"fresh"}

    (proj.root / "steps/monthly.sql").write_text((proj.root / "steps/monthly.sql").read_text() + "\n-- edited\n")
    p2 = Project(proj.root)
    st = node_status(p2, tables)
    assert st["steps/monthly.sql"] == "stale" and st["steps/forecast.py"] == "stale"
    assert st["steps/clean_sales.sql"] == "fresh"
    rec = run(p2, lake)
    # monthly reran, but its output didn't change (same content hash), so forecast is still up to date
    assert [n for n, r in rec["nodes"].items() if r["status"] == "ok"] == ["steps/monthly.sql"]
    assert rec["nodes"]["steps/forecast.py"]["status"] == "skipped"


def test_error_blocks_downstream(proj):
    (proj.root / "steps/monthly.sql").write_text("-- inputs: clean_sales\nselect nope from clean_sales")
    rec = run(Project(proj.root), Lake(proj.lake_url))
    assert rec["nodes"]["steps/monthly.sql"]["status"] == "error"
    assert "nope" in rec["nodes"]["steps/monthly.sql"]["error"]
    assert rec["nodes"]["steps/forecast.py"]["status"] == "blocked"


def test_cloud_run_uses_snapshot(proj, tmp_path):
    local = Lake(proj.lake_url)
    run(proj, local)
    cloud = Lake(f"file://{tmp_path / 'bucket'}")
    assert local.copy_to(cloud) > 0
    (proj.root / "data/vendas.xlsx").unlink()  # the cloud runner doesn't have the file
    rec = run(Project(proj.root), cloud, force=True)
    assert rec["ok"]
    assert rec["nodes"]["sources/vendas.yaml"]["status"] == "skipped"
    assert rec["nodes"]["steps/forecast.py"]["status"] == "ok"


def test_proposal_accept_commits(proj):
    prop = proposals.create(proj, "Add top products", [
        {"path": "steps/top.sql", "content": "-- inputs: clean_sales\nselect product, sum(units) u from clean_sales group by 1"}])
    s = proposals.summary(proj, prop)
    assert s["proposed"][0]["change"] == "add" and s["proposed"][0]["inputs"] == ["clean_sales"]
    assert "+-- inputs: clean_sales" in proposals.diff(prop)[0]["diff"]
    paths = proposals.accept(proj, prop["id"])
    assert paths == ["steps/top.sql"] and (proj.root / "steps/top.sql").exists() and not proposals.pending(proj)
    from plano import changes
    ch = changes.changes(Project(proj.root))
    item = ch["groups"][0]["items"][0]
    assert item["by_assistant"] and item["status"] == "added" and "Reads clean_sales" in item["summary"]
    assert changes.suggest_message(Project(proj.root), ["steps/top.sql"]) == "Add top products"
    head = changes.commit(Project(proj.root), ["steps/top.sql"], "Add top products")
    hist = changes.history(Project(proj.root))
    assert head and hist[0]["message"] == "Add top products" and hist[0]["assistant"]
    assert not changes.assistant_paths(proj)
    with pytest.raises(ValueError):
        proposals.create(proj, "x", [{"path": "../evil.py", "content": ""}])


class Scripted:
    """A fake provider that replays tool calls, then answers."""

    def __init__(self, turns):
        self.turns, self.seen = list(turns), []

    def complete(self, system, messages, tools):
        self.seen.append(messages[-1])
        return self.turns.pop(0)


def test_agent_tries_and_proposes(proj):
    run(proj, Lake(proj.lake_url))
    sql = "-- Units per product\n-- inputs: clean_sales\nselect product, sum(units) as units from clean_sales group by 1"
    fake = Scripted([
        [{"type": "tool_use", "id": "1", "name": "describe_table", "input": {"name": "clean_sales"}}],
        [{"type": "tool_use", "id": "2", "name": "try_node", "input": {"path": "steps/by_product.sql", "content": sql}}],
        [{"type": "tool_use", "id": "3", "name": "propose_changes",
          "input": {"message": "Add units per product", "files": [{"path": "steps/by_product.sql", "content": sql}]}}],
        [{"type": "text", "text": "Proposed a by_product node."}],
    ])
    agent = Agent(lambda: Project(proj.root), fake)
    events = list(agent.send("units per product?"))
    kinds = [e["type"] for e in events]
    assert kinds == ["user", "tool", "tool", "try", "tool", "proposal", "assistant", "done"]
    tried = json.loads(fake.seen[2]["content"][0]["content"])
    assert tried["ok"] and tried["outputs"]["by_product"]["total"] == 8
    assert proposals.pending(Project(proj.root))[0]["message"] == "Add units per product"


def test_openai_message_conversion():
    msgs = [{"role": "user", "content": [{"type": "text", "text": "hi"}]},
            {"role": "assistant", "content": [{"type": "text", "text": "look"},
                                              {"type": "tool_use", "id": "c1", "name": "list_nodes", "input": {}}]},
            {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "c1", "content": "[]"}]}]
    out = OpenAICompatible._messages("sys", msgs)
    assert [m["role"] for m in out] == ["system", "user", "assistant", "tool"]
    assert out[2]["tool_calls"][0]["function"]["name"] == "list_nodes"


def test_server(proj):
    c = TestClient(create_app(proj.root, provider=Scripted([[{"type": "text", "text": "hello"}]])))
    p = c.get("/api/project").json()
    assert {n["state"] for n in p["nodes"]} == {"new"} and len(p["edges"]) == 6
    assert c.post("/api/run", json={}).status_code == 403  # no X-Plano header
    h = {"X-Plano": "1"}
    assert c.post("/api/run", json={}, headers=h).json()["ok"]
    for _ in range(200):
        if not c.get("/api/run").json()["active"]:
            break
        __import__("time").sleep(0.05)
    assert c.get("/api/run").json()["last"]["ok"]
    assert c.get("/api/tables/monthly").json()["total"] == 4 * 3 * 35
    v = c.get("/api/charts/sales_forecast").json()
    assert v["spec"]["mark"] == "line" and v["rows"]
    lines = [json.loads(x) for x in c.post("/api/chat", json={"message": "hi"}, headers=h).text.splitlines()]
    assert [e["type"] for e in lines] == ["user", "assistant", "done"]
    # each node page has its own conversation, apart from the project's
    assert c.get("/api/chat?thread=steps/monthly.sql").json()["events"] == []
    assert len(c.get("/api/chat").json()["events"]) == 2
    # conversations are kept in .plano/chats and come back after a restart
    assert (proj.root / ".plano/chats/project.json").exists()
    c2 = TestClient(create_app(proj.root))
    assert len(c2.get("/api/chat").json()["events"]) == 2
    c2.delete("/api/chat", headers=h)
    assert not (proj.root / ".plano/chats/project.json").exists()
    r = c.post("/api/nodes", json={"kind": "sql", "name": "my step", "inputs": ["monthly"]}, headers=h)
    assert r.json()["id"] == "steps/my_step.sql"
    assert any(n["id"] == "steps/my_step.sql" for n in c.get("/api/project").json()["nodes"])
    assert c.get("/api/project", headers={"host": "evil.com"}).status_code == 403


def test_edit_inputs():
    from plano.project import edit_inputs
    sql = "-- Doc\n-- inputs: a\n-- output: x\nselect 1"
    assert parse_node("steps/x.sql", edit_inputs("steps/x.sql", sql, add="b")).inputs == ["a", "b"]
    assert parse_node("steps/x.sql", edit_inputs("steps/x.sql", sql, remove="a")).inputs == []
    py = 'inputs = ["a"]\noutputs = ["y"]\ndef run(ctx): pass\n'
    assert parse_node("steps/y.py", edit_inputs("steps/y.py", py, add="b")).inputs == ["a", "b"]
    assert parse_node("charts/v.yaml", edit_inputs("charts/v.yaml", "title: T\n", add="a")).inputs == ["a"]


def test_templates(proj):
    (proj.root / "templates").mkdir(exist_ok=True)
    (proj.root / "templates/top_n.sql").write_text(
        "-- Keep the top N rows of a measure within each group\n"
        "-- param table: input table\n-- param n: rows to keep = 5\n"
        "-- inputs: {{table}}\n"
        "select * from (select *, row_number() over (partition by {{group}} order by {{measure}} desc) as rank\n"
        "from {{table}}) where rank <= {{n}}\n")
    p = Project(proj.root)
    lib = p.templates()[0]
    assert [x["name"] for x in lib["params"]] == ["table", "group", "measure", "n"]
    assert lib["params"][3]["default"] == "5" and lib["doc"].startswith("Keep the top")
    (proj.root / "steps/top_stores.yaml").write_text(
        "uses: templates/top_n.sql\nparams: {table: monthly, group: category, measure: revenue, n: 2}\n")
    p = Project(proj.root)
    n = p.nodes["steps/top_stores.yaml"]
    assert (n.kind, n.inputs, n.outputs) == ("sql", ["monthly"], ["top_stores"])
    rec = run(p, Lake(p.lake_url))
    assert rec["ok"], rec
    assert Lake(p.lake_url).manifest()["tables"]["top_stores"]["rows"] == 3 * 2  # top 2 rows in each of 3 categories
    # editing the template makes the node stale
    (proj.root / "templates/top_n.sql").write_text((proj.root / "templates/top_n.sql").read_text() + "\n")
    p = Project(proj.root)
    assert node_status(p, Lake(p.lake_url).manifest()["tables"])["steps/top_stores.yaml"] == "stale"
    (proj.root / "steps/bad.yaml").write_text("uses: templates/top_n.sql\nparams: {table: monthly}\n")
    assert "missing parameter" in Project(proj.root).nodes["steps/bad.yaml"].error


def test_exports_and_chart_templates(proj):
    (proj.root / "exports/monthly_xlsx.yaml").write_text("description: For finance\ntable: monthly\nformat: xlsx\n")
    (proj.root / "templates/bar.chart.yaml").write_text(
        "# param table: table to draw\n# param x: categories\ntitle: Totals\ntable: '{{table}}'\nmark: bar\nx: '{{x}}'\ny: revenue\nsum: true\n")
    (proj.root / "charts/by_store.yaml").write_text("uses: templates/bar.chart.yaml\nparams: {table: monthly, x: store}\n")
    p = Project(proj.root)
    ex, ch = p.nodes["exports/monthly_xlsx.yaml"], p.nodes["charts/by_store.yaml"]
    assert (ex.kind, ex.inputs, ex.outputs) == ("export", ["monthly"], [])
    assert (ch.kind, ch.inputs, ch.config["x"]) == ("chart", ["monthly"], "store")
    assert {t["kind"] for t in p.templates()} == {"sql", "chart"}
    rec = run(p, Lake(p.lake_url))
    assert rec["ok"] and rec["nodes"]["exports/monthly_xlsx.yaml"]["status"] == "ok"
    import pandas as pd
    assert len(pd.read_excel(proj.root / "output/monthly_xlsx.xlsx")) == 4 * 3 * 35
    st = node_status(Project(proj.root), Lake(p.lake_url).manifest()["tables"])
    assert st["exports/monthly_xlsx.yaml"] == "fresh" and st["charts/by_store.yaml"] == "fresh"
    assert run(p, Lake(p.lake_url))["nodes"]["exports/monthly_xlsx.yaml"]["status"] == "skipped"


def test_home_and_downloads(proj, tmp_path, monkeypatch):
    monkeypatch.setenv("PLANO_HOME", str(tmp_path / "home"))
    monkeypatch.setenv("PLANO_PROJECTS", str(tmp_path / "projects"))
    c = TestClient(create_app(None))
    h = {"X-Plano": "1"}
    assert c.get("/api/project").status_code == 409
    r = c.post("/api/home/create", json={"name": "Blank one"}, headers=h).json()
    assert r["path"].endswith("blank-one") and c.get("/api/project").json()["name"] == "Blank one"
    assert c.post("/api/home/open", json={"path": str(proj.root)}, headers=h).status_code == 200
    names = [x["name"] for x in c.get("/api/home").json()["projects"]]
    assert names == ["Retail example", "Blank one"]
    assert c.post("/api/run", json={}, headers=h).json()["ok"]
    for _ in range(400):
        if not c.get("/api/run").json()["active"]:
            break
        __import__("time").sleep(0.05)
    d = c.get("/api/tables/monthly/download?format=csv")
    assert d.status_code == 200 and d.text.splitlines()[0].startswith("month,")
    # saving a node as a template turns its input into a parameter
    t = c.post("/api/templates/save", json={"node": "charts/by_category.yaml", "name": "category bars"}, headers=h).json()
    assert t["id"] == "templates/category_bars.chart.yaml" and t["params"][0]["name"] == "table"
    n = c.post("/api/templates/use", json={"template": t["id"], "name": "fc", "params": {"table": "forecast"}}, headers=h).json()
    assert n["id"] == "charts/fc.yaml"
    c.post("/api/home/forget", json={"path": str(proj.root)}, headers=h)
    assert [x["name"] for x in c.get("/api/home").json()["projects"]] == ["Blank one"]


def test_uv_lock_is_saved_automatically(proj):
    (proj.root / "uv.lock").write_text("version = 1\n")
    from plano import changes
    assert all(i["path"] != "uv.lock" for g in changes.changes(proj)["groups"] for i in g["items"])
    changes.commit(proj, ["steps/monthly.sql"], "Start")
    assert "uv.lock" in gitutil._git(proj.root, "ls-files")


def test_rename_and_run_modes(proj):
    from plano.project import downstream, rename_node
    assert downstream(proj, ["steps/monthly.sql"]) == ["charts/by_category.yaml", "charts/sales_forecast.yaml",
                                                      "exports/forecast_for_finance.yaml", "steps/forecast.py",
                                                      "steps/monthly.sql"]
    proj.save_layout({"positions": {"steps/monthly.sql": {"x": 1, "y": 2}}})
    assert rename_node(proj, "steps/monthly.sql", "Per Month") == "steps/per_month.sql"
    p = Project(proj.root)
    assert p.nodes["steps/per_month.sql"].outputs == ["per_month"]
    assert p.nodes["steps/forecast.py"].inputs == ["per_month"]
    assert p.nodes["charts/by_category.yaml"].inputs == ["per_month"]
    assert not p.problems() and "steps/per_month.sql" in p.layout()["positions"]
    with pytest.raises(ValueError):
        rename_node(p, "steps/forecast.py", "clean_sales")  # another node makes that table
    lake = Lake(p.lake_url)
    assert run(p, lake)["ok"]
    rec = run(p, lake, ["steps/per_month.sql"], only=True)
    assert list(rec["nodes"]) == ["steps/per_month.sql"]
    rec = run(p, lake, ["steps/per_month.sql"], downstream=True)
    assert "exports/forecast_for_finance.yaml" in rec["nodes"] and "sources/vendas.yaml" in rec["nodes"]


def test_chart_aggregation_and_clean_settings(proj):
    from plano.server import clean_chart
    assert clean_chart({"title": "t", "table": "x", "mark": "table", "x": "a", "y": "b", "sum": True, "limit": 10}) == \
        {"title": "t", "table": "x", "mark": "table", "limit": 10}
    assert clean_chart({"mark": "line", "x": "a", "y": "b", "sum": True, "sort": "x", "limit": 5}) == \
        {"mark": "line", "x": "a", "y": "b", "agg": "sum"}
    c = TestClient(create_app(proj.root), headers={"X-Plano": "1"})
    run(proj, Lake(proj.lake_url))
    r = c.put("/api/node-config", json={"id": "charts/by_category.yaml",
                                        "config": {"table": "monthly", "mark": "bar", "x": "category", "y": "units", "agg": "avg", "limit": 9}})
    assert r.status_code == 200, r.text
    text = (proj.root / "charts/by_category.yaml").read_text()
    assert "agg: avg" in text and "limit" not in text
    r = c.get("/api/charts/by_category").json()
    assert len(r["rows"]) == 3 and r["columns"][1]["name"] == "units"
    c.put("/api/node-config", json={"id": "charts/by_category.yaml",
                                    "config": {"table": "monthly", "mark": "bar", "x": "category", "agg": "count"}})
    assert c.get("/api/charts/by_category").json()["columns"][1]["name"] == "count"
    r = c.post("/api/templates/save", json={"node": "steps/monthly.sql", "name": "monthly_tpl", "dry": True}).json()
    assert "{{table}}" in r["text"] and not (proj.root / "templates/monthly_tpl.sql").exists()
    r = c.post("/api/templates/save", json={"node": "steps/monthly.sql", "name": "monthly_raw", "param": False, "dry": True}).json()
    assert "{{table}}" not in r["text"] and r["params"] == []


def test_agent_docs_and_cli(tmp_path, capsys):
    from plano import cli
    root = tmp_path / "p"
    cli.main(["init", str(root), "--example", "retail"])
    assert (root / "CLAUDE.md").read_text().startswith("@AGENTS.md")
    assert "plano check" in (root / "AGENTS.md").read_text()
    (root / "CLAUDE.md").write_text("my notes\n")
    cli.main(["agents", str(root)])
    assert (root / "CLAUDE.md").read_text() == "@AGENTS.md\n\nmy notes\n"
    try:
        cli.main(["run", "--path", str(root)])
    except SystemExit as e:
        assert e.code == 0
    capsys.readouterr()
    cli.main(["query", "select count(*) as n from monthly", "--path", str(root)])
    assert "n" in capsys.readouterr().out
    cli.main(["inspect", str(root / "data" / "vendas.xlsx"), "--rows", "4"])
    assert "sheet" in capsys.readouterr().out
    (root / "steps" / "bad.sql").write_text("-- inputs: nope\nselect * from nope\n")
    try:
        cli.main(["check", str(root)])
    except SystemExit as e:
        assert e.code == 1
    assert "not produced by any node" in capsys.readouterr().out
