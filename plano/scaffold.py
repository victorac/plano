"""`plano init`: new projects, and the retail example."""

from pathlib import Path

import numpy as np
import pandas as pd

from . import gitutil, guide

PYPROJECT = """[project]
name = "{slug}"
version = "0.1.0"
requires-python = ">=3.11"
# Libraries your nodes use. Plano runs every node in this environment (uv).
dependencies = ["duckdb>=1.1", "openpyxl>=3.1", "pandas>=2.2", "pyarrow>=17"]

[tool.uv]
package = false
"""

PLANO_YAML = """name: {name}
# Where tables are stored. Default: .lake/ in this folder. Cloud runs use cloud.lake.
# lake: file://.lake
cloud:
  lake: null        # e.g. s3://my-bucket/{slug}/
llm:
  provider: anthropic   # anthropic | openai (any OpenAI-compatible API, incl. Ollama / LM Studio)
  model: claude-haiku-5-5   # cheapest; claude-sonnet-5-5 for harder work
  # base_url: http://localhost:11434/v1   # for a local model
  sample_rows: 20       # rows the assistant may see per table; 0 = schema and statistics only
params: {{}}
"""

GITIGNORE = ".lake/\n.plano/\n.venv/\n__pycache__/\noutput/\n"


def init(root: Path, name: str | None = None) -> None:
    root.mkdir(parents=True, exist_ok=True)
    if (root / "plano.yaml").exists():
        raise FileExistsError(f"{root} already has a plano.yaml")
    name = name or root.resolve().name
    slug = "".join(c if c.isalnum() else "-" for c in name.lower()).strip("-") or "project"
    for d in ("sources", "steps", "charts", "exports", "templates", "data"):
        (root / d).mkdir(exist_ok=True)
    (root / "plano.yaml").write_text(PLANO_YAML.format(name=name, slug=slug))
    (root / "pyproject.toml").write_text(PYPROJECT.format(slug=slug))
    (root / ".gitignore").write_text(GITIGNORE)
    write_agent_docs(root)
    gitutil.init(root)


def write_agent_docs(root: Path, overwrite: bool = False) -> str:
    """AGENTS.md (read by most coding agents) and a CLAUDE.md that imports it."""
    done = []
    for name, text in (("AGENTS.md", guide.AGENTS_MD), ("CLAUDE.md", guide.CLAUDE_MD)):
        p = root / name
        if p.exists() and (not overwrite or (name == "CLAUDE.md" and "@AGENTS.md" in p.read_text())):
            continue
        if p.exists() and name == "CLAUDE.md":
            p.write_text("@AGENTS.md\n\n" + p.read_text())   # keep the user's own notes
        else:
            p.write_text(text)
        done.append(name)
    return f"wrote {', '.join(done)}" if done else "AGENTS.md and CLAUDE.md are up to date"


# The retail example: a monthly sales export as a Brazilian retailer would keep it.

EXAMPLE_FILES = {
    "sources/vendas.yaml": """description: Monthly sales export from the ERP (one sheet per year would be typical; here it is one sheet).
kind: excel
path: data/vendas.xlsx
sheet: Vendas
header_row: 3          # the first two rows are a title and a blank line
""",
    "steps/clean_sales.sql": """-- Sales with English column names and proper types; drops the totals row.
-- inputs: vendas
-- output: clean_sales
select
    cast(strptime(cast("Mês" as varchar), '%m/%Y') as date) as month,
    "Loja" as store,
    "Produto" as product,
    "Categoria" as category,
    cast("Qtd" as integer) as units,
    cast("Receita (R$)" as double) as revenue
from vendas
where "Loja" is not null and "Loja" <> 'TOTAL'
""",
    "steps/monthly.sql": """-- Units and revenue per month, store and category.
-- inputs: clean_sales
-- output: monthly
select month, store, category, sum(units) as units, round(sum(revenue), 2) as revenue
from clean_sales
group by all
order by month, store, category
""",
    "steps/forecast.py": '''"""Six-month forecast per store and category: last year's level times recent growth."""

import pandas as pd

inputs = ["monthly"]
outputs = ["forecast"]

HORIZON = 6


def run(ctx):
    m = ctx.read("monthly")
    m["month"] = pd.to_datetime(m["month"])
    rows = []
    for (store, cat), g in m.groupby(["store", "category"]):
        s = g.set_index("month")["units"].asfreq("MS").fillna(0)
        last12, prev12 = s.iloc[-12:].sum(), s.iloc[-24:-12].sum()
        growth = (last12 / prev12) if prev12 else 1.0
        for h in range(1, HORIZON + 1):
            month = s.index[-1] + pd.DateOffset(months=h)
            base = s.get(month - pd.DateOffset(years=1), s.iloc[-12:].mean())
            rows.append({"month": month, "store": store, "category": cat,
                         "units": round(float(base * growth), 1)})
    fc = pd.DataFrame(rows)
    hist = m[["month", "store", "category", "units"]].assign(kind="actual")
    return pd.concat([hist, fc.assign(kind="forecast")], ignore_index=True)
''',
    "exports/forecast_for_finance.yaml": """description: The forecast as an Excel file for the finance team
table: forecast
format: xlsx
path: output/forecast.xlsx
sheet: Forecast
""",
    "templates/top_n_per_group.sql": """-- The top N rows of a table within each group, by a measure.
-- param table: table to rank
-- param group: column to group by = category
-- param measure: column to rank by = revenue
-- param n: how many rows per group = 5
-- inputs: {{table}}
select * from {{table}}
qualify row_number() over (partition by {{group}} order by {{measure}} desc) <= {{n}}
""",
    "charts/sales_forecast.yaml": """title: Units sold and forecast, all stores
table: forecast
mark: line
x: month
y: units
color: kind
agg: sum         # sum, avg, count, min, max or median of y, grouped by x, color and fx
""",
    "charts/by_category.yaml": """title: Revenue by category
table: monthly
mark: bar
x: category
y: revenue
agg: sum
""",
}


def example_workbook(path: Path, seed: int = 42) -> None:
    """A messy-ish ERP export: title rows, Portuguese headers, MM/YYYY months, a totals row."""
    rng = np.random.default_rng(seed)
    months = pd.period_range("2023-01", "2025-11", freq="M")
    stores = ["São Paulo - Centro", "Campinas", "Rio - Barra", "Belo Horizonte"]
    products = {"Bebidas": ["Água 500ml", "Refrigerante 2L", "Suco 1L"],
                "Mercearia": ["Arroz 5kg", "Feijão 1kg", "Café 500g"],
                "Higiene": ["Sabonete", "Shampoo 350ml"]}
    price = {"Água 500ml": 2.5, "Refrigerante 2L": 9.9, "Suco 1L": 7.5, "Arroz 5kg": 27.9,
             "Feijão 1kg": 8.9, "Café 500g": 19.9, "Sabonete": 3.2, "Shampoo 350ml": 16.5}
    season = np.array([0.92, 0.88, 0.95, 0.97, 1.05, 0.98, 1.0, 1.0, 0.97, 1.02, 1.08, 1.25])
    rows = []
    for si, store in enumerate(stores):
        size = [1.4, 0.8, 1.1, 0.9][si]
        for cat, prods in products.items():
            for p in prods:
                base = rng.uniform(80, 400) * size
                for t, m in enumerate(months):
                    lam = base * season[m.month - 1] * (1 + 0.006 * t)
                    if cat == "Bebidas" and m.month in (12, 1, 2):
                        lam *= 1.25  # summer
                    q = int(rng.poisson(lam))
                    rows.append([m.strftime("%m/%Y"), store, p, cat, q, round(q * price[p], 2)])
    df = pd.DataFrame(rows, columns=["Mês", "Loja", "Produto", "Categoria", "Qtd", "Receita (R$)"])
    total = ["", "TOTAL", "", "", int(df["Qtd"].sum()), round(float(df["Receita (R$)"].sum()), 2)]
    df.loc[len(df)] = total
    path.parent.mkdir(parents=True, exist_ok=True)
    with pd.ExcelWriter(path, engine="openpyxl") as xw:
        df.to_excel(xw, sheet_name="Vendas", startrow=2, index=False)
        xw.sheets["Vendas"]["A1"] = "Relatório de vendas mensais - exportado do ERP"


def init_example(root: Path, name: str | None = None) -> None:
    init(root, name or "Retail example")
    for rel, text in EXAMPLE_FILES.items():
        (root / rel).parent.mkdir(parents=True, exist_ok=True)
        (root / rel).write_text(text)
    example_workbook(root / "data" / "vendas.xlsx")
    gitutil.commit(root, "Retail example project")
