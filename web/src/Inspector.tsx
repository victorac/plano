import { useEffect, useRef, useState } from "react";
import { api, nodeTitle, q, timeAgo, type Commit, type PNode, type ProjectData, type Template } from "./api";
import { CodeEditor } from "./code";
import { DataTable, DownloadMenu, downloadChart, ViewChart } from "./table";
import { deleteNode, renameNode, RunButton, SaveTemplateDialog } from "./actions";
import { Icon, IconButton, KindTag, Section, StatePill, useApp } from "./ui";

export function useFile(path: string | null) {
  const [text, setText] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const reload = () =>
    path &&
    api.get<{ content: string | null }>(`/api/file?path=${q(path)}`).then((r) => {
      setText(r.content);
      setSaved(r.content);
    });
  useEffect(() => {
    setText(null);
    setSaved(null);
    reload();
  }, [path]);
  // pick up edits made outside Plano (a coding agent, an editor), unless there are unsaved changes here
  const cur = useRef({ text, saved });
  cur.current = { text, saved };
  useEffect(() => {
    if (!path) return;
    const t = setInterval(() => {
      if (document.hidden || cur.current.text !== cur.current.saved) return;
      api.get<{ content: string | null }>(`/api/file?path=${q(path)}`).then((r) => {
        const c = cur.current;
        if (c.text === c.saved && r.content !== c.saved) (setText(r.content), setSaved(r.content));
      }, () => {});
    }, 2500);
    return () => clearInterval(t);
  }, [path]);
  return { text, setText, saved, setSaved, reload, dirty: text !== saved };
}

export async function openInEditor(path: string, toast: (m: string) => void) {
  try {
    const r = await api.post<{ with: string }>("/api/open", { path });
    toast(`Opened ${path.split("/").pop()} in ${r.with === "code" ? "VS Code" : r.with}`);
  } catch (e) {
    toast(String(e));
  }
}

export { runNodes } from "./actions";

/** The node's file: highlighted, editable in place. `full` = always editable (full-screen page). */
export function CodeSection({ node, full }: { node: PNode; full?: boolean }) {
  const app = useApp();
  const f = useFile(node.id);
  const [editing, setEditing] = useState(false);
  const [tplCode, setTplCode] = useState<string | null>(null);
  useEffect(() => {
    if (node.uses) api.get<{ content: string }>(`/api/file?path=${q(node.uses)}`).then((r) => setTplCode(r.content));
  }, [node.uses]);
  async function save() {
    try {
      await api.put("/api/file", { path: node.id, content: f.text });
      f.setSaved(f.text);
      app.refresh();
      app.toast("Saved");
    } catch (e) {
      app.toast(String(e));
    }
  }
  if (f.text === null) return <div className="muted pad">Loading…</div>;
  const editable = editing || full;
  return (
    <div className="code-section">
      <CodeEditor path={node.id} value={f.text} onChange={editable ? f.setText : undefined} onSave={save} maxHeight={full ? "none" : "360px"} />
      <div className="row gap-s pad-s bar-under">
        {editable ? (
          <>
            <button className="btn primary" disabled={!f.dirty} onClick={save}>
              Save
            </button>
            {f.dirty && (
              <button className="btn ghost" onClick={() => f.setText(f.saved)}>
                Discard
              </button>
            )}
            <span className="muted small grow">{f.dirty ? "Unsaved · ⌘S to save" : "Saved"}</span>
          </>
        ) : (
          <>
            <button className="btn" onClick={() => setEditing(true)}>
              <Icon name="edit" size={14} /> Edit here
            </button>
            <button className="btn ghost" onClick={() => openInEditor(node.id, app.toast)}>
              <Icon name="external" size={14} /> Open in editor
            </button>
          </>
        )}
      </div>
      {node.uses && tplCode !== null && (
        <div className="sub-block">
          <div className="muted small pad-s">
            Made from the template <a href={`#/templates?t=${q(node.uses)}`}>{node.uses}</a>:
          </div>
          <CodeEditor path={node.uses} value={tplCode} maxHeight="260px" />
        </div>
      )}
    </div>
  );
}

function ParamsSection({ node }: { node: PNode }) {
  const app = useApp();
  const [tpls, setTpls] = useState<Template[]>([]);
  const [vals, setVals] = useState<Record<string, any>>(node.params);
  useEffect(() => setVals(node.params), [node.id, JSON.stringify(node.params)]);
  useEffect(() => {
    api.get<Template[]>("/api/templates").then(setTpls);
  }, []);
  const tpl = tpls.find((s) => s.id === node.uses);
  const dirty = JSON.stringify(vals) !== JSON.stringify(node.params);
  async function save() {
    try {
      await api.put("/api/node-params", { id: node.id, params: vals });
      app.refresh();
    } catch (e) {
      app.toast(String(e));
    }
  }
  return (
    <div className="params pad">
      {(tpl?.params ?? Object.keys(vals).map((name) => ({ name, description: "", default: null }))).map((p) => (
        <label key={p.name} className="field">
          <span>
            {p.name}
            {p.description && <span className="muted"> · {p.description}</span>}
          </span>
          <input value={vals[p.name] ?? ""} placeholder={p.default ?? ""} onChange={(e) => setVals({ ...vals, [p.name]: e.target.value })} />
        </label>
      ))}
      <div className="row gap-s">
        <button className="btn primary" disabled={!dirty} onClick={save}>
          Apply
        </button>
        <span className="muted small">
          Template <a href={`#/templates?t=${q(node.uses!)}`}>{tpl?.name ?? node.uses}</a>
        </span>
      </div>
    </div>
  );
}

function History({ path }: { path: string }) {
  const [log, setLog] = useState<Commit[] | null>(null);
  useEffect(() => {
    api.get<Commit[]>(`/api/history?path=${q(path)}&n=10`).then(setLog);
  }, [path]);
  if (!log) return <div className="muted pad">Loading…</div>;
  if (!log.length) return <div className="muted pad">Not saved in a version yet.</div>;
  return (
    <ol className="history pad">
      {log.map((c) => (
        <li key={c.hash}>
          <div>{c.message}</div>
          <div className="muted small">
            <span className="mono">{c.hash}</span> · {c.assistant ? "assistant, accepted by " + c.author : c.author} · {timeAgo(c.date)}
          </div>
        </li>
      ))}
    </ol>
  );
}

export function RunLog({ node }: { node: PNode }) {
  const [log, setLog] = useState<any>(null);
  useEffect(() => {
    api.get(`/api/node-log?node=${q(node.id)}`).then(setLog);
  }, [node.id, node.last_run?.status, node.last_run?.seconds]);
  if (!log?.status) return <div className="muted pad">No run of this node since Plano started.</div>;
  return (
    <div className="pad">
      {log.error && <pre className="log err">{log.error}</pre>}
      {log.note && <div className="muted">{log.note}</div>}
      {log.log ? <pre className="log">{log.log}</pre> : !log.error && <div className="muted small">The node printed nothing.</div>}
    </div>
  );
}

// ---------------------------------------------------------------- settings forms (charts, exports)

function useColumns(table: string | undefined, version: string) {
  const [cols, setCols] = useState<{ name: string; type: string }[]>([]);
  useEffect(() => {
    if (!table) return setCols([]);
    api.get<{ name: string; type: string }[]>(`/api/tables/${q(table)}/columns`).then(setCols, () => setCols([]));
  }, [table, version]);
  return cols;
}

const NUMERIC = /int|float|double|decimal|number/i;

function SettingsForm({ node, children }: { node: PNode; children: (cfg: any, set: (k: string, v: any) => void) => React.ReactNode }) {
  const app = useApp();
  const [cfg, setCfg] = useState<any>(node.config);
  useEffect(() => setCfg(node.config), [node.id, JSON.stringify(node.config)]);
  const dirty = JSON.stringify(cfg) !== JSON.stringify(node.config);
  async function save() {
    try {
      await api.put("/api/node-config", { id: node.id, config: cfg });
      app.refresh();
    } catch (e) {
      app.toast(String(e));
    }
  }
  if (node.uses) return <div className="muted pad small">This node comes from a template: change it with its Parameters, or edit the template.</div>;
  return (
    <div className="pad settings">
      {children(cfg, (k, v) => setCfg((c: any) => ({ ...c, [k]: v })))}
      <div className="row gap-s">
        <button className="btn primary" disabled={!dirty} onClick={save}>
          Apply
        </button>
        {dirty && (
          <button className="btn ghost" onClick={() => setCfg(node.config)}>
            Reset
          </button>
        )}
      </div>
    </div>
  );
}

function Select({ label, value, onChange, options, empty }: { label: string; value: any; onChange: (v: string) => void; options: string[] | [string, string][]; empty?: string }) {
  const opts = options.map((o) => (Array.isArray(o) ? o : [o, o])) as [string, string][];
  return (
    <label className="field">
      <span>{label}</span>
      <select value={value ?? ""} onChange={(e) => onChange(e.target.value)}>
        {empty !== undefined && <option value="">{empty}</option>}
        {value && !opts.some(([v]) => v === value) && <option value={value}>{value}</option>}
        {opts.map(([v, l]) => (
          <option key={v} value={v}>
            {l}
          </option>
        ))}
      </select>
    </label>
  );
}

const AGGS: [string, string][] = [
  ["sum", "Sum"],
  ["avg", "Average"],
  ["count", "Count rows"],
  ["min", "Minimum"],
  ["max", "Maximum"],
  ["median", "Median"],
];

const MARKS = [
  ["bar", "Bars"],
  ["line", "Line"],
  ["area", "Area"],
  ["dot", "Dots"],
  ["table", "Table"],
];

export function ChartSettings({ node, project }: { node: PNode; project: ProjectData }) {
  const tables = project.nodes.flatMap((n) => n.outputs);
  const version = JSON.stringify(project.nodes.map((n) => n.rows));
  return <SettingsForm node={node}>{(cfg, set) => <ChartFields cfg={cfg} set={set} tables={tables} version={version} />}</SettingsForm>;
}

function ChartFields({ cfg, set, tables, version }: { cfg: any; set: (k: string, v: any) => void; tables: string[]; version: string }) {
  const cols = useColumns(cfg.table, version);
  const names = cols.map((c) => c.name);
  const nums = cols.filter((c) => NUMERIC.test(c.type)).map((c) => c.name);
  const mark = cfg.mark ?? "table";
  return (
    <>
      <label className="field">
        <span>Title</span>
        <input value={cfg.title ?? ""} onChange={(e) => set("title", e.target.value)} />
      </label>
      <Select label="Data" value={cfg.table} onChange={(v) => set("table", v)} options={tables} />
      <div className="field">
        <span>Type</span>
        <div className="seg" role="radiogroup" aria-label="Chart type">
          {MARKS.map(([m, l]) => (
            <button key={m} role="radio" aria-checked={mark === m} className={mark === m ? "on" : ""} onClick={() => set("mark", m)}>
              {l}
            </button>
          ))}
        </div>
      </div>
      {mark === "table" ? (
        <label className="field">
          <span>Rows to show</span>
          <input type="number" min={1} value={cfg.limit ?? 5000} onChange={(e) => set("limit", +e.target.value)} />
        </label>
      ) : (
        <>
          <div className="grid2">
            <Select label="Across (x)" value={cfg.x} onChange={(v) => set("x", v)} options={names} empty="—" />
            <Select label="Value (y)" value={cfg.y} onChange={(v) => set("y", v)} options={nums.length ? nums : names} empty="—" />
            <Select label="Colour by" value={cfg.color} onChange={(v) => set("color", v || undefined)} options={names} empty="None" />
            <Select label="One panel per" value={cfg.fx} onChange={(v) => set("fx", v || undefined)} options={names} empty="None" />
          </div>
          <div className="grid2">
            <Select
              label="Summarise y"
              value={cfg.agg ?? (cfg.sum ? "sum" : "")}
              onChange={(v) => (set("agg", v || undefined), set("sum", undefined))}
              options={AGGS}
              empty="No: plot every row"
            />
            <div className="field">
              <span>Grouped by</span>
              <div className="groupby muted small">
                {cfg.agg || cfg.sum ? [cfg.x, cfg.color, cfg.fx].filter(Boolean).join(", ") || "—" : "—"}
              </div>
            </div>
          </div>
          {(cfg.agg || cfg.sum) && (
            <p className="muted small hint">One {cfg.agg === "count" ? "count of rows" : `${cfg.agg ?? "sum"} of ${cfg.y || "y"}`} per {[cfg.x || "x", cfg.color, cfg.fx].filter(Boolean).join(" × ")}. Group by more by setting Colour by or One panel per.</p>
          )}
          {mark === "bar" && (
            <Select
              label="Order bars"
              value={cfg.sort ?? "-y"}
              onChange={(v) => set("sort", v === "-y" ? undefined : v)}
              options={[
                ["-y", "Largest first"],
                ["y", "Smallest first"],
                ["x", `By ${cfg.x || "x"}`],
              ]}
            />
          )}
        </>
      )}
    </>
  );
}

export function ExportSettings({ node, project }: { node: PNode; project: ProjectData }) {
  const tables = project.nodes.flatMap((n) => n.outputs);
  return (
    <SettingsForm node={node}>
      {(cfg, set) => {
        const fmt = cfg.format ?? "xlsx";
        return (
          <>
            <label className="field">
              <span>Description</span>
              <input value={cfg.description ?? ""} onChange={(e) => set("description", e.target.value)} />
            </label>
            <Select label="Table" value={cfg.table} onChange={(v) => set("table", v)} options={tables} />
            <div className="field">
              <span>Format</span>
              <div className="seg" role="radiogroup" aria-label="Format">
                {[
                  ["xlsx", "Excel"],
                  ["csv", "CSV"],
                  ["parquet", "Parquet"],
                ].map(([f, l]) => (
                  <button
                    key={f}
                    role="radio"
                    aria-checked={fmt === f}
                    className={fmt === f ? "on" : ""}
                    onClick={() => {
                      set("format", f);
                      if (cfg.path) set("path", String(cfg.path).replace(/\.[a-z]+$/, "." + f));
                    }}
                  >
                    {l}
                  </button>
                ))}
              </div>
            </div>
            <label className="field">
              <span>File, in the project folder</span>
              <input className="mono" value={cfg.path ?? ""} placeholder={`output/${node.name}.${fmt}`} onChange={(e) => set("path", e.target.value)} />
            </label>
            {fmt === "xlsx" && (
              <label className="field">
                <span>Sheet name</span>
                <input value={cfg.sheet ?? ""} placeholder={cfg.table} onChange={(e) => set("sheet", e.target.value)} />
              </label>
            )}
          </>
        );
      }}
    </SettingsForm>
  );
}

export function SourceSettings({ node }: { node: PNode }) {
  return (
    <SettingsForm node={node}>
      {(cfg, set) => {
        const kind = cfg.kind ?? "excel";
        return (
          <>
            <label className="field">
              <span>Description</span>
              <input value={cfg.description ?? ""} onChange={(e) => set("description", e.target.value)} />
            </label>
            <div className="field">
              <span>File type</span>
              <div className="seg" role="radiogroup" aria-label="File type">
                {[
                  ["excel", "Excel"],
                  ["csv", "CSV"],
                ].map(([k, l]) => (
                  <button key={k} role="radio" aria-checked={kind === k} className={kind === k ? "on" : ""} onClick={() => set("kind", k)}>
                    {l}
                  </button>
                ))}
              </div>
            </div>
            <label className="field">
              <span>File, in the project folder</span>
              <input className="mono" value={cfg.path ?? ""} placeholder={`data/${node.name}.${kind === "csv" ? "csv" : "xlsx"}`} onChange={(e) => set("path", e.target.value)} />
            </label>
            {kind === "excel" ? (
              <div className="grid2">
                <label className="field">
                  <span>Sheet (name or number)</span>
                  <input value={cfg.sheet ?? ""} placeholder="0 = first sheet" onChange={(e) => set("sheet", /^\d+$/.test(e.target.value) ? +e.target.value : e.target.value)} />
                </label>
                <label className="field">
                  <span>Header on row</span>
                  <input type="number" min={1} value={cfg.header_row ?? 1} onChange={(e) => set("header_row", +e.target.value)} />
                </label>
              </div>
            ) : (
              <div className="grid2">
                <label className="field">
                  <span>Separator</span>
                  <input className="mono" value={cfg.sep ?? ","} onChange={(e) => set("sep", e.target.value)} />
                </label>
                <label className="field">
                  <span>Decimal mark</span>
                  <input className="mono" value={cfg.decimal ?? "."} onChange={(e) => set("decimal", e.target.value)} />
                </label>
                <label className="field">
                  <span>Encoding</span>
                  <input className="mono" value={cfg.encoding ?? "utf-8"} onChange={(e) => set("encoding", e.target.value)} />
                </label>
              </div>
            )}
          </>
        );
      }}
    </SettingsForm>
  );
}

/** The settings form for a source, chart or export node; null for code nodes. */
export function NodeSettings({ node, project }: { node: PNode; project: ProjectData }) {
  if (node.kind === "chart") return <ChartSettings node={node} project={project} />;
  if (node.kind === "export") return <ExportSettings node={node} project={project} />;
  if (node.kind === "source") return <SourceSettings node={node} />;
  return null;
}

// ---------------------------------------------------------------- the panel

function MoreMenu({ node, project, onClose, onSelect, onTemplate }: { node: PNode; project: ProjectData; onClose: () => void; onSelect: (id: string | null) => void; onTemplate: () => void }) {
  const app = useApp();
  return (
    <>
      <div className="menu-bg" onClick={onClose} />
      <div role="menu" className="menu right">
        <button role="menuitem" onClick={() => (onClose(), renameNode(node, project, app).then((id) => id && onSelect(id)))}>
          <Icon name="edit" /> Rename…
        </button>
        {!node.uses && (
          <button role="menuitem" onClick={() => (onClose(), onTemplate())}>
            <Icon name="template" /> Save as a template…
          </button>
        )}
        <button role="menuitem" onClick={() => (app.openAssistant(`About ${node.name}: `, [node.id]), onClose())}>
          <Icon name="spark" /> Ask the assistant about it
        </button>
        <button role="menuitem" onClick={() => (navigator.clipboard?.writeText(node.id), app.toast("Path copied"), onClose())}>
          <Icon name="file" /> Copy file path
        </button>
        <button role="menuitem" className="danger" onClick={() => (onClose(), deleteNode(node, app).then((ok) => ok && onSelect(null)))}>
          <Icon name="trash" /> Delete
        </button>
      </div>
    </>
  );
}

/** Upstream and downstream nodes, one compact line; a count opens its list, hovering lights the nodes up on the canvas. */
function Connections({ node, project, onSelect }: { node: PNode; project: ProjectData; onSelect: (id: string) => void }) {
  const app = useApp();
  const [open, setOpen] = useState<"up" | "down" | null>(null);
  const [all, setAll] = useState(false);
  const byId = new Map(project.nodes.map((n) => [n.id, n]));
  const up = [...new Set(project.edges.filter((e) => e.target === node.id).map((e) => e.source))];
  const down = [...new Set(project.edges.filter((e) => e.source === node.id).map((e) => e.target))];
  const missing = node.inputs.filter((t) => !project.edges.some((e) => e.target === node.id && e.table === t));
  useEffect(() => () => app.highlight([]), [node.id]);
  if (!up.length && !down.length && !missing.length) return null;
  const list = open === "up" ? up : open === "down" ? down : [];
  const shown = all ? list : list.slice(0, 5);
  const one = (ids: string[], word: string, which: "up" | "down") =>
    ids.length === 1 ? (
      <button className="conn-link" onMouseEnter={() => app.highlight(ids)} onMouseLeave={() => app.highlight([])} onClick={() => onSelect(ids[0])}>
        {word} <b>{nodeTitle(byId.get(ids[0])!)}</b>
      </button>
    ) : (
      <button
        className={`conn-link ${open === which ? "on" : ""}`}
        aria-expanded={open === which}
        onMouseEnter={() => app.highlight(ids)}
        onMouseLeave={() => app.highlight([])}
        onClick={() => (setOpen(open === which ? null : which), setAll(false))}
      >
        {word} <b>{ids.length} nodes</b> <Icon name={open === which ? "down" : "chevron"} size={11} />
      </button>
    );
  return (
    <div className="conns">
      <div className="conn-line">
        {up.length > 0 && one(up, "Reads from", "up")}
        {up.length > 0 && down.length > 0 && <span className="muted">·</span>}
        {down.length > 0 && one(down, "Used by", "down")}
        {missing.map((t) => (
          <span key={t} className="conn missing" title="No node makes this table">
            {t}?
          </span>
        ))}
      </div>
      {list.length > 0 && (
        <div className="conn-list">
          {shown.map((id) => {
            const n = byId.get(id)!;
            return (
              <button key={id} className="conn" onMouseEnter={() => app.highlight([id])} onMouseLeave={() => app.highlight([])} onClick={() => onSelect(id)}>
                <span className={`fdot k-${n.kind}`} />
                {nodeTitle(n)}
              </button>
            );
          })}
          {list.length > 5 && (
            <button className="linkbtn small" onClick={() => setAll(!all)}>
              {all ? "Show fewer" : `Show all ${list.length}`}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function Inspector({ node, project, running, onSelect }: { node: PNode; project: ProjectData; running: boolean; onSelect: (id: string | null) => void }) {
  const app = useApp();
  const [more, setMore] = useState(false);
  const [tpl, setTpl] = useState(false);
  const chartBox = useRef<HTMLDivElement>(null);
  const version = JSON.stringify(node.rows) + node.state + JSON.stringify(node.config);
  const last = node.last_run;
  const sec = (k: string) => `${node.id}:${k}`;
  const tableVersion = (t: string) => JSON.stringify(project.nodes.find((n) => n.outputs.includes(t))?.rows);
  return (
    <div className="inspector">
      <div className="insp-head">
        <div className="row gap-s">
          <KindTag kind={node.kind} />
          <StatePill state={node.state} running={running} />
          <span className="grow" />
          <IconButton icon="code" label="Open in code editor" onClick={() => openInEditor(node.id, app.toast)} />
          <IconButton icon="expand" label="Open full screen" onClick={() => app.go(`#/node/${q(node.id)}`)} />
          <div className="rel">
            <IconButton icon="more" label="More" onClick={() => setMore(true)} />
            {more && <MoreMenu node={node} project={project} onSelect={onSelect} onTemplate={() => setTpl(true)} onClose={() => setMore(false)} />}
            {tpl && <SaveTemplateDialog node={node} onClose={() => setTpl(false)} />}
          </div>
        </div>
        <h1 className="renamable">
          <button className="title-btn" title="Rename" onClick={() => renameNode(node, project, app).then((id) => id && onSelect(id))}>
            {nodeTitle(node)} <Icon name="edit" size={14} className="title-edit" />
          </button>
        </h1>
        {node.doc && node.doc !== nodeTitle(node) && <p className="doc">{node.doc}</p>}
        {node.problems.map((p) => (
          <div key={p} className="alert">
            {p}
          </div>
        ))}
        <Connections node={node} project={project} onSelect={onSelect} />
        <div className="row gap-s mt">
          <RunButton node={node} project={project} />
          {node.kind === "export" && node.state === "fresh" && (
            <button
              className="btn ghost"
              onClick={() => api.post("/api/open", { path: node.config?.path ?? `output/${node.name}.${node.config?.format ?? "xlsx"}` }).catch((e) => app.toast(String(e)))}
            >
              <Icon name="external" size={14} /> Open file
            </button>
          )}
        </div>
      </div>

      {node.kind === "chart" && (
        <>
          <Section
            id={sec("chart")}
            title="Chart"
            defaultOpen
            meta={node.config?.table && `from ${node.config.table}`}
            actions={
              <>
                <IconButton icon="download" label="Download as PNG" onClick={() => downloadChart(chartBox.current, node.name, "png")} />
                <IconButton icon="expand" label="Open full screen" onClick={() => app.go(`#/node/${q(node.id)}`)} />
              </>
            }
          >
            <div className="pad" ref={chartBox}>
              <ViewChart name={node.name} version={version + tableVersion(node.config?.table)} height={240} />
            </div>
          </Section>
          <Section id={sec("settings")} title="Chart settings" defaultOpen meta={node.config?.mark}>
            <ChartSettings node={node} project={project} />
          </Section>
        </>
      )}
      {node.kind === "export" && (
        <>
          <Section id={sec("settings")} title="Export settings" defaultOpen meta={node.config?.path ?? node.config?.format}>
            <ExportSettings node={node} project={project} />
          </Section>
          {node.inputs[0] && (
            <Section id={sec("output")} title="What gets exported" meta={node.inputs[0]} actions={<DownloadMenu table={node.inputs[0]} />}>
              <DataTable name={node.inputs[0]} version={tableVersion(node.inputs[0])} />
            </Section>
          )}
        </>
      )}
      {node.kind !== "chart" &&
        node.kind !== "export" &&
        node.outputs.map((t) => (
          <Section
            key={t}
            id={sec("output")}
            title="Output"
            defaultOpen
            meta={`${node.outputs.length > 1 ? t + " · " : ""}${node.rows[t] !== undefined ? node.rows[t].toLocaleString("en-US") + " rows" : "not built"}`}
            actions={
              <>
                {node.rows[t] !== undefined && <DownloadMenu table={t} />}
                <IconButton icon="expand" label="Open table full screen" onClick={() => app.go(`#/node/${q(node.id)}`)} />
              </>
            }
          >
            <DataTable name={t} version={version} />
          </Section>
        ))}
      {node.uses && (
        <Section id={sec("params")} title="Parameters" defaultOpen meta={Object.entries(node.params).map(([k, v]) => `${k} = ${v}`).join(", ")}>
          <ParamsSection node={node} />
        </Section>
      )}
      {node.kind === "source" && !node.uses && (
        <Section id={sec("settings")} title="Source settings" defaultOpen meta={node.config?.path}>
          <SourceSettings node={node} />
        </Section>
      )}
      {(node.kind === "sql" || node.kind === "python") && (
        <Section id={sec("code")} title="Code" meta={node.id.split("/").pop()}>
          <CodeSection node={node} />
        </Section>
      )}
      {node.kind !== "chart" && (
        <Section
          id={sec("log")}
          title="Run log"
          meta={last ? `${last.status}${last.seconds != null ? ` · ${last.seconds} s` : ""}${last.note ? ` · ${last.note}` : ""}` : "no runs yet"}
        >
          <RunLog node={node} />
        </Section>
      )}
      {project.git.repo && (
        <Section id={sec("history")} title="History">
          <History path={node.id} />
        </Section>
      )}
    </div>
  );
}
