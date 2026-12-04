import { createContext, useContext, useState, type ReactNode } from "react";
import { KIND_LABEL, STATE_LABEL, type Kind, type State } from "./api";

// app-wide context: detail level, navigation, toasts

export type Detail = "simple" | "full";

export interface AppCtx {
  detail: Detail;
  go: (hash: string) => void;
  toast: (msg: string) => void;
  openAssistant: (prefill?: string, context?: string[]) => void;
  refresh: () => void;
}

export const Ctx = createContext<AppCtx>(null as any);
export const useApp = () => useContext(Ctx);

export function store<T>(key: string, fallback: T): T {
  try {
    const v = localStorage.getItem(`plano:${key}`);
    return v === null ? fallback : (JSON.parse(v) as T);
  } catch {
    return fallback;
  }
}
export function save(key: string, v: unknown) {
  try {
    localStorage.setItem(`plano:${key}`, JSON.stringify(v));
  } catch {}
}

/** useState that remembers its value across reloads. */
export function useStored<T>(key: string, fallback: T): [T, (v: T) => void] {
  const [v, setV] = useState<T>(() => store(key, fallback));
  return [v, (x: T) => (setV(x), save(key, x))];
}

// icons: 16px stroke icons

const P: Record<string, ReactNode> = {
  play: <path d="M7 4v16l13-8z" fill="currentColor" stroke="none" />,
  expand: <path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7" />,
  code: <path d="M16 18l6-6-6-6M8 6l-6 6 6 6" />,
  more: (
    <g fill="currentColor" stroke="none">
      <circle cx="5" cy="12" r="1.6" />
      <circle cx="12" cy="12" r="1.6" />
      <circle cx="19" cy="12" r="1.6" />
    </g>
  ),
  plus: <path d="M12 5v14M5 12h14" />,
  close: <path d="M6 6l12 12M18 6L6 18" />,
  chevron: <path d="m9 6 6 6-6 6" />,
  down: <path d="m6 9 6 6 6-6" />,
  back: <path d="M15 18l-6-6 6-6" />,
  branch: (
    <g>
      <circle cx="6" cy="6" r="2" />
      <circle cx="6" cy="18" r="2" />
      <circle cx="18" cy="8" r="2" />
      <path d="M6 8v8M18 10c0 4-6 4-10 6" />
    </g>
  ),
  spark: (
    <g>
      <path d="M12 3l1.8 4.7L18.5 9.5l-4.7 1.8L12 16l-1.8-4.7L5.5 9.5l4.7-1.8z" />
      <path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z" />
    </g>
  ),
  folder: <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />,
  file: <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8zM14 3v5h5" />,
  table: <path d="M3 5h18v14H3zM3 10h18M9 5v14" />,
  library: <path d="M4 4h4v16H4zM10 4h4v16h-4zM16 5l3.5-.9 3 15.5-3.5.9z" />,
  search: (
    <g>
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-3.5-3.5" />
    </g>
  ),
  trash: <path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3" />,
  external: <path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" />,
  check: <path d="m5 12 5 5 9-10" />,
  warn: <path d="M12 4 2 20h20zM12 10v4M12 17v.5" />,
  cloud: <path d="M7 18a5 5 0 1 1 1-9.9A6 6 0 0 1 19 10a4 4 0 0 1-1 8z" />,
  upload: <path d="M12 16V4M7 9l5-5 5 5M5 20h14" />,
  download: <path d="M12 4v12M7 11l5 5 5-5M5 20h14" />,
  edit: <path d="M4 20h4L19 9l-4-4L4 16zM14 6l4 4" />,
};

export function Icon({ name, size = 16, className }: { name: keyof typeof P | string; size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
      {P[name]}
    </svg>
  );
}

export function IconButton({ icon, label, onClick, disabled, active }: { icon: string; label: string; onClick?: () => void; disabled?: boolean; active?: boolean }) {
  return (
    <button className={`ibtn ${active ? "on" : ""}`} aria-label={label} title={label} onClick={onClick} disabled={disabled}>
      <Icon name={icon} />
    </button>
  );
}

export function KindTag({ kind, small }: { kind: Kind; small?: boolean }) {
  return <span className={`kindtag k-${kind} ${small ? "sm" : ""}`}>{KIND_LABEL[kind].toUpperCase()}</span>;
}

export function StatePill({ state, running }: { state: State | null | undefined; running?: boolean }) {
  if (running) return <span className="pill s-running">running</span>;
  if (!state) return null;
  return <span className={`pill s-${state}`}>{STATE_LABEL[state]}</span>;
}

/** A collapsible section whose open state is remembered per key. */
export function Section({
  id,
  title,
  meta,
  defaultOpen = false,
  actions,
  children,
  className,
}: {
  id: string;
  title: string;
  meta?: ReactNode;
  defaultOpen?: boolean;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  const [open, setOpen] = useStored(`sec:${id}`, defaultOpen);
  return (
    <section className={`sec ${open ? "open" : ""} ${className ?? ""}`}>
      <div className="sec-head">
        <button className="sec-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
          <Icon name="chevron" size={14} className="chev" />
          <span className="sec-title">{title}</span>
          {meta && <span className="sec-meta">{meta}</span>}
        </button>
        {open && actions && <div className="sec-actions">{actions}</div>}
      </div>
      {open && <div className="sec-body">{children}</div>}
    </section>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="empty">{children}</div>;
}
