import { ReactFlowProvider } from "@xyflow/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, type ProjectData } from "./api";
import { Assistant } from "./Assistant";
import { Canvas } from "./Canvas";
import { Inspector, runNodes } from "./Inspector";
import { LeftPane } from "./LeftPane";
import { ChangesPage, FilePage, LibraryPage, NodePage, ProposalPage } from "./pages";
import { Ctx, Icon, useApp, useStored, type AppCtx, type Detail } from "./ui";

function useHash() {
  const [h, setH] = useState(location.hash || "#/");
  useEffect(() => {
    const f = () => setH(location.hash || "#/");
    addEventListener("hashchange", f);
    return () => removeEventListener("hashchange", f);
  }, []);
  return h;
}

function ProposalBar({ project }: { project: ProjectData }) {
  const app = useApp();
  const p = project.proposals[0];
  if (!p) return null;
  const act = (a: string) => api.post(`/api/proposals/${p.id}/${a}`).then(app.refresh, (e) => app.toast(String(e)));
  return (
    <div className="proposal-bar" role="status">
      <Icon name="spark" />
      <span className="grow">
        <b>Assistant proposal:</b> {p.message} <span className="muted">· {p.nodes.length} step{p.nodes.length === 1 ? "" : "s"}, shown in orange</span>
        {project.proposals.length > 1 && <span className="muted"> · +{project.proposals.length - 1} more</span>}
      </span>
      <a href={`#/proposal/${p.id}`}>See the changes</a>
      <button className="btn" onClick={() => act("reject")}>
        Discard
      </button>
      <button className="btn primary" onClick={() => act("accept")}>
        Accept
      </button>
    </div>
  );
}

export default function App() {
  const [project, setProject] = useState<ProjectData | null>(null);
  const [detail, setDetail] = useStored<Detail>("detail", "simple");
  const [toasts, setToasts] = useState<{ id: number; msg: string }[]>([]);
  const [chat, setChat] = useState<{ open: boolean; prefill: string; context: string[] }>({ open: false, prefill: "", context: [] });
  const [selected, setSelected] = useState<string | null>(null);
  const [runEvents, setRunEvents] = useState<any[]>([]);
  const [showRun, setShowRun] = useState(false);
  const wasRunning = useRef(false);
  const hash = useHash();

  const toast = useCallback((msg: string) => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t, { id, msg: msg.replace(/^Error: /, "") }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 5000);
  }, []);
  const refresh = useCallback(() => {
    api.get<ProjectData>("/api/project").then(setProject, (e) => toast(String(e)));
  }, [toast]);

  useEffect(() => {
    refresh();
    const t = setInterval(refresh, 2500);
    return () => clearInterval(t);
  }, [refresh]);

  useEffect(() => {
    if (!project?.running) {
      if (wasRunning.current) api.get<any>("/api/run").then((r) => setRunEvents(r.events));
      wasRunning.current = false;
      return;
    }
    if (!wasRunning.current) setShowRun(true);
    wasRunning.current = true;
    const t = setInterval(() => {
      api.get<any>("/api/run").then((r) => {
        setRunEvents(r.events);
        if (!r.active) refresh();
      });
    }, 500);
    return () => clearInterval(t);
  }, [project?.running, refresh]);

  const [route, query] = useMemo(() => {
    const [r, qs] = hash.slice(1).split("?");
    return [r || "/", new URLSearchParams(qs ?? "")] as const;
  }, [hash]);
  const nodeParam = query.get("node");
  useEffect(() => {
    if (route === "/" && nodeParam) setSelected(nodeParam);
  }, [route, nodeParam]);

  const ctx: AppCtx = useMemo(
    () => ({
      detail,
      go: (h: string) => {
        location.hash = h;
      },
      toast,
      refresh,
      openAssistant: (prefill = "", context: string[] = []) => setChat({ open: true, prefill, context }),
    }),
    [detail, toast, refresh],
  );

  if (!project) return <div className="loading">Loading project…</div>;

  const started = runEvents.filter((e) => e.type === "node_started").map((e) => e.node);
  const finished = new Set(runEvents.filter((e) => e.type === "node_finished").map((e) => e.node));
  const failed = runEvents.filter((e) => e.type === "node_finished" && e.status === "error");
  const runningNode = project.running ? (started.find((n) => !finished.has(n)) ?? null) : null;
  const lastRun = runEvents.find((e) => e.type === "run_finished");
  const stale = project.nodes.filter((n) => (n.state === "stale" || n.state === "new") && n.kind !== "view").length;
  const changed = project.git.changed?.length ?? 0;
  const node = selected ? project.nodes.find((n) => n.id === selected) : undefined;

  let page: React.ReactNode = null;
  if (route.startsWith("/node/")) page = <NodePage id={decodeURIComponent(route.slice(6))} project={project} />;
  else if (route.startsWith("/file/")) page = <FilePage path={decodeURIComponent(route.slice(6))} />;
  else if (route.startsWith("/proposal/")) page = <ProposalPage id={route.slice(10)} project={project} />;
  else if (route === "/changes") page = <ChangesPage project={project} />;
  else if (route === "/library") page = <LibraryPage project={project} query={query} />;

  return (
    <Ctx.Provider value={ctx}>
      <div className={`app detail-${detail}`}>
        <header className="topbar">
          <a className="brand" href="#/">
            <img src="/favicon.svg" alt="" /> Plano
          </a>
          <span className="sep">/</span>
          <b>{project.name}</b>
          {project.git.repo && (
            <span className="muted small branch">
              <Icon name="branch" size={12} /> {project.git.branch}
            </span>
          )}
          <span className="grow" />
          <div className="seg" role="radiogroup" aria-label="Detail">
            {(["simple", "full"] as Detail[]).map((d) => (
              <button key={d} role="radio" aria-checked={detail === d} className={detail === d ? "on" : ""} onClick={() => setDetail(d)}>
                {d === "simple" ? "Simple" : "Full detail"}
              </button>
            ))}
          </div>
          {project.git.repo && (
            <a className={`btn ${changed ? "" : "ghost"}`} href="#/changes">
              {changed ? (
                <>
                  <span className="dot-orange" /> {changed} change{changed > 1 ? "s" : ""} · Review
                </>
              ) : (
                "All saved"
              )}
            </a>
          )}
          {project.cloud_lake && (
            <button className="btn ghost" onClick={() => api.post<any>("/api/lake/push").then((r) => toast(`Pushed ${r.copied} files to ${r.to}`), (e) => toast(String(e)))}>
              <Icon name="cloud" size={14} /> Push data
            </button>
          )}
          <button className="btn ghost" disabled={project.running} onClick={() => runNodes(null, { force: true }, ctx)} title="Rerun every node">
            Rerun all
          </button>
          <button className="btn primary" disabled={project.running} onClick={() => runNodes(null, {}, ctx)}>
            <Icon name="play" size={12} /> {project.running ? "Running…" : stale ? `Run ${stale} out of date` : "Run"}
          </button>
        </header>

        {page ? (
          <main className="page-wrap">{page}</main>
        ) : (
          <main className="workspace">
            <LeftPane project={project} selected={selected} onSelectNode={setSelected} />
            <section className="canvas-wrap">
              <ProposalBar project={project} />
              <ReactFlowProvider>
                <Canvas project={project} selected={selected} onSelect={setSelected} runningNode={runningNode} />
              </ReactFlowProvider>
              {showRun && (project.running || lastRun) && (
                <div className={`run-toast ${lastRun && !lastRun.ok && !project.running ? "bad" : ""}`}>
                  <b>{project.running ? `Running ${runningNode?.split("/").pop() ?? ""}…` : lastRun?.ok ? "Run finished" : "Run failed"}</b>
                  <span className="muted small">
                    {finished.size} done{failed.length ? ` · ${failed.length} failed` : ""}
                  </span>
                  {failed.map((e) => (
                    <button key={e.node} className="linkbtn" onClick={() => setSelected(e.node)}>
                      {e.node.split("/").pop()}
                    </button>
                  ))}
                  {!project.running && (
                    <button className="ibtn sm" aria-label="Dismiss" onClick={() => setShowRun(false)}>
                      <Icon name="close" size={12} />
                    </button>
                  )}
                </div>
              )}
            </section>
            <aside className="rightpane">
              {node ? (
                <Inspector key={node.id} node={node} project={project} running={runningNode === node.id} />
              ) : (
                <div className="insp-empty">
                  <h2>{project.name}</h2>
                  <p className="muted">
                    {project.nodes.length} steps · {project.nodes.filter((n) => n.state === "fresh").length} up to date
                  </p>
                  <p className="muted small">Click a step to see its data. Use the + on a step to add the next one, or ask the assistant.</p>
                </div>
              )}
            </aside>
          </main>
        )}

        {chat.open ? (
          <Assistant project={project} prefill={chat.prefill} context={chat.context} selected={selected} onClose={() => setChat({ ...chat, open: false })} />
        ) : (
          <button className="fab" aria-label="Open assistant" onClick={() => setChat({ open: true, prefill: "", context: [] })}>
            <Icon name="spark" size={20} />
            {project.proposals.length > 0 && <span className="fab-badge">{project.proposals.length}</span>}
          </button>
        )}
        <div className="toasts" aria-live="polite">
          {toasts.map((t) => (
            <div key={t.id} className="toast" onClick={() => setToasts((x) => x.filter((y) => y.id !== t.id))}>
              {t.msg}
            </div>
          ))}
        </div>
      </div>
    </Ctx.Provider>
  );
}
