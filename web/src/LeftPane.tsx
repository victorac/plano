import { useEffect, useMemo, useState } from "react";
import { AddItems, createNode } from "./actions";
import { api, nodeTitle, q, type FileEntry, type PNode, type ProjectData, type Template } from "./api";
import { Icon, KindTag, useApp, useStored } from "./ui";

const KIND_DOT: Record<string, string> = { sources: "k-source", steps: "k-sql", charts: "k-chart", exports: "k-export", templates: "k-lib" };

function FileTree({ project, selected, onSelectNode }: { project: ProjectData; selected: string | null; onSelectNode: (id: string) => void }) {
  const app = useApp();
  const [files, setFiles] = useState<FileEntry[]>([]);
  const [closed, setClosed] = useStored<string[]>("tree:closed", ["data"]);
  const sig = project.nodes.map((n) => n.id).join() + (project.git.changed ?? []).join();
  useEffect(() => {
    api.get<FileEntry[]>("/api/files").then(setFiles);
  }, [sig]);
  const visible = useMemo(
    () => files.filter((f) => !f.path.split("/").slice(0, -1).some((_, i, parts) => closed.includes(f.path.split("/").slice(0, i + 1).join("/")))),
    [files, closed],
  );
  return (
    <div className="tree" role="tree" aria-label="Project files">
      {visible.map((f) => {
        const depth = f.path.split("/").length - 1;
        const name = f.path.split("/").pop()!;
        const top = f.path.split("/")[0];
        const isOpen = !closed.includes(f.path);
        const nodeKind = f.node ? project.nodes.find((n) => n.id === f.path)?.kind : null;
        return (
          <button
            key={f.path}
            role="treeitem"
            aria-expanded={f.dir ? isOpen : undefined}
            className={`tree-row ${selected === f.path ? "on" : ""}`}
            style={{ paddingLeft: 8 + depth * 14 }}
            onClick={() => {
              if (f.dir) setClosed(isOpen ? [...closed, f.path] : closed.filter((c) => c !== f.path));
              else if (f.node) onSelectNode(f.path);
              else app.go(`#/file/${q(f.path)}`);
            }}
            title={f.path}
          >
            {f.dir ? (
              <Icon name={isOpen ? "down" : "chevron"} size={12} className="tw" />
            ) : (
              <span className={`fdot ${nodeKind ? "k-" + nodeKind : KIND_DOT[top] && depth ? KIND_DOT[top] : "plain"}`} />
            )}
            <span className={`tname ${f.dir ? "dir" : ""}`}>{name}</span>
            {f.git && <span className={`gmark g-${f.git}`}>{f.git === "added" ? "A" : f.git === "deleted" ? "D" : "M"}</span>}
          </button>
        );
      })}
    </div>
  );
}

function TemplateList({ project }: { project: ProjectData }) {
  const app = useApp();
  const [tpls, setTpls] = useState<Template[]>([]);
  useEffect(() => {
    api.get<Template[]>("/api/templates").then(setTpls);
  }, [project.nodes.length, (project.git.changed ?? []).join()]);
  if (!tpls.length)
    return (
      <div className="muted small pad-s">
        No templates yet. Open any node and use <b>⋯ → Save as a template</b> to reuse it.
      </div>
    );
  return (
    <div className="lib-list">
      {tpls.map((s) => (
        <button key={s.id} className="lib-item" onClick={() => app.go(`#/templates?t=${q(s.id)}`)}>
          <div className="row gap-s">
            <KindTag kind={s.kind} small />
            <b>{s.name.replace(/_/g, " ")}</b>
          </div>
          {s.doc && <div className="muted small">{s.doc}</div>}
        </button>
      ))}
    </div>
  );
}

const GROUPS: [string, string, (n: PNode) => boolean][] = [
  ["sources", "Sources", (n) => n.kind === "source"],
  ["steps", "Steps", (n) => n.kind === "sql" || n.kind === "python"],
  ["charts", "Charts", (n) => n.kind === "chart"],
  ["exports", "Exports", (n) => n.kind === "export"],
];

/** Every node by kind, with its state: find one, select it, open it. */
function NodeList({ project, selected, onSelectNode }: { project: ProjectData; selected: string | null; onSelectNode: (id: string) => void }) {
  const app = useApp();
  const [find, setFind] = useState("");
  const [closed, setClosed] = useStored<string[]>("nodes:closed", []);
  const f = find.trim().toLowerCase();
  const match = (n: PNode) => !f || nodeTitle(n).toLowerCase().includes(f) || n.id.toLowerCase().includes(f) || n.outputs.some((t) => t.includes(f));
  return (
    <div className="nodelist">
      <label className="filter sm">
        <Icon name="search" size={13} />
        <input aria-label="Find a node" placeholder="Find a node" value={find} onChange={(e) => setFind(e.target.value)} />
      </label>
      {GROUPS.map(([key, title, test]) => {
        const ns = project.nodes.filter(test).filter(match).sort((a, b) => nodeTitle(a).localeCompare(nodeTitle(b)));
        if (!ns.length && (f || key !== "steps")) return null;
        const open = !!f || !closed.includes(key);
        return (
          <div key={key} role="group" aria-label={title}>
            <button className="tree-row grp" aria-expanded={open} onClick={() => setClosed(open ? [...closed, key] : closed.filter((c) => c !== key))}>
              <Icon name={open ? "down" : "chevron"} size={12} className="tw" />
              <span className="tname dir">{title}</span>
              <span className="muted small">{ns.length}</span>
            </button>
            {open &&
              ns.map((n) => {
                const rows = Object.values(n.rows ?? {})[0];
                const state = project.running ? n.state : n.state;
                return (
                  <button
                    key={n.id}
                    className={`tree-row node-row ${selected === n.id ? "on" : ""}`}
                    onClick={() => onSelectNode(n.id)}
                    onDoubleClick={() => app.go(`#/node/${q(n.id)}`)}
                    title={`${n.id} · double-click to open`}
                  >
                    <span className={`fdot k-${n.kind}`} />
                    <span className="tname">{nodeTitle(n)}</span>
                    {n.problems.length ? (
                      <Icon name="warn" size={12} className="err" />
                    ) : rows !== undefined ? (
                      <span className="muted small num">{rows >= 1000 ? `${(rows / 1000).toFixed(rows >= 10000 ? 0 : 1)}k` : rows}</span>
                    ) : null}
                    <span className={`dot s-${state}`} title={String(state)} />
                  </button>
                );
              })}
          </div>
        );
      })}
    </div>
  );
}

function AddButton({ project, onCreated }: { project: ProjectData; onCreated: (id: string) => void }) {
  const app = useApp();
  const [open, setOpen] = useState(false);
  return (
    <div className="rel">
      <button className="ibtn sm" aria-label="Add a node" title="Add a node" onClick={() => setOpen(true)}>
        <Icon name="plus" size={14} />
      </button>
      {open && (
        <>
          <div className="menu-bg" onClick={() => setOpen(false)} />
          <div role="menu" className="menu right">
            <div className="menu-head">Add a node</div>
            <AddItems
              onAssistant={() => (app.openAssistant("Add a node that "), setOpen(false))}
              onTemplate={() => (app.go("#/templates"), setOpen(false))}
              onPick={(k) => (setOpen(false), createNode(k, project, app).then((id) => id && onCreated(id)))}
            />
          </div>
        </>
      )}
    </div>
  );
}

export function LeftPane({ project, selected, onSelectNode }: { project: ProjectData; selected: string | null; onSelectNode: (id: string) => void }) {
  const [tab, setTab] = useStored<"nodes" | "files">("left:tab", "nodes");
  return (
    <nav className="leftpane" aria-label="Project">
      <div className="pane-tabs" role="tablist">
        <button role="tab" aria-selected={tab === "nodes"} className={tab === "nodes" ? "on" : ""} onClick={() => setTab("nodes")}>
          Nodes <span className="muted">{project.nodes.length}</span>
        </button>
        <button role="tab" aria-selected={tab === "files"} className={tab === "files" ? "on" : ""} onClick={() => setTab("files")}>
          Files
        </button>
        <span className="grow" />
        {tab === "nodes" ? (
          <AddButton project={project} onCreated={onSelectNode} />
        ) : (
          <button className="ibtn sm" aria-label="Open the project folder in your editor" title="Open the project in your editor" onClick={() => api.post("/api/open", { path: "." })}>
            <Icon name="external" size={14} />
          </button>
        )}
      </div>
      {tab === "nodes" ? <NodeList project={project} selected={selected} onSelectNode={onSelectNode} /> : <FileTree project={project} selected={selected} onSelectNode={onSelectNode} />}
      <div className="pane-h">
        <span>Templates</span>
        <a href="#/templates">Browse</a>
      </div>
      <TemplateList project={project} />
    </nav>
  );
}
