import { renameNode, RunButton } from "./actions";
import { useEffect, useMemo, useRef, useState } from "react";
import { api, KIND_LABEL, nodeTitle, q, timeAgo, type ChangeItem, type Changes, type Commit, type HomeProject, type Kind, type PNode, type ProjectData, type Template } from "./api";
import { CodeEditor, Diff } from "./code";
import { CodeSection, NodeSettings, openInEditor, RunLog, runNodes, useFile } from "./Inspector";
import { DataTable, DownloadMenu, downloadChart, ViewChart } from "./table";
import { Assistant } from "./Assistant";
import { Empty, Icon, IconButton, KindTag, Section, StatePill, useApp, useStored } from "./ui";

function PageHead({ back = "#/", title, children }: { back?: string; title: React.ReactNode; children?: React.ReactNode }) {
  return (
    <div className="page-head">
      <a className="btn" href={back} title="Back to the canvas">
        <Icon name="back" size={14} /> Canvas
      </a>
      <div className="grow page-title">{title}</div>
      {children}
    </div>
  );
}

// ---------------------------------------------------------------- node, full screen

type PaneDef = { key: string; title: React.ReactNode; meta?: React.ReactNode; actions?: React.ReactNode; body: React.ReactNode; min?: number };

/** Two panes stacked in a column: drag the bar between them; collapse one and the other takes the space. */
function VSplit({ id, top, bottom, ratio = 60 }: { id: string; top: PaneDef; bottom?: PaneDef; ratio?: number }) {
  const box = useRef<HTMLDivElement>(null);
  const [r, setR] = useStored(`vsplit:${id}`, ratio);
  const [shut, setShut] = useStored<string[]>(`vsplit:${id}:shut`, []);
  const panes = bottom ? [top, bottom] : [top];
  const open = (p: PaneDef) => !shut.includes(p.key);
  const both = bottom && open(top) && open(bottom);
  const rows = !bottom
    ? "minmax(0, 1fr)"
    : both
      ? `minmax(${top.min ?? 120}px, ${r}fr) 10px minmax(${bottom.min ?? 120}px, ${100 - r}fr)`
      : open(top)
        ? "minmax(0, 1fr) 10px auto"
        : open(bottom)
          ? "auto 10px minmax(0, 1fr)"
          : "auto 10px auto";
  const pane = (p: PaneDef) => (
    <section key={p.key} className={`vpane ${open(p) ? "open" : ""}`}>
      <div className="vpane-head">
        <button className="ibtn sm" aria-expanded={open(p)} aria-label={open(p) ? "Hide" : "Show"} onClick={() => setShut(open(p) ? [...shut, p.key] : shut.filter((k) => k !== p.key))}>
          <Icon name={open(p) ? "down" : "chevron"} size={14} />
        </button>
        <div className="vpane-title">{p.title}</div>
        {p.meta && <span className="sec-meta">{p.meta}</span>}
        <span className="grow" />
        {open(p) && p.actions}
      </div>
      {open(p) && <div className="vpane-body">{p.body}</div>}
    </section>
  );
  return (
    <div className="vsplit" ref={box} style={{ gridTemplateRows: rows }}>
      {pane(panes[0])}
      {bottom && (
        <div
          className={`hsplit ${both ? "" : "off"}`}
          role="separator"
          aria-orientation="horizontal"
          aria-label="Resize"
          onPointerDown={(e) => both && ((e.target as HTMLElement).setPointerCapture(e.pointerId), document.body.classList.add("resizing-v"))}
          onPointerMove={(e) => {
            if (!both || !(e.buttons & 1) || !box.current) return;
            const b = box.current.getBoundingClientRect();
            setR(Math.round(Math.max(10, Math.min(90, ((e.clientY - b.top) / b.height) * 100))));
          }}
          onPointerUp={() => document.body.classList.remove("resizing-v")}
        >
          <span />
        </div>
      )}
      {bottom && pane(bottom)}
    </div>
  );
}

/** The node's data as a pane: one tab per table it reads and per table it makes. */
function useDataPane(node: PNode, project: ProjectData, version: string, extra?: PaneDef): PaneDef | null {
  const tabs = [
    ...node.inputs.map((t) => ({ t, io: "Input" })),
    ...(node.kind === "export" ? [] : node.outputs.map((t) => ({ t, io: "Output" }))),
  ];
  const [cur, setCur] = useStored<string>(`${node.id}:page:tab`, "");
  const pick = tabs.find((x) => `${x.io}:${x.t}` === cur) ?? (extra ? undefined : tabs.find((x) => x.io === "Output") ?? tabs[0]);
  if (!pick && !extra) return null;
  const extraTab = extra && (
    <button role="tab" aria-selected={!pick} className={!pick ? "on" : ""} onClick={() => setCur("")}>
      {extra.title}
    </button>
  );
  if (!pick)
    return {
      ...extra!,
      title: (
        <div className="tabs" role="tablist" aria-label="View">
          {extraTab}
          {tabs.map((x) => (
            <button key={x.io + x.t} role="tab" aria-selected={false} onClick={() => setCur(`${x.io}:${x.t}`)}>
              {x.io} · <span className="mono">{x.t}</span>
            </button>
          ))}
        </div>
      ),
    };
  const rowsOf = (t: string) => project.nodes.find((n) => n.outputs.includes(t))?.rows[t];
  const rows = rowsOf(pick.t);
  return {
    key: "data",
    min: 200,
    title: (
      <div className="tabs" role="tablist" aria-label="Data">
        {extraTab}
        {tabs.map((x) => {
          const r = rowsOf(x.t);
          const on = x === pick;
          return (
            <button key={x.io + x.t} role="tab" aria-selected={on} className={on ? "on" : ""} onClick={() => setCur(`${x.io}:${x.t}`)}>
              {node.kind === "export" ? "Exported" : x.io} · <span className="mono">{x.t}</span>
              {r !== undefined && <span className="muted"> · {r.toLocaleString("en-US")}</span>}
            </button>
          );
        })}
      </div>
    ),
    actions: rows !== undefined ? <DownloadMenu table={pick.t} /> : undefined,
    body: <DataTable key={pick.t} name={pick.t} version={pick.io === "Output" ? version : JSON.stringify(rows)} full pageSize={25} />,
  };
}

export function NodePage({ id, project }: { id: string; project: ProjectData }) {
  const app = useApp();
  const node = project.nodes.find((n) => n.id === id);
  const version = node ? JSON.stringify(node.rows) + node.state + JSON.stringify(node.config) : "";
  const chartBox = useRef<HTMLDivElement>(null);
  const isChart = node?.kind === "chart";
  const chartSrc = isChart ? node!.config?.table : null;
  const chartPane: PaneDef | undefined = isChart
    ? {
        key: "data",
        title: "Chart",
        actions: (
          <>
            <button className="btn ghost sm" onClick={() => downloadChart(chartBox.current, node!.name, "png")}>
              PNG
            </button>
            <button className="btn ghost sm" onClick={() => downloadChart(chartBox.current, node!.name, "svg")}>
              SVG
            </button>
          </>
        ),
        body: (
          <div className="pad" ref={chartBox}>
            <ViewChart name={node!.name} height={460} version={version + JSON.stringify(project.nodes.find((n) => n.outputs.includes(chartSrc))?.rows)} />
          </div>
        ),
      }
    : undefined;
  const data = useDataPane(node ?? ({ inputs: [], outputs: [], id } as any), project, version, chartPane);
  if (!node)
    return (
      <div className="page">
        <PageHead title="Not found" />
        <Empty>This node no longer exists.</Empty>
      </div>
    );
  const src = node.kind === "chart" ? node.config?.table : null;
  const srcRows = src ? JSON.stringify(project.nodes.find((n) => n.outputs.includes(src))?.rows) : "";
  const last = node.last_run;
  const log: PaneDef = {
    key: "log",
    min: 80,
    title: <b>Run log</b>,
    meta: last ? `${last.status}${last.seconds != null ? ` · ${last.seconds} s` : ""}${last.note ? ` · ${last.note}` : ""}` : "no runs yet",
    body: <RunLog node={node} />,
  };
  const isCode = node.kind === "sql" || node.kind === "python";
  const left =
    node.kind === "chart" ? (
      <VSplit id="chart" top={data!} />
    ) : (
      <VSplit id="data" ratio={75} top={data ?? log} bottom={data ? log : undefined} />
    );
  const top: PaneDef = isCode
    ? { key: "code", min: 160, title: <b>Code</b>, meta: node.id.split("/").pop(), body: <CodeSection node={node} full /> }
    : node.uses
      ? { key: "settings", min: 160, title: <b>Template</b>, meta: node.uses, body: <CodeSection node={node} full /> }
      : { key: "settings", min: 160, title: <b>{KIND_LABEL[node.kind]} settings</b>, body: <NodeSettings node={node} project={project} /> };

  return (
    <div className="page node-page">
      <PageHead
        title={
          <div className="row gap-s">
            <KindTag kind={node.kind} />
            <h1>
              <button className="title-btn" title="Rename" onClick={() => renameNode(node, project, app).then((nid) => nid && app.go(`#/node/${q(nid)}`))}>
                {nodeTitle(node)} <Icon name="edit" size={14} className="title-edit" />
              </button>
            </h1>
            <span className="muted small mono">{node.id}</span>
            <StatePill state={node.state} />
          </div>
        }
      >
        <button className="btn" onClick={() => openInEditor(node.id, app.toast)}>
          <Icon name="external" size={14} /> Open in editor
        </button>
        <RunButton node={node} project={project} />
      </PageHead>
      {(node.doc && node.doc !== nodeTitle(node)) || node.problems.length ? (
        <div className="node-notes">
          {node.doc && node.doc !== nodeTitle(node) && <p className="doc">{node.doc}</p>}
          {node.problems.map((p) => (
            <div key={p} className="alert">
              {p}
            </div>
          ))}
        </div>
      ) : null}
      <div className="node-cols">
        <div className="node-col nc-left">{left}</div>
        <div className="node-col nc-right">
          <VSplit
            id={isCode ? "code-ai" : "settings-ai"}
            ratio={60}
            top={top}
            bottom={{ key: "ai", min: 180, title: <b>Assistant</b>, meta: `about ${nodeTitle(node)}`, body: <Assistant key={node.id} project={project} prefill="" context={[node.id]} selected={node.id} embedded={nodeTitle(node)} thread={node.id} /> }}
          />
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- any project file

const TEXT = /\.(sql|py|ya?ml|json|md|txt|toml|csv|cfg|ini|gitignore)$|^[^.]+$/;

export function FilePage({ path }: { path: string }) {
  const app = useApp();
  const text = TEXT.test(path.split("/").pop()!);
  const f = useFile(text ? path : null);
  async function save() {
    try {
      await api.put("/api/file", { path, content: f.text });
      f.setSaved(f.text);
      app.refresh();
      app.toast("Saved");
    } catch (e) {
      app.toast(String(e));
    }
  }
  return (
    <div className="page">
      <PageHead title={<span className="mono">{path}</span>}>
        {text && (
          <button className="btn primary" disabled={!f.dirty} onClick={save}>
            Save
          </button>
        )}
        <button className="btn ghost" onClick={() => openInEditor(path, app.toast)}>
          <Icon name="external" size={14} /> Open in editor
        </button>
      </PageHead>
      <div className="page-body">
        {!text ? (
          <Empty>This file can't be shown here. Open it in its own app.</Empty>
        ) : f.text === null ? (
          <div className="muted pad">Loading…</div>
        ) : (
          <div className="card">
            <CodeEditor path={path} value={f.text} onChange={f.setText} onSave={save} maxHeight="none" minHeight="300px" />
          </div>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- a proposal's changes

export function ProposalPage({ id, project }: { id: string; project: ProjectData }) {
  const app = useApp();
  const [p, setP] = useState<any>(null);
  useEffect(() => {
    api.get(`/api/proposals/${id}`).then(setP, () => setP(false));
  }, [id]);
  const pending = project.proposals.some((x) => x.id === id);
  return (
    <div className="page">
      <PageHead title={<h1>{p ? p.message : "Proposal"}</h1>}>
        {pending && (
          <>
            <button className="btn primary" onClick={() => api.post(`/api/proposals/${id}/accept`).then(() => (app.refresh(), app.go("#/")))}>
              Accept
            </button>
            <button className="btn" onClick={() => api.post(`/api/proposals/${id}/reject`).then(() => (app.refresh(), app.go("#/")))}>
              Discard
            </button>
          </>
        )}
      </PageHead>
      <div className="page-body">
        {p === false || !pending ? <Empty>This proposal was already accepted or discarded.</Empty> : null}
        {p &&
          p.files.map((f: any) => (
            <Section key={f.path} id={`prop-${f.path}`} title={f.path} defaultOpen meta={f.status}>
              <Diff path={f.path} lines={f.diff.split("\n").slice(2).filter((l: string, i: number, a: string[]) => l || i < a.length - 1)} />
            </Section>
          ))}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- review and save a version

function ChangeDetail({ item, project }: { item: ChangeItem; project: ProjectData }) {
  const [d, setD] = useState<any>(null);
  useEffect(() => {
    setD(null);
    api.get(`/api/changes/diff?path=${q(item.path)}`).then(setD, () => setD(false));
  }, [item.path, item.status, project.git.changed?.join()]);
  const node = item.node && project.nodes.find((n) => n.id === item.node!.id);
  const app = useApp();
  return (
    <div className="change-detail">
      <div className="row gap-s">
        {item.node && <KindTag kind={item.node.kind} />}
        <h2 className="grow">{item.label ?? item.path}</h2>
        {item.node && <StatePill state={item.node.state} />}
        {item.node && (
          <a className="btn ghost" href={`#/node/${q(item.node.id)}`}>
            Open
          </a>
        )}
      </div>
      <p>{item.summary}</p>
      {item.by_assistant && <div className="muted small">Written by the assistant, accepted by you.</div>}
      {d && (
        <Section id="ch-diff" title="Code changes" defaultOpen meta={`+${d.added} −${d.removed}`}>
          {d.lines.length ? <Diff path={item.path} lines={d.lines} /> : <div className="muted pad">No text changes (binary or empty file).</div>}
        </Section>
      )}
      {node && node.kind !== "chart" && node.outputs[0] && (
        <Section id="ch-out" title="Output now" defaultOpen meta={node.rows[node.outputs[0]] !== undefined ? `${node.rows[node.outputs[0]].toLocaleString("en-US")} rows` : "not built"}>
          <DataTable name={node.outputs[0]} version={JSON.stringify(node.rows) + node.state} pageSize={5} />
        </Section>
      )}
      {node && node.kind === "chart" && (
        <Section id="ch-chart" title="Chart now" defaultOpen>
          <div className="pad">
            <ViewChart name={node.name} height={220} />
          </div>
        </Section>
      )}
    </div>
  );
}

function CommitHistory({ version }: { version: string }) {
  const [log, setLog] = useState<Commit[]>([]);
  useEffect(() => {
    api.get<Commit[]>("/api/history?n=15").then(setLog, () => {});
  }, [version]);
  if (!log.length) return <div className="muted pad">No versions saved yet.</div>;
  return (
    <ol className="history pad">
      {log.map((c) => (
        <li key={c.hash}>
          <div>
            {c.message}
            {c.pushed === false && <span className="pill s-stale sm">not pushed</span>}
          </div>
          <div className="muted small">
            <span className="mono">{c.hash}</span> · {c.assistant ? "assistant + " + c.author : c.author} · {timeAgo(c.date)}
          </div>
        </li>
      ))}
    </ol>
  );
}

export function ChangesPage({ project }: { project: ProjectData }) {
  const app = useApp();
  const [ch, setCh] = useState<Changes | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [focus, setFocus] = useState<string | null>(null);
  const [msg, setMsg] = useState("");
  const [details, setDetails] = useState("");
  const [push, setPush] = useState(true);
  const [checks, setChecks] = useState<any[]>([]);
  const [busy, setBusy] = useState(false);
  const sig = (project.git.changed ?? []).join() + project.git.head + project.nodes.map((n) => n.state).join();

  useEffect(() => {
    api.get<Changes>("/api/changes").then((c) => {
      setCh(c);
      const all = c.groups.flatMap((g) => g.items);
      setPicked((old) => {
        const keep = new Set([...old].filter((p) => all.some((i) => i.path === p)));
        for (const i of all) if (!old.size && i.default !== false) keep.add(i.path);
        return keep;
      });
      setFocus((f) => (f && all.some((i) => i.path === f) ? f : (all[0]?.path ?? null)));
    });
  }, [sig]);
  const paths = useMemo(() => [...picked].sort(), [picked]);
  useEffect(() => {
    if (paths.length) api.post<any[]>("/api/changes/checks", { paths }).then(setChecks);
    else setChecks([]);
  }, [paths.join(), sig]);

  if (!ch) return <div className="page muted pad">Loading…</div>;
  const items = ch.groups.flatMap((g) => g.items);
  const item = items.find((i) => i.path === focus);
  const toggle = (p: string) => {
    const s = new Set(picked);
    s.has(p) ? s.delete(p) : s.add(p);
    setPicked(s);
  };

  async function commit() {
    setBusy(true);
    try {
      const r = await api.post<any>("/api/changes/commit", { paths, message: msg, details, push: push && ch!.remote });
      app.toast(r.push_error ? `Saved ${r.commit}, but the push failed: ${r.push_error}` : r.pushed ? `Saved and shared ${r.commit}` : `Saved version ${r.commit}`);
      setMsg("");
      setDetails("");
      setPicked(new Set());
      app.refresh();
    } catch (e) {
      app.toast(String(e));
    } finally {
      setBusy(false);
    }
  }
  async function git(action: "push" | "pull") {
    try {
      await api.post(`/api/git/${action}`);
      app.toast(action === "push" ? "Shared" : "Up to date");
      app.refresh();
    } catch (e) {
      app.toast(String(e));
    }
  }

  return (
    <div className="page">
      <PageHead
        title={
          <div className="row gap-s">
            <h1>Review changes</h1>
            <span className="muted small">
              <Icon name="branch" size={12} /> {ch.branch}
              {ch.upstream ? ` → ${ch.upstream}` : ch.remote ? " · not shared yet" : " · local only"}
            </span>
          </div>
        }
      >
        {ch.remote && (
          <>
            <button className="btn ghost" onClick={() => git("pull")} title="Get the latest saved versions">
              <Icon name="download" size={14} /> Pull{ch.behind ? ` (${ch.behind})` : ""}
            </button>
            <button className="btn ghost" onClick={() => git("push")} disabled={!ch.ahead && !!ch.upstream} title="Share saved versions">
              <Icon name="upload" size={14} /> Push{ch.ahead ? ` (${ch.ahead})` : ""}
            </button>
          </>
        )}
      </PageHead>
      {!items.length ? (
        <div className="page-body">
          <Empty>
            <Icon name="check" /> Everything is saved.
          </Empty>
          <Section id="ch-history" title="Recent versions" defaultOpen>
            <CommitHistory version={sig} />
          </Section>
        </div>
      ) : (
        <div className="changes-grid">
          <div className="change-list">
            {ch.groups.map((g) => (
              <div key={g.id}>
                <div className="pane-h">
                  <span>{g.title}</span>
                </div>
                {g.items.map((i) => (
                  <div key={i.path} className={`change-row ${focus === i.path ? "on" : ""}`} onClick={() => setFocus(i.path)}>
                    <input type="checkbox" aria-label={`Include ${i.path}`} checked={picked.has(i.path)} onChange={() => toggle(i.path)} onClick={(e) => e.stopPropagation()} />
                    <span className={`gmark g-${i.status}`}>{i.status === "added" ? "A" : i.status === "deleted" ? "D" : "M"}</span>
                    <div className="grow">
                      <div className="row gap-s">
                        <b>{i.label ?? i.path.split("/").pop()}</b>
                        {i.by_assistant && <Icon name="spark" size={12} />}
                      </div>
                      <div className="muted small">{i.summary}</div>
                    </div>
                  </div>
                ))}
              </div>
            ))}
            <Section id="ch-history" title="Recent versions">
              <CommitHistory version={sig} />
            </Section>
          </div>
          <div className="change-main">{item ? <ChangeDetail item={item} project={project} /> : <Empty>Pick a change to see it.</Empty>}</div>
          <div className="commit-panel">
            <h2>Save a version</h2>
            <div className="muted small">
              {paths.length} of {items.length} change{items.length > 1 ? "s" : ""} included
            </div>
            <label className="field">
              <span className="row">
                <span className="grow">What changed</span>
                <button className="linkbtn" disabled={!paths.length} onClick={() => api.post<{ message: string }>("/api/changes/suggest", { paths }).then((r) => setMsg(r.message))}>
                  <Icon name="spark" size={12} /> Write it for me
                </button>
              </span>
              <input value={msg} onChange={(e) => setMsg(e.target.value)} placeholder="e.g. Add top products per store" />
            </label>
            <label className="field">
              <span>Details (optional)</span>
              <textarea rows={3} value={details} onChange={(e) => setDetails(e.target.value)} />
            </label>
            <ul className="checks">
              {checks.map((c, i) => (
                <li key={i} className={c.ok ? "ok" : c.warning ? "warn" : "bad"}>
                  <Icon name={c.ok ? "check" : "warn"} size={14} />
                  <span className="grow">{c.text}</span>
                  {c.action === "run" && (
                    <button className="linkbtn" disabled={project.running} onClick={() => runNodes(c.nodes, {}, app)}>
                      Run
                    </button>
                  )}
                </li>
              ))}
            </ul>
            {ch.remote && (
              <label className="row gap-s small">
                <input type="checkbox" checked={push} onChange={(e) => setPush(e.target.checked)} /> Share it right away (push)
              </label>
            )}
            <button className="btn primary wide" disabled={busy || !paths.length || !msg.trim()} onClick={commit}>
              {busy ? "Saving…" : "Save version"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}


// ---------------------------------------------------------------- templates

const KIND_WORDS: Record<string, string> = { source: "Sources", sql: "SQL", python: "Python", chart: "Charts", export: "Exports" };

export function TemplatesPage({ project, query }: { project: ProjectData; query: URLSearchParams }) {
  const app = useApp();
  const [tpls, setTpls] = useState<Template[] | null>(null);
  const [sel, setSel] = useState<string | null>(query.get("t"));
  const [vals, setVals] = useState<Record<string, string>>({});
  const [name, setName] = useState("");
  const input = query.get("input");
  useEffect(() => {
    api.get<Template[]>("/api/templates").then((s) => {
      setTpls(s);
      setSel((x) => (x && s.some((t) => t.id === x) ? x : (s[0]?.id ?? null)));
    });
  }, [project.nodes.length, (project.git.changed ?? []).join()]);
  useEffect(() => {
    if (query.get("t")) setSel(query.get("t"));
  }, [query.get("t")]);
  const tpl = tpls?.find((s) => s.id === sel);
  const file = useFile(tpl?.id ?? null);
  useEffect(() => {
    if (!tpl) return;
    const v: Record<string, string> = {};
    for (const p of tpl.params) v[p.name] = p.default ?? "";
    const tableParam = tpl.params.find((p) => /^(table|input|source)$/.test(p.name));
    if (input && tableParam) v[tableParam.name] = input;
    setVals(v);
    setName(tpl.name + (input ? `_${input}` : ""));
  }, [tpl?.id, input]);

  async function use(copy: boolean) {
    try {
      const r = await api.post<{ id: string }>("/api/templates/use", { template: tpl!.id, name, params: vals, copy });
      app.refresh();
      app.toast(copy ? "Added as an independent copy" : "Added. It follows later changes to the template.");
      app.go(`#/?node=${q(r.id)}`);
    } catch (e) {
      app.toast(String(e));
    }
  }
  const tables = project.nodes.flatMap((n) => n.outputs);
  const groups = Object.entries(
    (tpls ?? []).reduce<Record<string, Template[]>>((g, t) => ((g[t.kind] ??= []).push(t), g), {}),
  );
  return (
    <div className="page">
      <PageHead title={<h1>Templates</h1>}>
        <span className="muted small">Reusable nodes of any kind, kept in templates/</span>
      </PageHead>
      {tpls && !tpls.length ? (
        <div className="page-body">
          <Empty>
            No templates yet. Open any node (a source, a step, a chart or an export), then <b>⋯ → Save as a template</b>. Its input table becomes a parameter you fill in each
            time you use it.
          </Empty>
        </div>
      ) : (
        <div className="lib-grid">
          <div className="lib-cards">
            {groups.map(([kind, ts]) => (
              <div key={kind} className="lib-group">
                <div className="pane-h">
                  <span>{KIND_WORDS[kind] ?? kind}</span>
                </div>
                {ts.map((s) => (
                  <button key={s.id} className={`lib-card ${s.id === sel ? "on" : ""}`} onClick={() => setSel(s.id)}>
                    <div className="row gap-s">
                      <KindTag kind={s.kind as Kind} small />
                      <b>{s.name.replace(/_/g, " ")}</b>
                    </div>
                    {s.doc && <div className="muted small">{s.doc}</div>}
                    <div className="muted small">
                      {s.params.length} parameter{s.params.length === 1 ? "" : "s"} · used by {s.used_by.length}
                    </div>
                  </button>
                ))}
              </div>
            ))}
          </div>
          {tpl && (
            <div className="lib-detail">
              <div className="row gap-s">
                <KindTag kind={tpl.kind as Kind} />
                <h2 className="grow">{tpl.name.replace(/_/g, " ")}</h2>
                <a className="btn ghost" href={`#/file/${q(tpl.id)}`}>
                  <Icon name="edit" size={14} /> Edit template
                </a>
              </div>
              {tpl.doc && <p>{tpl.doc}</p>}
              {tpl.used_by.length > 0 && (
                <div className="muted small">
                  Used by{" "}
                  {tpl.used_by.map((u, i) => (
                    <span key={u}>
                      {i ? ", " : ""}
                      <a href={`#/?node=${q(u)}`}>{u.split("/").pop()}</a>
                    </span>
                  ))}
                  . Editing the template updates them all.
                </div>
              )}
              <div className="card pad mt">
                <h3 className="mb">Add it to the canvas</h3>
                <label className="field">
                  <span>Node name</span>
                  <input value={name} onChange={(e) => setName(e.target.value)} />
                </label>
                {tpl.params.map((p) => (
                  <label key={p.name} className="field">
                    <span>
                      {p.name}
                      {p.description && <span className="muted"> · {p.description}</span>}
                    </span>
                    <input list={/table|input|source/.test(p.name) ? "tpl-tables" : undefined} value={vals[p.name] ?? ""} placeholder={p.default ?? ""} onChange={(e) => setVals({ ...vals, [p.name]: e.target.value })} />
                  </label>
                ))}
                <datalist id="tpl-tables">
                  {tables.map((t) => (
                    <option key={t} value={t} />
                  ))}
                </datalist>
                <div className="row gap-s">
                  <button className="btn primary" disabled={!name.trim()} onClick={() => use(false)}>
                    Add to canvas
                  </button>
                  <button className="btn" disabled={!name.trim()} onClick={() => use(true)} title="Paste a filled-in copy; later template edits won't change it">
                    Add as a copy
                  </button>
                </div>
              </div>
              {file.text !== null && (
                <Section id={`tpl:${tpl.id}`} title="Template" defaultOpen meta={tpl.id}>
                  <CodeEditor path={tpl.id} value={file.text} maxHeight="420px" />
                </Section>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- home: the project list

export function HomePage({ current, onOpened }: { current: string | null; onOpened: () => void }) {
  const [data, setData] = useState<{ projects: HomeProject[]; folder: string } | null>(null);
  const [mode, setMode] = useState<null | "new" | "clone" | "open">(null);
  const [name, setName] = useState("");
  const [example, setExample] = useState("");
  const [url, setUrl] = useState("");
  const [folder, setFolder] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [menu, setMenu] = useState<string | null>(null);
  const load = () => api.get<any>("/api/home").then(setData);
  useEffect(() => {
    load();
  }, []);

  async function act(url_: string, body: any) {
    setBusy(true);
    setErr(null);
    try {
      await api.post(url_, body);
      onOpened();
    } catch (e) {
      setErr(String(e).replace(/^Error: (\w+Error: )?/, ""));
    } finally {
      setBusy(false);
    }
  }
  const slug = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  return (
    <div className="home">
      <div className="home-inner">
        <div className="home-head">
          <h1>Projects</h1>
          <span className="grow" />
          <button className={`btn ${mode === "open" ? "on" : ""}`} onClick={() => setMode(mode === "open" ? null : "open")}>
            <Icon name="folder" size={14} /> Open folder
          </button>
          <button className={`btn ${mode === "clone" ? "on" : ""}`} onClick={() => setMode(mode === "clone" ? null : "clone")}>
            <Icon name="download" size={14} /> Clone from Git
          </button>
          <button className="btn primary" onClick={() => setMode(mode === "new" ? null : "new")}>
            <Icon name="plus" size={14} /> New project
          </button>
        </div>

        {mode && (
          <form
            className="card pad home-form"
            onSubmit={(e) => {
              e.preventDefault();
              if (mode === "new") act("/api/home/create", { name, example: example || null, folder: folder || null });
              if (mode === "clone") act("/api/home/clone", { url, folder: folder || null });
              if (mode === "open") act("/api/home/open", { path: folder });
            }}
          >
            {mode === "new" && (
              <>
                <h2>New project</h2>
                <label className="field">
                  <span>Name</span>
                  <input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Store sales" />
                </label>
                <div className="field">
                  <span>Start from</span>
                  <div className="seg" role="radiogroup" aria-label="Start from">
                    {[
                      ["", "Empty project"],
                      ["retail", "Retail example"],
                    ].map(([v, l]) => (
                      <button type="button" key={v} role="radio" aria-checked={example === v} className={example === v ? "on" : ""} onClick={() => setExample(v)}>
                        {l}
                      </button>
                    ))}
                  </div>
                </div>
                <label className="field">
                  <span>Folder</span>
                  <input className="mono" value={folder} onChange={(e) => setFolder(e.target.value)} placeholder={`${data?.folder ?? "~/Plano"}/${slug || "name"}`} />
                </label>
              </>
            )}
            {mode === "clone" && (
              <>
                <h2>Clone a project from Git</h2>
                <label className="field">
                  <span>Repository URL</span>
                  <input autoFocus className="mono" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://github.com/you/project.git" />
                </label>
                <label className="field">
                  <span>Folder (optional)</span>
                  <input className="mono" value={folder} onChange={(e) => setFolder(e.target.value)} placeholder={`${data?.folder ?? "~/Plano"}/<repository name>`} />
                </label>
                <div className="muted small">Uses your own Git credentials, as `git clone` would.</div>
              </>
            )}
            {mode === "open" && (
              <>
                <h2>Open a project folder</h2>
                <label className="field">
                  <span>Folder with a plano.yaml</span>
                  <input autoFocus className="mono" value={folder} onChange={(e) => setFolder(e.target.value)} placeholder="~/work/my-project" />
                </label>
              </>
            )}
            {err && <div className="alert">{err}</div>}
            <div className="row gap-s mt">
              <button className="btn primary" disabled={busy || (mode === "new" ? !name.trim() : mode === "clone" ? !url.trim() : !folder.trim())}>
                {busy ? "Working…" : mode === "new" ? "Create" : mode === "clone" ? "Clone" : "Open"}
              </button>
              <button type="button" className="btn ghost" onClick={() => (setMode(null), setErr(null))}>
                Cancel
              </button>
            </div>
          </form>
        )}

        {!data ? (
          <div className="muted pad">Loading…</div>
        ) : !data.projects.length ? (
          <Empty>No projects yet. Create one, start from the retail example, or clone one from Git.</Empty>
        ) : (
          <div className="proj-grid">
            {data.projects.map((p) => (
              <div key={p.path} className={`proj-card ${p.exists ? "" : "gone"} ${current === p.path ? "current" : ""}`}>
                <button className="proj-open" disabled={!p.exists || busy} onClick={() => act("/api/home/open", { path: p.path })}>
                  <div className="row gap-s">
                    <b className="grow">{p.name}</b>
                    {current === p.path && <span className="pill s-running">open</span>}
                  </div>
                  {p.description && <div className="small">{p.description}</div>}
                  <div className="muted small mono ellipsis">{p.path.replace(/^\/Users\/[^/]+/, "~")}</div>
                  {p.exists ? (
                    <div className="kinds">
                      {Object.entries(p.kinds ?? {}).map(([k, n]) => (
                        <span key={k} className="kind-count">
                          <span className={`fdot k-${k}`} /> {n} {KIND_WORDS[k]?.toLowerCase() ?? k}
                        </span>
                      ))}
                    </div>
                  ) : (
                    <div className="err small">Folder not found</div>
                  )}
                  <div className="muted small row gap-s">
                    {p.branch && (
                      <span>
                        <Icon name="branch" size={12} /> {p.branch}
                      </span>
                    )}
                    {!!p.changes && <span>· {p.changes} unsaved change{p.changes > 1 ? "s" : ""}</span>}
                    {p.remote && <span className="ellipsis">· {p.remote.replace(/^https:\/\/|\.git$/g, "")}</span>}
                    <span className="grow right">opened {timeAgo(p.opened)}</span>
                  </div>
                </button>
                <div className="rel proj-more">
                  <IconButton icon="more" label={`More for ${p.name}`} onClick={() => setMenu(p.path)} />
                  {menu === p.path && (
                    <>
                      <div className="menu-bg" onClick={() => setMenu(null)} />
                      <div role="menu" className="menu right">
                        <button role="menuitem" onClick={() => (navigator.clipboard?.writeText(p.path), setMenu(null))}>
                          <Icon name="file" /> Copy folder path
                        </button>
                        <button
                          role="menuitem"
                          className="danger"
                          onClick={() => api.post("/api/home/forget", { path: p.path }).then(() => (setMenu(null), load()))}
                        >
                          <Icon name="close" /> Remove from list (keeps the folder)
                        </button>
                      </div>
                    </>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
