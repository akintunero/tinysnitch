/**
 * Deterministic checks over a cloud snapshot. Every finding names the resource and the evidence for it; nothing here is a
 * model's opinion. A check whose data could not be read is reported as not checked, so silence never reads as safety.
 */
import { createHash } from "node:crypto";
import { ipToInt } from "../core/cidr";
import { IAM_CHECKS } from "./iam-checks";
import type { CloudSnapshot, DataKind, NetworkAcl, NetworkInterface, PortRule, SecurityGroup, Subnet } from "./types";

export type Severity = "critical" | "high" | "medium" | "low";
export const SEVERITY_ORDER: Severity[] = ["critical", "high", "medium", "low"];
export type CloudFinding = { check: string; severity: Severity; region: string; resource: string; title: string; evidence: string[]; fix: string;
  /** "group:port" pairs this finding speaks for, used to avoid saying the same thing twice. */
  covers?: string[] };
export type CheckStatus = { id: string; title: string; findings: number; merged: number; notChecked: { region: string; reason: string }[] };
export type CloudReport = { findings: (CloudFinding & { id: string })[]; checks: CheckStatus[] };

/** The same problem on the same resource keeps the same id from one scan to the next. */
export const findingId = (f: CloudFinding) => `F-${createHash("sha256").update(`${f.check}|${f.region}|${f.resource}|${f.check === "exposed-service" ? "" : f.title}`).digest("hex").slice(0, 8)}`;

type Port = { port: number; name: string; severity: Severity };
export const SENSITIVE_PORTS: Port[] = [
  { port: 22, name: "SSH", severity: "high" }, { port: 3389, name: "RDP", severity: "high" }, { port: 23, name: "Telnet", severity: "high" },
  { port: 21, name: "FTP", severity: "medium" }, { port: 445, name: "SMB", severity: "high" }, { port: 1433, name: "SQL Server", severity: "high" },
  { port: 1521, name: "Oracle", severity: "high" }, { port: 3306, name: "MySQL", severity: "high" }, { port: 5432, name: "PostgreSQL", severity: "high" },
  { port: 6379, name: "Redis", severity: "high" }, { port: 9200, name: "Elasticsearch", severity: "high" }, { port: 11211, name: "Memcached", severity: "high" },
  { port: 27017, name: "MongoDB", severity: "high" },
];
/** A port range wider than this, open to the internet, is a finding of its own. */
export const WIDE_RANGE = 100;

/** "The whole internet", including the usual trick of splitting it into a few very large public blocks. */
export function isWorld(cidr: string): boolean {
  const [addr, len] = cidr.split("/");
  const bits = Number(len);
  if (!Number.isInteger(bits)) return false;
  if (addr.includes(":")) return bits <= 3;
  const n = ipToInt(addr);
  if (n === null || bits > 7) return false;
  return n >>> 24 !== 10; // 10.0.0.0/8 and narrower private blocks are not the internet
}

const covers = (r: PortRule, port: number) => r.protocol === "all" || ((r.protocol === "tcp" || r.protocol === "udp") && (r.from === null || (r.from <= port && port <= (r.to ?? r.from))));
const portText = (r: PortRule) => (r.protocol === "all" ? "all traffic" : r.from === null ? `all ${r.protocol}` : r.from === r.to ? `${r.protocol} ${r.from}` : `${r.protocol} ${r.from}-${r.to}`);
const label = (x: { id: string; name?: string; isDefault?: boolean }) => (x.name && x.name !== x.id ? `${x.name} (${x.id})` : x.isDefault ? `the default VPC ${x.id}` : x.id);

/** The first inbound rule, in number order, that speaks for traffic from anywhere decides, as AWS evaluates them. */
export function aclAllowsFromWorld(acl: NetworkAcl | undefined, port: number, v6: boolean): boolean {
  if (!acl) return true; // unknown ACL: do not talk a finding down on missing data
  const entry = acl.entries
    .filter((e) => !e.egress && e.cidr.includes(":") === v6 && isWorld(e.cidr) && (e.protocol === "all" || covers({ ...e, protocol: e.protocol }, port)))
    .sort((a, b) => a.number - b.number)[0];
  return !!entry?.allow;
}

type Exposure = { eni: NetworkInterface; subnet: Subnet; group: SecurityGroup; port: number; via: string };

/** Where a port is actually reachable: public address, a route to an internet gateway, an open group and a permitting ACL. */
function exposures(s: CloudSnapshot, port: number): Exposure[] {
  const groups = new Map(s.securityGroups.map((g) => [g.id, g]));
  const out: Exposure[] = [];
  for (const eni of s.interfaces) {
    const subnet = s.subnets.find((n) => n.id === eni.subnetId);
    if (!subnet) continue;
    const table = s.routeTables.find((t) => t.subnetIds.includes(subnet.id)) ?? s.routeTables.find((t) => t.main && t.vpcId === subnet.vpcId);
    const acl = s.networkAcls.find((a) => a.subnetIds.includes(subnet.id));
    for (const v6 of [false, true]) {
      if (!(v6 ? eni.ipv6.length : eni.publicIps.length)) continue;
      const route = table?.routes.find((r) => r.state === "active" && r.destination === (v6 ? "::/0" : "0.0.0.0/0") && r.target.startsWith("igw-"));
      if (!route || !aclAllowsFromWorld(acl, port, v6)) continue;
      const group = eni.groupIds.map((id) => groups.get(id)).find((g) => g?.ingress.some((r) => covers(r, port) && r.cidrs.some((c) => c.includes(":") === v6 && isWorld(c))));
      if (group) { out.push({ eni, subnet, group, port, via: `${table!.id} sends ${route.destination} to ${route.target}` }); break; }
    }
  }
  return out;
}

type Check = { id: string; title: string; needs: DataKind[]; iam?: boolean; run: (s: CloudSnapshot) => CloudFinding[] };

export const CHECKS: Check[] = [
  {
    id: "exposed-service", title: "Sensitive services reachable from the internet",
    needs: ["interfaces", "subnets", "routeTables", "securityGroups", "networkAcls"],
    run: (s) => {
      // One finding per interface, however many of its ports are open.
      const byEni = new Map<string, (Exposure & { name: string })[]>();
      for (const p of SENSITIVE_PORTS) for (const x of exposures(s, p.port)) byEni.set(x.eni.id, [...(byEni.get(x.eni.id) ?? []), { ...x, name: p.name }]);
      return [...byEni.values()].map((all): CloudFinding => {
        const { eni, subnet } = all[0];
        const services = all.map((x) => `${x.name} (${x.port})`).join(", ");
        const groups = [...new Set(all.map((x) => x.group))];
        return {
          check: "exposed-service", severity: "critical", region: eni.region, resource: eni.id,
          title: `${services} reachable from the internet on ${eni.attachedTo}`,
          evidence: [`Public address: ${[...eni.publicIps, ...eni.ipv6].join(", ")}`, ...groups.map((g) => `Security group ${label(g)} allows it from anywhere`), `Route: ${all[0].via}`, `The network ACL of ${subnet.id} lets it in`],
          covers: all.map((x) => `${x.group.id}:${x.port}`),
          fix: `Limit the rules in ${groups.map((g) => g.id).join(", ")} to the addresses that need them, or reach the host through a VPN, bastion or Session Manager.`,
        };
      });
    },
  },
  {
    id: "open-sensitive-port", title: "Security groups that open sensitive ports to the internet",
    needs: ["securityGroups", "interfaces"],
    run: (s) => s.securityGroups.flatMap((g) => SENSITIVE_PORTS.flatMap((p): CloudFinding[] => {
      const rules = g.ingress.filter((r) => r.protocol !== "all" && !(r.from !== null && (r.to ?? r.from) - r.from >= WIDE_RANGE) && covers(r, p.port) && r.cidrs.some(isWorld));
      if (!rules.length) return [];
      const used = s.interfaces.filter((i) => i.groupIds.includes(g.id)).length;
      return [{
        covers: [`${g.id}:${p.port}`],
        check: "open-sensitive-port", severity: used ? p.severity : "low", region: g.region, resource: g.id,
        title: `${label(g)} allows ${p.name} from anywhere`,
        evidence: [...rules.map((r) => `Inbound ${portText(r)} from ${r.cidrs.filter(isWorld).join(", ")}`), used ? `Used by ${used} network interface(s)` : "Not attached to anything at the moment"],
        fix: `Replace the source with the specific ranges or security groups that need ${p.name}.`,
      }];
    })),
  },
  {
    id: "open-all-traffic", title: "Security groups that allow all traffic or wide port ranges from the internet",
    needs: ["securityGroups", "interfaces"],
    run: (s) => s.securityGroups.flatMap((g): CloudFinding[] => {
      const rules = g.ingress.filter((r) => r.cidrs.some(isWorld) && (r.protocol === "all" || ((r.protocol === "tcp" || r.protocol === "udp") && (r.from === null || (r.to ?? r.from) - r.from >= WIDE_RANGE))));
      if (!rules.length) return [];
      const used = s.interfaces.filter((i) => i.groupIds.includes(g.id)).length;
      const all = rules.some((r) => r.protocol === "all" || r.from === null || (r.from === 0 && r.to === 65535));
      return [{
        check: "open-all-traffic", severity: used ? (all ? "critical" : "high") : "low", region: g.region, resource: g.id,
        title: `${label(g)} allows ${all ? "every port" : "a wide port range"} from anywhere`,
        evidence: [...rules.map((r) => `Inbound ${portText(r)} from ${r.cidrs.filter(isWorld).join(", ")}`), used ? `Used by ${used} network interface(s)` : "Not attached to anything at the moment"],
        fix: "Allow only the ports the service listens on.",
      }];
    }),
  },
  {
    id: "default-group-in-use", title: "Default security groups that allow traffic",
    needs: ["securityGroups", "interfaces"],
    run: (s) => s.securityGroups.filter((g) => g.name === "default" && g.ingress.length > 0).flatMap((g): CloudFinding[] => {
      const used = s.interfaces.filter((i) => i.groupIds.includes(g.id)).length;
      if (!used) return [];
      return [{ check: "default-group-in-use", severity: "medium", region: g.region, resource: g.id, title: `The default security group of ${g.vpcId} is in use and allows inbound traffic`, evidence: [`${g.ingress.length} inbound rule(s)`, `Used by ${used} network interface(s)`], fix: "Give each workload its own group and remove the default group's rules." }];
    }),
  },
  {
    id: "unused-group", title: "Security groups nothing uses",
    needs: ["securityGroups", "interfaces", "databases"],
    run: (s) => {
      const used = new Set([...s.interfaces.flatMap((i) => i.groupIds), ...s.databases.flatMap((d) => d.groupIds)]);
      const referenced = new Set(s.securityGroups.flatMap((g) => [...g.ingress, ...g.egress].flatMap((r) => r.references.filter((id) => id !== g.id))));
      return s.securityGroups.filter((g) => g.name !== "default" && !used.has(g.id) && !referenced.has(g.id))
        .map((g) => ({ check: "unused-group", severity: "low", region: g.region, resource: g.id, title: `${label(g)} is not used`, evidence: ["No network interface or database uses it, and no other group refers to it"], fix: "Delete it if nothing is about to use it, so it cannot be attached by mistake." }));
    },
  },
  {
    id: "public-database", title: "Databases marked publicly accessible",
    needs: ["databases", "securityGroups"],
    run: (s) => s.databases.filter((d) => d.publiclyAccessible).map((d) => {
      const open = s.securityGroups.filter((g) => d.groupIds.includes(g.id) && g.ingress.some((r) => (d.port === null || covers(r, d.port)) && r.cidrs.some(isWorld)));
      return {
        check: "public-database", severity: open.length ? "critical" : "medium", region: d.region, resource: d.id,
        title: `Database ${d.id} (${d.engine}) is publicly accessible${open.length ? " and its security group is open to anywhere" : ""}`,
        evidence: ["PubliclyAccessible is on", open.length ? `${open.map(label).join(", ")} allows ${d.port ?? "its port"} from anywhere` : "Its security groups do not currently allow the whole internet"],
        fix: "Turn off public accessibility and reach the database from inside the VPC or over a VPN.",
      };
    }),
  },
  {
    id: "no-flow-logs", title: "VPCs without flow logs",
    needs: ["vpcs", "subnets", "flowLogs"],
    run: (s) => {
      const logged = new Set(s.flowLogs.filter((f) => f.status === "ACTIVE").map((f) => f.resourceId));
      return s.vpcs.filter((v) => !logged.has(v.id)).flatMap((v): CloudFinding[] => {
        const subnets = s.subnets.filter((n) => n.vpcId === v.id);
        const covered = subnets.filter((n) => logged.has(n.id)).length;
        if (subnets.length && covered === subnets.length) return [];
        return [{ check: "no-flow-logs", severity: "medium", region: v.region, resource: v.id, title: `${label(v)} has no complete flow logging`, evidence: ["No active flow log on the VPC", `${covered} of ${subnets.length} subnet(s) have their own`], fix: "Turn on VPC flow logs. AWS charges for the log data." }];
      });
    },
  },
  {
    id: "default-vpc-in-use", title: "Default VPCs in use",
    needs: ["vpcs", "interfaces"],
    run: (s) => s.vpcs.filter((v) => v.isDefault).flatMap((v): CloudFinding[] => {
      const n = s.interfaces.filter((i) => i.vpcId === v.id).length;
      return n ? [{ check: "default-vpc-in-use", severity: "low", region: v.region, resource: v.id, title: `The default VPC in ${v.region} has workloads in it`, evidence: [`${n} network interface(s)`], fix: "Move workloads to a VPC designed for them; default subnets give out public addresses." }] : [];
    }),
  },
  {
    id: "auto-public-ip", title: "Subnets that give new hosts a public address",
    needs: ["subnets", "vpcs"],
    run: (s) => s.subnets.filter((n) => n.autoPublicIp && !s.vpcs.find((v) => v.id === n.vpcId)?.isDefault)
      .map((n) => ({ check: "auto-public-ip", severity: "low", region: n.region, resource: n.id, title: `${label(n)} assigns public addresses automatically`, evidence: ["MapPublicIpOnLaunch is on"], fix: "Turn it off unless every host launched there is meant to be public." })),
  },
  {
    id: "blackhole-route", title: "Routes that lead nowhere",
    needs: ["routeTables"],
    run: (s) => s.routeTables.flatMap((t) => t.routes.filter((r) => r.state === "blackhole")
      .map((r): CloudFinding => ({ check: "blackhole-route", severity: "medium", region: t.region, resource: t.id, title: `${label(t)} has a blackhole route to ${r.destination}`, evidence: [`Target ${r.target} no longer exists or is not available`], fix: "Point the route at a working target or delete it." }))),
  },
  {
    id: "overlapping-cidrs", title: "VPCs with overlapping address ranges",
    needs: ["vpcs"],
    run: (s) => {
      const ranges = s.vpcs.filter((v) => !v.isDefault).flatMap((v) => v.cidrs.flatMap((c) => {
        const [a, l] = c.split("/"); const n = ipToInt(a); if (n === null) return [];
        const size = 2 ** (32 - Number(l)); const start = Math.floor(n / size) * size;
        return [{ v, c, start, end: start + size - 1 }];
      }));
      return ranges.flatMap((x, i) => ranges.slice(i + 1).filter((y) => y.v.id !== x.v.id && x.start <= y.end && y.start <= x.end)
        .map((y): CloudFinding => ({ check: "overlapping-cidrs", severity: "low", region: x.v.region, resource: x.v.id, title: `${label(x.v)} and ${label(y.v)} overlap`, evidence: [`${x.c} in ${x.v.region}`, `${y.c} in ${y.v.region}`], fix: "Overlapping networks cannot be peered or routed to each other. Renumber one before they need to talk." })));
    },
  },
  {
    id: "plain-http", title: "Internet-facing load balancers serving plain HTTP",
    needs: ["loadBalancers", "listeners"],
    run: (s) => s.loadBalancers.filter((b) => b.scheme === "internet-facing").flatMap((b) => b.listeners.filter((l) => l.protocol === "HTTP" && !l.redirectsToHttps)
      .map((l): CloudFinding => ({ check: "plain-http", severity: "medium", region: b.region, resource: b.name, title: `${b.name} serves unencrypted HTTP on port ${l.port}`, evidence: ["Internet-facing", `HTTP listener on ${l.port} that does not redirect to HTTPS`], fix: "Add an HTTPS listener and redirect HTTP to it." }))),
  },
  {
    id: "vpn-tunnel-down", title: "VPN tunnels that are down",
    needs: ["vpns"],
    run: (s) => [...new Set(s.vpnTunnels.map((t) => t.connectionId))].flatMap((id): CloudFinding[] => {
      const all = s.vpnTunnels.filter((t) => t.connectionId === id);
      const down = all.filter((t) => t.status === "DOWN");
      return down.length ? [{ check: "vpn-tunnel-down", severity: down.length === all.length ? "high" : "medium", region: all[0].region, resource: id, title: down.length === all.length ? `VPN ${id} is down` : `VPN ${id} has lost redundancy`, evidence: down.map((t) => `Tunnel to ${t.outsideIp} is DOWN`), fix: "Check the customer gateway's tunnel configuration and reachability." }] : [];
    }),
  },
];

export function runChecks(s: CloudSnapshot): CloudReport {
  const raw = [...CHECKS, ...IAM_CHECKS as Check[]].map((c) => ({ c, found: c.run(s) }));
  const exposed = raw.find((r) => r.c.id === "exposed-service")?.found ?? [];
  // An open rule is folded into the exposure it causes only when every interface using the group is exposed on that port.
  // If any other interface uses it, the rule stays a finding of its own.
  const explains = (key: string) => {
    const group = key.slice(0, key.lastIndexOf(":"));
    const users = s.interfaces.filter((i) => i.groupIds.includes(group));
    return users.length > 0 && users.every((i) => exposed.some((f) => f.resource === i.id && f.covers?.includes(key)));
  };
  const findings: CloudReport["findings"] = [];
  const checks: CheckStatus[] = raw.map(({ c, found }) => {
    const kept = c.id === "open-sensitive-port" ? found.filter((f) => !f.covers?.every(explains)) : found;
    findings.push(...kept.map((f) => ({ ...f, id: findingId(f) })));
    const notChecked = s.gaps.filter((g) => c.needs.includes(g.kind)).map((g) => ({ region: g.region, reason: g.reason }));
    if (c.iam && !s.iam) notChecked.push({ region: "global", reason: "This scan was made before identity was read. Scan again." });
    return { id: c.id, title: c.title, findings: kept.length, merged: found.length - kept.length, notChecked };
  });
  findings.sort((a, b) => SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity) || a.region.localeCompare(b.region) || a.resource.localeCompare(b.resource));
  return { findings, checks };
}
