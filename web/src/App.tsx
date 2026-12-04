import { ReactFlowProvider } from "@xyflow/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, type ProjectData } from "./api";
import { Assistant } from "./Assistant";
import { Canvas } from "./Canvas";
import { Inspector, runNodes } from "./Inspector";
import { LeftPane } from "./LeftPane";
import { ChangesPage, FilePage, HomePage, NodePage, ProposalPage, TemplatesPage } from "./pages";
import { Ctx, Icon, PromptDialog, Resizer, useApp, useStored, type AppCtx, type PromptOpts } from "./ui";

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
        <b>Assistant proposal:</b> {p.message} <span className="muted">· {p.nodes.length} node{p.nodes.length === 1 ? "" : "s"}, shown in orange</span>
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

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

export default function App() {
  const [project, setProject] = useState<ProjectData | null>(null);
  const [noProject, setNoProject] = useState(false);
  const [toasts, setToasts] = useState<{ id: number; msg: string }[]>([]);
  const [chat, setChat] = useState<{ open: boolean; prefill: string; context: string[] }>({ open: false, prefill: "", context: [] });
  const [selected, setSelected] = useState<string | null>(null);
  const [runEvents, setRunEvents] = useState<any[]>([]);
  const [showRun, setShowRun] = useState(false);
  const [leftW, setLeftW] = useStored("pane:left", 240);
  const [rightW, setRightW] = useStored("pane:right", 420);
  const [showLeft, setShowLeft] = useStored("pane:left:on", true);
  const [showRight, setShowRight] = useStored("pane:right:on", true);
  const [prompt, setPrompt] = useState<{ opts: PromptOpts; done: (v: string | null) => void } | null>(null);
  const [highlight, setHighlight] = useState<string[]>([]);
  const dragStart = useRef(0);
  const wasRunning = useRef(false);
  const hash = useHash();

  const toast = useCallback((msg: string) => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t, { id, msg: msg.replace(/^Error: /, "") }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 5000);
  }, []);
  const refresh = useCallback(() => {
    api.get<ProjectData>("/api/project").then(
      (p) => (setProject(p), setNoProject(false)),
      (e) => (/no project is open/.test(String(e)) ? (setProject(null), setNoProject(true)) : toast(String(e))),
    );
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
      go: (h: string) => {
        location.hash = h;
      },
      toast,
      refresh,
      openAssistant: (prefill = "", context: string[] = []) => setChat({ open: true, prefill, context }),
      prompt: (opts: PromptOpts) => new Promise<string | null>((done) => setPrompt({ opts, done })),
      highlight: setHighlight,
    }),
    [toast, refresh],
  );

  // ⌘B / Ctrl+B: nodes pane · ⌘⌥B / Ctrl+Alt+B: details pane · ⌘I: assistant
  useEffect(() => {
    const f = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey)) return;
      if (e.code === "KeyB") {
        e.preventDefault();
        if (e.altKey) setShowRight(!showRight);
        else setShowLeft(!showLeft);
      } else if (e.code === "KeyI") {
        e.preventDefault();
        setChat((c) => ({ ...c, open: !c.open }));
      }
    };
    addEventListener("keydown", f);
    return () => removeEventListener("keydown", f);
  }, [showLeft, showRight]);

  const onOpened = () => {
    setSelected(null);
    setChat({ open: false, prefill: "", context: [] });
    setRunEvents([]);
    location.hash = "#/";
    refresh();
  };

  if (route === "/home" || noProject)
    return (
      <Ctx.Provider value={ctx}>
        <div className="app">
          <header className="topbar">
            <a className="brand" href={project ? "#/" : "#/home"}>
              <img src="/favicon.svg" alt="" /> Plano
            </a>
            {project && (
              <>
                <span className="sep">/</span>
                <a href="#/" className="muted">
                  Back to {project.name}
                </a>
              </>
            )}
          </header>
          <main className="page-wrap">
            <HomePage current={project?.root ?? null} onOpened={onOpened} />
          </main>
          <Toasts toasts={toasts} setToasts={setToasts} />
        </div>
      </Ctx.Provider>
    );
  if (!project) return <div className="loading">Loading project…</div>;

  const started = runEvents.filter((e) => e.type === "node_started").map((e) => e.node);
  const finished = new Set(runEvents.filter((e) => e.type === "node_finished").map((e) => e.node));
  const failed = runEvents.filter((e) => e.type === "node_finished" && e.status === "error");
  const runningNode = project.running ? (started.find((n) => !finished.has(n)) ?? null) : null;
  const lastRun = runEvents.find((e) => e.type === "run_finished");
  const stale = project.nodes.filter((n) => (n.state === "stale" || n.state === "new") && n.kind !== "chart").length;
  const changed = project.git.changed?.length ?? 0;
  const node = selected ? project.nodes.find((n) => n.id === selected) : undefined;

  let page: React.ReactNode = null;
  if (route.startsWith("/node/")) page = <NodePage id={decodeURIComponent(route.slice(6))} project={project} />;
  else if (route.startsWith("/file/")) page = <FilePage path={decodeURIComponent(route.slice(6))} />;
  else if (route.startsWith("/proposal/")) page = <ProposalPage id={route.slice(10)} project={project} />;
  else if (route === "/changes") page = <ChangesPage project={project} />;
  else if (route === "/templates") page = <TemplatesPage project={project} query={query} />;

  const assistant = (inCanvas: boolean) => (
    <>
      {chat.open && (
        <Assistant project={project} prefill={chat.prefill} context={chat.context} selected={selected} inCanvas={inCanvas} onClose={() => setChat({ ...chat, open: false })} />
      )}
      <button
        className={`fab ${inCanvas ? "in-canvas" : ""} ${chat.open ? "open" : ""}`}
        aria-label={chat.open ? "Hide assistant" : "Open assistant"}
        aria-expanded={chat.open}
        title={`${chat.open ? "Hide" : "Open"} the assistant (⌘I)`}
        onClick={() => setChat({ open: !chat.open, prefill: "", context: [] })}
      >
        <Icon name={chat.open ? "down" : "spark"} size={20} />
        {!chat.open && project.proposals.length > 0 && <span className="fab-badge">{project.proposals.length}</span>}
      </button>
    </>
  );
  const mac = /Mac/.test(navigator.platform);
  const key = (k: string) => (mac ? k.replace("Ctrl+", "⌘").replace("Alt+", "⌥") : k);

  return (
    <Ctx.Provider value={ctx}>
      <div className="app">
        <header className="topbar">
          <a className="brand" href="#/home" title="All projects">
            <img src="/favicon.svg" alt="" /> Plano
          </a>
          <span className="sep">/</span>
          <a className="proj-name" href="#/">
            {project.name}
          </a>
          {project.git.repo && (
            <span className="chip-btn" title="Git branch">
              <Icon name="branch" size={13} /> {project.git.branch}
            </span>
          )}
          <span className="grow" />
          {!page && (
            <div className="pane-toggles">
              <button className={`ibtn ${showLeft ? "on" : ""}`} aria-pressed={showLeft} aria-label="Show the nodes pane" title={`Nodes pane (${key("Ctrl+B")})`} onClick={() => setShowLeft(!showLeft)}>
                <Icon name="panelL" />
              </button>
              <button className={`ibtn ${showRight ? "on" : ""}`} aria-pressed={showRight} aria-label="Show the details pane" title={`Details pane (${key("Ctrl+Alt+B")})`} onClick={() => setShowRight(!showRight)}>
                <Icon name="panelR" />
              </button>
            </div>
          )}
          {project.git.repo && (
            <a className="btn" href="#/changes">
              {changed ? (
                <>
                  <span className="dot-orange" /> {changed} change{changed > 1 ? "s" : ""} · Review
                </>
              ) : (
                <>
                  <Icon name="check" size={14} /> All saved
                </>
              )}
            </a>
          )}
          {project.cloud_lake && (
            <button className="btn" onClick={() => api.post<any>("/api/lake/push").then((r) => toast(`Pushed ${r.copied} files to ${r.to}`), (e) => toast(String(e)))}>
              <Icon name="cloud" size={14} /> Push data
            </button>
          )}
          <button className="btn" disabled={project.running} onClick={() => runNodes(null, { force: true }, ctx)} title="Rerun every node">
            Rerun all
          </button>
          <button className="btn primary" disabled={project.running} onClick={() => runNodes(null, {}, ctx)}>
            <Icon name="play" size={12} /> {project.running ? "Running…" : stale ? `Run ${stale} out of date` : "Run"}
          </button>
        </header>

        {page ? (
          <main className="page-wrap">
            {page}
            {!route.startsWith("/node/") && assistant(false)}
          </main>
        ) : (
          <main className="workspace" style={{ gridTemplateColumns: `${showLeft ? leftW + "px " : ""}minmax(0, 1fr)${showRight ? " " + rightW + "px" : ""}` }}>
            {showLeft && <div className="pane-wrap">
              <LeftPane project={project} selected={selected} onSelectNode={setSelected} />
              <Resizer
                side="right"
                label="Resize the files pane"
                onResize={(dx, start) => {
                  if (start) return void (dragStart.current = leftW);
                  // dragging well past the minimum hides the pane
                  if (dragStart.current + dx < 100) return setShowLeft(false);
                  setLeftW(clamp(dragStart.current + dx, 160, 480));
                }}
              />
            </div>}
            <section className="canvas-wrap">
              <ProposalBar project={project} />
              <ReactFlowProvider>
                <Canvas project={project} selected={selected} onSelect={setSelected} runningNode={runningNode} highlight={highlight} />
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
              {assistant(true)}
            </section>
            {showRight && <div className="pane-wrap">
              <Resizer
                side="left"
                label="Resize the details pane"
                onResize={(dx, start) => {
                  if (start) return void (dragStart.current = rightW);
                  if (dragStart.current - dx < 160) return setShowRight(false);
                  setRightW(clamp(dragStart.current - dx, 300, 900));
                }}
              />
              <aside className="rightpane">
                {node ? (
                  <Inspector key={node.id} node={node} project={project} running={runningNode === node.id} onSelect={setSelected} />
                ) : (
                  <div className="insp-empty">
                    <h2>{project.name}</h2>
                    <p className="muted">
                      {project.nodes.length} nodes · {project.nodes.filter((n) => n.state === "fresh").length} up to date
                    </p>
                    <p className="muted small">Click a node to see its data. Use the + on a node to add the next one, or ask the assistant.</p>
                  </div>
                )}
              </aside>
            </div>}
          </main>
        )}
        <Toasts toasts={toasts} setToasts={setToasts} />
        {prompt && <PromptDialog opts={prompt.opts} onDone={(v) => (prompt.done(v), setPrompt(null))} />}
      </div>
    </Ctx.Provider>
  );
}

function Toasts({ toasts, setToasts }: { toasts: { id: number; msg: string }[]; setToasts: (f: (t: { id: number; msg: string }[]) => { id: number; msg: string }[]) => void }) {
  return (
    <div className="toasts" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} className="toast" onClick={() => setToasts((x) => x.filter((y) => y.id !== t.id))}>
          {t.msg}
        </div>
      ))}
    </div>
  );
}
