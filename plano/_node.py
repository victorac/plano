"""Run one node in its own process (inside the project's environment).

Started by plano.runner as `python _node.py`, so this file and lake.py may only
import the standard library, pandas, pyarrow and duckdb. Reads a JSON request
on stdin and writes a JSON result to the path the request names; anything the
node prints is the run log.
"""

import json
import sys
import time
import traceback
from pathlib import Path

import duckdb
import pandas as pd

from lake import Lake

PREVIEW_ROWS = 20


class Context:
    """What a Python node's run(ctx) gets."""

    def __init__(self, req: dict, lake: Lake):
        self.lake = lake
        self.root = Path(req["root"])
        self.params = req.get("params") or {}
        self.inputs = req["node"]["inputs"]
        self.outputs = req["node"]["outputs"]
        self._tables = req["tables"]
        self._arrow = {}
        self._con = None
        self.written: dict[str, pd.DataFrame] = {}

    def _get(self, name: str):
        if name not in self.inputs:
            raise KeyError(f"'{name}' is not in this node's inputs {self.inputs}")
        if name not in self._tables:
            raise KeyError(f"table '{name}' has not been built yet")
        if name not in self._arrow:
            self._arrow[name] = self.lake.read_arrow(self._tables[name]["key"])
        return self._arrow[name]

    def read(self, name: str) -> pd.DataFrame:
        """An input table as a pandas DataFrame."""
        return self._get(name).to_pandas()

    def sql(self, query: str) -> pd.DataFrame:
        """Run DuckDB SQL over this node's inputs (each one is a view by its name)."""
        if self._con is None:
            self._con = duckdb.connect()
            for t in self.inputs:
                if t in self._tables:
                    self._con.register(t, self._get(t))
        return self._con.execute(query).df()

    def write(self, name: str, df) -> None:
        """Set an output table."""
        if name not in self.outputs:
            raise KeyError(f"'{name}' is not in this node's outputs {self.outputs}")
        self.written[name] = df if isinstance(df, pd.DataFrame) else pd.DataFrame(df)


def normalize(df: pd.DataFrame) -> pd.DataFrame:
    """Make a frame safe for Parquet: string column names, no mixed-type columns."""
    df = df.copy()
    df.columns = [str(c).strip() for c in df.columns]
    for c in df.columns:
        if df[c].dtype == object:
            types = {type(v) for v in df[c].dropna()}
            if len(types) > 1:
                df[c] = df[c].map(lambda v: None if v is None or (isinstance(v, float) and v != v) else str(v))
    return df.reset_index(drop=True)


def read_source(cfg: dict, root: Path) -> pd.DataFrame:
    kind, path = cfg.get("kind"), root / cfg["path"]
    if kind == "excel":
        df = pd.read_excel(path, sheet_name=cfg.get("sheet", 0), header=int(cfg.get("header_row", 1)) - 1,
                           usecols=cfg.get("columns"))
    elif kind == "csv":
        df = pd.read_csv(path, sep=cfg.get("sep", ","), decimal=cfg.get("decimal", "."),
                         encoding=cfg.get("encoding", "utf-8"), usecols=cfg.get("columns"))
    else:
        raise ValueError(f"unknown source kind: {kind!r} (expected excel or csv)")
    df = df.dropna(how="all").dropna(axis=1, how="all")
    return df.rename(columns=cfg.get("rename") or {})


def preview(df: pd.DataFrame) -> dict:
    head = json.loads(df.head(PREVIEW_ROWS).to_json(orient="split", date_format="iso", default_handler=str))
    return {"columns": [{"name": c, "type": str(t)} for c, t in df.dtypes.items()],
            "rows": head["data"], "total": len(df)}


def main() -> None:
    req = json.load(sys.stdin)
    t0 = time.time()
    result: dict = {"ok": False}
    try:
        lake, node, root = Lake(req["lake"]), req["node"], Path(req["root"])
        code = req.get("code")
        if code is None and node["kind"] != "source":
            code = (root / node["id"]).read_text()
        ctx = Context(req, lake)
        if node["kind"] == "source":
            ctx.written[node["outputs"][0]] = read_source(req["config"], root)
        elif node["kind"] == "sql":
            if len(node["outputs"]) != 1:
                raise ValueError("a SQL node produces exactly one table")
            ctx.written[node["outputs"][0]] = ctx.sql(code)
        elif node["kind"] == "python":
            ns = {"__name__": "plano_node", "__file__": str(root / node["id"])}
            sys.path.insert(0, str(root))
            exec(compile(code, node["id"], "exec"), ns)
            if not callable(ns.get("run")):
                raise ValueError("a Python node must define run(ctx)")
            ret = ns["run"](ctx)
            if ret is not None and len(node["outputs"]) == 1 and not ctx.written:
                ctx.write(node["outputs"][0], ret)
        else:
            raise ValueError(f"cannot run a {node['kind']} node")
        missing = [o for o in node["outputs"] if o not in ctx.written]
        if missing:
            raise ValueError(f"the node did not write its outputs: {missing} (use ctx.write(name, df))")
        outputs = {}
        for name, df in ctx.written.items():
            df = normalize(df)
            if req.get("dry"):
                outputs[name] = preview(df)
            else:
                prefix = f"raw/{name}" if node["kind"] == "source" else f"tables/{name}"
                outputs[name] = {"key": lake.write_table(prefix, df), "rows": len(df),
                                 "columns": [{"name": c, "type": str(t)} for c, t in df.dtypes.items()]}
        result = {"ok": True, "outputs": outputs}
    except Exception:
        result = {"ok": False, "error": traceback.format_exc(limit=-4)}
    result["seconds"] = round(time.time() - t0, 3)
    Path(req["result"]).write_text(json.dumps(result, default=str))


if __name__ == "__main__":
    main()
