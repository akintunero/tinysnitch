/** Reads IAM, which belongs to the account and not to a region. Only what the identity checks need is kept. */
import type { DataKind, IamSnapshot, IamStatement, CloudSnapshot } from "../types";
import type { AwsCall, ReadOperation } from "./cli";

/* AWS answers are untyped JSON; every field is read defensively. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Raw = any;
const list = (v: Raw): Raw[] => (Array.isArray(v) ? v : v === undefined || v === null ? [] : [v]);
const str = (v: Raw): string => (typeof v === "string" ? v : "");
const strings = (v: Raw): string[] => list(v).filter((x): x is string => typeof x === "string");

/** A policy document arrives as JSON, or as URL-encoded JSON. */
export function statements(doc: Raw): IamStatement[] {
  let d = doc;
  if (typeof d === "string") d = JSON.parse(d.trim().startsWith("{") ? d : decodeURIComponent(d));
  return list(d?.Statement).map((s) => {
    const p = s.Principal;
    return {
      allow: s.Effect === "Allow", actions: strings(s.Action), notActions: strings(s.NotAction), resources: strings(s.Resource), conditional: !!s.Condition && Object.keys(s.Condition).length > 0,
      principals: typeof p === "string" ? [p] : strings(p?.AWS), federated: strings(p?.Federated),
    };
  });
}

/** The credential report is a CSV with one row per user. */
export function parseCredentialReport(csv: string, now: Date): IamSnapshot["credentials"] {
  const [head, ...rows] = csv.trim().split(/\r?\n/).map((l) => l.split(","));
  const days = (v: string | undefined) => {
    const t = v ? Date.parse(v) : NaN;
    return Number.isNaN(t) ? null : Math.floor((now.getTime() - t) / 86_400_000);
  };
  return rows.map((r) => {
    const get = (name: string) => r[head.indexOf(name)];
    return {
      user: get("user"), password: get("password_enabled") === "true", mfa: get("mfa_active") === "true",
      keys: [1, 2].filter((n) => get(`access_key_${n}_active`) === "true").map((n) => ({ slot: n, ageDays: days(get(`access_key_${n}_last_rotated`)), unusedDays: days(get(`access_key_${n}_last_used_date`)) })),
    };
  }).filter((u) => u.user && u.user !== "<root_account>");
}

const REPORT_TRIES = 10;

export async function collectIam(call: AwsCall, s: CloudSnapshot, region: string, now: Date, wait: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms))): Promise<void> {
  const iam: IamSnapshot = { root: null, passwordPolicy: null, credentials: [], users: [], groups: [], roles: [], policies: [] };
  s.iam = iam;
  const read = async (kind: DataKind, op: ReadOperation, use: (res: Raw) => void | Promise<void>) => {
    try { await use((await call(op, region)) as Raw); } catch (e) { s.gaps.push({ region: "global", kind, reason: (e as Error).message.slice(0, 300) }); }
  };
  await read("iamAccount", "iam get-account-summary", (r) => {
    const m = r?.SummaryMap;
    if (typeof m?.AccountMFAEnabled !== "number") throw new Error("The account summary was not understood.");
    iam.root = { mfa: m.AccountMFAEnabled === 1, accessKeys: Number(m.AccountAccessKeysPresent) > 0 };
  });
  try {
    const r = (await call("iam get-account-password-policy", region)) as Raw;
    iam.passwordPolicy = { set: true, minLength: Number(r?.PasswordPolicy?.MinimumPasswordLength ?? 0) };
  } catch (e) {
    // "No such entity" is AWS's way of saying there is no policy, which is an answer and not a failure.
    if (/NoSuchEntity/.test((e as Error).message)) iam.passwordPolicy = { set: false, minLength: 0 };
    else s.gaps.push({ region: "global", kind: "iamPasswordPolicy", reason: (e as Error).message.slice(0, 300) });
  }
  await read("iamCredentials", "iam generate-credential-report", async (first) => {
    let state = str(first?.State);
    for (let i = 0; state !== "COMPLETE" && i < REPORT_TRIES; i++) {
      await wait(2000);
      state = str(((await call("iam generate-credential-report", region)) as Raw)?.State);
    }
    if (state !== "COMPLETE") throw new Error("AWS had not finished the credential report. Scan again in a minute.");
    const r = (await call("iam get-credential-report", region)) as Raw;
    if (!str(r?.Content)) throw new Error("The credential report was empty.");
    iam.credentials = parseCredentialReport(Buffer.from(r.Content, "base64").toString("utf8"), now);
  });
  await read("iamPolicies", "iam get-account-authorization-details", (r) => {
    if (!Array.isArray(r?.UserDetailList) || !Array.isArray(r?.RoleDetailList)) throw new Error("The authorization details were not understood.");
    const attached = (x: Raw) => list(x.AttachedManagedPolicies).map((p) => str(p.PolicyName));
    const inline = (owner: string, x: Raw) => { for (const p of list(x)) iam.policies.push({ name: str(p.PolicyName), owner, attached: 1, statements: statements(p.PolicyDocument) }); };
    for (const u of r.UserDetailList) {
      iam.users.push({ name: str(u.UserName), attached: attached(u), groups: strings(u.GroupList) });
      inline(`user ${str(u.UserName)}`, u.UserPolicyList);
    }
    for (const g of list(r.GroupDetailList)) {
      iam.groups.push({ name: str(g.GroupName), attached: attached(g) });
      inline(`group ${str(g.GroupName)}`, g.GroupPolicyList);
    }
    for (const role of r.RoleDetailList) {
      // Roles AWS creates and manages for its own services cannot be edited, so they are not judged.
      if (str(role.Path).startsWith("/aws-service-role/")) continue;
      iam.roles.push({ name: str(role.RoleName), attached: attached(role), trust: statements(role.AssumeRolePolicyDocument ?? { Statement: [] }) });
      inline(`role ${str(role.RoleName)}`, role.RolePolicyList);
    }
    for (const p of list(r.Policies)) {
      if (str(p.Arn).startsWith("arn:aws:iam::aws:")) continue;
      const current = list(p.PolicyVersionList).find((v) => v.IsDefaultVersion);
      if (current) iam.policies.push({ name: str(p.PolicyName), owner: null, attached: Number(p.AttachmentCount ?? 0), statements: statements(current.Document) });
    }
  });
}
