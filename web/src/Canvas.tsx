import dagre from "@dagrejs/dagre";
import {
  Background,
  Controls,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  type Connection,
  type Edge,
  type Node,
  type NodeChangeset,
  type NodeProps,
} from "@xyflow/react";
import { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import { KIND_LABEL, api, nodeTitle, type Kind, type PNode, type ProjectData, type ProposedNode } from "./api";
import { Icon, useApp } from "./ui";

type Data = { node: PNode | ProposedNode; change?: "add" | "edit" | "delete"; selected: boolean; running: boolean };
type FlowNode = Node<Data, "plano">;

const W = 210;
const H = 76;

// the "+" menu is rendered by the canvas, opened from a node
const MenuCtx = createContext<(id: string, at: { x: number; y: number }) => void>(() => {});

function subline(n: PNode | ProposedNode, change?: string) {
  if (change === "add") return "proposed";
  const p = n as PNode;
  if (p.problems?.length) return `${p.problems.length} problem${p.problems.length > 1 ? "s" : ""}`;
  if (p.kind === "view") return p.config?.mark === "table" ? "table" : `${p.config?.mark ?? "chart"} chart`;
  const rows = Object.values(p.rows ?? {});
  const parts = [];
  if (rows.length) parts.push(rows.map((r) => r.toLocaleString("en-US")).join(" · ") + " rows");
  if (p.state === "stale") parts.push("needs run");
  if (p.state === "new") parts.push("not run yet");
  if (p.uses) parts.push("from library");
  return parts.join(" · ") || (p.kind === "source" ? p.config?.path ?? "" : "");
}

function PlanoNode({ data }: NodeProps<FlowNode>) {
  const openMenu = useContext(MenuCtx);
  const n = data.node as PNode;
  const kind = (n.kind ?? "sql") as Kind;
  const state = data.running ? "running" : data.change === "add" ? "proposed" : n.state;
  const label = kind === "source" ? (n.config?.kind ?? "source").toUpperCase() : KIND_LABEL[kind].toUpperCase();
  return (
    <div className={`pnode k-${kind} ${data.change ? "chg-" + data.change : ""} ${data.selected ? "sel" : ""} ${n.problems?.length ? "bad" : ""}`}>
      {kind !== "source" && <Handle type="target" position={Position.Left} />}
      <div className="pnode-top">
        <span className={`kindtag k-${kind} sm`}>{label}</span>
        {data.change && <span className="badge">{data.change === "add" ? "new" : data.change === "edit" ? "changed" : "removed"}</span>}
        <span className={`dot s-${state}`} title={String(state)} />
      </div>
      <div className="pnode-name">{nodeTitle(n as any)}</div>
      <div className={`pnode-sub ${n.problems?.length ? "err" : ""}`}>{subline(n, data.change)}</div>
      {kind !== "view" && <Handle type="source" position={Position.Right} />}
      {kind !== "view" && !data.change && (
        <button
          className="add-after nodrag"
          aria-label={`Add a step after ${n.name}`}
          title="Add a step after this one"
          onClick={(e) => {
            e.stopPropagation();
            const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
            openMenu(n.id, { x: r.right + 8, y: r.top - 8 });
          }}
        >
          <Icon name="plus" size={14} />
        </button>
      )}
    </div>
  );
}

const nodeTypes = { plano: PlanoNode };

function autoLayout(ids: string[], edges: { source: string; target: string }[]) {
  const g = new dagre.graphlib.Graph();
  g.setGraph({ rankdir: "LR", nodesep: 36, ranksep: 70 });
  g.setDefaultEdgeLabel(() => ({}));
  ids.forEach((id) => g.setNode(id, { width: W, height: H }));
  edges.forEach((e) => g.setEdge(e.source, e.target));
  dagre.layout(g);
  const out: Record<string, { x: number; y: number }> = {};
  ids.forEach((id) => {
    const p = g.node(id);
    out[id] = { x: p.x - W / 2, y: p.y - H / 2 };
  });
  return out;
}

function AddMenu({ node, at, onClose, onCreated }: { node: PNode; at: { x: number; y: number }; onClose: () => void; onCreated: (id: string) => void }) {
  const app = useApp();
  const table = node.outputs[0];
  async function create(kind: string) {
    const base = kind === "view" ? `${table}_chart` : `${table}_${kind === "python" ? "step" : "query"}`;
    try {
      const r = await api.post<{ id: string }>("/api/nodes", { kind, name: base, inputs: [table] });
      onCreated(r.id);
    } catch (e) {
      try {
        const r = await api.post<{ id: string }>("/api/nodes", { kind, name: `${base}_${Date.now() % 1000}`, inputs: [table] });
        onCreated(r.id);
      } catch (e2) {
        app.toast(String(e2));
      }
    }
    onClose();
  }
  useEffect(() => {
    const close = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [onClose]);
  return (
    <>
      <div className="menu-bg" onClick={onClose} />
      <div role="menu" className="menu" style={{ left: Math.min(at.x, window.innerWidth - 260), top: Math.min(at.y, window.innerHeight - 260) }}>
        <div className="menu-head">
          Add after <b>{nodeTitle(node)}</b>
        </div>
        <button role="menuitem" onClick={() => (app.openAssistant(`Add a step after ${node.name} that `, [node.id]), onClose())}>
          <Icon name="spark" /> Describe it to the assistant…
        </button>
        <button role="menuitem" onClick={() => create("sql")}>
          <span className="kindtag k-sql sm">SQL</span> Transform with SQL
        </button>
        <button role="menuitem" onClick={() => create("python")}>
          <span className="kindtag k-python sm">PY</span> Python step
        </button>
        <button role="menuitem" onClick={() => create("view")}>
          <span className="kindtag k-view sm">CHART</span> Chart or table
        </button>
        <button role="menuitem" onClick={() => (app.go(`#/library?input=${encodeURIComponent(table)}`), onClose())}>
          <Icon name="library" /> From the step library…
        </button>
      </div>
    </>
  );
}

export function Canvas({
  project,
  selected,
  onSelect,
  runningNode,
}: {
  project: ProjectData;
  selected: string | null;
  onSelect: (id: string | null) => void;
  runningNode: string | null;
}) {
  const app = useApp();
  const [menu, setMenu] = useState<{ id: string; at: { x: number; y: number } } | null>(null);

  const { all, change, edges } = useMemo(() => {
    const change: Record<string, "add" | "edit" | "delete"> = {};
    const all: (PNode | ProposedNode)[] = [...project.nodes];
    const byId = new Map(all.map((n) => [n.id, n]));
    for (const p of project.proposals) {
      for (const pn of p.proposed) {
        change[pn.id] = pn.change;
        if (pn.change === "add" && !byId.has(pn.id)) {
          all.push(pn);
          byId.set(pn.id, pn);
        }
      }
    }
    const prod = new Map<string, string>();
    all.forEach((n) => (n.outputs ?? []).forEach((t) => prod.set(t, n.id)));
    const proposedById = new Map(project.proposals.flatMap((p) => p.proposed).filter((p) => p.change !== "delete").map((p) => [p.id, p]));
    const edges: Edge[] = [];
    for (const n of all) {
      const inputs = proposedById.get(n.id)?.inputs ?? n.inputs ?? [];
      for (const t of inputs) {
        const src = prod.get(t);
        if (!src) continue;
        const current = project.edges.some((e) => e.source === src && e.target === n.id && e.table === t);
        edges.push({
          id: `${src}->${n.id}:${t}`,
          source: src,
          target: n.id,
          data: { table: t },
          className: current ? "" : "proposed-edge",
          markerEnd: { type: MarkerType.ArrowClosed, width: 12, height: 12, color: current ? "#a3a5ad" : "#e0892a" },
        });
      }
    }
    return { all, change, edges };
  }, [project]);

  const [nodes, setNodes] = useState<FlowNode[]>([]);
  const positions = useRef<Record<string, { x: number; y: number }>>({});

  useEffect(() => {
    const saved = project.layout.positions ?? {};
    const ids = all.map((n) => n.id);
    const missing = ids.filter((id) => !saved[id]);
    if (Object.keys(saved).length === 0) {
      if (missing.some((id) => !positions.current[id]) || ids.length !== Object.keys(positions.current).length) {
        positions.current = autoLayout(ids, edges);
      }
    } else {
      for (const id of missing) {
        if (positions.current[id]) continue;
        const srcs = edges.filter((e) => e.target === id).map((e) => positions.current[e.source] ?? saved[e.source]).filter(Boolean);
        const x = srcs.length ? Math.max(...srcs.map((p) => p.x)) + W + 60 : 0;
        const col = Object.entries(positions.current).filter(([k, p]) => k !== id && Math.abs(p.x - x) < W).map(([, p]) => p);
        const y = col.length ? Math.max(...col.map((p) => p.y)) + H + 30 : (srcs[0]?.y ?? 0);
        positions.current[id] = { x, y };
      }
    }
    setNodes(
      all.map((n) => {
        const pos = positions.current[n.id] ?? saved[n.id] ?? { x: 0, y: 0 };
        positions.current[n.id] = pos;
        return {
          id: n.id,
          type: "plano",
          deletable: false,
          position: pos,
          data: { node: n, change: change[n.id], selected: n.id === selected, running: n.id === runningNode },
          selected: n.id === selected,
        };
      }),
    );
  }, [all, change, edges, selected, runningNode, project.layout]);

  function onNodesChange(ch: NodeChangeset<FlowNode>) {
    setNodes((ns) => {
      const next = ch.applyTo(ns);
      next.forEach((n: FlowNode) => (positions.current[n.id] = n.position));
      return next;
    });
  }

  const saveTimer = useRef<number | undefined>(undefined);
  function saveLayout() {
    window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(() => {
      const pos: Record<string, { x: number; y: number }> = {};
      project.nodes.forEach((n) => {
        const p = positions.current[n.id];
        if (p) pos[n.id] = { x: Math.round(p.x), y: Math.round(p.y) };
      });
      api.put("/api/layout", { positions: pos }).catch((e) => app.toast(String(e)));
    }, 200);
  }

  async function onConnect(c: Connection) {
    const src = project.nodes.find((n) => n.id === c.source);
    if (!src || !c.target) return;
    try {
      await api.post("/api/connect", { target: c.target, table: src.outputs[0] });
      app.refresh();
    } catch (e) {
      app.toast(String(e));
    }
  }

  async function onEdgesDelete(es: Edge[]) {
    for (const e of es) {
      try {
        await api.post("/api/connect", { target: e.target, table: (e.data as any)?.table, remove: true });
      } catch (err) {
        app.toast(String(err));
      }
    }
    app.refresh();
  }

  const menuNode = menu && project.nodes.find((n) => n.id === menu.id);
  return (
    <MenuCtx.Provider value={(id, at) => setMenu({ id, at })}>
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        onNodesChange={onNodesChange}
        onNodeDragStop={saveLayout}
        onConnect={onConnect}
        onEdgesDelete={onEdgesDelete}
        onNodeClick={(_, n) => onSelect(n.id)}
        onNodeDoubleClick={(_, n) => app.go(`#/node/${encodeURIComponent(n.id)}`)}
        onPaneClick={() => onSelect(null)}
        fitView
        forceColorMode="light"
        fitViewOptions={{ padding: 0.3, maxZoom: 1 }}
        minZoom={0.2}
        proOptions={{ hideAttribution: true }}
        deleteKeyCode={["Backspace", "Delete"]}
        nodesConnectable
      >
        <Background gap={20} size={1.2} color="#d3d3cc" />
        <Controls showInteractive={false} position="bottom-left" />
      </ReactFlow>
      {menu && menuNode && (
        <AddMenu
          node={menuNode}
          at={menu.at}
          onClose={() => setMenu(null)}
          onCreated={(id) => {
            app.refresh();
            onSelect(id);
          }}
        />
      )}
    </MenuCtx.Provider>
  );
}
