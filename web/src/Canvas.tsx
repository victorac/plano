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
import { useEffect, useMemo, useRef, useState } from "react";
import { KIND_LABEL, api, type PNode, type ProjectData, type ProposedNode } from "./api";

type Data = { node: PNode | ProposedNode; change?: "add" | "edit" | "delete"; selected: boolean; running: boolean };
type FlowNode = Node<Data, "plano">;

const W = 210;
const H = 78;

function fmtRows(rows: Record<string, number> | undefined) {
  if (!rows) return "";
  const vals = Object.values(rows);
  if (!vals.length) return "";
  return vals.map((n) => n.toLocaleString("en-US")).join(" · ") + " rows";
}

function PlanoNode({ data }: NodeProps<FlowNode>) {
  const n = data.node as PNode;
  const kind = (n.kind ?? "sql") as PNode["kind"];
  const state = data.running ? "running" : data.change === "add" ? "proposed" : n.state;
  return (
    <div className={`pnode k-${kind} ${data.change ? "chg-" + data.change : ""} ${data.selected ? "sel" : ""}`}>
      {kind !== "source" && <Handle type="target" position={Position.Left} />}
      <div className="pnode-top">
        <span className="kind">{KIND_LABEL[kind]}</span>
        <span className={`dot s-${state}`} title={state} />
        {data.change && <span className="badge">{data.change === "add" ? "new" : data.change === "edit" ? "changed" : "removed"}</span>}
      </div>
      <div className="pnode-name">{n.name}</div>
      <div className="pnode-sub">
        {n.problems?.length ? <span className="err">{n.problems.length} problem{n.problems.length > 1 ? "s" : ""}</span> : fmtRows(n.rows) || n.doc?.split("\n")[0]}
      </div>
      {kind !== "view" && <Handle type="source" position={Position.Right} />}
    </div>
  );
}

const nodeTypes = { plano: PlanoNode };

function autoLayout(ids: string[], edges: { source: string; target: string }[]) {
  const g = new dagre.graphlib.Graph();
  g.setGraph({ rankdir: "LR", nodesep: 30, ranksep: 70 });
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

export function Canvas({
  project,
  selected,
  onSelect,
  runningNode,
  onError,
  refresh,
}: {
  project: ProjectData;
  selected: string | null;
  onSelect: (id: string | null) => void;
  runningNode: string | null;
  onError: (e: string) => void;
  refresh: () => void;
}) {
  // All nodes, plus ghosts for nodes a pending proposal would add, and markers for changes.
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
    // edges: current wiring, plus wiring of proposed nodes (dashed)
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
          label: t,
          data: { table: t },
          className: current ? "" : "proposed-edge",
          animated: !current,
          markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14 },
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
      // never arranged by the user: lay everything out automatically (keeps up with new nodes)
      if (missing.some((id) => !positions.current[id]) || ids.length !== Object.keys(positions.current).length) {
        positions.current = autoLayout(ids, edges);
      }
    } else {
      // arranged by the user: keep their layout; put new nodes right of their inputs, below the rest
      for (const id of missing) {
        if (positions.current[id]) continue;
        const srcs = edges.filter((e) => e.target === id).map((e) => positions.current[e.source] ?? saved[e.source]).filter(Boolean);
        const x = srcs.length ? Math.max(...srcs.map((p) => p.x)) + W + 60 : 0;
        const col = Object.values(positions.current).filter((p) => Math.abs(p.x - x) < W);
        const y = col.length ? Math.max(...col.map((p) => p.y)) + H + 30 : srcs[0]?.y ?? 0;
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

  const saveTimer = useRef<number | undefined>(undefined);
  function onNodesChange(ch: NodeChangeset<FlowNode>) {
    setNodes((ns) => {
      const next = ch.applyTo(ns);
      next.forEach((n: FlowNode) => (positions.current[n.id] = n.position));
      return next;
    });
  }

  function saveLayout() {
    window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(() => {
      const pos: Record<string, { x: number; y: number }> = {};
      project.nodes.forEach((n) => {
        const p = positions.current[n.id];
        if (p) pos[n.id] = { x: Math.round(p.x), y: Math.round(p.y) };
      });
      api.put("/api/layout", { positions: pos }).catch((e) => onError(String(e)));
    }, 200);
  }

  async function onConnect(c: Connection) {
    const src = project.nodes.find((n) => n.id === c.source);
    if (!src || !c.target) return;
    const table = src.outputs[0];
    try {
      await api.post("/api/connect", { target: c.target, table });
      refresh();
    } catch (e) {
      onError(String(e));
    }
  }

  async function onEdgesDelete(es: Edge[]) {
    for (const e of es) {
      try {
        await api.post("/api/connect", { target: e.target, table: (e.data as any)?.table, remove: true });
      } catch (err) {
        onError(String(err));
      }
    }
    refresh();
  }

  return (
    <ReactFlow
      nodes={nodes}
      edges={edges}
      nodeTypes={nodeTypes}
      onNodesChange={onNodesChange}
      onNodeDragStop={saveLayout}
      onConnect={onConnect}
      onEdgesDelete={onEdgesDelete}
      onNodeClick={(_, n) => onSelect(n.id)}
      onPaneClick={() => onSelect(null)}
      fitView
      forceColorMode="light"
      fitViewOptions={{ padding: 0.25, maxZoom: 1.1 }}
      minZoom={0.2}
      proOptions={{ hideAttribution: true }}
      deleteKeyCode={["Backspace", "Delete"]}
      nodesConnectable
    >
      <Background gap={20} size={1} />
      <Controls showInteractive={false} />
    </ReactFlow>
  );
}
