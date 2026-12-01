/**
 * Lays a cloud snapshot out as a diagram: the internet on top, a gateway under it, then each VPC as a box holding its
 * subnets, which hold their network interfaces. Pure, so it can be tested without a browser.
 */
import { type CloudFinding, SEVERITY_ORDER, type Severity } from "./checks";
import type { CloudSnapshot } from "./types";

export type CloudNodeKind = "internet" | "gateway" | "vpc" | "subnet" | "interface";
export type CloudGraphNode = {
  id: string; kind: CloudNodeKind; parent?: string; x: number; y: number; width: number; height: number;
  title: string; subtitle: string; severity: Severity | null;
};
export type CloudGraphEdge = { id: string; source: string; target: string; label: string; broken: boolean };
export type CloudGraph = { nodes: CloudGraphNode[]; edges: CloudGraphEdge[] };

const CARD = { w: 220, h: 46 };
const SUBNET_W = CARD.w + 24;
const HEAD = 46;
const GAP = 16;
const VPC_GAP = 90;
const COLUMNS = 2;

export const worst = (findings: CloudFinding[]): Severity | null => SEVERITY_ORDER.find((s) => findings.some((f) => f.severity === s)) ?? null;

export function buildGraph(s: CloudSnapshot, findings: CloudFinding[]): CloudGraph {
  const of = (id: string) => worst(findings.filter((f) => f.resource === id));
  const nodes: CloudGraphNode[] = [];
  const edges: CloudGraphEdge[] = [];
  let left = 0;

  for (const v of s.vpcs) {
    const subnets = s.subnets.filter((n) => n.vpcId === v.id).sort((a, b) => {
      // Subnets with something in them come first, so the interesting part is at the top.
      const count = (id: string) => s.interfaces.filter((i) => i.subnetId === id).length;
      return count(b.id) - count(a.id) || a.cidr.localeCompare(b.cidr, undefined, { numeric: true });
    });
    const columns = Math.min(COLUMNS, Math.max(1, subnets.length));
    const heights = Array<number>(columns).fill(HEAD);
    const inside: CloudGraphNode[] = [];
    for (const n of subnets) {
      const column = heights.indexOf(Math.min(...heights));
      const enis = s.interfaces.filter((i) => i.subnetId === n.id);
      const height = HEAD + enis.length * (CARD.h + 8) + 6;
      const table = s.routeTables.find((t) => t.subnetIds.includes(n.id)) ?? s.routeTables.find((t) => t.main && t.vpcId === v.id);
      const out = table?.routes.find((r) => r.destination === "0.0.0.0/0" && r.state === "active");
      const access = !table ? "routes unknown" : !out ? "private" : out.target.startsWith("igw-") ? "public" : `out via ${out.target.split("-")[0]}`;
      // A broken route belongs to its table; the subnets using the table show it.
      const severity = worst(findings.filter((f) => f.resource === n.id || f.resource === table?.id));
      inside.push({ id: n.id, kind: "subnet", parent: v.id, x: GAP + column * (SUBNET_W + GAP), y: heights[column], width: SUBNET_W, height, title: n.name || n.id, subtitle: `${n.cidr} · ${access}`, severity });
      enis.forEach((i, k) => {
        const groups = findings.filter((f) => f.resource === i.id || i.groupIds.includes(f.resource));
        inside.push({ id: i.id, kind: "interface", parent: n.id, x: 12, y: HEAD + k * (CARD.h + 8), width: CARD.w, height: CARD.h, title: i.attachedTo, subtitle: [i.privateIps[0], i.publicIps[0] ? `public ${i.publicIps[0]}` : ""].filter(Boolean).join(" · "), severity: worst(groups) });
      });
      heights[column] += height + GAP;
    }
    const width = GAP + columns * (SUBNET_W + GAP);
    const height = Math.max(HEAD + 20, ...heights);
    nodes.push({ id: v.id, kind: "vpc", x: left, y: 200, width, height, title: v.name || (v.isDefault ? "Default VPC" : v.id), subtitle: `${v.cidrs.join(", ")} · ${v.region}`, severity: of(v.id) }, ...inside);
    const igw = s.gateways.find((g) => g.kind === "internet" && g.vpcId === v.id);
    if (igw) {
      nodes.push({ id: igw.id, kind: "gateway", x: left + width / 2 - CARD.w / 2, y: 100, width: CARD.w, height: CARD.h, title: igw.name || "Internet gateway", subtitle: igw.id, severity: null });
      edges.push({ id: `internet-${igw.id}`, source: "internet", target: igw.id, label: "", broken: false }, { id: `${igw.id}-${v.id}`, source: igw.id, target: v.id, label: "", broken: false });
    }
    left += width + VPC_GAP;
  }

  if (edges.length) nodes.unshift({ id: "internet", kind: "internet", x: Math.max(0, (left - VPC_GAP) / 2 - CARD.w / 2), y: 0, width: CARD.w, height: CARD.h, title: "Internet", subtitle: "", severity: null });

  const has = new Set(nodes.map((n) => n.id));
  for (const p of s.peerings) {
    if (!has.has(p.requesterVpcId) || !has.has(p.accepterVpcId) || p.state === "deleted") continue;
    edges.push({ id: p.id, source: p.requesterVpcId, target: p.accepterVpcId, label: `peering${p.state === "active" ? "" : ` (${p.state})`}`, broken: p.state !== "active" });
  }
  return { nodes, edges };
}
