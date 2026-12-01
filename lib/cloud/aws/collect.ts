/** Turns AWS API answers into a CloudSnapshot. Anything that cannot be read is recorded as a gap, never skipped quietly. */
import type { AclEntry, CloudSnapshot, DataKind, PortRule, SecurityRule } from "../types";
import type { AwsCall, ReadOperation } from "./cli";
import { collectIam } from "./iam";

/* AWS answers are untyped JSON; every field is read defensively. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Raw = any;
const list = (v: Raw): Raw[] => (Array.isArray(v) ? v : []);
const str = (v: Raw): string => (typeof v === "string" ? v : "");
const nameOf = (tags: Raw): string => str(list(tags).find((t) => t?.Key === "Name")?.Value);

const PROTOCOL: Record<string, PortRule["protocol"]> = { "-1": "all", tcp: "tcp", "6": "tcp", udp: "udp", "17": "udp", icmp: "icmp", "1": "icmp", icmpv6: "icmp", "58": "icmp" };

function ports(protocol: string, from: Raw, to: Raw): PortRule {
  const p = PROTOCOL[protocol] ?? "other";
  const ranged = (p === "tcp" || p === "udp") && typeof from === "number" && typeof to === "number" && from >= 0;
  return { protocol: p, from: ranged ? from : null, to: ranged ? to : null };
}

const sgRule = (r: Raw): SecurityRule => ({
  ...ports(str(r.IpProtocol), r.FromPort, r.ToPort),
  cidrs: [...list(r.IpRanges).map((x) => str(x.CidrIp)), ...list(r.Ipv6Ranges).map((x) => str(x.CidrIpv6))].filter(Boolean),
  references: [...list(r.UserIdGroupPairs).map((x) => str(x.GroupId)), ...list(r.PrefixListIds).map((x) => str(x.PrefixListId))].filter(Boolean),
});

const aclEntry = (e: Raw): AclEntry => ({
  ...ports(str(e.Protocol), e.PortRange?.From, e.PortRange?.To),
  number: Number(e.RuleNumber), egress: !!e.Egress, allow: e.RuleAction === "allow", cidr: str(e.CidrBlock) || str(e.Ipv6CidrBlock),
});

const routeTarget = (r: Raw): string =>
  str(r.GatewayId) || str(r.NatGatewayId) || str(r.TransitGatewayId) || str(r.VpcPeeringConnectionId) || str(r.NetworkInterfaceId) || str(r.InstanceId) || str(r.EgressOnlyInternetGatewayId) || str(r.LocalGatewayId) || str(r.CarrierGatewayId) || str(r.CoreNetworkArn) || "unknown";

export const MAX_REGIONS = 8;
const MAX_LOAD_BALANCERS = 60;

export async function collectAws(call: AwsCall, profile: string, regions: string[], now = new Date()): Promise<CloudSnapshot> {
  if (!regions.length) throw new Error("Name at least one region to scan.");
  if (regions.length > MAX_REGIONS) throw new Error(`Scan at most ${MAX_REGIONS} regions at a time.`);
  // Fails here, with the CLI's own words, when the profile cannot sign in: nothing is half-collected.
  const who = (await call("sts get-caller-identity", regions[0])) as Raw;
  const account = str(who?.Account);
  if (!account) throw new Error("AWS did not say which account this profile belongs to.");

  const s: CloudSnapshot = {
    provider: "aws", account, profile, regions: [...regions], takenAt: now.toISOString(),
    vpcs: [], subnets: [], routeTables: [], securityGroups: [], networkAcls: [], interfaces: [], gateways: [], peerings: [],
    databases: [], loadBalancers: [], flowLogs: [], vpnTunnels: [], gaps: [],
  };

  await collectIam(call, s, regions[0], now);

  for (const region of regions) {
    const read = async (kind: DataKind, operation: ReadOperation, key: string, use: (item: Raw) => void, extra?: string[]) => {
      try {
        const res = (await call(operation, region, extra)) as Raw;
        if (!Array.isArray(res?.[key])) throw new Error(`The answer to ${operation} had no ${key} list.`);
        for (const item of res[key]) use(item);
      } catch (e) {
        s.gaps.push({ region, kind, reason: (e as Error).message.slice(0, 300) });
      }
    };
    const balancers: Raw[] = [];
    const instanceNames = new Map<string, string>();
    await Promise.all([
      read("vpcs", "ec2 describe-vpcs", "Vpcs", (v) => s.vpcs.push({
        id: str(v.VpcId), region, name: nameOf(v.Tags), isDefault: !!v.IsDefault,
        cidrs: [...new Set([str(v.CidrBlock), ...list(v.CidrBlockAssociationSet).map((a) => str(a.CidrBlock))].filter(Boolean))],
      })),
      read("subnets", "ec2 describe-subnets", "Subnets", (v) => s.subnets.push({ id: str(v.SubnetId), region, vpcId: str(v.VpcId), name: nameOf(v.Tags), cidr: str(v.CidrBlock), zone: str(v.AvailabilityZone), autoPublicIp: !!v.MapPublicIpOnLaunch })),
      read("routeTables", "ec2 describe-route-tables", "RouteTables", (v) => s.routeTables.push({
        id: str(v.RouteTableId), region, vpcId: str(v.VpcId), name: nameOf(v.Tags),
        main: list(v.Associations).some((a) => a.Main), subnetIds: list(v.Associations).map((a) => str(a.SubnetId)).filter(Boolean),
        routes: list(v.Routes).map((r) => ({ destination: str(r.DestinationCidrBlock) || str(r.DestinationIpv6CidrBlock) || str(r.DestinationPrefixListId), target: routeTarget(r), state: r.State === "blackhole" ? "blackhole" as const : "active" as const })),
      })),
      read("securityGroups", "ec2 describe-security-groups", "SecurityGroups", (v) => s.securityGroups.push({ id: str(v.GroupId), region, vpcId: str(v.VpcId), name: str(v.GroupName), ingress: list(v.IpPermissions).map(sgRule), egress: list(v.IpPermissionsEgress).map(sgRule) })),
      read("networkAcls", "ec2 describe-network-acls", "NetworkAcls", (v) => s.networkAcls.push({ id: str(v.NetworkAclId), region, vpcId: str(v.VpcId), isDefault: !!v.IsDefault, subnetIds: list(v.Associations).map((a) => str(a.SubnetId)).filter(Boolean), entries: list(v.Entries).map(aclEntry) })),
      read("interfaces", "ec2 describe-network-interfaces", "NetworkInterfaces", (v) => {
        const addresses = list(v.PrivateIpAddresses);
        s.interfaces.push({
          id: str(v.NetworkInterfaceId), region, vpcId: str(v.VpcId), subnetId: str(v.SubnetId), description: str(v.Description),
          groupIds: list(v.Groups).map((g) => str(g.GroupId)),
          privateIps: addresses.map((a) => str(a.PrivateIpAddress)).filter(Boolean),
          publicIps: [...new Set([str(v.Association?.PublicIp), ...addresses.map((a) => str(a.Association?.PublicIp))].filter(Boolean))],
          ipv6: list(v.Ipv6Addresses).map((a) => str(a.Ipv6Address)).filter(Boolean),
          attachedTo: str(v.Attachment?.InstanceId) || str(v.Description) || str(v.InterfaceType) || "nothing",
        });
      }),
      read("gateways", "ec2 describe-internet-gateways", "InternetGateways", (v) => s.gateways.push({ id: str(v.InternetGatewayId), region, kind: "internet", vpcId: str(list(v.Attachments)[0]?.VpcId), name: nameOf(v.Tags), state: list(v.Attachments).length ? "attached" : "detached" })),
      read("gateways", "ec2 describe-nat-gateways", "NatGateways", (v) => s.gateways.push({ id: str(v.NatGatewayId), region, kind: "nat", vpcId: str(v.VpcId), name: nameOf(v.Tags), state: str(v.State) })),
      read("gateways", "ec2 describe-transit-gateway-vpc-attachments", "TransitGatewayVpcAttachments", (v) => s.gateways.push({ id: str(v.TransitGatewayAttachmentId), region, kind: "transit-attachment", vpcId: str(v.VpcId), name: str(v.TransitGatewayId), state: str(v.State) })),
      read("peerings", "ec2 describe-vpc-peering-connections", "VpcPeeringConnections", (v) => s.peerings.push({ id: str(v.VpcPeeringConnectionId), region, requesterVpcId: str(v.RequesterVpcInfo?.VpcId), accepterVpcId: str(v.AccepterVpcInfo?.VpcId), state: str(v.Status?.Code) })),
      read("flowLogs", "ec2 describe-flow-logs", "FlowLogs", (v) => s.flowLogs.push({ id: str(v.FlowLogId), region, resourceId: str(v.ResourceId), status: str(v.FlowLogStatus) })),
      read("vpns", "ec2 describe-vpn-connections", "VpnConnections", (v) => {
        if (v.State === "deleted") return;
        for (const t of list(v.VgwTelemetry)) s.vpnTunnels.push({ connectionId: str(v.VpnConnectionId), region, outsideIp: str(t.OutsideIpAddress), status: t.Status === "UP" ? "UP" : "DOWN" });
      }),
      read("databases", "rds describe-db-instances", "DBInstances", (v) => s.databases.push({
        id: str(v.DBInstanceIdentifier), region, vpcId: str(v.DBSubnetGroup?.VpcId), engine: str(v.Engine), publiclyAccessible: !!v.PubliclyAccessible,
        port: typeof v.Endpoint?.Port === "number" ? v.Endpoint.Port : null, groupIds: list(v.VpcSecurityGroups).map((g) => str(g.VpcSecurityGroupId)),
        subnetIds: list(v.DBSubnetGroup?.Subnets).map((x) => str(x.SubnetIdentifier)),
      })),
      read("instances", "ec2 describe-instances", "Reservations", (v) => { for (const i of list(v.Instances)) if (nameOf(i.Tags)) instanceNames.set(str(i.InstanceId), nameOf(i.Tags)); }),
      read("loadBalancers", "elbv2 describe-load-balancers", "LoadBalancers", (v) => balancers.push(v)),
    ]);
    for (const i of s.interfaces) { const name = i.region === region && instanceNames.get(i.attachedTo); if (name) i.attachedTo = `${name} (${i.attachedTo})`; }
    if (balancers.length > MAX_LOAD_BALANCERS) s.gaps.push({ region, kind: "listeners", reason: `Listeners were read for the first ${MAX_LOAD_BALANCERS} of ${balancers.length} load balancers.` });
    for (const [i, b] of balancers.entries()) {
      const lb = { id: str(b.LoadBalancerArn), region, vpcId: str(b.VpcId), name: str(b.LoadBalancerName), type: str(b.Type), scheme: b.Scheme === "internet-facing" ? "internet-facing" as const : "internal" as const, listeners: [] as { protocol: string; port: number; redirectsToHttps: boolean }[] };
      s.loadBalancers.push(lb);
      if (i >= MAX_LOAD_BALANCERS) continue;
      await read("listeners", "elbv2 describe-listeners", "Listeners", (l) => lb.listeners.push({
        protocol: str(l.Protocol), port: Number(l.Port),
        redirectsToHttps: list(l.DefaultActions).some((a) => a.Type === "redirect" && a.RedirectConfig?.Protocol === "HTTPS"),
      }), ["--load-balancer-arn", lb.id]);
    }
  }
  return s;
}
