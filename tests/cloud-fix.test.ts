import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { POST as actionPost } from "@/app/api/cloud/changes/[id]/[action]/route";
import { createUser } from "@/lib/auth/store";
import { CloudMask, cloudMaskingClient, createCloudExecutor } from "@/lib/cloud/assistant";
import { type Exec, awsCall } from "@/lib/cloud/aws/cli";
import { collectAws } from "@/lib/cloud/aws/collect";
import { writeArgs } from "@/lib/cloud/aws/write";
import { applyCloudChange, decideCloudChange, getCloudChange, listCloudChanges, proposeCloudChange, rollbackCloudChange } from "@/lib/cloud/changes";
import { runChecks } from "@/lib/cloud/checks";
import { planFix } from "@/lib/cloud/fix";
import { saveSnapshot } from "@/lib/cloud/store";
import { openDatabase } from "@/lib/database/db";
import { saveSettings } from "@/lib/database/repo";
import type { CreateParams } from "@/lib/llm/types";
import { runAs } from "@/lib/security/actor";
import { setContext } from "@/lib/server/context";

const sample = () => JSON.parse(readFileSync(resolve("tests/fixtures/aws-sample.json"), "utf8"));
const ACCOUNT = "111122223333";
const OFFICE = "203.0.113.7/32";

/** An AWS account that remembers what is written to its security groups. */
function fakeAccount() {
  const data = sample();
  const writes: string[] = [];
  const fail: { on?: string } = {};
  const group = (id: string) => data["ec2 describe-security-groups"].SecurityGroups.find((g: { GroupId: string }) => g.GroupId === id);
  const exec: Exec = async (args) => {
    const op = `${args[0]} ${args[1]}`;
    const value = (flag: string) => args[args.indexOf(flag) + 1];
    if (/ (describe-|get-|generate-credential-report)/.test(op)) return JSON.stringify(data[op] ?? {});
    if (fail.on === op) throw new Error("UnauthorizedOperation");
    writes.push(args[1]);
    if (op === "ec2 revoke-security-group-ingress" || op === "ec2 authorize-security-group-ingress") {
      const g = group(value("--group-id"));
      const [p] = JSON.parse(value("--ip-permissions"));
      const cidr = p.IpRanges[0].CidrIp;
      if (args[1].startsWith("revoke")) {
        for (const r of g.IpPermissions) if (r.IpProtocol === p.IpProtocol && r.FromPort === p.FromPort) r.IpRanges = (r.IpRanges ?? []).filter((x: { CidrIp: string }) => x.CidrIp !== cidr);
        g.IpPermissions = g.IpPermissions.filter((r: { IpRanges?: unknown[]; Ipv6Ranges?: unknown[] }) => r.IpRanges?.length || r.Ipv6Ranges?.length);
      } else g.IpPermissions.push(p);
    }
    return "{}";
  };
  return { data, writes, exec, fail, group };
}

async function boot() {
  const aws = fakeAccount();
  const db = openDatabase(":memory:");
  setContext({ db, mcp: null, mcpConfig: null, mcpConfigError: "no cml", claude: { configured: false, model: null, configError: null, verification: "unverified", checkedAt: null, error: null }, llm: null, lastConnectAttempt: 0 });
  const s = await collectAws(awsCall("sandbox", aws.exec), "sandbox", ["us-east-1"]);
  saveSnapshot(db, s);
  const findings = runChecks(s).findings;
  const id = (check: string) => findings.find((f) => f.check === check)!.id;
  return { aws, db, s, id, findings };
}
afterEach(() => setContext(undefined));

const propose = (db: ReturnType<typeof openDatabase>, findingId: string, allow: string[] = [OFFICE]) => proposeCloudChange(db, { account: ACCOUNT, findingId, allow, source: "user" });

describe("planning a fix", () => {
  it("allows the replacement before removing the open rule, and knows how to undo both", async () => {
    const { s, findings } = await boot();
    const plan = planFix(s, findings.find((f) => f.check === "exposed-service")!, [OFFICE]);
    expect(plan.steps.map((x) => [x.do.kind, x.undo?.kind])).toEqual([["allow-ingress", "revoke-ingress"], ["revoke-ingress", "allow-ingress"]]);
    expect(plan.steps[1].do).toMatchObject({ groupId: "sg-web", from: 22, to: 22, cidr: "0.0.0.0/0" });
  });

  it("refuses to replace the internet with the internet, or with nonsense", async () => {
    const { db, id } = await boot();
    for (const bad of ["0.0.0.0/0", "128.0.0.0/1", "my office", "10.0.0.1/32; rm -rf /"]) expect(() => propose(db, id("exposed-service"), [bad])).toThrow();
    expect(listCloudChanges(db, ACCOUNT)).toEqual([]);
  });

  it("marks what cannot be undone, and refuses findings it cannot fix", async () => {
    const { db, id } = await boot();
    expect(propose(db, id("blackhole-route"), []).plan.reversible).toBe(false);
    expect(propose(db, id("unused-group"), []).plan.reversible).toBe(false);
    expect(() => propose(db, id("no-flow-logs"), [])).toThrow(/cannot be fixed automatically/);
  });

  it("builds command lines only from checked parts", () => {
    expect(() => writeArgs({ kind: "delete-group", region: "us-east-1", groupId: "sg-1 --profile evil" })).toThrow(/Refused/);
    expect(() => writeArgs({ kind: "revoke-ingress", region: "us-east-1", groupId: "sg-web", protocol: "tcp", from: 22, to: 22, cidr: "--all" })).toThrow(/Refused/);
  });
});

describe("applying a fix", () => {
  it("does nothing until approved, then applies, confirms by reading again, and can roll back", async () => {
    const { db, id, aws } = await boot();
    const c = propose(db, id("exposed-service"));
    await expect(applyCloudChange(db, c.id, aws.exec)).rejects.toThrow(/approved/);
    expect(aws.writes).toEqual([]);
    decideCloudChange(db, c.id, "approve");
    expect(await applyCloudChange(db, c.id, aws.exec)).toMatchObject({ status: "applied", done: 2 });
    expect(aws.writes).toEqual(["authorize-security-group-ingress", "revoke-security-group-ingress"]);
    expect(JSON.stringify(aws.group("sg-web"))).toContain(OFFICE);
    expect(await rollbackCloudChange(db, c.id, aws.exec)).toMatchObject({ status: "rolled-back", done: 0 });
    expect(aws.writes.slice(2)).toEqual(["authorize-security-group-ingress", "revoke-security-group-ingress"]);
    expect(JSON.stringify(aws.group("sg-web"))).not.toContain(OFFICE);
  });

  it("changes nothing when the account moved on since the proposal", async () => {
    const { db, id, aws } = await boot();
    const c = propose(db, id("exposed-service"));
    decideCloudChange(db, c.id, "approve");
    aws.group("sg-web").IpPermissions[1].IpRanges.push({ CidrIp: OFFICE });
    const done = await applyCloudChange(db, c.id, aws.exec);
    expect(done.status).toBe("failed");
    expect(done.message).toMatch(/Nothing was changed.*changed since/);
    expect(aws.writes).toEqual([]);
  });

  it("changes nothing when the profile now signs in somewhere else", async () => {
    const { db, id, aws } = await boot();
    const c = propose(db, id("exposed-service"));
    decideCloudChange(db, c.id, "approve");
    aws.data["sts get-caller-identity"] = { Account: "999999999999" };
    expect((await applyCloudChange(db, c.id, aws.exec)).message).toMatch(/different account/);
    expect(aws.writes).toEqual([]);
  });

  it("records how far it got when a step fails, and undoes only that", async () => {
    const { db, id, aws } = await boot();
    const c = propose(db, id("exposed-service"));
    decideCloudChange(db, c.id, "approve");
    aws.fail.on = "ec2 revoke-security-group-ingress";
    expect(await applyCloudChange(db, c.id, aws.exec)).toMatchObject({ status: "failed", done: 1 });
    aws.fail.on = undefined;
    aws.writes.length = 0;
    expect((await rollbackCloudChange(db, c.id, aws.exec)).status).toBe("rolled-back");
    expect(aws.writes).toEqual(["revoke-security-group-ingress"]);
  });

  it("applies nothing in Suggest mode", async () => {
    const { db, id, aws } = await boot();
    const c = propose(db, id("exposed-service"));
    decideCloudChange(db, c.id, "approve");
    saveSettings(db, { executionMode: "suggest" });
    await expect(applyCloudChange(db, c.id, aws.exec)).rejects.toThrow(/Suggest/);
    expect(aws.writes).toEqual([]);
  });

  it("lets the only approver approve their own proposal", async () => {
    const { db, id } = await boot();
    await createUser(db, { username: "alex", password: "correct horse battery", role: "admin" });
    const alex = { username: "alex", role: "admin" as const };
    const c = runAs(alex, () => propose(db, id("exposed-service")));
    expect(runAs(alex, () => decideCloudChange(db, c.id, "approve")).status).toBe("approved");
  });

  it("asks a second person to approve, and keeps approval away from API tokens", async () => {
    const { db, id } = await boot();
    await createUser(db, { username: "alex", password: "correct horse battery", role: "approver" });
    await createUser(db, { username: "sam", password: "correct horse battery", role: "approver" });
    const c = runAs({ username: "alex", role: "approver" }, () => propose(db, id("exposed-service")));
    expect(() => runAs({ username: "alex", role: "approver" }, () => decideCloudChange(db, c.id, "approve"))).toThrow(/second person/);
    const res = await actionPost(new Request("http://localhost/x", { method: "POST", headers: { host: "localhost", "content-type": "application/json", authorization: "Bearer ts_whatever" }, body: "{}" }), { params: Promise.resolve({ id: c.id, action: "approve" }) });
    expect(res.status).toBe(403);
    expect(runAs({ username: "sam", role: "approver" }, () => decideCloudChange(db, c.id, "approve")).status).toBe("approved");
    expect(getCloudChange(db, c.id).approvedBy).toBe("sam");
  });
});

describe("the assistant and cloud data", () => {
  const SECRETS = [ACCOUNT, "sandbox", "sg-web", "vpc-app", "eni-web", "i-web", "203.0.113.10", "10.20.", "203.0.113.7", "subnet-public", "orders"];

  it("sends the model stand-ins only, and gives the person the real values", async () => {
    const { db, s, id } = await boot();
    const mask = new CloudMask(s);
    const listed = await createCloudExecutor(db, ACCOUNT)("list_cloud_findings", {});
    const seen: string[] = [];
    const client = cloudMaskingClient({
      messages: {
        create: async (p: CreateParams) => {
          seen.push(JSON.stringify(p));
          const address = mask.forward(OFFICE);
          return { stop_reason: "tool_use", content: [{ type: "text", text: `Look at ${mask.forward("sg-web")}.` }, { type: "tool_use", id: "t", name: "propose_cloud_fix", input: { finding_id: id("exposed-service"), allow_from: [address] } }] };
        },
      },
    }, mask);
    const out = await client.messages.create({ model: "m", max_tokens: 10, messages: [
      { role: "user", content: [{ type: "tool_result", tool_use_id: "x", content: listed.content }] },
      { role: "user", content: `Account ${ACCOUNT} profile sandbox: only ${OFFICE} may use sg-web.` },
    ] });
    for (const x of SECRETS) expect(seen[0]).not.toContain(x);
    expect(seen[0]).toContain(id("exposed-service"));
    expect(out.content[0]).toMatchObject({ text: "Look at web." });
    expect((out.content[1] as { input: { allow_from: string[] } }).input.allow_from).toEqual([OFFICE]);
  });

  it("restores a stand-in that arrives in two pieces", async () => {
    const { s } = await boot();
    const mask = new CloudMask(s);
    const alias = mask.forward("sg-web");
    let emit: (d: string) => void = () => undefined;
    const client = cloudMaskingClient({ messages: {
      create: async () => ({ content: [], stop_reason: "end_turn" }),
      stream: () => ({ on: (_e, l) => { emit = l; }, abort: () => undefined, finalMessage: async () => { for (const d of ["Open: ", alias.slice(0, 2), alias.slice(2), " now"]) emit(d); return { content: [], stop_reason: "end_turn" }; } }),
    } }, mask);
    const stream = client.messages.stream!({ model: "m", max_tokens: 1, messages: [] });
    let text = "";
    stream.on("text", (d) => { text += d; });
    await stream.finalMessage();
    expect(text).toBe("Open: web now");
  });

  it("can file a fix but has no way to approve or apply one", async () => {
    const { db, id, aws } = await boot();
    const tool = createCloudExecutor(db, ACCOUNT);
    expect((await tool("propose_cloud_fix", { finding_id: id("exposed-service"), allow_from: ["203.0.113.7"] })).isError).toBe(false);
    expect(listCloudChanges(db, ACCOUNT)[0]).toMatchObject({ status: "proposed", source: "assistant", allow: [OFFICE] });
    for (const name of ["approve_cloud_fix", "apply_cloud_fix"]) expect((await tool(name, {})).isError).toBe(true);
    expect(aws.writes).toEqual([]);
  });
});
