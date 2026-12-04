import { useEffect, useState } from "react";
import { api, nodeTitle, q, timeAgo, type Commit, type LibraryStep, type PNode, type ProjectData } from "./api";
import { CodeEditor } from "./code";
import { DataTable, ViewChart } from "./table";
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

export function runNodes(nodes: string[] | null, opts: { force?: boolean; only?: boolean }, app: ReturnType<typeof useApp>) {
  return api
    .post("/api/run", { nodes, ...opts })
    .then(app.refresh)
    .catch((e) => app.toast(String(e)));
}

/** The code section: highlighted editor with save. */
export function CodeSection({ node, project, full }: { node: PNode; project: ProjectData; full?: boolean }) {
  const app = useApp();
  const f = useFile(node.id);
  const [editing, setEditing] = useState(false);
  const [libCode, setLibCode] = useState<string | null>(null);
  useEffect(() => {
    if (node.uses) api.get<{ content: string }>(`/api/file?path=${q(node.uses)}`).then((r) => setLibCode(r.content));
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
  return (
    <div className="code-section">
      <CodeEditor path={node.id} value={f.text} onChange={editing || full ? f.setText : undefined} onSave={save} maxHeight={full ? "none" : "360px"} />
      <div className="row gap pad-s">
        {editing || full ? (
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
      {node.uses && libCode !== null && (
        <div className="sub-block">
          <div className="muted small pad-s">
            Runs the library step <b>{node.uses}</b> with these parameters:
          </div>
          <CodeEditor path={node.uses} value={libCode} maxHeight="260px" />
        </div>
      )}
    </div>
  );
}

function ParamsSection({ node }: { node: PNode }) {
  const app = useApp();
  const [steps, setSteps] = useState<LibraryStep[]>([]);
  const [vals, setVals] = useState<Record<string, any>>(node.params);
  useEffect(() => setVals(node.params), [node.id, JSON.stringify(node.params)]);
  useEffect(() => {
    api.get<LibraryStep[]>("/api/library").then(setSteps);
  }, []);
  const step = steps.find((s) => s.id === node.uses);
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
      {(step?.params ?? Object.keys(vals).map((name) => ({ name, description: "", default: null }))).map((p) => (
        <label key={p.name} className="field">
          <span>
            {p.name}
            {p.description && <span className="muted"> · {p.description}</span>}
          </span>
          <input value={vals[p.name] ?? ""} placeholder={p.default ?? ""} onChange={(e) => setVals({ ...vals, [p.name]: e.target.value })} />
        </label>
      ))}
      <div className="row gap">
        <button className="btn primary" disabled={!dirty} onClick={save}>
          Apply
        </button>
        <span className="muted small">
          From library step <a href={`#/library?step=${q(node.uses!)}`}>{step?.name ?? node.uses}</a>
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

function MoreMenu({ node, onClose }: { node: PNode; onClose: () => void }) {
  const app = useApp();
  async function saveToLibrary() {
    const name = window.prompt("Name for the library step", node.name);
    if (!name) return;
    try {
      const r = await api.post<{ id: string }>("/api/library/save", { node: node.id, name });
      app.toast(`Saved as ${r.id}. Replace fixed values with {{parameters}} to make it reusable.`);
      app.go(`#/file/${q(r.id)}`);
    } catch (e) {
      app.toast(String(e));
    }
  }
  async function remove() {
    if (!window.confirm(`Delete the node "${node.name}"? Its file ${node.id} is removed (you can restore it from the last saved version).`)) return;
    try {
      await api.del(`/api/nodes?id=${q(node.id)}`);
      app.refresh();
    } catch (e) {
      app.toast(String(e));
    }
  }
  return (
    <>
      <div className="menu-bg" onClick={onClose} />
      <div role="menu" className="menu right">
        {(node.kind === "sql" || node.kind === "python") && !node.uses && (
          <button role="menuitem" onClick={() => (saveToLibrary(), onClose())}>
            <Icon name="library" /> Save as a library step…
          </button>
        )}
        <button role="menuitem" onClick={() => (app.openAssistant(`About ${node.name}: `, [node.id]), onClose())}>
          <Icon name="spark" /> Ask the assistant about it
        </button>
        <button role="menuitem" onClick={() => (navigator.clipboard?.writeText(node.id), app.toast("Path copied"), onClose())}>
          <Icon name="file" /> Copy file path
        </button>
        <button role="menuitem" className="danger" onClick={() => (remove(), onClose())}>
          <Icon name="trash" /> Delete node
        </button>
      </div>
    </>
  );
}

export function Inspector({ node, project, running }: { node: PNode; project: ProjectData; running: boolean }) {
  const app = useApp();
  const full = app.detail === "full";
  const [more, setMore] = useState(false);
  const version = JSON.stringify(node.rows) + node.state;
  const last = node.last_run;
  return (
    <div className="inspector">
      <div className="insp-head">
        <div className="row gap-s">
          <KindTag kind={node.kind} />
          <StatePill state={node.state} running={running} />
          <span className="grow" />
          {full && <IconButton icon="code" label="Open in code editor" onClick={() => openInEditor(node.id, app.toast)} />}
          <IconButton icon="expand" label="Open full screen" onClick={() => app.go(`#/node/${q(node.id)}`)} />
          <div className="rel">
            <IconButton icon="more" label="More" onClick={() => setMore(true)} />
            {more && <MoreMenu node={node} onClose={() => setMore(false)} />}
          </div>
        </div>
        <h1>{nodeTitle(node)}</h1>
        {node.doc && node.doc !== nodeTitle(node) && <p className="doc">{node.doc}</p>}
        {node.problems.map((p) => (
          <div key={p} className="alert">
            {p}
          </div>
        ))}
        {full && (
          <div className="io">
            {node.inputs.map((t) => (
              <span key={t} className="chip mono" title="input">
                ← {t}
              </span>
            ))}
            {node.outputs.map((t) => (
              <span key={t} className="chip mono" title="output">
                → {t}
              </span>
            ))}
            <span className="muted small mono">{node.id}</span>
          </div>
        )}
        {node.kind !== "view" && (
          <div className="row gap-s mt">
            <button className="btn primary" disabled={project.running} onClick={() => runNodes([node.id], {}, app)}>
              <Icon name="play" size={12} /> {node.inputs.length ? "Run with upstream" : "Run"}
            </button>
            {node.inputs.length > 0 && (
              <button className="btn" disabled={project.running} onClick={() => runNodes([node.id], { only: true }, app)}>
                Run only this
              </button>
            )}
          </div>
        )}
      </div>

      {node.kind === "view" ? (
        <Section id="chart" title="Chart" defaultOpen meta={node.config?.table && `from ${node.config.table}`}>
          <div className="pad">
            <ViewChart name={node.name} version={JSON.stringify(project.nodes.find((n) => n.outputs.includes(node.config?.table))?.rows)} height={240} />
          </div>
        </Section>
      ) : (
        node.outputs.map((t) => (
          <Section
            key={t}
            id="output"
            title="Output"
            defaultOpen
            meta={`${node.outputs.length > 1 ? t + " · " : ""}${node.rows[t] !== undefined ? node.rows[t].toLocaleString("en-US") + " rows" : "not built"}`}
            actions={<IconButton icon="expand" label="Open table" onClick={() => app.go(`#/node/${q(node.id)}`)} />}
          >
            <DataTable name={t} version={version} />
          </Section>
        ))
      )}
      {node.uses && (
        <Section id="params" title="Parameters" defaultOpen meta={Object.entries(node.params).map(([k, v]) => `${k} = ${v}`).join(", ")}>
          <ParamsSection node={node} />
        </Section>
      )}
      {full && (
        <Section id="code" title={node.kind === "source" || node.kind === "view" ? "Settings" : "Code"} meta={node.id.split("/").pop()}>
          <CodeSection node={node} project={project} />
        </Section>
      )}
      {full && node.kind !== "view" && (
        <Section
          id="log"
          title="Run log"
          meta={last ? `${last.status}${last.seconds != null ? ` · ${last.seconds} s` : ""}${last.note ? ` · ${last.note}` : ""}` : "no runs yet"}
        >
          <RunLog node={node} />
        </Section>
      )}
      {full && project.git.repo && (
        <Section id="history" title="History">
          <History path={node.id} />
        </Section>
      )}
      {!full && node.kind !== "view" && (
        <div className="hint pad muted small">
          Switch to <b>Full detail</b> to see and edit the code behind this step.
        </div>
      )}
    </div>
  );
}
