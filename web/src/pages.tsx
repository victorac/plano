import { useEffect, useMemo, useState } from "react";
import { api, nodeTitle, q, timeAgo, type ChangeItem, type Changes, type Commit, type LibraryStep, type ProjectData } from "./api";
import { CodeEditor, Diff } from "./code";
import { CodeSection, openInEditor, RunLog, runNodes, useFile } from "./Inspector";
import { DataTable, ViewChart } from "./table";
import { Empty, Icon, KindTag, Section, StatePill, useApp } from "./ui";

function PageHead({ back = "#/", title, children }: { back?: string; title: React.ReactNode; children?: React.ReactNode }) {
  return (
    <div className="page-head">
      <a className="ibtn" href={back} aria-label="Back to canvas" title="Back to canvas">
        <Icon name="back" />
      </a>
      <div className="grow page-title">{title}</div>
      {children}
    </div>
  );
}

// ---------------------------------------------------------------- node, full screen

export function NodePage({ id, project }: { id: string; project: ProjectData }) {
  const app = useApp();
  const node = project.nodes.find((n) => n.id === id);
  if (!node)
    return (
      <div className="page">
        <PageHead title="Not found" />
        <Empty>This node no longer exists.</Empty>
      </div>
    );
  const full = app.detail === "full";
  const version = JSON.stringify(node.rows) + node.state;
  return (
    <div className="page">
      <PageHead
        title={
          <div className="row gap-s">
            <KindTag kind={node.kind} />
            <h1>{nodeTitle(node)}</h1>
            <StatePill state={node.state} />
            {full && <span className="muted small mono">{node.id}</span>}
          </div>
        }
      >
        {node.kind !== "view" && (
          <button className="btn primary" disabled={project.running} onClick={() => runNodes([node.id], {}, app)}>
            <Icon name="play" size={12} /> Run
          </button>
        )}
        <button className="btn ghost" onClick={() => openInEditor(node.id, app.toast)}>
          <Icon name="external" size={14} /> Open in editor
        </button>
        <button className="btn ghost" onClick={() => app.openAssistant(`About ${node.name}: `, [node.id])}>
          <Icon name="spark" size={14} /> Ask
        </button>
      </PageHead>
      <div className="page-body">
        {node.doc && node.doc !== nodeTitle(node) && <p className="doc">{node.doc}</p>}
        {node.problems.map((p) => (
          <div key={p} className="alert">
            {p}
          </div>
        ))}
        {node.kind === "view" ? (
          <Section id="p-chart" title="Chart" defaultOpen>
            <div className="pad">
              <ViewChart name={node.name} height={420} version={version} />
            </div>
          </Section>
        ) : (
          node.outputs.map((t) => (
            <Section key={t} id="p-output" title={node.outputs.length > 1 ? `Output · ${t}` : "Output"} defaultOpen meta={node.rows[t] !== undefined ? `${node.rows[t].toLocaleString("en-US")} rows` : "not built"}>
              <DataTable name={t} version={version} full pageSize={25} />
            </Section>
          ))
        )}
        {full && (
          <Section id="p-code" title={node.kind === "source" || node.kind === "view" ? "Settings" : "Code"} defaultOpen meta={node.id.split("/").pop()}>
            <CodeSection node={node} project={project} full />
          </Section>
        )}
        {full && node.kind !== "view" && (
          <Section id="p-log" title="Run log">
            <RunLog node={node} />
          </Section>
        )}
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
      {app.detail === "full" && d && (
        <Section id="ch-diff" title="Code changes" defaultOpen meta={`+${d.added} −${d.removed}`}>
          {d.lines.length ? <Diff path={item.path} lines={d.lines} /> : <div className="muted pad">No text changes (binary or empty file).</div>}
        </Section>
      )}
      {node && node.kind !== "view" && node.outputs[0] && (
        <Section id="ch-out" title="Output now" defaultOpen meta={node.rows[node.outputs[0]] !== undefined ? `${node.rows[node.outputs[0]].toLocaleString("en-US")} rows` : "not built"}>
          <DataTable name={node.outputs[0]} version={JSON.stringify(node.rows) + node.state} pageSize={5} />
        </Section>
      )}
      {node && node.kind === "view" && (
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

// ---------------------------------------------------------------- step library

export function LibraryPage({ project, query }: { project: ProjectData; query: URLSearchParams }) {
  const app = useApp();
  const [steps, setSteps] = useState<LibraryStep[] | null>(null);
  const [sel, setSel] = useState<string | null>(query.get("step"));
  const [vals, setVals] = useState<Record<string, string>>({});
  const [name, setName] = useState("");
  const input = query.get("input");
  useEffect(() => {
    api.get<LibraryStep[]>("/api/library").then((s) => {
      setSteps(s);
      setSel((x) => x ?? s[0]?.id ?? null);
    });
  }, [project.nodes.length]);
  const step = steps?.find((s) => s.id === sel);
  const tpl = useFile(step?.id ?? null);
  useEffect(() => {
    if (!step) return;
    const v: Record<string, string> = {};
    for (const p of step.params) v[p.name] = p.default ?? "";
    const tableParam = step.params.find((p) => /^(table|input|source)$/.test(p.name));
    if (input && tableParam) v[tableParam.name] = input;
    setVals(v);
    setName(step.name + (input ? `_${input}` : ""));
  }, [step?.id, input]);

  async function use(copy: boolean) {
    try {
      const r = await api.post<{ id: string }>("/api/library/use", { step: step!.id, name, params: vals, copy });
      app.refresh();
      app.toast(copy ? "Added as an independent copy" : "Added. It follows changes to the library step.");
      app.go(`#/?node=${q(r.id)}`);
    } catch (e) {
      app.toast(String(e));
    }
  }
  const tables = project.nodes.flatMap((n) => n.outputs);
  return (
    <div className="page">
      <PageHead title={<h1>Step library</h1>}>
        <span className="muted small">Reusable steps for this project, in library/</span>
      </PageHead>
      {steps && !steps.length ? (
        <div className="page-body">
          <Empty>
            No library steps yet. Open a SQL or Python node, then <b>⋯ → Save as a library step</b>.
          </Empty>
        </div>
      ) : (
        <div className="lib-grid">
          <div className="lib-cards">
            {steps?.map((s) => (
              <button key={s.id} className={`lib-card ${s.id === sel ? "on" : ""}`} onClick={() => setSel(s.id)}>
                <div className="row gap-s">
                  <span className={`kindtag k-${s.kind} sm`}>{s.kind === "sql" ? "SQL" : "PY"}</span>
                  <b>{s.name.replace(/_/g, " ")}</b>
                </div>
                <div className="muted small">{s.doc}</div>
                <div className="muted small">
                  {s.params.length} parameter{s.params.length === 1 ? "" : "s"} · used by {s.used_by.length}
                </div>
              </button>
            ))}
          </div>
          {step && (
            <div className="lib-detail">
              <h2>{step.name.replace(/_/g, " ")}</h2>
              {step.doc && <p>{step.doc}</p>}
              {step.used_by.length > 0 && (
                <div className="muted small">
                  Used by{" "}
                  {step.used_by.map((u, i) => (
                    <span key={u}>
                      {i ? ", " : ""}
                      <a href={`#/node/${q(u)}`}>{u.split("/").pop()}</a>
                    </span>
                  ))}
                  . Editing the step updates them all.
                </div>
              )}
              <div className="card pad mt">
                <label className="field">
                  <span>Node name</span>
                  <input value={name} onChange={(e) => setName(e.target.value)} />
                </label>
                {step.params.map((p) => (
                  <label key={p.name} className="field">
                    <span>
                      {p.name}
                      {p.description && <span className="muted"> · {p.description}</span>}
                    </span>
                    <input list={/table|input|source/.test(p.name) ? "lib-tables" : undefined} value={vals[p.name] ?? ""} placeholder={p.default ?? ""} onChange={(e) => setVals({ ...vals, [p.name]: e.target.value })} />
                  </label>
                ))}
                <datalist id="lib-tables">
                  {tables.map((t) => (
                    <option key={t} value={t} />
                  ))}
                </datalist>
                <div className="row gap-s">
                  <button className="btn primary" disabled={!name.trim()} onClick={() => use(false)}>
                    Add to canvas
                  </button>
                  <button className="btn" disabled={!name.trim()} onClick={() => use(true)} title="Paste the code with these values; later library edits won't affect it">
                    Add as a copy
                  </button>
                  <span className="grow" />
                  <a className="btn ghost" href={`#/file/${q(step.id)}`}>
                    <Icon name="edit" size={14} /> Edit step
                  </a>
                </div>
              </div>
              {app.detail === "full" && tpl.text !== null && (
                <Section id="lib-tpl" title="Template" defaultOpen meta={step.id}>
                  <CodeEditor path={step.id} value={tpl.text} maxHeight="420px" />
                </Section>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
