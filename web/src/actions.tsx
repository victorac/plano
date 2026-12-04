import { useEffect, useState } from "react";
import { api, nodeTitle, q, type PNode, type ProjectData } from "./api";
import { CodeEditor } from "./code";
import { Icon, Modal, useApp, type AppCtx } from "./ui";

type App = AppCtx;

export type RunMode = "update" | "only" | "downstream" | "force";

export function runNodes(nodes: string[] | null, opts: { force?: boolean; only?: boolean; downstream?: boolean }, app: App) {
  return api
    .post("/api/run", { nodes, ...opts })
    .then(app.refresh)
    .catch((e) => app.toast(String(e)));
}

export function runMode(node: PNode, mode: RunMode, app: App) {
  const opts = { update: {}, only: { only: true }, downstream: { downstream: true }, force: { force: true } }[mode];
  return runNodes([node.id], opts, app);
}

const NAME_OK = /^[a-z][a-z0-9_]*$/;
export const cleanName = (s: string) => s.trim().toLowerCase().replace(/[\s-]+/g, "_");

/** Rename a node (file, table and its readers). Resolves to the new id, or null. */
export async function renameNode(node: PNode, project: ProjectData, app: App): Promise<string | null> {
  const readers = project.nodes.filter((n) => n.id !== node.id && n.inputs.some((t) => node.outputs.includes(t)));
  const taken = new Set(project.nodes.filter((n) => n.id !== node.id).flatMap((n) => [n.name, ...n.outputs]));
  const name = await app.prompt({
    title: `Rename ${nodeTitle(node)}`,
    label: "Name",
    value: node.name,
    ok: "Rename",
    check: (v) => {
      const c = cleanName(v);
      if (!c) return null;
      if (!NAME_OK.test(c)) return "Start with a letter; use letters, digits and _.";
      if (c !== node.name && taken.has(c)) return `${c} is already used.`;
      return null;
    },
    hint: node.outputs.includes(node.name) ? (
      <>
        Also renames its table
        {readers.length ? ` and updates the ${readers.length} node${readers.length > 1 ? "s" : ""} that read it` : ""}. Spaces become _.
      </>
    ) : (
      "Spaces become _."
    ),
  });
  if (!name || cleanName(name) === node.name) return null;
  try {
    const r = await api.post<{ id: string }>("/api/nodes/rename", { id: node.id, name: cleanName(name) });
    app.refresh();
    return r.id;
  } catch (e) {
    app.toast(String(e));
    return null;
  }
}

export async function deleteNode(node: PNode, app: App) {
  if (!window.confirm(`Delete "${nodeTitle(node)}"? Its file ${node.id} is removed (you can restore it from the last saved version).`)) return false;
  try {
    await api.del(`/api/nodes?id=${q(node.id)}`);
    app.refresh();
    return true;
  } catch (e) {
    app.toast(String(e));
    return false;
  }
}

const BASE: Record<string, string> = { source: "new_source", sql: "new_query", python: "new_step", chart: "new_chart", export: "new_export" };
const SUFFIX: Record<string, string> = { chart: "chart", export: "export", python: "step", sql: "query" };

/** Create a node with a free name; with a table, it reads that table. Resolves to the new id. */
export async function createNode(
  kind: string,
  project: ProjectData,
  app: App,
  table?: string,
  at?: { x: number; y: number },
  current?: Record<string, { x: number; y: number }>,
) {
  const base = table ? `${table}_${SUFFIX[kind] ?? kind}` : BASE[kind];
  const taken = new Set(project.nodes.flatMap((n) => [n.name, ...n.outputs]));
  let name = base;
  for (let i = 2; taken.has(name); i++) name = `${base}_${i}`;
  try {
    const r = await api.post<{ id: string }>("/api/nodes", { kind, name, inputs: table ? [table] : [] });
    if (at) {
      // save where every node is now, so nodes placed automatically don't move
      const now = Object.fromEntries(Object.entries(current ?? {}).filter(([id]) => project.nodes.some((n) => n.id === id)).map(([id, p]) => [id, { x: Math.round(p.x), y: Math.round(p.y) }]));
      const positions = { ...(project.layout.positions ?? {}), ...now, [r.id]: { x: Math.round(at.x), y: Math.round(at.y) } };
      await api.put("/api/layout", { ...project.layout, positions });
    }
    app.refresh();
    return r.id;
  } catch (e) {
    app.toast(String(e));
    return null;
  }
}

/** Items for "add a node": shared by the + on a node, the canvas menu and the Add node button. */
export function AddItems({ table, onPick, onTemplate, onAssistant }: { table?: string; onPick: (kind: string) => void; onTemplate: () => void; onAssistant: () => void }) {
  return (
    <>
      <button role="menuitem" onClick={onAssistant}>
        <Icon name="spark" /> Describe it to the assistant…
      </button>
      {!table && (
        <button role="menuitem" onClick={() => onPick("source")}>
          <span className="kindtag k-source sm">SOURCE</span> Data source (Excel, CSV)
        </button>
      )}
      <button role="menuitem" onClick={() => onPick("sql")}>
        <span className="kindtag k-sql sm">SQL</span> Transform with SQL
      </button>
      <button role="menuitem" onClick={() => onPick("python")}>
        <span className="kindtag k-python sm">PY</span> Python step
      </button>
      <button role="menuitem" onClick={() => onPick("chart")}>
        <span className="kindtag k-chart sm">CHART</span> Chart or table
      </button>
      <button role="menuitem" onClick={() => onPick("export")}>
        <span className="kindtag k-export sm">EXPORT</span> Export to Excel or CSV
      </button>
      <button role="menuitem" onClick={onTemplate}>
        <Icon name="template" /> From a template…
      </button>
    </>
  );
}

const RUN_WORD: Record<string, string> = { source: "Import", sql: "Run", python: "Run", export: "Export", chart: "Update" };

/** Run, with a menu of the other ways to run. */
export function RunButton({ node, project }: { node: PNode; project: ProjectData }) {
  const app = useApp();
  const [open, setOpen] = useState(false);
  const [right, setRight] = useState(false);
  const word = RUN_WORD[node.kind] ?? "Run";
  const hasUp = node.inputs.length > 0;
  const hasDown = project.edges.some((e) => e.source === node.id);
  const go = (m: RunMode) => (setOpen(false), runMode(node, m, app));
  const items: [RunMode, string, string][] = [
    ["update", `${word}`, hasUp ? "Re-runs only what changed, upstream included" : "Skips it if nothing changed"],
    ...(hasUp && node.kind !== "chart" ? [["only", "This node only", "Uses the upstream tables as they are now"] as [RunMode, string, string]] : []),
    ...(hasDown ? [["downstream", "This and everything after it", "Updates the nodes that read its output too"] as [RunMode, string, string]] : []),
    ["force", "Re-run from scratch", hasUp ? "Ignores saved results, upstream included" : "Ignores the saved result"],
  ];
  return (
    <div className="split rel">
      <button className="btn primary" disabled={project.running} onClick={() => go("update")} title={items[0][2]}>
        <Icon name="play" size={12} /> {word}
      </button>
      <button className="btn primary caret" aria-label="More ways to run" aria-haspopup="menu" disabled={project.running} onClick={(e) => {
          // open toward whichever side has room
          const r = (e.currentTarget.parentElement as HTMLElement).getBoundingClientRect();
          setRight(r.left + 280 > innerWidth);
          setOpen(true);
        }}>
        <Icon name="down" size={14} />
      </button>
      {open && (
        <>
          <div className="menu-bg" onClick={() => setOpen(false)} />
          <div role="menu" className={`menu run-menu ${right ? "to-left" : ""}`}>
            {items.map(([m, label, hint]) => (
              <button key={m} role="menuitem" onClick={() => go(m)}>
                <div>
                  <div>{label}</div>
                  <div className="muted small">{hint}</div>
                </div>
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

/** Save a node as a template: name it, choose whether its input table becomes a parameter, see the result. */
export function SaveTemplateDialog({ node, onClose }: { node: PNode; onClose: () => void }) {
  const app = useApp();
  const [name, setName] = useState(node.name);
  const [param, setParam] = useState(node.inputs.length === 1);
  const [preview, setPreview] = useState<{ id: string; text: string; params: { name: string; description: string; default: string | null }[]; exists: boolean } | null>(null);
  const clean = cleanName(name);
  useEffect(() => {
    const t = setTimeout(() => {
      if (!NAME_OK.test(clean)) return setPreview(null);
      api.post<any>("/api/templates/save", { node: node.id, name: clean, param, dry: true }).then(setPreview, (e) => app.toast(String(e)));
    }, 150);
    return () => clearTimeout(t);
  }, [clean, param]);
  async function save() {
    try {
      const r = await api.post<{ id: string }>("/api/templates/save", { node: node.id, name: clean, param });
      app.toast("Saved as a template");
      onClose();
      app.go(`#/templates?t=${q(r.id)}`);
    } catch (e) {
      app.toast(String(e));
    }
  }
  const err = !NAME_OK.test(clean) ? "Start with a letter; use letters, digits and _." : preview?.exists ? `${preview.id} already exists.` : null;
  return (
    <Modal title="Save as a template" onClose={onClose} wide>
      <p className="muted small" style={{ margin: 0 }}>
        A template is a reusable copy of this node. New nodes made from it stay linked: edit the template and they all follow.
      </p>
      <label className="field">
        <span>Template name</span>
        <input autoFocus value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      {node.inputs.length === 1 ? (
        <label className="row gap-s small">
          <input type="checkbox" checked={param} onChange={(e) => setParam(e.target.checked)} />
          <span>
            Make the input table <b className="mono">{node.inputs[0]}</b> a parameter, so it works on any table
          </span>
        </label>
      ) : node.inputs.length > 1 ? (
        <p className="muted small" style={{ margin: 0 }}>
          It reads {node.inputs.length} tables, so they stay fixed. Add <span className="mono">{"{{param}}"}</span> placeholders in the template to make more parts adjustable.
        </p>
      ) : null}
      {preview && (
        <>
          <div className="field">
            <span>Parameters</span>
            <div className="small">
              {preview.params.length ? (
                preview.params.map((p) => (
                  <div key={p.name}>
                    <b className="mono">{p.name}</b>
                    {p.description && <span className="muted"> · {p.description}</span>}
                    {p.default && <span className="muted"> · default {p.default}</span>}
                  </div>
                ))
              ) : (
                <span className="muted">None: every node made from it will be identical.</span>
              )}
            </div>
          </div>
          <div className="field">
            <span>
              Saved as <span className="mono">{preview.id}</span>
            </span>
            <CodeEditor path={preview.id} value={preview.text} maxHeight="240px" />
          </div>
        </>
      )}
      {err && <div className="err small">{err}</div>}
      <div className="row gap-s end">
        <button className="btn" onClick={onClose}>
          Cancel
        </button>
        <button className="btn primary" disabled={!!err || !preview} onClick={save}>
          Save template
        </button>
      </div>
    </Modal>
  );
}
