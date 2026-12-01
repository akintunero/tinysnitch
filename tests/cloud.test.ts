import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GET as snapshotGet } from "@/app/api/cloud/[id]/route";
import { GET as overviewGet } from "@/app/api/cloud/route";
import { POST as scanPost } from "@/app/api/cloud/scan/route";
import { type Exec, SilentFailure, awsCall, listProfiles } from "@/lib/cloud/aws/cli";
import { collectAws } from "@/lib/cloud/aws/collect";
import { aclAllowsFromWorld, isWorld, runChecks } from "@/lib/cloud/checks";
import { buildGraph } from "@/lib/cloud/graph";
import { KEEP_PER_ACCOUNT, latestSnapshots, saveSnapshot } from "@/lib/cloud/store";
import type { CloudSnapshot } from "@/lib/cloud/types";
import { openDatabase } from "@/lib/database/db";
import { listAudit } from "@/lib/database/repo";
import { setContext } from "@/lib/server/context";

const FIXTURE = resolve("tests/fixtures/aws-sample.json");
const sample = () => JSON.parse(readFileSync(FIXTURE, "utf8"));
const fakeExec = (data = sample(), seen: string[][] = []): Exec => async (args) => {
  seen.push(args);
  if (args[0] === "configure") return data.profiles.join("\r\n");
  const op = `${args[0]} ${args[1]}`;
  if (data.fail?.[op]) throw new Error(data.fail[op]);
  return JSON.stringify(data[op] ?? {});
};
const scan = async (data = sample()) => collectAws(awsCall("sandbox", fakeExec(data)), "sandbox", ["us-east-1"]);
const ids = (s: CloudSnapshot, check: string) => runChecks(s).findings.filter((f) => f.check === check).map((f) => `${f.resource}:${f.severity}`);

describe("reading AWS", () => {
  it("runs only listed read operations, against a named profile and region", async () => {
    const seen: string[][] = [];
    await collectAws(awsCall("sandbox", fakeExec(sample(), seen)), "sandbox", ["us-east-1"]);
    expect(seen.length).toBeGreaterThan(10);
    for (const a of seen) {
      expect(a[1]).toMatch(/^(describe-|get-|generate-credential-report$)/);
      expect(a).toEqual(expect.arrayContaining(["--profile", "sandbox", "--region", "us-east-1"]));
    }
    const call = awsCall("sandbox", fakeExec());
    await expect(call("ec2 delete-vpc" as never, "us-east-1")).rejects.toThrow(/not a read operation/);
    await expect(call("ec2 describe-vpcs", "us-east-1; rm")).rejects.toThrow(/not a valid AWS region/);
    await expect(call("ec2 describe-vpcs", "us-east-1", ["--endpoint-url", "http://evil"])).rejects.toThrow(/Unexpected argument/);
    expect(() => awsCall("--debug")).toThrow(/valid AWS profile/);
    expect(await listProfiles(fakeExec({ profiles: ["a", "--bad", "dev.admin"] }))).toEqual(["a", "dev.admin"]);
  });

  it("tries a read again once when the CLI fails without a message, and not otherwise", async () => {
    let n = 0;
    const silentOnce: Exec = async () => { if (n++ === 0) throw new SilentFailure("quiet"); return "{}"; };
    await expect(awsCall("sandbox", silentOnce)("ec2 describe-vpcs", "us-east-1")).resolves.toEqual({});
    expect(n).toBe(2);
    n = 0;
    await expect(awsCall("sandbox", async () => { n++; throw new Error("AccessDenied"); })("ec2 describe-vpcs", "us-east-1")).rejects.toThrow(/AccessDenied/);
    expect(n).toBe(1);
  });

  it("collects the network", async () => {
    const s = await scan();
    expect(s.account).toBe("111122223333");
    expect([s.vpcs.length, s.subnets.length, s.securityGroups.length, s.interfaces.length, s.vpnTunnels.length]).toEqual([2, 2, 3, 2, 2]);
    expect(s.interfaces[0].publicIps).toEqual(["203.0.113.10"]);
    expect(s.loadBalancers[0].listeners).toEqual([{ protocol: "HTTP", port: 80, redirectsToHttps: false }]);
    expect(s.gaps).toEqual([]);
  });

  it("stops at once when the profile cannot sign in", async () => {
    await expect(scan({ ...sample(), fail: { "sts get-caller-identity": "Token has expired" } })).rejects.toThrow(/Token has expired/);
  });

  it("records what it could not read and marks the checks that depend on it", async () => {
    const s = await scan({ ...sample(), fail: { "ec2 describe-security-groups": "AccessDenied" } });
    expect(s.gaps).toEqual([{ region: "us-east-1", kind: "securityGroups", reason: "AccessDenied" }]);
    const report = runChecks(s);
    expect(report.checks.find((c) => c.id === "open-sensitive-port")?.notChecked).toHaveLength(1);
    expect(report.checks.find((c) => c.id === "blackhole-route")?.notChecked).toEqual([]);
  });

  it("treats an answer without the expected list as unread, not as empty", async () => {
    const s = await scan({ ...sample(), "ec2 describe-vpcs": {} });
    expect(s.gaps.map((g) => g.kind)).toEqual(["vpcs"]);
  });
});

describe("cloud checks", () => {
  it("finds each problem in the sample account, and ranks by real exposure", async () => {
    const s = await scan();
    expect(ids(s, "exposed-service")).toEqual(["eni-web:critical"]);
    expect(ids(s, "open-sensitive-port")).toEqual([]); // said once, by the exposure it causes
    expect(runChecks(s).checks.find((c) => c.id === "open-sensitive-port")?.merged).toBe(1);
    expect(ids(s, "open-all-traffic")).toEqual(["sg-old:low"]);
    expect(ids(s, "unused-group")).toEqual(["sg-old:low"]);
    expect(ids(s, "public-database")).toEqual(["orders:medium"]);
    expect(ids(s, "no-flow-logs")).toEqual(["vpc-app:medium"]);
    expect(ids(s, "auto-public-ip")).toEqual(["subnet-public:low"]);
    expect(ids(s, "blackhole-route")).toEqual(["rtb-main:medium"]);
    expect(ids(s, "overlapping-cidrs")).toEqual(["vpc-app:low"]);
    expect(ids(s, "plain-http")).toEqual(["front:medium"]);
    expect(ids(s, "vpn-tunnel-down")).toEqual(["vpn-1:medium"]);
    expect(runChecks(s).findings[0].severity).toBe("critical");
  });

  it("keeps the open rule as its own finding when another interface using the group is not exposed", async () => {
    const s = await scan();
    s.interfaces[1].groupIds.push("sg-web");
    expect(ids(s, "open-sensitive-port")).toEqual(["sg-web:high"]);
    s.interfaces = [];
    expect(ids(s, "open-sensitive-port")).toEqual(["sg-web:low"]);
  });

  it("names the instance a finding is about", async () => {
    const s = await scan({ ...sample(), "ec2 describe-instances": { Reservations: [{ Instances: [{ InstanceId: "i-web", Tags: [{ Key: "Name", Value: "shop" }] }] }] } });
    expect(runChecks(s).findings[0].title).toMatch(/shop \(i-web\)/);
  });

  it("reports a wide-open public host once, naming its services", async () => {
    const s = await scan();
    s.securityGroups[0].ingress = [{ protocol: "all", from: null, to: null, cidrs: ["0.0.0.0/0"], references: [] }];
    const found = runChecks(s).findings.filter((f) => f.check === "exposed-service");
    expect(found).toHaveLength(1);
    expect(found[0].title).toMatch(/SSH \(22\), RDP \(3389\).*i-web/);
  });

  it("does not call a service reachable without a public address, an internet route and a permitting ACL", async () => {
    const base = await scan();
    const variant = (change: (s: CloudSnapshot) => void) => { const s = structuredClone(base); change(s); return ids(s, "exposed-service"); };
    expect(variant((s) => { s.interfaces[0].publicIps = []; })).toEqual([]);
    expect(variant((s) => { s.routeTables[1].routes = []; })).toEqual([]);
    expect(variant((s) => { s.routeTables[1].routes[0].state = "blackhole"; })).toEqual([]);
    expect(variant((s) => { s.networkAcls[0].entries.push({ number: 50, egress: false, allow: false, cidr: "0.0.0.0/0", protocol: "tcp", from: 22, to: 22 }); })).toEqual([]);
    expect(variant((s) => { s.securityGroups[0].ingress[1].cidrs = ["198.51.100.0/24"]; })).toEqual([]);
  });

  it("raises a public database when its group is open to anywhere", async () => {
    const s = await scan();
    s.securityGroups[1].ingress[0].cidrs = ["0.0.0.0/0"];
    expect(ids(s, "public-database")).toEqual(["orders:critical"]);
  });

  it("knows what the whole internet looks like", () => {
    expect(["0.0.0.0/0", "::/0", "128.0.0.0/1", "0.0.0.0/1"].map(isWorld)).toEqual([true, true, true, true]);
    expect(["10.0.0.0/8", "203.0.113.0/24", "2001:db8::/32", "nonsense"].map(isWorld)).toEqual([false, false, false, false]);
  });

  it("evaluates a network ACL in rule order", () => {
    const e = (number: number, allow: boolean) => ({ number, egress: false, allow, cidr: "0.0.0.0/0", protocol: "all" as const, from: null, to: null });
    const acl = (...entries: ReturnType<typeof e>[]) => ({ id: "a", region: "r", vpcId: "v", isDefault: false, subnetIds: [], entries });
    expect(aclAllowsFromWorld(acl(e(200, true), e(100, false)), 22, false)).toBe(false);
    expect(aclAllowsFromWorld(acl(e(200, false), e(100, true)), 22, false)).toBe(true);
    expect(aclAllowsFromWorld(acl(), 22, false)).toBe(false);
  });
});

describe("the cloud diagram", () => {
  it("nests interfaces in subnets in VPCs, parents first, and marks what has findings", async () => {
    const s = await scan();
    const g = buildGraph(s, runChecks(s).findings);
    const at = (id: string) => g.nodes.findIndex((n) => n.id === id);
    const eni = g.nodes[at("eni-web")];
    expect(eni).toMatchObject({ parent: "subnet-public", severity: "critical" });
    expect(at("vpc-app")).toBeLessThan(at("subnet-public"));
    expect(at("subnet-public")).toBeLessThan(at("eni-web"));
    expect(g.nodes[at("subnet-public")].subtitle).toMatch(/public/);
    expect(g.nodes[at("subnet-private")].severity).toBe("medium"); // its route table has a blackhole
    expect(g.edges.map((e) => e.id)).toEqual(["internet-igw-1", "igw-1-vpc-app"]);
    expect(new Set(g.nodes.map((n) => n.id)).size).toBe(g.nodes.length);
  });

  it("keeps subnets apart and inside their VPC, and draws live and broken peerings only", async () => {
    const s = await scan();
    s.peerings = [
      { id: "pcx-a", region: "us-east-1", requesterVpcId: "vpc-app", accepterVpcId: "vpc-data", state: "failed" },
      { id: "pcx-b", region: "us-east-1", requesterVpcId: "vpc-app", accepterVpcId: "vpc-data", state: "deleted" },
    ];
    const g = buildGraph(s, []);
    expect(g.edges.filter((e) => e.id.startsWith("pcx")).map((e) => [e.id, e.broken])).toEqual([["pcx-a", true]]);
    const vpc = g.nodes.find((n) => n.id === "vpc-app")!;
    const subnets = g.nodes.filter((n) => n.parent === "vpc-app");
    for (const n of subnets) expect(n.x + n.width <= vpc.width && n.y + n.height <= vpc.height).toBe(true);
    expect(subnets[0].x).not.toBe(subnets[1].x);
  });
});

describe("storing and serving scans", () => {
  afterEach(() => { delete process.env.TS_AWS_CLI; delete process.env.FAKE_AWS_FIXTURE; setContext(undefined); });
  const boot = (data = sample()) => {
    const file = join(mkdtempSync(join(tmpdir(), "ts-aws-")), "aws.json");
    writeFileSync(file, JSON.stringify(data));
    process.env.FAKE_AWS_FIXTURE = file;
    process.env.TS_AWS_CLI = resolve("tests/helpers/fake-aws.mjs");
    const db = openDatabase(":memory:");
    setContext({ db, mcp: null, mcpConfig: null, mcpConfigError: "no cml", claude: { configured: false, model: null, configError: null, verification: "unverified", checkedAt: null, error: null }, llm: null, lastConnectAttempt: 0 });
    return db;
  };
  const post = (body: unknown) => scanPost(new Request("http://localhost/api/cloud/scan", { method: "POST", headers: { host: "localhost", "content-type": "application/json" }, body: JSON.stringify(body) }));
  const get = (path: string) => new Request(`http://localhost${path}`, { headers: { host: "localhost" } });

  it("scans through the CLI, stores the result and serves it with its findings", async () => {
    const db = boot();
    const res = await post({ profile: "sandbox", regions: ["us-east-1"] });
    expect(res.status).toBe(200);
    const { id } = await res.json();
    const one = await (await snapshotGet(get(`/api/cloud/${id}`), { params: Promise.resolve({ id }) })).json();
    expect(one.report.findings.length).toBeGreaterThan(8);
    const all = await (await overviewGet(get("/api/cloud"))).json();
    expect(all.profiles).toEqual(["sandbox"]);
    expect(all.snapshots.map((s: { account: string }) => s.account)).toEqual(["111122223333"]);
    expect(listAudit(db).some((a) => a.kind === "cloud")).toBe(true);
  }, 30_000);

  it("refuses a profile the machine does not have, and reports a sign-in failure", async () => {
    boot({ ...sample(), fail: { "sts get-caller-identity": "Error loading SSO Token" } });
    expect((await post({ profile: "other", regions: ["us-east-1"] })).status).toBe(502);
    const res = await post({ profile: "sandbox", regions: ["us-east-1"] });
    expect(res.status).toBe(502);
    expect((await res.json()).error).toMatch(/SSO Token/);
    expect((await post({ profile: "sandbox", regions: ["everywhere"] })).status).toBe(400);
  }, 30_000);

  it("keeps a bounded history per account", async () => {
    const db = openDatabase(":memory:");
    const s = await scan();
    for (let i = 0; i < KEEP_PER_ACCOUNT + 3; i++) saveSnapshot(db, { ...s, takenAt: new Date(Date.UTC(2026, 0, i + 1)).toISOString() });
    expect((db.prepare("SELECT COUNT(*) AS n FROM cloud_snapshots").get() as { n: number }).n).toBe(KEEP_PER_ACCOUNT);
    expect(latestSnapshots(db)).toHaveLength(1);
  });
});
