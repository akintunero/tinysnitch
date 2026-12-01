/**
 * Reads AWS through the AWS command line tool the user already signs in with. Tiny Snitch never sees, asks for or stores
 * a key: it names a profile and the CLI does the rest (SSO, assumed roles, short-lived credentials). Only the read
 * operations listed here can be run, whatever the caller asks for.
 */
import { execFile } from "node:child_process";
import { redactSecrets } from "../../security/redact";

export const READ_OPERATIONS = [
  "sts get-caller-identity",
  "ec2 describe-vpcs", "ec2 describe-subnets", "ec2 describe-route-tables", "ec2 describe-security-groups",
  "ec2 describe-network-acls", "ec2 describe-network-interfaces", "ec2 describe-internet-gateways", "ec2 describe-nat-gateways",
  "ec2 describe-transit-gateway-vpc-attachments", "ec2 describe-vpc-peering-connections", "ec2 describe-flow-logs", "ec2 describe-vpn-connections",
  "ec2 describe-instances",
  "rds describe-db-instances",
  "elbv2 describe-load-balancers", "elbv2 describe-listeners",
  // Identity. "generate-credential-report" asks AWS to write its own report; it changes nothing in the account.
  "iam get-account-summary", "iam get-account-password-policy", "iam generate-credential-report", "iam get-credential-report", "iam get-account-authorization-details",
] as const;
export type ReadOperation = (typeof READ_OPERATIONS)[number];

export type AwsCall = (operation: ReadOperation, region: string, extra?: string[]) => Promise<unknown>;

export const PROFILE_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.@+=,-]{0,127}$/;
export const REGION_NAME = /^[a-z]{2}(-gov|-iso[a-z]*)?-[a-z]+-\d$/;
const ARN = /^arn:aws[a-z-]*:elasticloadbalancing:[A-Za-z0-9:/_.-]+$/;

export type Exec = (args: string[]) => Promise<string>;

/** The CLI failed without saying why. Reads change nothing, so one more try is safe. */
export class SilentFailure extends Error {}

/** Runs the CLI without a shell. TS_AWS_CLI can point at another executable, or at a .mjs stand-in for testing. */
export const runCli: Exec = (args) =>
  new Promise((resolve, reject) => {
    const bin = process.env.TS_AWS_CLI?.trim() || "aws";
    const script = /\.m?js$/.test(bin);
    execFile(script ? process.execPath : bin, script ? [bin, ...args] : args, { timeout: 60_000, maxBuffer: 64 * 1024 * 1024, windowsHide: true, env: { ...process.env, AWS_PAGER: "" } }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return reject(new Error("The AWS CLI was not found. Install AWS CLI version 2 on the machine that runs Tiny Snitch."));
      if ((err as { killed?: boolean }).killed) return reject(new Error("The AWS CLI did not answer within 60 seconds."));
      const said = String(stderr).replace(/\s+/g, " ").trim();
      if (said) return reject(new Error(redactSecrets(said).slice(0, 300)));
      reject(new SilentFailure(`The AWS CLI stopped with code ${(err as { code?: unknown }).code ?? "unknown"} and no message.`));
    });
  });

/** The profile names the CLI knows. Names only: no key is read. */
export async function listProfiles(exec: Exec = runCli): Promise<string[]> {
  return (await exec(["configure", "list-profiles"])).split(/\r?\n/).map((s) => s.trim()).filter((s) => PROFILE_NAME.test(s));
}

export function awsCall(profile: string, exec: Exec = runCli): AwsCall {
  if (!PROFILE_NAME.test(profile)) throw new Error("That is not a valid AWS profile name.");
  return async (operation, region, extra = []) => {
    if (!(READ_OPERATIONS as readonly string[]).includes(operation)) throw new Error(`"${operation}" is not a read operation Tiny Snitch runs.`);
    if (!REGION_NAME.test(region)) throw new Error(`"${region}" is not a valid AWS region.`);
    if (extra.length && !(extra.length === 2 && extra[0] === "--load-balancer-arn" && ARN.test(extra[1]))) throw new Error("Unexpected argument for an AWS read.");
    const args = [...operation.split(" "), ...extra, "--profile", profile, "--region", region, "--output", "json", "--no-cli-pager"];
    const out = await exec(args).catch((e) => { if (e instanceof SilentFailure) return exec(args); throw e; });
    try { return JSON.parse(out || "{}"); } catch { throw new Error(`The AWS CLI answered ${operation} with something that is not JSON.`); }
  };
}
