import * as Plot from "@observablehq/plot";
import { useEffect, useRef, useState } from "react";
import { KIND_LABEL, api, stream, type ChatEvent, type PNode, type ProjectData, type TableData } from "./api";

export function DataTable({ data, max = 100 }: { data: TableData; max?: number }) {
  return (
    <div className="table-wrap">
      <table className="data">
        <thead>
          <tr>
            {data.columns.map((c) => (
              <th key={c.name} title={c.type}>
                {c.name}
                <span className="ctype">{c.type}</span>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {data.rows.slice(0, max).map((r, i) => (
            <tr key={i}>
              {r.map((v, j) => (
                <td key={j} className={typeof v === "number" ? "num" : ""}>
                  {v === null ? <span className="null">null</span> : typeof v === "number" ? v.toLocaleString("en-US", { maximumFractionDigits: 3 }) : String(v)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {data.total !== undefined && (
        <div className="muted small">
          {Math.min(max, data.rows.length)} of {data.total.toLocaleString("en-US")} rows
        </div>
      )}
    </div>
  );
}

export function ViewChart({ name }: { name: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [res, setRes] = useState<(TableData & { spec: any; error?: string }) | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    api.get<any>(`/api/views/${name}`).then(setRes, (e) => setErr(String(e)));
  }, [name]);
  useEffect(() => {
    if (!res || res.error || !ref.current || res.spec.mark === "table") return;
    const s = res.spec;
    const cols = res.columns.map((c) => c.name);
    const isDate = (c: string) => /date|time/.test(res.columns.find((x) => x.name === c)?.type ?? "");
    const objs = res.rows.map((r) => Object.fromEntries(cols.map((c, i) => [c, isDate(c) && r[i] ? new Date(r[i]) : r[i]])));
    const opts = { x: s.x, y: s.y, stroke: s.color, fill: s.color, tip: true } as any;
    const mark =
      s.mark === "bar"
        ? Plot.barY(objs, { x: s.x, y: s.y, fill: s.color ?? "var(--accent)", tip: true, sort: { x: "-y" } })
        : s.mark === "dot"
          ? Plot.dot(objs, { ...opts, fill: s.color ?? "var(--accent)" })
          : s.mark === "area"
            ? Plot.areaY(objs, { x: s.x, y: s.y, fill: s.color ?? "var(--accent)", tip: true })
            : Plot.lineY(objs, { x: s.x, y: s.y, stroke: s.color ?? "var(--accent)", tip: true });
    const w = ref.current.clientWidth || 600;
    const chart = Plot.plot({
      width: w,
      height: 300,
      marginLeft: 60,
      color: s.color ? { legend: true } : undefined,
      y: { grid: true },
      x: s.mark === "bar" ? { tickRotate: -30 } : undefined,
      marginBottom: s.mark === "bar" ? 60 : 30,
      marks: [mark, Plot.ruleY([0])],
    });
    ref.current.replaceChildren(chart);
    return () => chart.remove();
  }, [res]);
  if (err) return <div className="error">{err}</div>;
  if (!res) return <div className="muted">Loading…</div>;
  if (res.error) return <div className="error">{res.error}</div>;
  return (
    <div>
      <h3 className="view-title">{res.spec.title}</h3>
      {res.spec.mark === "table" ? <DataTable data={res} /> : <div ref={ref} className="chart" />}
    </div>
  );
}

export function NodePanel({
  node,
  project,
  onRun,
  refresh,
  onError,
}: {
  node: PNode;
  project: ProjectData;
  onRun: (nodes: string[], force: boolean) => void;
  refresh: () => void;
  onError: (e: string) => void;
}) {
  const [tab, setTab] = useState<"output" | "code" | "log">(node.kind === "view" ? "output" : node.state === "fresh" ? "output" : "code");
  const [code, setCode] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [out, setOut] = useState<Record<string, TableData | string>>({});
  const [log, setLog] = useState<any>(null);

  useEffect(() => {
    api.get<{ content: string }>(`/api/file?path=${encodeURIComponent(node.id)}`).then((r) => {
      setCode(r.content);
      setSaved(r.content);
    });
  }, [node.id]);

  const rowsKey = JSON.stringify(node.rows);
  useEffect(() => {
    if (node.kind === "view") return;
    node.outputs.forEach((t) =>
      api.get<TableData>(`/api/tables/${t}`).then(
        (d) => setOut((o) => ({ ...o, [t]: d })),
        () => setOut((o) => ({ ...o, [t]: "Not built yet. Run this node." })),
      ),
    );
  }, [node.id, rowsKey]);

  useEffect(() => {
    if (tab === "log") api.get(`/api/node-log?node=${encodeURIComponent(node.id)}`).then(setLog);
  }, [tab, node.id, node.last_run?.status]);

  async function save() {
    try {
      await api.put("/api/file", { path: node.id, content: code });
      setSaved(code);
      refresh();
    } catch (e) {
      onError(String(e));
    }
  }

  const dirty = code !== saved;
  return (
    <div className="panel-body">
      <div className="node-head">
        <span className={`kind k-${node.kind}`}>{KIND_LABEL[node.kind]}</span>
        <h2>{node.name}</h2>
        <span className={`state s-${node.state}`}>{node.state}</span>
      </div>
      <div className="muted path">{node.id}</div>
      {node.doc && <p className="doc">{node.doc}</p>}
      {node.problems.map((p) => (
        <div key={p} className="error">
          {p}
        </div>
      ))}
      <div className="io">
        {node.inputs.length > 0 && <span>in: {node.inputs.join(", ")}</span>}
        {node.outputs.length > 0 && <span>out: {node.outputs.join(", ")}</span>}
        {node.runs_on !== "any" && <span>runs on: {node.runs_on}</span>}
      </div>
      {node.kind !== "view" && (
        <div className="row gap">
          <button className="primary" disabled={project.running} onClick={() => onRun([node.id], false)}>
            Run
          </button>
          <button disabled={project.running} onClick={() => onRun([node.id], true)} title="Run even if up to date">
            Rerun
          </button>
          {node.last_run && (
            <span className={`muted small ${node.last_run.status === "error" ? "err" : ""}`}>
              last run: {node.last_run.status}
              {node.last_run.seconds != null ? ` · ${node.last_run.seconds}s` : ""}
            </span>
          )}
        </div>
      )}
      <div className="tabs">
        {(["output", "code", "log"] as const).map((t) => (
          <button key={t} className={tab === t ? "on" : ""} onClick={() => setTab(t)}>
            {t === "output" ? (node.kind === "view" ? "View" : "Output") : t === "code" ? "Code" + (dirty ? " •" : "") : "Log"}
          </button>
        ))}
      </div>
      {tab === "output" &&
        (node.kind === "view" ? (
          <ViewChart name={node.name} key={node.id + rowsKey} />
        ) : (
          node.outputs.map((t) => (
            <div key={t}>
              {node.outputs.length > 1 && <h4>{t}</h4>}
              {typeof out[t] === "string" ? <div className="muted">{out[t] as string}</div> : out[t] ? <DataTable data={out[t] as TableData} /> : <div className="muted">Loading…</div>}
            </div>
          ))
        ))}
      {tab === "code" && code !== null && (
        <div>
          <textarea className="code" value={code} spellCheck={false} onChange={(e) => setCode(e.target.value)} rows={Math.max(12, code.split("\n").length + 2)} />
          <div className="row gap">
            <button className="primary" disabled={!dirty} onClick={save}>
              Save
            </button>
            {dirty && (
              <button onClick={() => setCode(saved)} className="ghost">
                Discard
              </button>
            )}
            <span className="muted small">Saved edits show as uncommitted changes until you commit.</span>
          </div>
        </div>
      )}
      {tab === "log" && (
        <div>
          {!log?.status && <div className="muted">No run of this node since the app started.</div>}
          {log?.error && <pre className="log err">{log.error}</pre>}
          {log?.note && <div className="muted">{log.note}</div>}
          {log?.log && <pre className="log">{log.log}</pre>}
        </div>
      )}
    </div>
  );
}

export function ProposalPanel({ id, refresh, onError }: { id: string; refresh: () => void; onError: (e: string) => void }) {
  const [p, setP] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api.get(`/api/proposals/${id}`).then(setP, (e) => onError(String(e)));
  }, [id]);
  async function act(kind: "accept" | "reject") {
    setBusy(true);
    try {
      await api.post(`/api/proposals/${id}/${kind}`);
      refresh();
    } catch (e) {
      onError(String(e));
    } finally {
      setBusy(false);
    }
  }
  if (!p) return <div className="panel-body muted">Loading…</div>;
  return (
    <div className="panel-body">
      <div className="muted small">Proposed by the assistant</div>
      <h2>{p.message}</h2>
      <div className="row gap">
        <button className="primary" disabled={busy} onClick={() => act("accept")}>
          Accept and commit
        </button>
        <button disabled={busy} onClick={() => act("reject")}>
          Reject
        </button>
      </div>
      {p.files.map((f: any) => (
        <div key={f.path} className="diff">
          <div className="diff-head">
            <span className={`fstat ${f.status}`}>{f.status}</span> {f.path}
          </div>
          <pre>
            {f.diff
              .split("\n")
              .slice(2)
              .map((l: string, i: number) => (
                <div key={i} className={l.startsWith("+") ? "add" : l.startsWith("-") ? "del" : l.startsWith("@@") ? "hunk" : ""}>
                  {l || " "}
                </div>
              ))}
          </pre>
        </div>
      ))}
    </div>
  );
}

function toolLabel(e: ChatEvent) {
  const i = e.input ?? {};
  switch (e.name) {
    case "list_nodes":
      return "Looked at the pipeline";
    case "list_tables":
      return "Listed tables";
    case "list_files":
      return "Listed project files";
    case "read_file":
      return `Read ${i.path}`;
    case "inspect_file":
      return `Inspected ${i.path}`;
    case "describe_table":
      return `Profiled table ${i.name}`;
    case "query":
      return `Queried: ${String(i.sql).slice(0, 80)}`;
    case "try_node":
      return `Tried ${i.path}`;
    case "propose_changes":
      return "Proposed changes";
    default:
      return e.name;
  }
}

export function ChatPanel({
  project,
  onOpenProposal,
  refresh,
}: {
  project: ProjectData;
  onOpenProposal: (id: string) => void;
  refresh: () => void;
}) {
  const [events, setEvents] = useState<ChatEvent[]>([]);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const end = useRef<HTMLDivElement>(null);

  useEffect(() => {
    api.get<{ events: ChatEvent[]; busy: boolean }>("/api/chat").then((r) => {
      setEvents(r.events);
      setBusy(r.busy);
    });
  }, []);
  useEffect(() => {
    end.current?.scrollIntoView({ block: "end" });
  }, [events]);

  async function send() {
    const msg = text.trim();
    if (!msg || busy) return;
    setText("");
    setBusy(true);
    try {
      await stream("/api/chat", { message: msg }, (e: ChatEvent) => {
        if (e.type === "done") return;
        setEvents((ev) => [...ev, e]);
        if (e.type === "proposal" || e.type === "try") refresh();
      });
    } catch (e) {
      setEvents((ev) => [...ev, { type: "error", text: String(e) }]);
    } finally {
      setBusy(false);
      refresh();
    }
  }

  const provider = project.llm.provider ?? "anthropic";
  return (
    <div className="chat">
      <div className="chat-log">
        {events.length === 0 && (
          <div className="muted chat-empty">
            <p>Ask for a change to the pipeline. The assistant can look at your tables and files, try code, and propose changes, which you review on the canvas before they are committed.</p>
            <p className="small">
              Model: {provider} · {project.llm.model ?? "default"}
              {project.llm.base_url ? ` · ${project.llm.base_url}` : ""} (set in plano.yaml)
            </p>
            <p className="small">Try: “Add a node with the top 5 products by revenue per store, and a bar chart of it.”</p>
          </div>
        )}
        {events.map((e, i) => {
          if (e.type === "user") return <div key={i} className="msg user">{e.text}</div>;
          if (e.type === "assistant") return <div key={i} className="msg assistant">{e.text}</div>;
          if (e.type === "error") return <div key={i} className="msg error">{e.text}</div>;
          if (e.type === "tool")
            return (
              <div key={i} className={`tool ${e.error ? "err" : ""}`} title={JSON.stringify(e.input, null, 1)}>
                {toolLabel(e)}
                {e.error ? ` — ${e.error}` : ""}
              </div>
            );
          if (e.type === "try")
            return (
              <div key={i} className={`tool ${e.ok ? "ok" : "err"}`}>
                {e.ok ? "✓ ran" : "✗ failed"}: {e.path}
              </div>
            );
          if (e.type === "proposal") {
            const pending = project.proposals.some((p) => p.id === e.id);
            return (
              <button key={i} className="proposal-card" onClick={() => pending && onOpenProposal(e.id!)} disabled={!pending}>
                <div className="small muted">{pending ? "Proposal — click to review" : "Proposal (accepted or rejected)"}</div>
                <div>{e.message}</div>
                <div className="small muted">{e.files?.join(", ")}</div>
              </button>
            );
          }
          return null;
        })}
        {busy && <div className="tool working">Working…</div>}
        <div ref={end} />
      </div>
      <div className="chat-input">
        <textarea
          value={text}
          placeholder="Ask the assistant…"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              send();
            }
          }}
          rows={3}
        />
        <div className="row gap">
          <button className="primary" onClick={send} disabled={busy || !text.trim()}>
            Send
          </button>
          <button
            className="ghost"
            disabled={busy}
            onClick={() => api.del("/api/chat").then(() => setEvents([]))}
          >
            New conversation
          </button>
        </div>
      </div>
    </div>
  );
}
