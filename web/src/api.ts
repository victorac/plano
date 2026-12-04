export type Kind = "source" | "sql" | "python" | "view";
export type State = "new" | "stale" | "fresh" | "error";

export interface PNode {
  id: string;
  kind: Kind;
  name: string;
  inputs: string[];
  outputs: string[];
  doc: string;
  config: Record<string, any>;
  error: string | null;
  runs_on: string;
  state: State;
  problems: string[];
  rows: Record<string, number>;
  last_run: { status: string; seconds?: number; error?: string; note?: string } | null;
}

export interface ProposedNode extends Partial<PNode> {
  id: string;
  change: "add" | "edit" | "delete";
}

export interface ProposalSummary {
  id: string;
  message: string;
  created: number;
  nodes: string[];
  proposed: ProposedNode[];
}

export interface ProjectData {
  name: string;
  root: string;
  lake: string;
  cloud_lake: string | null;
  llm: Record<string, any>;
  nodes: PNode[];
  edges: { source: string; target: string; table: string }[];
  layout: { positions: Record<string, { x: number; y: number }> };
  proposals: ProposalSummary[];
  git: { repo: boolean; branch?: string; head?: string | null; changed?: string[] };
  running: boolean;
}

export interface TableData {
  columns: { name: string; type: string }[];
  rows: any[][];
  total?: number;
  truncated?: boolean;
}

export interface ChatEvent {
  type: "user" | "assistant" | "tool" | "try" | "proposal" | "error" | "done";
  text?: string;
  name?: string;
  input?: any;
  error?: string;
  id?: string;
  message?: string;
  files?: string[];
  path?: string;
  ok?: boolean;
}

async function req<T>(method: string, url: string, body?: unknown): Promise<T> {
  const r = await fetch(url, {
    method,
    headers: { "Content-Type": "application/json", "X-Plano": "1" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!r.ok) {
    let msg = `${r.status}`;
    try {
      msg = (await r.json()).detail ?? msg;
    } catch {}
    throw new Error(msg);
  }
  return r.json();
}

export const api = {
  get: <T,>(url: string) => req<T>("GET", url),
  post: <T,>(url: string, body: unknown = {}) => req<T>("POST", url, body),
  put: <T,>(url: string, body: unknown) => req<T>("PUT", url, body),
  del: <T,>(url: string) => req<T>("DELETE", url),
};

/** POST and read newline-delimited JSON events as they arrive. */
export async function stream(url: string, body: unknown, onEvent: (e: any) => void) {
  const r = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Plano": "1" },
    body: JSON.stringify(body),
  });
  if (!r.ok || !r.body) {
    let msg = `${r.status}`;
    try {
      msg = (await r.json()).detail ?? msg;
    } catch {}
    throw new Error(msg);
  }
  const reader = r.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line) onEvent(JSON.parse(line));
    }
  }
}

export const KIND_LABEL: Record<Kind, string> = { source: "Source", sql: "SQL", python: "Python", view: "View" };
