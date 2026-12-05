"""Read lake tables for the UI and the assistant (DuckDB over the current manifest)."""

import json
import math
import re

import duckdb
import pandas as pd

from .lake import Lake

MAX_ROWS = 5000


def rows(df: pd.DataFrame) -> dict:
    data = json.loads(df.to_json(orient="split", date_format="iso", default_handler=str))
    return {"columns": [{"name": c, "type": str(t)} for c, t in df.dtypes.items()], "rows": data["data"]}


class Tables:
    """A DuckDB connection with every lake table as a view (loaded on first use)."""

    def __init__(self, lake: Lake):
        self.lake = lake
        self.tables = lake.manifest()["tables"]
        self.con = duckdb.connect()
        self._loaded: set[str] = set()

    def _load(self, sql: str) -> None:
        words = set(re.findall(r"[A-Za-z_][A-Za-z0-9_]*", sql))
        for t in self.tables:
            if t in words and t not in self._loaded:
                self.con.register(t, self.lake.read_arrow(self.tables[t]["key"]))
                self._loaded.add(t)

    def query(self, sql: str, limit: int = MAX_ROWS) -> dict:
        self._load(sql)
        rel = self.con.sql(sql)
        if rel is None:
            raise ValueError("only queries that return rows are allowed")
        df = rel.limit(limit + 1).df()
        out = rows(df.head(limit))
        out["truncated"] = len(df) > limit
        return out

    def preview(self, name: str, limit: int = 100) -> dict:
        if name not in self.tables:
            raise KeyError(f"no table '{name}' in the lake (run the node that produces it)")
        out = self.query(f'select * from "{name}"', limit)
        out["total"] = self.tables[name]["rows"]
        return out

    def describe(self, name: str, sample_rows: int = 20) -> dict:
        """Schema, per-column statistics and (optionally) sample rows."""
        if name not in self.tables:
            raise KeyError(f"no table '{name}' in the lake")
        self._load(name)
        stats = self.con.sql(f'summarize "{name}"').df()
        cols = []
        for r in stats.to_dict(orient="records"):
            c = {k: r[k] for k in ("column_name", "column_type", "min", "max", "approx_unique", "null_percentage")}
            if r.get("avg") is not None and not (isinstance(r["avg"], float) and math.isnan(r["avg"])):
                c["avg"] = r["avg"]
            cols.append({k: (str(v) if not isinstance(v, (int, float, str, type(None))) else v) for k, v in c.items()})
        out = {"table": name, "rows": self.tables[name]["rows"], "produced_by": self.tables[name].get("node"),
               "columns": cols}
        if sample_rows:
            out["sample"] = self.query(f'select * from "{name}" using sample {int(sample_rows)} rows', sample_rows)["rows"]
        return out

    def page(self, name: str, offset: int = 0, limit: int = 50, where: str | None = None,
             order: str | None = None, desc: bool = False) -> dict:
        """One page of a table, optionally filtered (a SQL condition) and sorted."""
        if name not in self.tables:
            raise KeyError(f"no table '{name}' in the lake (run the node that produces it)")
        self._load(name)
        cond = f" where {where}" if where and where.strip() else ""
        total = self.con.sql(f'select count(*) from "{name}"{cond}').fetchall()[0][0]
        cols = [c[0] for c in self.con.sql(f'select * from "{name}" limit 0').description]
        sort = f' order by "{order}" {"desc" if desc else "asc"} nulls last' if order in cols else ""
        df = self.con.sql(f'select * from "{name}"{cond}{sort} limit {int(limit)} offset {int(offset)}').df()
        out = rows(df)
        out.update(total=total, offset=offset, limit=limit, table_rows=self.tables[name]["rows"])
        return out

    def stats(self, name: str) -> list[dict]:
        """Per-column type, distinct count, nulls and range, for table headers."""
        if name not in self.tables:
            raise KeyError(name)
        self._load(name)
        out = []
        for r in self.con.sql(f'summarize "{name}"').df().to_dict(orient="records"):
            out.append({"name": r["column_name"], "type": r["column_type"],
                        "distinct": int(r["approx_unique"]) if r["approx_unique"] == r["approx_unique"] else None,
                        "nulls": str(r["null_percentage"]), "min": None if r["min"] is None else str(r["min"]),
                        "max": None if r["max"] is None else str(r["max"])})
        return out


def inspect_file(path, rows: int = 15) -> dict:
    """The raw top of a spreadsheet (every sheet, no header parsing) or a text file, to choose source settings."""
    from pathlib import Path
    p = Path(path)
    if p.suffix.lower() in (".xlsx", ".xlsm", ".xls"):
        sheets = pd.read_excel(p, sheet_name=None, header=None, nrows=rows or 1)
        return {s: {"columns": df.shape[1], "top_rows": df.head(rows).astype(str).values.tolist() if rows else "hidden"}
                for s, df in sheets.items()}
    lines = p.read_text(errors="replace").splitlines()[:rows]
    return {"top_lines": lines if rows else "hidden"}
