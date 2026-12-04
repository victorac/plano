import { useEffect, useRef, useState } from "react";
import { api, nodeTitle, stream, type ChatEvent, type ProjectData } from "./api";
import { Icon, IconButton, useApp } from "./ui";

function toolLabel(e: ChatEvent) {
  const i = e.input ?? {};
  switch (e.name) {
    case "list_nodes":
      return "Looked at the pipeline";
    case "list_tables":
      return "Listed the tables";
    case "list_files":
      return "Listed the project files";
    case "list_templates":
      return "Checked the templates";
    case "read_file":
      return `Read ${i.path}`;
    case "inspect_file":
      return `Opened ${i.path}`;
    case "describe_table":
      return `Profiled ${i.name}`;
    case "query":
      return `Queried the data`;
    case "try_node":
      return `Wrote ${i.path}`;
    case "propose_changes":
      return "Prepared the proposal";
    default:
      return e.name ?? "";
  }
}

type Turn = { user?: ChatEvent; steps: ChatEvent[]; items: ChatEvent[] };

function group(events: ChatEvent[]): Turn[] {
  const turns: Turn[] = [];
  for (const e of events) {
    if (e.type === "user" || !turns.length) turns.push({ user: e.type === "user" ? e : undefined, steps: [], items: [] });
    const t = turns[turns.length - 1];
    if (e.type === "tool" || e.type === "try") t.steps.push(e);
    else if (e.type !== "user") t.items.push(e);
  }
  return turns;
}

function Steps({ steps, busy }: { steps: ChatEvent[]; busy: boolean }) {
  const [open, setOpen] = useState(false);
  if (!steps.length) return null;
  const tries = steps.filter((s) => s.type === "try");
  const failed = tries.filter((s) => !s.ok).length;
  return (
    <div className="steps">
      <button className="steps-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon name={open ? "down" : "chevron"} size={12} /> {steps.filter((s) => s.type === "tool").length} steps
        {tries.length ? ` · tested ${tries.length}× on your data${failed ? `, fixed ${failed} error${failed > 1 ? "s" : ""}` : ""}` : ""}
        {busy && <span className="working"> · working…</span>}
      </button>
      {open && (
        <ul>
          {steps.map((s, i) =>
            s.type === "try" ? (
              <li key={i} className={s.ok ? "ok" : "bad"}>
                {s.ok ? "✓ ran without errors" : "✗ " + (s.error ?? "failed").split("\n").filter(Boolean).pop()}
              </li>
            ) : (
              <li key={i} className={s.error ? "bad" : ""} title={JSON.stringify(s.input, null, 1)}>
                {toolLabel(s)}
                {s.error ? ` — ${s.error}` : ""}
              </li>
            ),
          )}
        </ul>
      )}
    </div>
  );
}

export function Assistant({
  project,
  prefill,
  context,
  onClose,
  selected,
  inCanvas,
  embedded,
  thread = "project",
}: {
  project: ProjectData;
  prefill: string;
  context: string[];
  onClose?: () => void;
  selected: string | null;
  inCanvas?: boolean;
  /** Part of a page (the full-screen node), not a floating window. */
  embedded?: string;
  /** Which conversation: "project", or a node id. */
  thread?: string;
}) {
  const app = useApp();
  const [events, setEvents] = useState<ChatEvent[]>([]);
  const [text, setText] = useState(prefill);
  const [ctx, setCtx] = useState<string[]>(context);
  const [busy, setBusy] = useState(false);
  const end = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    api.get<{ events: ChatEvent[]; busy: boolean }>(`/api/chat?thread=${encodeURIComponent(thread)}`).then((r) => {
      setEvents(r.events);
      setBusy(r.busy);
    });
  }, [thread]);
  useEffect(() => {
    setText(prefill);
    setCtx(context.length ? context : selected ? [selected] : []);
    if (!embedded) input.current?.focus();
  }, [prefill, context.join()]);
  useEffect(() => {
    end.current?.scrollIntoView({ block: "end" });
  }, [events, busy]);

  async function send() {
    const msg = text.trim();
    if (!msg || busy) return;
    setText("");
    setBusy(true);
    try {
      await stream("/api/chat", { message: msg, context: ctx, thread }, (e: ChatEvent) => {
        if (e.type === "done") return;
        setEvents((ev) => [...ev, e]);
        if (e.type === "proposal") app.refresh();
      });
    } catch (e) {
      setEvents((ev) => [...ev, { type: "error", text: String(e) }]);
    } finally {
      setBusy(false);
      app.refresh();
    }
  }

  const turns = group(events);
  const nodeName = (id: string) => {
    const n = project.nodes.find((x) => x.id === id);
    return n ? nodeTitle(n) : id;
  };
  const model = project.llm.model ?? "default model";
  return (
    <section className={`assistant ${inCanvas ? "in-canvas" : ""} ${embedded ? "embedded" : ""}`} aria-label="Assistant" onKeyDown={(e) => e.key === "Escape" && onClose?.()}>
      {!embedded && <header>
        <Icon name="spark" />
        <b>Assistant</b>
        <span className="muted grow small">· whole project</span>
        <span className="muted small" title={`${project.llm.provider ?? "anthropic"} · ${model} (plano.yaml)`}>
          {model}
        </span>
        <IconButton icon="edit" label="New conversation" disabled={busy} onClick={() => api.del(`/api/chat?thread=${encodeURIComponent(thread)}`).then(() => setEvents([]))} />
        {onClose && <IconButton icon="down" label="Hide (Esc)" onClick={onClose} />}
      </header>}
      <div className="chat-log">
        {!events.length && embedded && (
          <div className="chat-empty compact">
            <span className="muted small">Ask about {embedded}, or describe a change. </span>
            {["Explain what it does", "Check its output for problems", "Make it faster"].map((s) => (
              <button key={s} className="chip-btn" onClick={() => setText(s)}>
                {s}
              </button>
            ))}
          </div>
        )}
        {!events.length && !embedded && (
          <div className="chat-empty">
            <p>Describe what you need in your own words. The assistant looks at your data, writes and tests the steps, and shows you a proposal to accept.</p>
            <div className="suggestions">
              {["What does this pipeline do?", "Add the top 5 products by revenue per store, with a chart", "Check the data for problems"].map((s) => (
                <button key={s} className="btn ghost" onClick={() => setText(s)}>
                  {s}
                </button>
              ))}
            </div>
          </div>
        )}
        {turns.map((t, i) => (
          <div key={i} className="turn">
            {t.user && (
              <div className="msg user">
                {t.user.text}
                {t.user.context?.length ? <div className="ctx small">about {t.user.context.map(nodeName).join(", ")}</div> : null}
              </div>
            )}
            <Steps steps={t.steps} busy={busy && i === turns.length - 1} />
            {t.items.map((e, j) => {
              if (e.type === "assistant") return <div key={j} className="msg assistant">{e.text}</div>;
              if (e.type === "error") return <div key={j} className="msg error">{e.text}</div>;
              if (e.type === "proposal") {
                const pending = project.proposals.some((p) => p.id === e.id);
                return (
                  <div key={j} className={`proposal-card ${pending ? "" : "done"}`}>
                    <div className="eyebrow">{pending ? "Proposal · waiting for you" : "Proposal · handled"}</div>
                    <div className="title">{e.message}</div>
                    <div className="mono small muted">{e.files?.join(", ")}</div>
                    {pending && (
                      <div className="row gap-s mt">
                        <button className="btn primary" onClick={() => api.post(`/api/proposals/${e.id}/accept`).then(app.refresh, (x) => app.toast(String(x)))}>
                          Accept
                        </button>
                        <button className="btn" onClick={() => api.post(`/api/proposals/${e.id}/reject`).then(app.refresh)}>
                          Discard
                        </button>
                        <a className="grow right" href={`#/proposal/${e.id}`}>
                          See the changes
                        </a>
                      </div>
                    )}
                  </div>
                );
              }
              return null;
            })}
          </div>
        ))}
        {busy && !turns.at(-1)?.steps.length && <div className="muted small working">Thinking…</div>}
        <div ref={end} />
      </div>
      <div className="chat-input">
        {ctx.length > 0 && (
          <div className="ctx-chips">
            {ctx.map((c) => (
              <span key={c} className="chip">
                @ {nodeName(c)}
                <button aria-label={`Remove ${c}`} onClick={() => setCtx(ctx.filter((x) => x !== c))}>
                  ×
                </button>
              </span>
            ))}
          </div>
        )}
        <div className="composer" title={Number(project.llm.sample_rows ?? 20) ? `The assistant sees schemas and up to ${project.llm.sample_rows ?? 20} sample rows` : "The assistant sees schemas and statistics only"}>
          <textarea
            ref={input}
            value={text}
            aria-label="Message"
            placeholder="Ask for a change, or a question about your data…"
            onChange={(e) => {
              setText(e.target.value);
              // grow with the text, up to five lines
              e.target.style.height = "auto";
              e.target.style.height = Math.min(e.target.scrollHeight, 110) + "px";
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                send();
              }
            }}
            rows={1}
          />
          <button className="btn primary" onClick={send} disabled={busy || !text.trim()}>
            Send
          </button>
        </div>
      </div>
    </section>
  );
}
