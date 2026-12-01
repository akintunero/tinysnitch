"use client";

import "@xyflow/react/dist/style.css";
import { Background, Controls, type Edge, Handle, type Node, type NodeProps, Position, ReactFlow } from "@xyflow/react";
import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import { useApp } from "@/components/layout/status-provider";
import { Badge } from "@/components/ui/badge";
import { EmptyState } from "@/components/ui/status-dot";
import { apiGet } from "@/lib/client";
import type { CloudReport, Severity } from "@/lib/cloud/checks";
import { type CloudGraphNode, buildGraph } from "@/lib/cloud/graph";
import type { CloudSnapshot } from "@/lib/cloud/types";
import { cn, relativeTime } from "@/lib/utils";

type Scan = { snapshot: CloudSnapshot; report: CloudReport };
type FlowNode = Node<CloudGraphNode, "cloud">;

const BORDER: Record<Severity, string> = { critical: "border-bad border-2", high: "border-bad", medium: "border-warn", low: "border-muted" };
const TEXT: Record<Severity, string> = { critical: "text-bad", high: "text-bad", medium: "text-warn", low: "text-soft" };

function CloudNode({ data, selected }: NodeProps<FlowNode>) {
  const box = data.kind === "vpc" || data.kind === "subnet";
  return (
    <div className={cn("h-full w-full rounded-md border text-ink", data.kind === "vpc" ? "bg-surface" : data.kind === "subnet" ? "bg-surface-2/50" : "bg-bg", data.severity ? BORDER[data.severity] : "border-line", selected && "ring-2 ring-accent")}>
      <Handle type="target" position={Position.Top} className="opacity-0" />
      <div className={cn("flex items-start justify-between gap-2 px-2.5 py-1", !box && "h-full items-center")}>
        <div className="min-w-0">
          <div className="truncate text-[12px] font-semibold leading-4">{data.title}</div>
          <div className="text-soft truncate font-mono text-[10px] leading-4">{data.subtitle}</div>
        </div>
        {data.severity ? <span className={cn("text-[9px] font-semibold uppercase", TEXT[data.severity])}>{data.severity}</span> : null}
      </div>
      <Handle type="source" position={Position.Bottom} className="opacity-0" />
    </div>
  );
}
const nodeTypes = { cloud: CloudNode };

/** The scanned network of the selected cloud account. Read-only: it shows what the last scan found. */
export function CloudTopology() {
  const { cloud, cloudAccount } = useApp();
  const current = cloud?.find((s) => s.account === cloudAccount) ?? null;
  const [scan, setScan] = useState<Scan | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [picked, setPicked] = useState<string | null>(null);

  useEffect(() => {
    setScan(null); setPicked(null); setError(null);
    if (current?.id) apiGet<Scan>(`/api/cloud/${current.id}`).then(setScan).catch((e: Error) => setError(e.message));
  }, [current?.id]);

  const graph = useMemo(() => (scan ? buildGraph(scan.snapshot, scan.report.findings) : null), [scan]);
  const nodes: FlowNode[] = useMemo(() => (graph?.nodes ?? []).map((n) => ({ id: n.id, type: "cloud", position: { x: n.x, y: n.y }, parentId: n.parent, data: n, style: { width: n.width, height: n.height }, selected: n.id === picked })), [graph, picked]);
  const edges: Edge[] = useMemo(() => (graph?.edges ?? []).map((e) => ({ id: e.id, source: e.source, target: e.target, label: e.label || undefined, style: { stroke: e.broken ? "var(--color-bad)" : "var(--color-muted)", strokeDasharray: e.broken ? "6 4" : undefined } })), [graph]);

  if (error) return <p role="alert" className="text-[13px] text-bad">{error}</p>;
  if (cloud && !current) return <EmptyState title="No cloud scan yet" action={<Link href="/cloud" className="text-[13px] underline">Scan an account</Link>}>The diagram is drawn from a scan.</EmptyState>;
  if (!scan || !graph) return <p className="text-soft">Loading...</p>;

  const s = scan.snapshot;
  const node = graph.nodes.find((n) => n.id === picked);
  const eni = s.interfaces.find((i) => i.id === picked);
  const subnet = s.subnets.find((n) => n.id === picked);
  const table = subnet ? s.routeTables.find((t) => t.subnetIds.includes(subnet.id)) ?? s.routeTables.find((t) => t.main && t.vpcId === subnet.vpcId) : undefined;
  const related = new Set([picked, table?.id, ...(eni?.groupIds ?? [])]);
  const found = picked ? scan.report.findings.filter((f) => related.has(f.resource)) : [];

  return (
    <div className="flex h-full flex-col">
      <div className="mb-2">
        <h1 className="text-[20px] font-semibold leading-7 tracking-tight">Cloud topology</h1>
        <p className="text-soft text-[12px]">Account {s.account} · {s.regions.join(", ")} · scanned {current ? relativeTime(current.takenAt) : ""} · <Link href="/cloud" className="underline">findings</Link>{s.gaps.length ? <span className="text-warn"> · incomplete scan</span> : null}</p>
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-3 lg:flex-row">
        <div className="min-h-[320px] flex-1 rounded-md border border-line bg-bg" data-testid="cloud-topology">
          {nodes.length ? (
            <ReactFlow<FlowNode> key={current?.id} nodes={nodes} edges={edges} nodeTypes={nodeTypes} fitView minZoom={0.1} maxZoom={2} nodesDraggable={false} nodesConnectable={false} proOptions={{ hideAttribution: true }} colorMode="light" onNodeClick={(_e, n) => setPicked(n.id)} onPaneClick={() => setPicked(null)}>
              <Background gap={24} size={1} color="var(--color-line)" />
              <Controls showInteractive={false} position="bottom-left" />
            </ReactFlow>
          ) : <p className="text-soft p-4 text-[13px]">No VPC was found in this scan.</p>}
        </div>
        {node ? (
          <aside aria-label="Details" className="max-h-full overflow-auto rounded-md border border-line bg-surface p-3 text-[12px] lg:w-72">
            <div className="flex items-start justify-between gap-2"><h2 className="break-all text-[13px] font-semibold">{node.title}</h2><button type="button" className="underline" onClick={() => setPicked(null)}>Close</button></div>
            <p className="text-soft break-all font-mono text-[11px]">{node.id}</p>
            <p className="mt-1">{node.subtitle}</p>
            {eni ? <p className="mt-2">Security groups: {eni.groupIds.map((id) => s.securityGroups.find((g) => g.id === id)?.name ?? id).join(", ") || "none"}</p> : null}
            {table ? <div className="mt-2"><p className="font-medium">Routes</p><ul className="font-mono text-[11px]">{table.routes.map((r, i) => <li key={i} className={cn("break-all", r.state === "blackhole" && "text-bad")}>{r.destination} to {r.target}{r.state === "blackhole" ? " (blackhole)" : ""}</li>)}</ul></div> : null}
            <p className="mt-2 font-medium">Findings ({found.length})</p>
            <ul className="space-y-2">{found.map((f, i) => <li key={i}><Badge className={TEXT[f.severity]}>{f.severity}</Badge> {f.title}<p className="text-soft mt-0.5">{f.fix}</p></li>)}</ul>
          </aside>
        ) : null}
      </div>
      <p className="text-soft mt-2 text-[11px]">A coloured border marks the worst finding on that resource or its security groups. Lines show internet gateways and peerings, not traffic.</p>
    </div>
  );
}
