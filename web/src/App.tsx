import { ReactFlowProvider } from "@xyflow/react";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, type Kind, type ProjectData } from "./api";
import { Canvas } from "./Canvas";
import { ChatPanel, NodePanel, ProposalPanel } from "./panels";

type Side = { kind: "chat" } | { kind: "node"; id: string } | { kind: "proposal"; id: string };

export default function App() {
  const [project, setProject] = useState<ProjectData | null>(null);
  const [side, setSide] = useState<Side>({ kind: "chat" });
  const [toast, setToast] = useState<string | null>(null);
  const [runEvents, setRunEvents] = useState<any[]>([]);
  const [showNew, setShowNew] = useState(false);
  const wasRunning = useRef(false);

  const refresh = useCallback(() => {
    api.get<ProjectData>("/api/project").then(setProject, (e) => setToast(String(e)));
  }, []);

  useEffect(() => {
    refresh();
    const t = window.setInterval(refresh, 2500); // files may change outside the app (editor, git)
    return () => window.clearInterval(t);
  }, [refresh]);

  // poll the run while one is active
  useEffect(() => {
    if (!project?.running) {
      if (wasRunning.current) api.get<any>("/api/run").then((r) => setRunEvents(r.events));
      wasRunning.current = false;
      return;
    }
    wasRunning.current = true;
    const t = window.setInterval(() => {
      api.get<any>("/api/run").then((r) => {
        setRunEvents(r.events);
        if (!r.active) refresh();
      });
    }, 500);
    return () => window.clearInterval(t);
  }, [project?.running, refresh]);

  const onError = useCallback((e: string) => setToast(e.replace(/^Error: /, "")), []);

  async function runNodes(nodes: string[] | null, force: boolean) {
    try {
      setRunEvents([]);
      await api.post("/api/run", { nodes, force });
      refresh();
    } catch (e) {
      onError(String(e));
    }
  }

  async function commit() {
    const message = window.prompt("Commit message", "Update pipeline");
    if (!message) return;
    try {
      const r = await api.post<{ commit: string | null }>("/api/git/commit", { message });
      setToast(r.commit ? `Committed ${r.commit}` : "Nothing to commit");
      refresh();
    } catch (e) {
      onError(String(e));
    }
  }

  async function push() {
    try {
      const r = await api.post<{ copied: number; to: string }>("/api/lake/push");
      setToast(`Pushed ${r.copied} files to ${r.to}`);
    } catch (e) {
      onError(String(e));
    }
  }

  if (!project) return <div className="loading">Loading project…</div>;

  const running = runEvents.filter((e) => e.type === "node_started").map((e) => e.node);
  const finished = new Set(runEvents.filter((e) => e.type === "node_finished").map((e) => e.node));
  const runningNode = project.running ? (running.find((n) => !finished.has(n)) ?? null) : null;
  const node = side.kind === "node" ? project.nodes.find((n) => n.id === side.id) : undefined;
  const stale = project.nodes.filter((n) => n.state === "stale" || n.state === "new").length;
  const changed = project.git.changed?.length ?? 0;
  const lastRun = runEvents.find((e) => e.type === "run_finished");

  return (
    <div className="app">
      <header className="bar">
        <div className="brand">
          <img src="/favicon.svg" alt="" />
          Plano
        </div>
        <div className="proj">{project.name}</div>
        {project.git.repo && (
          <div className="git" title={project.git.changed?.join("\n")}>
            {project.git.branch} @ {project.git.head ?? "no commits"}
            {changed > 0 && (
              <button className="link" onClick={commit}>
                {changed} uncommitted · commit
              </button>
            )}
          </div>
        )}
        <div className="spacer" />
        <button onClick={() => setShowNew(true)}>+ Node</button>
        <button className="primary" disabled={project.running} onClick={() => runNodes(null, false)} title="Run new and changed nodes">
          {project.running ? "Running…" : stale ? `Run (${stale})` : "Run"}
        </button>
        <button disabled={project.running} onClick={() => runNodes(null, true)} title="Rerun every node">
          Rerun all
        </button>
        {project.cloud_lake && (
          <button onClick={push} title={`Copy the lake to ${project.cloud_lake}`}>
            Push lake
          </button>
        )}
        <button className={side.kind === "chat" ? "on" : ""} onClick={() => setSide({ kind: "chat" })}>
          Assistant
        </button>
      </header>

      {project.proposals.length > 0 && (
        <div className="proposals-bar">
          {project.proposals.map((p) => (
            <button key={p.id} onClick={() => setSide({ kind: "proposal", id: p.id })} className={side.kind === "proposal" && side.id === p.id ? "on" : ""}>
              <b>Review:</b> {p.message} <span className="muted">({p.nodes.length} node{p.nodes.length === 1 ? "" : "s"})</span>
            </button>
          ))}
        </div>
      )}

      <main>
        <section className="canvas">
          <ReactFlowProvider>
            <Canvas
              project={project}
              selected={side.kind === "node" ? side.id : null}
              onSelect={(id) => {
                if (!id) return;
                const prop = project.proposals.find((p) => p.proposed.some((n) => n.id === id && n.change === "add"));
                setSide(prop && !project.nodes.some((n) => n.id === id) ? { kind: "proposal", id: prop.id } : { kind: "node", id });
              }}
              runningNode={runningNode}
              onError={onError}
              refresh={refresh}
            />
          </ReactFlowProvider>
          {(project.running || lastRun) && (
            <div className={`runlog ${lastRun && !lastRun.ok ? "bad" : ""}`}>
              {project.running ? `Running ${runningNode ?? ""}…` : lastRun?.ok ? "Run finished" : "Run failed"}
              {runEvents
                .filter((e) => e.type === "node_finished" && e.status !== "skipped")
                .map((e) => (
                  <button key={e.node} className={`link ${e.status}`} onClick={() => setSide({ kind: "node", id: e.node })}>
                    {e.node.split("/")[1]}: {e.status}
                  </button>
                ))}
              {!project.running && (
                <button className="link close" onClick={() => setRunEvents([])}>
                  ×
                </button>
              )}
            </div>
          )}
        </section>
        <aside>
          {side.kind === "chat" && <ChatPanel project={project} refresh={refresh} onOpenProposal={(id) => setSide({ kind: "proposal", id })} />}
          {side.kind === "node" &&
            (node ? (
              <NodePanel key={node.id} node={node} project={project} onRun={runNodes} refresh={refresh} onError={onError} />
            ) : (
              <div className="panel-body muted">This node no longer exists.</div>
            ))}
          {side.kind === "proposal" &&
            (project.proposals.some((p) => p.id === side.id) ? (
              <ProposalPanel key={side.id} id={side.id} refresh={refresh} onError={onError} />
            ) : (
              <div className="panel-body muted">This proposal was accepted or rejected.</div>
            ))}
        </aside>
      </main>

      {showNew && (
        <NewNode
          project={project}
          onClose={() => setShowNew(false)}
          onCreated={(id) => {
            setShowNew(false);
            refresh();
            setSide({ kind: "node", id });
          }}
          onError={onError}
        />
      )}
      {toast && (
        <div className="toast" onClick={() => setToast(null)}>
          {toast}
        </div>
      )}
    </div>
  );
}

function NewNode({ project, onClose, onCreated, onError }: { project: ProjectData; onClose: () => void; onCreated: (id: string) => void; onError: (e: string) => void }) {
  const [kind, setKind] = useState<Kind>("sql");
  const [name, setName] = useState("");
  const [input, setInput] = useState("");
  const tables = project.nodes.flatMap((n) => n.outputs);
  async function create() {
    try {
      const r = await api.post<{ id: string }>("/api/nodes", { kind, name, inputs: input ? [input] : [] });
      onCreated(r.id);
    } catch (e) {
      onError(String(e));
    }
  }
  return (
    <div className="modal-bg" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <h3>New node</h3>
        <label>
          Kind
          <select value={kind} onChange={(e) => setKind(e.target.value as Kind)}>
            <option value="source">Source (Excel / CSV)</option>
            <option value="sql">SQL</option>
            <option value="python">Python</option>
            <option value="view">View (chart or table)</option>
          </select>
        </label>
        <label>
          Name
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. sales_by_store" autoFocus />
        </label>
        {kind !== "source" && (
          <label>
            Input table
            <select value={input} onChange={(e) => setInput(e.target.value)}>
              <option value="">(none)</option>
              {tables.map((t) => (
                <option key={t}>{t}</option>
              ))}
            </select>
          </label>
        )}
        <div className="row gap end">
          <button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={!name.trim()} onClick={create}>
            Create
          </button>
        </div>
      </div>
    </div>
  );
}
