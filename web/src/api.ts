export type Kind = "source" | "sql" | "python" | "chart" | "export";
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
  uses: string | null;
  params: Record<string, any>;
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

export interface GitInfo {
  repo: boolean;
  branch?: string;
  head?: string | null;
  changed?: string[];
  remote?: boolean;
  upstream?: string | null;
  ahead?: number;
  behind?: number;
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
  git: GitInfo;
  running: boolean;
  editor: string | null;
}

export interface TableData {
  columns: { name: string; type: string }[];
  rows: any[][];
  total?: number;
  offset?: number;
  limit?: number;
  truncated?: boolean;
}

export interface ColumnStats {
  name: string;
  type: string;
  distinct: number | null;
  nulls: string;
  min: string | null;
  max: string | null;
}

export interface FileEntry {
  path: string;
  dir: boolean;
  git: "added" | "modified" | "deleted" | null;
  node: boolean;
  size: number | null;
}

export interface Template {
  id: string;
  name: string;
  kind: Kind;
  doc: string;
  params: { name: string; description: string; default: string | null }[];
  used_by: string[];
}

export interface ChangeItem {
  path: string;
  status: "added" | "modified" | "deleted";
  by_assistant: boolean;
  summary: string;
  label?: string;
  default?: boolean;
  node?: { id: string; name: string; kind: Kind; outputs: string[]; state: State | null };
}

export interface Changes {
  repo: boolean;
  branch?: string;
  head?: string | null;
  remote?: boolean;
  upstream?: string | null;
  ahead?: number;
  behind?: number;
  groups: { id: string; title: string; items: ChangeItem[] }[];
}

export interface Commit {
  hash: string;
  message: string;
  author: string;
  date: string;
  assistant: boolean;
  pushed: boolean | null;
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
  context?: string[];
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

export const q = encodeURIComponent;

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

export const KIND_LABEL: Record<Kind, string> = { source: "Source", sql: "SQL", python: "Python", chart: "Chart", export: "Export" };
export const STATE_LABEL: Record<State, string> = { new: "not run yet", stale: "needs run", fresh: "up to date", error: "problem" };

export function nodeTitle(n: { name: string; doc?: string; kind?: Kind; config?: any }) {
  if (n.kind === "chart" && n.config?.title) return n.config.title as string;
  return n.name.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
}

export function langOf(path: string): "sql" | "python" | "yaml" | "text" {
  if (path.endsWith(".sql")) return "sql";
  if (path.endsWith(".py")) return "python";
  if (/\.(ya?ml)$/.test(path)) return "yaml";
  return "text";
}

export function timeAgo(d: string | number) {
  const t = typeof d === "number" ? d * 1000 : Date.parse(d);
  const s = Math.max(0, (Date.now() - t) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}

export interface HomeProject {
  path: string;
  name: string;
  opened: number;
  exists: boolean;
  nodes?: number;
  kinds?: Partial<Record<Kind, number>>;
  description?: string;
  branch?: string;
  changes?: number;
  remote?: string | null;
}

/** Ask the browser to save a server file. */
export function download(url: string) {
  const a = document.createElement("a");
  a.href = url;
  a.download = "";
  document.body.appendChild(a);
  a.click();
  a.remove();
}
