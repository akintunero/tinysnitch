/**
 * A cloud network as Tiny Snitch sees it, at one moment. Only what the checks and the inventory page need; each provider
 * collector translates its own API answers into this shape.
 */
export type CloudProviderId = "aws";

/** Checks Tiny Snitch knows how to fix. */
export const FIXABLE = ["exposed-service", "open-sensitive-port", "open-all-traffic", "blackhole-route", "unused-group", "auto-public-ip"];

/** One allow (or, for a network ACL, allow or deny) rule. `from`/`to` are null when the rule covers every port. */
export type PortRule = { protocol: "all" | "tcp" | "udp" | "icmp" | "other"; from: number | null; to: number | null };
export type SecurityRule = PortRule & {
  /** IPv4 and IPv6 source ranges. */
  cidrs: string[];
  /** Sources that are other security groups or managed prefix lists. They are listed, not expanded. */
  references: string[];
};
export type AclEntry = PortRule & { number: number; egress: boolean; allow: boolean; cidr: string };

export type Vpc = { id: string; region: string; name: string; cidrs: string[]; isDefault: boolean };
export type Subnet = { id: string; region: string; vpcId: string; name: string; cidr: string; zone: string; autoPublicIp: boolean };
export type Route = { destination: string; target: string; state: "active" | "blackhole" };
export type RouteTable = { id: string; region: string; vpcId: string; name: string; main: boolean; subnetIds: string[]; routes: Route[] };
export type SecurityGroup = { id: string; region: string; vpcId: string; name: string; ingress: SecurityRule[]; egress: SecurityRule[] };
export type NetworkAcl = { id: string; region: string; vpcId: string; isDefault: boolean; subnetIds: string[]; entries: AclEntry[] };
export type NetworkInterface = {
  id: string; region: string; vpcId: string; subnetId: string; groupIds: string[];
  privateIps: string[]; publicIps: string[]; ipv6: string[];
  /** What it belongs to, in words: an instance id, a load balancer, a database. */
  attachedTo: string; description: string;
};
export type Gateway = { id: string; region: string; kind: "internet" | "nat" | "transit-attachment" | "vpn"; vpcId: string; name: string; state: string };
export type Peering = { id: string; region: string; requesterVpcId: string; accepterVpcId: string; state: string };
export type Database = { id: string; region: string; vpcId: string; engine: string; publiclyAccessible: boolean; port: number | null; groupIds: string[]; subnetIds: string[] };
export type LoadBalancer = { id: string; region: string; vpcId: string; name: string; scheme: "internet-facing" | "internal"; type: string; listeners: { protocol: string; port: number; redirectsToHttps: boolean }[] };
export type FlowLog = { id: string; region: string; resourceId: string; status: string };
export type VpnTunnel = { connectionId: string; region: string; outsideIp: string; status: "UP" | "DOWN" };

export type DataKind =
  | "vpcs" | "subnets" | "routeTables" | "securityGroups" | "networkAcls" | "interfaces" | "gateways" | "peerings"
  | "instances" | "databases" | "loadBalancers" | "listeners" | "flowLogs" | "vpns"
  | "iamAccount" | "iamPasswordPolicy" | "iamCredentials" | "iamPolicies";

/** Something that could not be read. Checks that depend on it say so instead of reporting a clean result. */
export type Gap = { region: string; kind: DataKind; reason: string };

export type IamStatement = { allow: boolean; actions: string[]; notActions: string[]; resources: string[]; conditional: boolean; principals: string[]; federated: string[] };
export type IamSnapshot = {
  root: { mfa: boolean; accessKeys: boolean } | null;
  passwordPolicy: { set: boolean; minLength: number } | null;
  credentials: { user: string; password: boolean; mfa: boolean; keys: { slot: number; ageDays: number | null; unusedDays: number | null }[] }[];
  users: { name: string; attached: string[]; groups: string[] }[];
  groups: { name: string; attached: string[] }[];
  roles: { name: string; attached: string[]; trust: IamStatement[] }[];
  /** Customer-written policies: `owner` is null for a managed one, and says whose it is for an inline one. */
  policies: { name: string; owner: string | null; attached: number; statements: IamStatement[] }[];
};

export type CloudSnapshot = {
  provider: CloudProviderId;
  account: string;
  profile: string;
  regions: string[];
  takenAt: string;
  vpcs: Vpc[];
  subnets: Subnet[];
  routeTables: RouteTable[];
  securityGroups: SecurityGroup[];
  networkAcls: NetworkAcl[];
  interfaces: NetworkInterface[];
  gateways: Gateway[];
  peerings: Peering[];
  databases: Database[];
  loadBalancers: LoadBalancer[];
  flowLogs: FlowLog[];
  vpnTunnels: VpnTunnel[];
  gaps: Gap[];
  /** Absent on scans made before identity was read. */
  iam?: IamSnapshot;
};
