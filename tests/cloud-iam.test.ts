import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { CloudMask, suggestedAllow } from "@/lib/cloud/assistant";
import { type Exec, awsCall } from "@/lib/cloud/aws/cli";
import { collectAws } from "@/lib/cloud/aws/collect";
import { parseCredentialReport, statements } from "@/lib/cloud/aws/iam";
import { runChecks } from "@/lib/cloud/checks";

const sample = () => JSON.parse(readFileSync(resolve("tests/fixtures/aws-sample.json"), "utf8"));
const NOW = new Date("2026-06-01T00:00:00Z");
const CSV = [
  "user,password_enabled,mfa_active,access_key_1_active,access_key_1_last_rotated,access_key_1_last_used_date,access_key_2_active,access_key_2_last_rotated,access_key_2_last_used_date",
  "<root_account>,not_supported,false,false,N/A,N/A,false,N/A,N/A",
  "jordan,true,false,true,2025-01-01T00:00:00+00:00,N/A,false,N/A,N/A",
  "ci-bot,false,false,true,2026-05-20T00:00:00+00:00,2026-05-30T00:00:00+00:00,false,N/A,N/A",
].join("\n");
const allow = (Action: unknown, Resource: unknown = "*", extra: object = {}) => ({ Statement: [{ Effect: "Allow", Action, Resource, ...extra }] });
const trust = (Principal: unknown, extra: object = {}) => ({ Statement: [{ Effect: "Allow", Principal, Action: "sts:AssumeRole", ...extra }] });

const iamAnswers = {
  "iam get-account-summary": { SummaryMap: { AccountMFAEnabled: 0, AccountAccessKeysPresent: 1 } },
  "iam generate-credential-report": { State: "COMPLETE" },
  "iam get-credential-report": { Content: Buffer.from(CSV).toString("base64") },
  "iam get-account-authorization-details": {
    UserDetailList: [{ UserName: "jordan", GroupList: ["ops-admins"], AttachedManagedPolicies: [], UserPolicyList: [{ PolicyName: "pass-any", PolicyDocument: allow(["iam:PassRole"]) }] }],
    GroupDetailList: [{ GroupName: "ops-admins", AttachedManagedPolicies: [{ PolicyName: "AdministratorAccess" }] }],
    RoleDetailList: [
      { RoleName: "anyone-role", Path: "/", AssumeRolePolicyDocument: trust({ AWS: "*" }) },
      { RoleName: "partner-role", Path: "/", AssumeRolePolicyDocument: trust({ AWS: "arn:aws:iam::999999999999:root" }) },
      { RoleName: "guarded-role", Path: "/", AssumeRolePolicyDocument: trust({ AWS: "*" }, { Condition: { StringEquals: { "sts:ExternalId": "x" } } }) },
      { RoleName: "app-role", Path: "/", AssumeRolePolicyDocument: trust({ Service: "ec2.amazonaws.com" }) },
      { RoleName: "AWSServiceRoleForX", Path: "/aws-service-role/x/", AssumeRolePolicyDocument: trust({ AWS: "*" }) },
    ],
    Policies: [
      { PolicyName: "god-mode", Arn: "arn:aws:iam::111122223333:policy/god-mode", AttachmentCount: 0, PolicyVersionList: [{ IsDefaultVersion: true, Document: encodeURIComponent(JSON.stringify(allow("*"))) }] },
      { PolicyName: "scoped", Arn: "arn:aws:iam::111122223333:policy/scoped", AttachmentCount: 1, PolicyVersionList: [{ IsDefaultVersion: true, Document: allow("s3:GetObject", "arn:aws:s3:::b/*") }] },
    ],
  },
};

const scan = async (extra: object = {}, fail: Record<string, string> = {}) => {
  const data = { ...sample(), ...iamAnswers, ...extra };
  const exec: Exec = async (args) => {
    const op = `${args[0]} ${args[1]}`;
    if (fail[op]) throw new Error(fail[op]);
    return JSON.stringify(data[op] ?? {});
  };
  return collectAws(awsCall("sandbox", exec), "sandbox", ["us-east-1"], NOW);
};
const noPolicy = { "iam get-account-password-policy": "An error occurred (NoSuchEntity) when calling GetAccountPasswordPolicy" };
const found = (s: Awaited<ReturnType<typeof scan>>) => runChecks(s).findings.filter((f) => f.region === "global").map((f) => `${f.check}:${f.resource}:${f.severity}`).sort();

describe("identity checks", () => {
  it("finds each identity problem once, and leaves guarded and service roles alone", async () => {
    expect(found(await scan({}, noPolicy))).toEqual([
      "admin-policy:god-mode:low",
      "admin-user:jordan:high",
      "old-access-key:jordan:medium",
      "open-trust:anyone-role:critical",
      "open-trust:partner-role:medium",
      "password-policy:111122223333:medium",
      "privilege-escalation:user jordan/pass-any:high",
      "root-keys:111122223333:critical",
      "root-mfa:111122223333:critical",
      "unused-access-key:jordan:medium",
      "user-mfa:jordan:high",
    ]);
  });

  it("says which checks it could not run, and never reads a refusal as safety", async () => {
    const s = await scan({}, { "iam get-account-authorization-details": "AccessDenied", "iam get-account-summary": "AccessDenied", "iam get-account-password-policy": "AccessDenied" });
    const r = runChecks(s);
    for (const id of ["root-mfa", "password-policy", "admin-policy", "open-trust"]) expect(r.checks.find((c) => c.id === id)?.notChecked.length).toBe(1);
    expect(r.checks.find((c) => c.id === "user-mfa")?.notChecked).toEqual([]);
    delete s.iam;
    expect(runChecks(s).checks.find((c) => c.id === "user-mfa")?.notChecked[0].reason).toMatch(/Scan again/);
  });

  it("reads the credential report and encoded documents", () => {
    expect(parseCredentialReport(CSV, NOW).map((u) => [u.user, u.password, u.keys.length])).toEqual([["jordan", true, 1], ["ci-bot", false, 1]]);
    expect(statements(encodeURIComponent(JSON.stringify(allow("*"))))[0]).toMatchObject({ allow: true, actions: ["*"], resources: ["*"], conditional: false });
  });

  it("never sends identity names to the model", async () => {
    const s = await scan({}, noPolicy);
    const sent = new CloudMask(s).forward(JSON.stringify(runChecks(s).findings));
    for (const name of ["jordan", "ops-admins", "anyone-role", "partner-role", "god-mode", "pass-any", "999999999999", "111122223333"]) expect(sent).not.toContain(name);
  });
});

describe("stand-ins for resources", () => {
  it("keeps two resources with the same name apart", async () => {
    const s = await scan({}, noPolicy);
    s.subnets[0].name = "private";
    s.routeTables[0].name = "private";
    const mask = new CloudMask(s);
    const table = mask.forward(`private (${s.routeTables[0].id}) has a dead route`);
    expect(table).toMatch(/^RTB-\d+ has/);
    expect(mask.restore(table)).toContain(s.routeTables[0].id);
    expect(mask.forward(`subnet ${s.subnets[0].id}`)).toMatch(/SUBNET-\d+/);
    expect(mask.restore(mask.forward("private"))).toBe("private");
  });

  it("gives a unique name back to the reader, not the id", async () => {
    const mask = new CloudMask(await scan({}, noPolicy));
    expect(mask.restore(mask.forward("app (vpc-app) overlaps"))).toBe("app overlaps");
  });

  it("suggests the network's own range for an internal service, never for remote administration", async () => {
    const s = await scan({}, noPolicy);
    const f = { check: "open-sensitive-port", severity: "high" as const, region: "us-east-1", resource: "sg-db", title: "t", evidence: [], fix: "" };
    expect(suggestedAllow(s, { ...f, covers: ["sg-db:5432"] })).toEqual(["10.20.0.0/16"]);
    expect(suggestedAllow(s, { ...f, covers: ["sg-db:22"] })).toEqual([]);
  });
});
