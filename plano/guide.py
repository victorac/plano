"""How a Plano project is laid out: shared by the built-in assistant and AGENTS.md for coding agents."""

FORMAT = """A project is a folder of node files. Every node's outputs are Parquet tables in the project's lake.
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
commas) should be handled in the source settings or the first SQL node."""


AGENTS_MD = """# Working on this Plano project

This folder is a [Plano](https://github.com/victorac/plano) project: a data pipeline made of small text files,
shown as nodes on a canvas. You can change it by editing the files directly. If Plano is open
(`plano open`), the canvas picks up your edits within a few seconds.

""" + FORMAT + """

## Checking your work

Run these from this folder. They need the `plano` command on the PATH (from a Plano checkout:
`uv tool install --editable .`).

- `plano check`: every node with its state (new / stale / fresh / error) and any wiring or syntax problems.
  Run it after every edit.
- `plano run [node ...]`: run stale nodes, or the given ones and their upstream (ids like `steps/clean.sql`).
  `--only` runs just the given nodes; `--downstream` also reruns everything that reads them; `--force` ignores
  saved results.
- `plano inspect <file>`: the raw top rows of a spreadsheet (every sheet, numbered rows) or CSV, to choose
  a source's sheet, header_row and parsing.
- `plano tables`: the tables in the lake, with row counts and columns.
- `plano describe <table>`: a table's columns, statistics and sample rows.
- `plano query "select ..."`: a read-only DuckDB query over the lake tables (by name).

## How to work

- Look before you change anything: `plano check`, `plano describe`, and `plano inspect` for
  new files under `data/`.
- After writing or changing a step, run it (`plano run <id>`) and fix any error before moving on.
- Keep each node small and single-purpose; prefer SQL, and use Python only where SQL can't do the job.
- Leave `.lake/` and `.plano/` alone: Plano manages them.
- The data may be confidential: never send it anywhere outside this machine.
"""

CLAUDE_MD = "@AGENTS.md\n"
