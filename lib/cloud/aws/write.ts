/**
 * The only changes Tiny Snitch can make in AWS. Each is a typed value; the command line is built here from its parts,
 * so no caller (and no model) can pass an operation or an argument of its own.
 */
import type { PortRule } from "../types";
import { type Exec, PROFILE_NAME, REGION_NAME, runCli } from "./cli";

export type RuleSpec = { groupId: string; protocol: PortRule["protocol"]; from: number | null; to: number | null; cidr: string };
export type AwsWrite =
  | ({ kind: "allow-ingress"; region: string } & RuleSpec)
  | ({ kind: "revoke-ingress"; region: string } & RuleSpec)
  | { kind: "delete-route"; region: string; routeTableId: string; destination: string }
  | { kind: "delete-group"; region: string; groupId: string }
  | { kind: "subnet-public-ip"; region: string; subnetId: string; enabled: boolean };

const GROUP = /^sg-[0-9a-z-]{1,40}$/;
const TABLE = /^rtb-[0-9a-z-]{1,40}$/;
const SUBNET = /^subnet-[0-9a-z-]{1,40}$/;
export const CIDR = /^(\d{1,3}(\.\d{1,3}){3}\/(\d|[12]\d|3[0-2])|[0-9a-fA-F:]{2,39}\/(\d|[1-9]\d|1[01]\d|12[0-8]))$/;

function check(ok: boolean, what: string): void {
  if (!ok) throw new Error(`Refused: ${what} is not valid.`);
}

export function writeArgs(w: AwsWrite): string[] {
  check(REGION_NAME.test(w.region), "the region");
  switch (w.kind) {
    case "allow-ingress":
    case "revoke-ingress": {
      check(GROUP.test(w.groupId), "the security group");
      check(CIDR.test(w.cidr), "the address range");
      check(w.protocol === "tcp" || w.protocol === "udp" || w.protocol === "all", "the protocol");
      const ports = w.protocol === "all" ? {} : { FromPort: w.from ?? 0, ToPort: w.to ?? 65535 };
      const range = w.cidr.includes(":") ? { Ipv6Ranges: [{ CidrIpv6: w.cidr }] } : { IpRanges: [{ CidrIp: w.cidr }] };
      return ["ec2", w.kind === "allow-ingress" ? "authorize-security-group-ingress" : "revoke-security-group-ingress", "--group-id", w.groupId, "--ip-permissions", JSON.stringify([{ IpProtocol: w.protocol === "all" ? "-1" : w.protocol, ...ports, ...range }])];
    }
    case "delete-route":
      check(TABLE.test(w.routeTableId), "the route table");
      check(CIDR.test(w.destination), "the route destination");
      return ["ec2", "delete-route", "--route-table-id", w.routeTableId, w.destination.includes(":") ? "--destination-ipv6-cidr-block" : "--destination-cidr-block", w.destination];
    case "delete-group":
      check(GROUP.test(w.groupId), "the security group");
      return ["ec2", "delete-security-group", "--group-id", w.groupId];
    case "subnet-public-ip":
      check(SUBNET.test(w.subnetId), "the subnet");
      return ["ec2", "modify-subnet-attribute", "--subnet-id", w.subnetId, w.enabled ? "--map-public-ip-on-launch" : "--no-map-public-ip-on-launch"];
  }
}

/** The call as a person can read it, and run themselves if they prefer. */
export const describeWrite = (w: AwsWrite) => `aws ${writeArgs(w).map((a) => (/[[{ "]/.test(a) ? `'${a}'` : a)).join(" ")} --region ${w.region}`;

export async function runWrite(profile: string, w: AwsWrite, exec: Exec = runCli): Promise<void> {
  check(PROFILE_NAME.test(profile), "the profile name");
  await exec([...writeArgs(w), "--profile", profile, "--region", w.region, "--output", "json", "--no-cli-pager"]);
}
