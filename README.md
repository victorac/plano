# Plano

Build data pipelines (ETL, machine learning and dashboards) on a canvas,
together with an LLM. Each node is a plain file in a Git repository, and
each run happens on your machine or in the cloud.

Status: early. See [docs/design.md](docs/design.md) for the design.

## Try it

You need [uv](https://docs.astral.sh/uv/) and Node 20+ (to build the UI).

```sh
git clone https://github.com/victorac/plano && cd plano
npm ci --prefix web && npm run build --prefix web   # builds the UI into plano/web_dist
uv run plano                                         # opens the project list at http://127.0.0.1:8765
```

From the project list, create a project (empty or the retail example, a messy
Excel export), clone one from Git, or open a folder. `plano open <folder>` opens
one project directly.

The assistant uses your own key: set `ANTHROPIC_API_KEY` (or `OPENAI_API_KEY`
with `llm.provider: openai`) before starting Plano. For a local model, point
`llm.base_url` in `plano.yaml` at any OpenAI-compatible server (Ollama,
LM Studio) with `provider: openai`.

## Work on a project with a coding agent

A project is plain text files, so any coding agent can work on it directly with
your own subscription: Claude Code, Codex, Gemini CLI, Cursor. Every new project
has an `AGENTS.md` (and a `CLAUDE.md` that imports it) explaining how nodes work;
`plano agents` adds them to an older project. Open the project folder in your
agent, and keep `plano open` running: the canvas shows the agent's edits as they land.

The agent checks its work with Plano's commands, so put `plano` on the PATH:

```sh
uv tool install --editable .     # from this checkout
plano check                      # nodes, their state, wiring and syntax problems
plano run steps/clean.sql        # run a node (and what it needs)
plano describe clean_sales       # columns, statistics, sample rows
plano query "select ..."         # read-only DuckDB over the lake
```

## How a project looks

```
plano.yaml            settings (lake, cloud lake, LLM)
plano.canvas.json     node positions on the canvas
pyproject.toml        libraries your nodes use (nodes run in this uv environment)
sources/vendas.yaml   source node: an Excel or CSV file
steps/clean.sql       SQL node (DuckDB)      -- inputs: vendas
steps/forecast.py     Python node            inputs = [...]; outputs = [...]; def run(ctx)
charts/chart.yaml     chart or table node    title, table, mark, x, y, color, ...
exports/finance.yaml  export node: writes a table to Excel, CSV or Parquet on every run
templates/top_n.sql   a template: any node with {{parameters}}, reused across the project
.lake/                Parquet tables (not in Git)
output/               files written by export nodes (not in Git)
```

Edges on the canvas are data dependencies declared in the files; drawing
or deleting an edge edits them. The assistant never writes files directly:
it tries code against your data and proposes changes, which appear on the
canvas as new or changed nodes with a diff. Accepted changes are saved
as a version (a Git commit) from the Review page.

## Command line

```sh
plano run [node ...] [--force] [--lake URL]   # run stale nodes (and what they need)
plano status                                   # new / stale / fresh per node
plano lake push | pull [--to s3://bucket/project/]
```

## Running in the cloud

`runner/Dockerfile` builds a container that clones a project at a commit and
runs it against a lake in a bucket:

```sh
docker build -f runner/Dockerfile -t plano-runner .
plano lake push --to s3://my-bucket/retail/      # uploads source snapshots and tables
docker run -e PLANO_REPO=https://github.com/you/retail -e PLANO_LAKE=s3://my-bucket/retail/ \
  -e AWS_ACCESS_KEY_ID -e AWS_SECRET_ACCESS_KEY -e AWS_REGION plano-runner
```

Source files on your laptop are not needed there: the runner uses the
snapshots pushed with the lake.

## Develop

```sh
uv run pytest
uv run plano open ~/plano-retail --no-browser &   # API on :8765
npm run dev --prefix web                          # UI with hot reload on :5180
```

## License

MIT
