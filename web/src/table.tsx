import * as Plot from "@observablehq/plot";
import { useEffect, useRef, useState } from "react";
import { api, download, q, type ColumnStats, type TableData } from "./api";
import { Icon, useStored } from "./ui";

/** A small menu: download a lake table as Excel, CSV or Parquet. */
export function DownloadMenu({ table }: { table: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="rel">
      <button className="ibtn" aria-label="Download" title="Download" onClick={() => setOpen(true)}>
        <Icon name="download" />
      </button>
      {open && (
        <>
          <div className="menu-bg" onClick={() => setOpen(false)} />
          <div role="menu" className="menu right">
            <div className="menu-head">Download {table}</div>
            {[
              ["xlsx", "Excel (.xlsx)"],
              ["csv", "CSV"],
              ["parquet", "Parquet"],
            ].map(([f, label]) => (
              <button key={f} role="menuitem" onClick={() => (download(`/api/tables/${q(table)}/download?format=${f}`), setOpen(false))}>
                {label}
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

/** Save the chart drawn inside `container` as SVG or PNG. */
export function downloadChart(container: HTMLElement | null, name: string, fmt: "svg" | "png") {
  const svgs = [...(container?.querySelectorAll("svg") ?? [])] as SVGSVGElement[];
  const svg = svgs.sort((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight)[0];
  if (!svg) return;
  const clone = svg.cloneNode(true) as SVGSVGElement;
  clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  clone.style.background = "#fff";
  clone.style.fontFamily = "Inter, system-ui, sans-serif";
  const text = new XMLSerializer().serializeToString(clone);
  const save = (url: string, ext: string) => {
    const a = document.createElement("a");
    a.href = url;
    a.download = `${name}.${ext}`;
    a.click();
  };
  const svgUrl = URL.createObjectURL(new Blob([text], { type: "image/svg+xml" }));
  if (fmt === "svg") return save(svgUrl, "svg");
  const img = new Image();
  img.onload = () => {
    const scale = 2;
    const c = document.createElement("canvas");
    c.width = svg.clientWidth * scale;
    c.height = svg.clientHeight * scale;
    const g = c.getContext("2d")!;
    g.fillStyle = "#fff";
    g.fillRect(0, 0, c.width, c.height);
    g.drawImage(img, 0, 0, c.width, c.height);
    c.toBlob((b) => b && save(URL.createObjectURL(b), "png"));
  };
  img.src = svgUrl;
}

function fmt(v: any) {
  if (v === null || v === undefined) return <span className="null">null</span>;
  if (typeof v === "number") return v.toLocaleString("en-US", { maximumFractionDigits: 3 });
  if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}T00:00:00(\.000)?$/.test(v)) return v.slice(0, 10);
  return String(v);
}

/** A lake table, read a page at a time from the server. `full` adds column stats, filter and sort. */
export function DataTable({ name, version, full, pageSize: initial = 10 }: { name: string; version?: string; full?: boolean; pageSize?: number }) {
  const [size, setSize] = useStored(`pagesize:${full ? "full" : "small"}`, initial);
  const [page, setPage] = useState(0);
  const [where, setWhere] = useState("");
  const [applied, setApplied] = useState("");
  const [sort, setSort] = useState<{ col: string; desc: boolean } | null>(null);
  const [data, setData] = useState<(TableData & { total: number }) | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [stats, setStats] = useState<ColumnStats[] | null>(null);

  useEffect(() => setPage(0), [name, applied, sort?.col, sort?.desc, size]);
  useEffect(() => {
    const params = new URLSearchParams({ offset: String(page * size), limit: String(size) });
    if (applied) params.set("where", applied);
    if (sort) params.set("order", sort.col), params.set("desc", String(sort.desc));
    api.get<any>(`/api/tables/${q(name)}/page?${params}`).then(
      (d) => (setData(d), setErr(null)),
      (e) => setErr(String(e).replace(/^Error: /, "")),
    );
  }, [name, page, size, applied, sort?.col, sort?.desc, version]);
  useEffect(() => {
    if (full) api.get<ColumnStats[]>(`/api/tables/${q(name)}/stats`).then(setStats, () => setStats(null));
  }, [name, full, version]);

  if (err && !data) return <div className="muted pad">{/no table/.test(err) ? "Not built yet. Run this node to see its output." : err}</div>;
  if (!data) return <div className="muted pad">Loading…</div>;
  const pages = Math.max(1, Math.ceil(data.total / size));
  const from = data.total ? page * size + 1 : 0;
  const to = Math.min(data.total, (page + 1) * size);

  return (
    <div className={`dtable ${full ? "full" : ""}`}>
      {full && (
        <form
          className="dt-tools"
          onSubmit={(e) => {
            e.preventDefault();
            setApplied(where);
          }}
        >
          <label className="filter">
            <Icon name="search" size={14} />
            <input aria-label="Filter rows" value={where} onChange={(e) => setWhere(e.target.value)} placeholder="Filter with SQL, e.g. store = 'Campinas' and units > 100" />
          </label>
          {applied && (
            <button type="button" className="btn ghost" onClick={() => (setWhere(""), setApplied(""))}>
              Clear filter
            </button>
          )}
          {err && <span className="err small">{err}</span>}
        </form>
      )}
      <div className="table-scroll">
        <table className="data">
          <thead>
            <tr>
              {data.columns.map((c) => {
                const st = stats?.find((s) => s.name === c.name);
                const on = sort?.col === c.name;
                return (
                  <th key={c.name}>
                    <button className="th-btn" onClick={() => setSort(on && sort!.desc ? null : { col: c.name, desc: on })} title="Sort">
                      {c.name}
                      {on && <span className="sort">{sort!.desc ? "↓" : "↑"}</span>}
                    </button>
                    <span className="ctype">{st ? st.type.toLowerCase() : c.type}</span>
                    {full && st && (
                      <span className="cstat">
                        {st.distinct?.toLocaleString("en-US")} distinct{st.nulls !== "0.0" && st.nulls !== "0" ? ` · ${st.nulls}% null` : ""}
                        {st.min !== null && /INT|DOUBLE|DECIMAL|FLOAT|DATE|TIME/.test(st.type) ? (
                          <>
                            <br />
                            {fmtStat(st.min)} – {fmtStat(st.max)}
                          </>
                        ) : null}
                      </span>
                    )}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {data.rows.map((r, i) => (
              <tr key={i}>
                {r.map((v, j) => (
                  <td key={j} className={typeof v === "number" ? "num" : ""}>
                    {fmt(v)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="pager">
        <span className="grow">
          {from.toLocaleString("en-US")}–{to.toLocaleString("en-US")} of {data.total.toLocaleString("en-US")}
          {applied ? " (filtered)" : ""}
        </span>
        <label className="small muted">
          Rows{" "}
          <select value={size} onChange={(e) => setSize(+e.target.value)}>
            {(full ? [25, 50, 100, 500] : [5, 10, 20, 50]).map((n) => (
              <option key={n}>{n}</option>
            ))}
          </select>
        </label>
        {full && (
          <button className="ibtn" aria-label="First page" disabled={page === 0} onClick={() => setPage(0)}>
            «
          </button>
        )}
        <button className="ibtn" aria-label="Previous page" disabled={page === 0} onClick={() => setPage(page - 1)}>
          ‹
        </button>
        <span className="small">
          {page + 1} / {pages}
        </span>
        <button className="ibtn" aria-label="Next page" disabled={page >= pages - 1} onClick={() => setPage(page + 1)}>
          ›
        </button>
        {full && (
          <button className="ibtn" aria-label="Last page" disabled={page >= pages - 1} onClick={() => setPage(pages - 1)}>
            »
          </button>
        )}
      </div>
    </div>
  );
}

function fmtStat(s: string | null) {
  if (s === null) return "";
  const n = Number(s);
  if (!isNaN(n) && s.trim() !== "") return n.toLocaleString("en-US", { maximumFractionDigits: 2 });
  return s.replace(/ 00:00:00$/, "");
}

/** A chart node's chart (or table), drawn with Observable Plot. */
export function ViewChart({ name, height = 300, version }: { name: string; height?: number; version?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [res, setRes] = useState<(TableData & { spec: any; error?: string }) | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    api.get<any>(`/api/charts/${q(name)}`).then(setRes, (e) => setErr(String(e)));
  }, [name, version]);
  useEffect(() => {
    if (!res || res.error || !ref.current || res.spec.mark === "table") return;
    const s = res.spec;
    const cols = res.columns.map((c) => c.name);
    const isDate = (c: string) => /date|time/.test(res.columns.find((x) => x.name === c)?.type ?? "");
    const objs = res.rows.map((r) => Object.fromEntries(cols.map((c, i) => [c, isDate(c) && r[i] ? new Date(r[i]) : r[i]])));
    const color = s.color ?? "#3e5bd8";
    const fx = s.fx || undefined;
    const width = ref.current.clientWidth || 600;
    const xDate = !!s.x && isDate(s.x);
    // bars over time read left to right; otherwise the order picked in the settings
    const order = s.sort ?? (xDate ? "x" : "-y");
    const sort = order === "x" ? undefined : { x: order === "y" ? "y" : "-y" };
    if (xDate) objs.sort((a, b) => +a[s.x] - +b[s.x]);
    // bars need categories, not a time scale: use the day as text
    if (xDate && s.mark === "bar") for (const o of objs) o[s.x] = o[s.x] instanceof Date ? o[s.x].toISOString().slice(0, 10) : o[s.x];
    const mark =
      s.mark === "bar"
        ? Plot.barY(objs, { x: s.x, y: s.y, fill: color, fx, tip: true, sort: sort as any })
        : s.mark === "dot"
          ? Plot.dot(objs, { x: s.x, y: s.y, fill: color, fx, tip: true })
          : s.mark === "area"
            ? Plot.areaY(objs, { x: s.x, y: s.y, fill: color, fx, tip: true })
            : Plot.lineY(objs, { x: s.x, y: s.y, stroke: color, fx, tip: true });
    // a bar axis is a list of categories: label only as many as fit, never overlapping
    let x: any = undefined;
    let marginBottom = 30;
    if (s.mark === "bar" && s.x) {
      const seen = new Map<string, any>();
      for (const o of objs) seen.set(String(o[s.x]), o[s.x]);
      let domain = [...seen.values()];
      if (sort) {
        const tot = new Map<any, number>();
        for (const o of objs) tot.set(String(o[s.x]), (tot.get(String(o[s.x])) ?? 0) + (+o[s.y] || 0));
        domain.sort((a, b) => (tot.get(String(a))! - tot.get(String(b))!) * (order === "y" ? 1 : -1));
      }
      const label = xDate ? (d: any) => new Date(d + "T00:00:00Z").toLocaleDateString("en-US", { month: "short", year: "2-digit", timeZone: "UTC" }) : (d: any) => {
        const t = String(d);
        return t.length > 16 ? t.slice(0, 15) + "…" : t;
      };
      const longest = Math.max(...domain.map((d) => label(d).length), 1);
      const panels = fx ? new Set(objs.map((o) => o[fx])).size : 1;
      const perBar = (width - 70) / panels / Math.max(domain.length, 1);
      const rotate = !xDate && longest * 6.5 > perBar;
      const need = rotate ? 14 : longest * 6.5 + 8;
      const step = Math.max(1, Math.ceil(need / perBar));
      x = { label: null, domain, tickFormat: label, ticks: domain.filter((_, i) => i % step === 0), tickRotate: rotate ? -40 : 0 };
      marginBottom = rotate ? Math.min(110, longest * 5 + 20) : 30;
    }
    const chart = Plot.plot({
      width,
      height,
      marginLeft: 60,
      marginBottom,
      color: s.color ? { legend: true } : undefined,
      title: undefined,
      x,
      y: { grid: true, tickFormat: "~s", label: s.agg && s.agg !== "sum" ? `${s.agg === "count" ? "rows" : s.agg + " " + s.y}` : s.y },
      style: { fontFamily: "inherit", fontSize: "11px" },
      marks: [mark, Plot.ruleY([0])],
    });
    ref.current.replaceChildren(chart);
    return () => chart.remove();
  }, [res, height]);
  if (err) return <div className="err pad">{err}</div>;
  if (!res) return <div className="muted pad">Loading…</div>;
  if (res.error) return <div className="muted pad">{/no table|Catalog Error/.test(res.error) ? "No data yet. Run the pipeline." : res.error}</div>;
  if (res.spec.mark === "table") return <DataTable name={res.spec.table} version={version} />;
  return <div ref={ref} className="chart" data-chart={name} />;
}
