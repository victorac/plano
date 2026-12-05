"""The assistant: an LLM with tools scoped to one project.

It can look at nodes, tables and source files, try code against the lake
without saving anything, and propose changes. It never writes files itself:
proposals are shown on the canvas and only land when the user accepts them.

Providers: Anthropic, or any OpenAI-compatible API (OpenAI, Ollama, LM Studio,
vLLM...). The conversation is kept in Anthropic's block format and converted
for OpenAI.
"""

import json
import os
from pathlib import Path
from typing import Callable, Iterator

import pandas as pd

from . import proposals, runner
from .data import Tables
from .lake import Lake
from .project import Project, parse_node

MAX_TURNS = 24
TOOL_RESULT_CHARS = 12_000

SYSTEM = """You are the assistant inside Plano, a tool for building data pipelines as nodes on a canvas.
The user supervises everything you do: you never change files directly, you call propose_changes and the
user reviews the diff on the canvas before accepting it.

A project is a folder of node files. Every node's outputs are Parquet tables in the project's lake.
- sources/<name>.yaml: reads a file into the table <name>. Keys: kind (excel | csv), path (relative to the
  project), description, and for excel: sheet, header_row (1-based), columns; for csv: sep, decimal, encoding.
  Both: rename (a mapping of column names).
- steps/<name>.sql: one DuckDB SELECT producing one table. Header comments declare the wiring:
    -- <one-line description>
    -- inputs: table_a, table_b
    -- output: <table>          (defaults to the file name)
  Input tables can be queried by name.
- steps/<name>.py: a Python node. Module docstring = description. Module-level lists `inputs` and `outputs`,
  and a function run(ctx): ctx.read(name) -> pandas DataFrame, ctx.sql(query) -> DataFrame (DuckDB over the
  inputs), ctx.write(name, df), ctx.params (dict). With a single output, run may return the DataFrame.
  Libraries must be listed in the project's pyproject.toml dependencies.
- charts/<name>.yaml: a chart or table for the user. Keys: title, table, mark (line | bar | dot | area | table),
  x, y, color (optional), fx (optional: one panel per value), agg (sum|avg|count|min|max|median: y aggregated, grouped by x, color and fx),
  sort (bar charts: -y | y | x), limit (rows for mark: table).
- exports/<name>.yaml: writes a table to a file on every run. Keys: description, table, format (xlsx | csv | parquet),
  path (in the project, e.g. output/<name>.xlsx), sheet (xlsx).

- A node made from a template is a .yaml file in its kind's folder: `uses: templates/<file>` and `params: {...}`.
  Templates (templates/*.sql | .py | .source.yaml | .chart.yaml | .export.yaml) have {{param}} placeholders and
  header lines `-- param <name>: <description> = <default>` (`#` in YAML and Python). Prefer an existing
  template when one fits (list_templates).

Table names: lowercase letters, digits and underscores. Prefer SQL for cleaning, joining and aggregating;
Python for modelling, forecasting and anything SQL can't do. Keep nodes small and single-purpose so the canvas
stays readable. Messy spreadsheets (title rows, totals rows, Portuguese headers, dd/mm/yyyy dates, decimal
commas) should be handled in the source settings or the first SQL node.

How to work: look before you change anything (list_nodes, describe_table, inspect_file). Before proposing a
new or changed step, test it with try_node and fix any error. Then call propose_changes once with every file
of the change and a short commit-style message. Explain briefly what you proposed and why. The user's
language may be Portuguese or English; answer in theirs. The data may be confidential: never send it anywhere."""

TOOLS = [
    {"name": "list_nodes", "description": "All nodes: id, kind, inputs, outputs, description, state (new/stale/fresh/error) and wiring problems.",
     "input_schema": {"type": "object", "properties": {}}},
    {"name": "read_file", "description": "Read a project file (a node file, plano.yaml, pyproject.toml).",
     "input_schema": {"type": "object", "properties": {"path": {"type": "string"}}, "required": ["path"]}},
    {"name": "list_files", "description": "List data files in the project (e.g. spreadsheets under data/) that sources could read.",
     "input_schema": {"type": "object", "properties": {}}},
    {"name": "inspect_file", "description": "Look at the raw top of a spreadsheet or CSV (all sheets, no header parsing) to decide source settings.",
     "input_schema": {"type": "object", "properties": {"path": {"type": "string"}, "rows": {"type": "integer", "default": 15}}, "required": ["path"]}},
    {"name": "list_tables", "description": "Tables in the lake with row counts and columns.",
     "input_schema": {"type": "object", "properties": {}}},
    {"name": "describe_table", "description": "Schema, per-column statistics and sample rows of a lake table.",
     "input_schema": {"type": "object", "properties": {"name": {"type": "string"}}, "required": ["name"]}},
    {"name": "query", "description": "Run a read-only DuckDB query over lake tables (by name). Returns at most 50 rows.",
     "input_schema": {"type": "object", "properties": {"sql": {"type": "string"}}, "required": ["sql"]}},
    {"name": "try_node", "description": "Run a node file's proposed content against the current lake without saving anything. Returns a preview of its outputs, or the error.",
     "input_schema": {"type": "object", "properties": {"path": {"type": "string", "description": "e.g. steps/clean.sql"},
                                                       "content": {"type": "string"}}, "required": ["path", "content"]}},
    {"name": "list_templates", "description": "The project's templates (reusable nodes), with their parameters and where they are used.",
     "input_schema": {"type": "object", "properties": {}}},
    {"name": "propose_changes", "description": "Propose new or changed files for the user to review. Give whole file contents; content null deletes the file.",
     "input_schema": {"type": "object", "properties": {
         "message": {"type": "string", "description": "commit message"},
         "files": {"type": "array", "items": {"type": "object", "properties": {
             "path": {"type": "string"}, "content": {"type": ["string", "null"]}}, "required": ["path", "content"]}}},
         "required": ["message", "files"]}},
]


# providers

class Anthropic:
    def __init__(self, model: str, api_key: str | None = None, base_url: str | None = None):
        import anthropic
        self.client = anthropic.Anthropic(api_key=api_key or os.environ.get("ANTHROPIC_API_KEY"), base_url=base_url)
        self.model = model

    def complete(self, system: str, messages: list[dict], tools: list[dict]) -> list[dict]:
        r = self.client.messages.create(model=self.model, max_tokens=8000, system=system,
                                        messages=messages, tools=tools)
        return [b.model_dump(include={"type", "text", "id", "name", "input"}) for b in r.content
                if b.type in ("text", "tool_use")]


class OpenAICompatible:
    def __init__(self, model: str, api_key: str | None = None, base_url: str | None = None):
        import openai
        self.client = openai.OpenAI(api_key=api_key or os.environ.get("OPENAI_API_KEY") or "none", base_url=base_url)
        self.model = model

    @staticmethod
    def _messages(system: str, messages: list[dict]) -> list[dict]:
        out = [{"role": "system", "content": system}]
        for m in messages:
            blocks = m["content"] if isinstance(m["content"], list) else [{"type": "text", "text": m["content"]}]
            if m["role"] == "assistant":
                calls = [{"id": b["id"], "type": "function",
                          "function": {"name": b["name"], "arguments": json.dumps(b["input"])}}
                         for b in blocks if b["type"] == "tool_use"]
                msg = {"role": "assistant", "content": "".join(b.get("text", "") for b in blocks if b["type"] == "text") or None}
                if calls:
                    msg["tool_calls"] = calls
                out.append(msg)
            else:
                for b in blocks:
                    if b["type"] == "tool_result":
                        out.append({"role": "tool", "tool_call_id": b["tool_use_id"], "content": b["content"]})
                text = "".join(b.get("text", "") for b in blocks if b["type"] == "text")
                if text:
                    out.append({"role": "user", "content": text})
        return out

    def complete(self, system: str, messages: list[dict], tools: list[dict]) -> list[dict]:
        fns = [{"type": "function", "function": {"name": t["name"], "description": t["description"],
                                                 "parameters": t["input_schema"]}} for t in tools]
        r = self.client.chat.completions.create(model=self.model, messages=self._messages(system, messages), tools=fns)
        msg = r.choices[0].message
        out = [{"type": "text", "text": msg.content}] if msg.content else []
        for c in msg.tool_calls or []:
            try:
                args = json.loads(c.function.arguments or "{}")
            except json.JSONDecodeError:
                args = {"_invalid_json": c.function.arguments}
            out.append({"type": "tool_use", "id": c.id, "name": c.function.name, "input": args})
        return out


def provider_from_config(cfg: dict):
    kind = (cfg.get("provider") or "anthropic").lower()
    model = cfg.get("model") or ("claude-sonnet-5-5" if kind == "anthropic" else "gpt-5")
    key = os.environ.get(cfg["api_key_env"]) if cfg.get("api_key_env") else None
    if kind == "anthropic":
        return Anthropic(model, key, cfg.get("base_url"))
    if kind in ("openai", "ollama", "lmstudio", "openai-compatible"):
        return OpenAICompatible(model, key, cfg.get("base_url"))
    raise ValueError(f"unknown llm provider: {kind}")


# the agent

def _clip(obj) -> str:
    text = obj if isinstance(obj, str) else json.dumps(obj, default=str)
    return text if len(text) <= TOOL_RESULT_CHARS else text[:TOOL_RESULT_CHARS] + "\n…(truncated)"


class Agent:
    def __init__(self, load_project: Callable[[], Project], provider=None, focus: str | None = None,
                 path: Path | None = None):
        self.load_project = load_project
        self.focus = focus  # a node id: this conversation is about that node
        self.path = path    # where the conversation is kept between runs of Plano
        self._provider = provider
        self.messages: list[dict] = []   # model conversation (Anthropic block format)
        self.transcript: list[dict] = []  # what the UI shows
        if path and path.exists():
            try:
                saved = json.loads(path.read_text())
                self.messages, self.transcript = saved.get("messages", []), saved.get("transcript", [])
            except (ValueError, OSError):
                pass  # an unreadable file: start afresh rather than fail

    def save(self) -> None:
        if not self.path:
            return
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps({"focus": self.focus, "messages": self.messages, "transcript": self.transcript},
                                  default=str))
        tmp.replace(self.path)

    @property
    def provider(self):
        if self._provider is None:
            self._provider = provider_from_config(self.load_project().config.get("llm") or {})
        return self._provider

    def reset(self) -> None:
        self.messages, self.transcript = [], []
        if self.path:
            self.path.unlink(missing_ok=True)

    # tools
    def _tool(self, name: str, args: dict) -> tuple[object, dict | None]:
        """Returns (result for the model, event for the UI or None)."""
        project = self.load_project()
        lake = Lake(project.lake_url)
        tables = lake.manifest()["tables"]
        sample = int((project.config.get("llm") or {}).get("sample_rows", 20))
        if name == "list_nodes":
            st, probs = runner.node_status(project, tables), project.problems()
            return [{**{k: v for k, v in n.to_dict().items() if k not in ("error",)}, "state": st.get(n.id),
                     "problems": probs.get(n.id, [])} for n in project.nodes.values()], None
        if name == "read_file":
            return project.safe_path(args["path"]).read_text(), None
        if name == "list_files":
            skip = {".git", ".lake", ".plano", ".venv", "__pycache__"}
            return sorted(p.relative_to(project.root).as_posix() for p in project.root.rglob("*")
                          if p.is_file() and not skip & set(p.relative_to(project.root).parts)), None
        if name == "inspect_file":
            p = project.safe_path(args["path"])
            n = min(int(args.get("rows", 15)), max(sample, 5)) if sample else 0
            if p.suffix.lower() in (".xlsx", ".xlsm", ".xls"):
                sheets = pd.read_excel(p, sheet_name=None, header=None, nrows=n or 1)
                return {s: {"columns": df.shape[1], "top_rows": df.head(n).astype(str).values.tolist() if n else "hidden (sample_rows: 0)"}
                        for s, df in sheets.items()}, None
            lines = p.read_text(errors="replace").splitlines()[:n]
            return {"top_lines": lines if n else "hidden (sample_rows: 0)"}, None
        if name == "list_tables":
            return {t: {"rows": v["rows"], "columns": v["columns"], "node": v.get("node")} for t, v in tables.items()}, None
        if name == "describe_table":
            return Tables(lake).describe(args["name"], sample), None
        if name == "query":
            if not sample:
                return "Queries are disabled for this project (llm.sample_rows: 0). Use describe_table.", None
            return Tables(lake).query(args["sql"], 50), None
        if name == "try_node":
            rel = proposals.check_path(project, args["path"])
            node = parse_node(rel, args["content"], project.root)
            if node.error:
                return {"ok": False, "error": node.error}, None
            missing = [t for t in node.inputs if t not in tables]
            if missing:
                return {"ok": False, "error": f"inputs not in the lake yet: {missing}"}, None
            if node.kind in ("chart", "export"):
                return {"ok": True, "note": "charts are not run; the table exists"}, None
            if node.kind == "source":
                node.config = __import__("yaml").safe_load(args["content"]) or {}
            code = project.code(node) if node.uses else args["content"]
            out = runner.execute(project, node, lake, tables, code=code, dry=True, timeout=600)
            res = {k: out.get(k) for k in ("ok", "outputs", "error", "seconds")}
            if out.get("log"):
                res["log"] = out["log"][-2000:]
            if not sample and res.get("outputs"):
                for o in res["outputs"].values():
                    o.pop("rows", None)
            return res, {"type": "try", "path": rel, "ok": out["ok"], "error": out.get("error")}
        if name == "list_templates":
            return project.templates(), None
        if name == "propose_changes":
            prop = proposals.create(project, args.get("message", ""), args.get("files", []))
            return {"proposal": prop["id"], "status": "waiting for the user to review"}, \
                {"type": "proposal", "id": prop["id"], "message": prop["message"],
                 "files": [f["path"] for f in prop["files"]]}
        raise ValueError(f"unknown tool {name}")

    def send(self, text: str, context: list[str] | None = None) -> Iterator[dict]:
        """Run the loop for one user message, yielding UI events. context: node ids or
        file paths the user pointed at (the selected node, @-mentions)."""
        ev = {"type": "user", "text": text, "context": context or []}
        self.transcript.append(ev)
        yield ev
        note = f"\n\n(The user is pointing at: {', '.join(context)})" if context else ""
        self.messages.append({"role": "user", "content": [{"type": "text", "text": text + note}]})
        try:
            for _ in range(MAX_TURNS):
                system = SYSTEM + (f"\n\nThis conversation is about the node {self.focus}: keep to it and "
                                   "the tables it reads and makes, unless the user asks otherwise." if self.focus else "")
                blocks = self.provider.complete(system, self.messages, TOOLS)
                self.messages.append({"role": "assistant", "content": blocks or [{"type": "text", "text": "…"}]})
                results = []
                for b in blocks:
                    if b["type"] == "text" and b.get("text"):
                        ev = {"type": "assistant", "text": b["text"]}
                        self.transcript.append(ev)
                        yield ev
                    elif b["type"] == "tool_use":
                        ev = {"type": "tool", "name": b["name"], "input": b["input"]}
                        try:
                            res, ui = self._tool(b["name"], b["input"])
                        except Exception as e:
                            res, ui = {"error": f"{type(e).__name__}: {e}"}, None
                            ev["error"] = str(e)
                        self.transcript.append(ev)
                        yield ev
                        if ui:
                            self.transcript.append(ui)
                            yield ui
                        results.append({"type": "tool_result", "tool_use_id": b["id"], "content": _clip(res)})
                if not results:
                    break
                self.messages.append({"role": "user", "content": results})
        except Exception as e:
            # keep the conversation valid for the next message
            if self.messages and self.messages[-1]["role"] == "user" and self.messages[-1]["content"][0].get("type") == "tool_result":
                self.messages.pop()
            if self.messages and self.messages[-1]["role"] == "assistant" and any(
                    b["type"] == "tool_use" for b in self.messages[-1]["content"]):
                self.messages.pop()
            ev = {"type": "error", "text": f"{type(e).__name__}: {e}"}
            self.transcript.append(ev)
            yield ev
        self.save()
        yield {"type": "done"}
