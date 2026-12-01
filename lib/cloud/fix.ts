/**
 * What can be fixed, and exactly how. A fix is worked out from a finding and the scan by fixed rules; the person (or the
 * assistant) only chooses which finding and, for an open rule, which addresses should still be allowed.
 */
import { CIDR, type AwsWrite, type RuleSpec } from "./aws/write";
import { type CloudFinding, SENSITIVE_PORTS, WIDE_RANGE, isWorld } from "./checks";
import type { CloudSnapshot, SecurityRule } from "./types";

export type FixStep = { do: AwsWrite; undo: AwsWrite | null };
export type FixPlan = { title: string; steps: FixStep[]; warnings: string[]; reversible: boolean };

export const MAX_REPLACEMENTS = 5;
export class FixError extends Error {}

export function replacementProblem(cidrs: string[]): string | null {
  if (cidrs.length > MAX_REPLACEMENTS) return `Name at most ${MAX_REPLACEMENTS} ranges.`;
  for (const c of cidrs) {
    if (!CIDR.test(c)) return `"${c}" is not an address range such as 203.0.113.7/32.`;
    if (isWorld(c)) return `"${c}" is the whole internet, which is what the fix is meant to close.`;
  }
  return null;
}

const covers = (r: SecurityRule, port: number) => r.protocol === "all" || ((r.protocol === "tcp" || r.protocol === "udp") && (r.from === null || (r.from <= port && port <= (r.to ?? r.from))));
const wide = (r: SecurityRule) => r.protocol === "all" || ((r.protocol === "tcp" || r.protocol === "udp") && (r.from === null || (r.to ?? r.from) - r.from >= WIDE_RANGE));
const words = (r: RuleSpec) => (r.protocol === "all" ? "all traffic" : r.from === r.to ? `${r.protocol} ${r.from}` : `${r.protocol} ${r.from ?? 0}-${r.to ?? 65535}`);

function ruleSteps(s: CloudSnapshot, region: string, picks: { groupId: string; match: (r: SecurityRule) => boolean }[], allow: string[]): FixPlan {
  const adds = new Map<string, FixStep>();
  const removes = new Map<string, FixStep>();
  const warnings = new Set<string>();
  for (const { groupId, match } of picks) {
    const group = s.securityGroups.find((g) => g.id === groupId);
    if (!group) continue;
    const used = s.interfaces.filter((i) => i.groupIds.includes(groupId)).length;
    if (used > 1) warnings.add(`${group.name} is used by ${used} network interfaces; all of them are affected.`);
    for (const r of group.ingress.filter(match)) {
      for (const cidr of r.cidrs.filter(isWorld)) {
        const spec: RuleSpec = { groupId, protocol: r.protocol, from: r.from, to: r.to, cidr };
        removes.set(JSON.stringify(spec), { do: { kind: "revoke-ingress", region, ...spec }, undo: { kind: "allow-ingress", region, ...spec } });
        if (r.from !== r.to || r.protocol === "all") warnings.add(`The whole rule "${words(spec)} from ${cidr}" is removed, not only one port.`);
        for (const a of allow.filter((x) => x.includes(":") === cidr.includes(":"))) {
          // Never add (and so never later remove) a rule that is already there.
          if (group.ingress.some((x) => x.protocol === r.protocol && x.from === r.from && x.to === r.to && x.cidrs.includes(a))) continue;
          const next: RuleSpec = { ...spec, cidr: a };
          adds.set(JSON.stringify(next), { do: { kind: "allow-ingress", region, ...next }, undo: { kind: "revoke-ingress", region, ...next } });
        }
      }
    }
  }
  if (!removes.size) throw new FixError("There is no open rule left to remove.");
  if (!allow.length) warnings.add("No replacement range is named: after this, nobody can connect through the removed rule.");
  // Allow the replacement first, so the people who still need access never lose it in between.
  return { title: allow.length ? `Limit open inbound rules to ${allow.join(", ")}` : "Remove inbound rules that are open to the internet", steps: [...adds.values(), ...removes.values()], warnings: [...warnings], reversible: true };
}

export function planFix(s: CloudSnapshot, f: CloudFinding, allow: string[] = []): FixPlan {
  const problem = replacementProblem(allow);
  if (problem) throw new FixError(problem);
  const one = (title: string, step: FixStep, warnings: string[] = []): FixPlan => ({ title, steps: [step], warnings, reversible: !!step.undo });
  switch (f.check) {
    case "exposed-service":
    case "open-sensitive-port": {
      const picks = (f.covers ?? []).map((key) => {
        const at = key.lastIndexOf(":");
        const port = Number(key.slice(at + 1));
        if (!SENSITIVE_PORTS.some((p) => p.port === port)) throw new FixError("This finding cannot be fixed automatically.");
        return { groupId: key.slice(0, at), match: (r: SecurityRule) => covers(r, port) };
      });
      // An interface can be open through several groups, but the finding names one per port: the others show after rescanning.
      return ruleSteps(s, f.region, picks, allow);
    }
    case "open-all-traffic":
      return ruleSteps(s, f.region, [{ groupId: f.resource, match: wide }], allow);
    case "blackhole-route": {
      const table = s.routeTables.find((t) => t.id === f.resource);
      const route = table?.routes.find((r) => r.state === "blackhole" && f.title.endsWith(` ${r.destination}`));
      if (!table || !route) throw new FixError("That route is no longer a blackhole.");
      return one(`Delete the dead route to ${route.destination}`, { do: { kind: "delete-route", region: f.region, routeTableId: table.id, destination: route.destination }, undo: null }, ["The route's target is gone, so it cannot be put back by Tiny Snitch."]);
    }
    case "unused-group":
      return one("Delete the unused security group", { do: { kind: "delete-group", region: f.region, groupId: f.resource }, undo: null }, ["Deleting a security group cannot be undone. Its rules are kept in this record."]);
    case "auto-public-ip":
      return one("Stop giving new hosts a public address", { do: { kind: "subnet-public-ip", region: f.region, subnetId: f.resource, enabled: false }, undo: { kind: "subnet-public-ip", region: f.region, subnetId: f.resource, enabled: true } }, ["Hosts that already have a public address keep it."]);
    default:
      throw new FixError("This finding cannot be fixed automatically. Follow its suggested fix.");
  }
}
