import { useEffect, useMemo, useState } from "react";
import { api, q, type FileEntry, type LibraryStep, type ProjectData } from "./api";
import { Icon, useApp, useStored } from "./ui";

const KIND_DOT: Record<string, string> = { sources: "k-source", steps: "k-sql", views: "k-view", library: "k-lib" };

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

function LibraryList({ project }: { project: ProjectData }) {
  const app = useApp();
  const [steps, setSteps] = useState<LibraryStep[]>([]);
  useEffect(() => {
    api.get<LibraryStep[]>("/api/library").then(setSteps);
  }, [project.nodes.length]);
  if (!steps.length)
    return (
      <div className="muted small pad-s">
        No reusable steps yet. Use <b>Save as a library step</b> on a node, or browse the starters.
      </div>
    );
  return (
    <div className="lib-list">
      {steps.map((s) => (
        <button key={s.id} className="lib-item" onClick={() => app.go(`#/library?step=${q(s.id)}`)}>
          <div className="row gap-s">
            <span className={`kindtag k-${s.kind} sm`}>{s.kind === "sql" ? "SQL" : "PY"}</span>
            <b>{s.name.replace(/_/g, " ")}</b>
          </div>
          <div className="muted small">{s.doc || `${s.params.length} parameters`}</div>
        </button>
      ))}
    </div>
  );
}

export function LeftPane({ project, selected, onSelectNode }: { project: ProjectData; selected: string | null; onSelectNode: (id: string) => void }) {
  const app = useApp();
  const full = app.detail === "full";
  return (
    <nav className="leftpane" aria-label="Project">
      {full && (
        <>
          <div className="pane-h">
            <span>Files</span>
            <button className="ibtn sm" aria-label="Open project folder in editor" title="Open the project in your editor" onClick={() => api.post("/api/open", { path: "." })}>
              <Icon name="external" size={14} />
            </button>
          </div>
          <FileTree project={project} selected={selected} onSelectNode={onSelectNode} />
        </>
      )}
      <div className="pane-h">
        <span>Step library</span>
        <a href="#/library">Browse</a>
      </div>
      <LibraryList project={project} />
    </nav>
  );
}
