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
  useReactFlow,
} from "@xyflow/react";

import { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import { AddItems, createNode, deleteNode, renameNode, runMode, SaveTemplateDialog } from "./actions";
import { KIND_LABEL, api, nodeTitle, type Kind, type PNode, type ProjectData, type ProposedNode } from "./api";
import { Icon, useApp } from "./ui";

type Data = { node: PNode | ProposedNode; change?: "add" | "edit" | "delete"; selected: boolean; running: boolean; hl: boolean };
type FlowNode = Node<Data, "plano">;

const W = 210;
const H = 76;

// the "+" menu is rendered by the canvas, opened from a node
const MenuCtx = createContext<(id: string, at: { x: number; y: number }) => void>(() => {});

function subline(n: PNode | ProposedNode, change?: string) {
  if (change === "add") return "proposed";
  const p = n as PNode;
  if (p.problems?.length) return `${p.problems.length} problem${p.problems.length > 1 ? "s" : ""}`;
  if (p.kind === "chart") return p.config?.mark === "table" ? "table" : `${p.config?.mark ?? "chart"} chart`;
  if (p.kind === "export") {
    const f = p.config?.path ?? `output/${p.name}.${p.config?.format ?? "xlsx"}`;
    return [f.split("/").pop(), p.state === "stale" ? "needs run" : p.state === "new" ? "not written yet" : ""].filter(Boolean).join(" · ");
  }
  const rows = Object.values(p.rows ?? {});
  const parts = [];
  if (rows.length) parts.push(rows.map((r) => r.toLocaleString("en-US")).join(" · ") + " rows");
  if (p.state === "stale") parts.push("needs run");
  if (p.state === "new") parts.push("not run yet");
  if (p.uses) parts.push("from template");
  return parts.join(" · ") || (p.kind === "source" ? p.config?.path ?? "" : "");
}

function PlanoNode({ data }: NodeProps<FlowNode>) {
  const openMenu = useContext(MenuCtx);
  const n = data.node as PNode;
  const kind = (n.kind ?? "sql") as Kind;
  const state = data.running ? "running" : data.change === "add" ? "proposed" : n.state;
  const label = kind === "source" ? (n.config?.kind ?? "source").toUpperCase() : KIND_LABEL[kind].toUpperCase();
  return (
    <div className={`pnode k-${kind} ${data.change ? "chg-" + data.change : ""} ${data.selected ? "sel" : ""} ${n.problems?.length ? "bad" : ""} ${data.hl ? "hl" : ""}`}>
      {kind !== "source" && <Handle type="target" position={Position.Left} />}
      <div className="pnode-top">
        <span className={`kindtag k-${kind} sm`}>{label}</span>
        {data.change && <span className="badge">{data.change === "add" ? "new" : data.change === "edit" ? "changed" : "removed"}</span>}
        <span className={`dot s-${state}`} title={String(state)} />
      </div>
      <div className="pnode-name">{nodeTitle(n as any)}</div>
      <div className={`pnode-sub ${n.problems?.length ? "err" : ""}`}>{subline(n, data.change)}</div>
      {kind !== "chart" && kind !== "export" && <Handle type="source" position={Position.Right} />}
      {kind !== "chart" && kind !== "export" && !data.change && (
        <button
          className="add-after nodrag"
          aria-label={`Add a node after ${n.name}`}
          title="Add a node that uses this table"
          onClick={(e) => {
            e.stopPropagation();
            const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
            openMenu(n.id, { x: r.right + 8, y: r.top - 8 });
          }}
        >
          <Icon name="plus" size={14} className="plus" />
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

type Menu =
  | { type: "after"; id: string; at: { x: number; y: number } }
  | { type: "pane"; at: { x: number; y: number }; flow: { x: number; y: number } }
  | { type: "node"; id: string; at: { x: number; y: number } };

function Popup({ at, onClose, children }: { at: { x: number; y: number }; onClose: () => void; children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState(at);
  useEffect(() => {
    // keep the whole menu on screen, measured once it is drawn
    const r = ref.current?.getBoundingClientRect();
    if (r) setPos({ x: Math.max(8, Math.min(at.x, innerWidth - r.width - 8)), y: Math.max(8, Math.min(at.y, innerHeight - r.height - 8)) });
  }, [at.x, at.y]);
  useEffect(() => {
    const close = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [onClose]);
  return (
    <>
      <div className="menu-bg" onClick={onClose} onContextMenu={(e) => (e.preventDefault(), onClose())} />
      <div role="menu" ref={ref} className="menu fixed" style={{ left: pos.x, top: pos.y }}>
        {children}
      </div>
    </>
  );
}

export function Canvas({
  project,
  selected,
  onSelect,
  runningNode,
  highlight,
}: {
  project: ProjectData;
  selected: string | null;
  onSelect: (id: string | null) => void;
  runningNode: string | null;
  highlight: string[];
}) {
  const app = useApp();
  const rf = useReactFlow();
  const [menu, setMenu] = useState<Menu | null>(null);
  const [tplNode, setTplNode] = useState<PNode | null>(null);
  const wrap = useRef<HTMLDivElement>(null);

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
          data: { node: n, change: change[n.id], selected: n.id === selected, running: n.id === runningNode, hl: highlight.includes(n.id) },
          selected: n.id === selected,
        };
      }),
    );
  }, [all, change, edges, selected, runningNode, project.layout, highlight.join()]);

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

  const menuNode = menu && menu.type !== "pane" ? project.nodes.find((n) => n.id === menu.id) : undefined;
  const close = () => setMenu(null);
  const created = (id: string | null) => id && onSelect(id);
  /** Where a new node goes: right of its source, or where the canvas menu was opened. */
  const placeAfter = (id: string) => {
    const p = positions.current[id];
    if (!p) return undefined;
    const taken = Object.values(positions.current);
    let y = p.y;
    while (taken.some((q) => Math.abs(q.x - (p.x + W + 70)) < W && Math.abs(q.y - y) < H + 10)) y += H + 30;
    return { x: p.x + W + 70, y };
  };
  function openAddButton(e: React.MouseEvent) {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const box = wrap.current!.getBoundingClientRect();
    const flow = rf.screenToFlowPosition({ x: box.left + box.width / 2 - W / 2, y: box.top + box.height / 2 - H / 2 });
    setMenu({ type: "pane", at: { x: r.left, y: r.bottom + 6 }, flow });
  }
  return (
    <MenuCtx.Provider value={(id, at) => setMenu({ type: "after", id, at })}>
      <div ref={wrap} className="flow-wrap">
      <ReactFlow
        className={highlight.length ? "dimmed" : ""}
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
        onPaneContextMenu={(e) => {
          e.preventDefault();
          setMenu({ type: "pane", at: { x: e.clientX, y: e.clientY }, flow: rf.screenToFlowPosition({ x: e.clientX, y: e.clientY }) });
        }}
        onNodeContextMenu={(e, n) => {
          e.preventDefault();
          if (!project.nodes.some((x) => x.id === n.id)) return;
          onSelect(n.id);
          setMenu({ type: "node", id: n.id, at: { x: e.clientX, y: e.clientY } });
        }}
        fitView
        forceColorMode="light"
        fitViewOptions={{ padding: 0.15, maxZoom: 1, minZoom: 0.6 }}
        minZoom={0.2}
        proOptions={{ hideAttribution: true }}
        deleteKeyCode={["Backspace", "Delete"]}
        nodesConnectable
        elevateNodesOnSelect={false}
        elevateEdgesOnSelect={false}
      >
        <Background gap={20} size={1.2} color="#d3d3cc" />
        <Controls showInteractive={false} position="bottom-left" />
      </ReactFlow>
      </div>
      <button className="btn canvas-add" onClick={openAddButton} title="Add a node (or right-click the canvas)">
        <Icon name="plus" size={14} /> Add node
      </button>
      {menu?.type === "pane" && (
        <Popup at={menu.at} onClose={close}>
          <div className="menu-head">Add a node here</div>
          <AddItems
            onAssistant={() => (app.openAssistant("Add a node that "), close())}
            onTemplate={() => (app.go("#/templates"), close())}
            onPick={(k) => (close(), createNode(k, project, app, undefined, menu.flow, positions.current).then(created))}
          />
          <hr />
          <button role="menuitem" onClick={() => (rf.fitView({ padding: 0.15, maxZoom: 1, duration: 200 }), close())}>
            <Icon name="expand" /> Fit everything in view
          </button>
          <button
            role="menuitem"
            onClick={() => {
              close();
              positions.current = autoLayout(all.map((n) => n.id), edges);
              setNodes((ns) => ns.map((n) => ({ ...n, position: positions.current[n.id] })));
              saveLayout();
              setTimeout(() => rf.fitView({ padding: 0.15, maxZoom: 1, duration: 200 }), 50);
            }}
          >
            <Icon name="template" /> Tidy up the layout
          </button>
        </Popup>
      )}
      {menu?.type === "after" && menuNode && (
        <Popup at={menu.at} onClose={close}>
          <div className="menu-head">
            Use <b>{menuNode.outputs[0]}</b> in a new node
          </div>
          <AddItems
            table={menuNode.outputs[0]}
            onAssistant={() => (app.openAssistant(`Add a step after ${menuNode.name} that `, [menuNode.id]), close())}
            onTemplate={() => (app.go(`#/templates?input=${encodeURIComponent(menuNode.outputs[0])}`), close())}
            onPick={(k) => (close(), createNode(k, project, app, menuNode.outputs[0], placeAfter(menuNode.id), positions.current).then(created))}
          />
        </Popup>
      )}
      {menu?.type === "node" && menuNode && (
        <Popup at={menu.at} onClose={close}>
          <div className="menu-head">{nodeTitle(menuNode)}</div>
          <button role="menuitem" onClick={() => (app.go(`#/node/${encodeURIComponent(menuNode.id)}`), close())}>
            <Icon name="expand" /> Open full screen
          </button>
          <button role="menuitem" onClick={() => (close(), renameNode(menuNode, project, app).then(created))}>
            <Icon name="edit" /> Rename…
          </button>
          <hr />
          <button role="menuitem" disabled={project.running} onClick={() => (close(), runMode(menuNode, "update", app))}>
            <Icon name="play" /> {menuNode.kind === "chart" ? "Update" : "Run"}
          </button>
          {menuNode.inputs.length > 0 && menuNode.kind !== "chart" && (
            <button role="menuitem" disabled={project.running} onClick={() => (close(), runMode(menuNode, "only", app))}>
              <span className="mi-pad" /> Run this node only
            </button>
          )}
          {project.edges.some((e) => e.source === menuNode.id) && (
            <button role="menuitem" disabled={project.running} onClick={() => (close(), runMode(menuNode, "downstream", app))}>
              <span className="mi-pad" /> Run this and everything after it
            </button>
          )}
          <hr />
          {menuNode.outputs.length > 0 && (
            <button role="menuitem" onClick={(e) => setMenu({ type: "after", id: menuNode.id, at: { x: e.clientX, y: e.clientY } })}>
              <Icon name="plus" /> Add a node after it…
            </button>
          )}
          {!menuNode.uses && (
            <button role="menuitem" onClick={() => (setTplNode(menuNode), close())}>
              <Icon name="template" /> Save as a template…
            </button>
          )}
          <button role="menuitem" onClick={() => (app.openAssistant(`About ${menuNode.name}: `, [menuNode.id]), close())}>
            <Icon name="spark" /> Ask the assistant about it
          </button>
          <button role="menuitem" className="danger" onClick={() => (close(), deleteNode(menuNode, app).then((ok) => ok && onSelect(null)))}>
            <Icon name="trash" /> Delete
          </button>
        </Popup>
      )}
      {tplNode && <SaveTemplateDialog node={tplNode} onClose={() => setTplNode(null)} />}
    </MenuCtx.Provider>
  );
}
