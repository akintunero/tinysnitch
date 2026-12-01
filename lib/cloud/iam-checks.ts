/** Identity and access checks. Like the network checks, each finding names its evidence; none is fixed automatically. */
import type { CloudFinding, Severity } from "./checks";
import type { CloudSnapshot, DataKind, IamSnapshot, IamStatement } from "./types";

export const KEY_MAX_DAYS = 90;
export const MIN_PASSWORD_LENGTH = 14;

type IamCheck = { id: string; title: string; needs: DataKind[]; iam: true; run: (s: CloudSnapshot) => CloudFinding[] };

const finding = (check: string, severity: Severity, resource: string, title: string, evidence: string[], fix: string): CloudFinding => ({ check, severity, region: "global", resource, title, evidence, fix });
const check = (id: string, title: string, needs: DataKind[], run: (iam: IamSnapshot, account: string) => CloudFinding[]): IamCheck => ({ id, title, needs, iam: true, run: (s) => (s.iam ? run(s.iam, s.account) : []) });

const open = (x: IamStatement) => x.allow && !x.conditional && x.resources.includes("*");
export const grantsEverything = (x: IamStatement) => open(x) && x.actions.some((a) => a === "*" || a === "*:*");
const ESCALATION = /^(iam:\*|iam:passrole|iam:createpolicyversion|iam:attach(user|role|group)policy|iam:put(user|role|group)policy|iam:createaccesskey|iam:updateassumerolepolicy|sts:assumerole)$/i;
const policyName = (p: IamSnapshot["policies"][number]) => (p.owner ? `inline policy ${p.name} of ${p.owner}` : `policy ${p.name}`);

export const IAM_CHECKS: IamCheck[] = [
  check("root-mfa", "Root user without multi-factor authentication", ["iamAccount"], (iam, account) =>
    iam.root && !iam.root.mfa ? [finding("root-mfa", "critical", account, "The root user has no multi-factor authentication", ["AccountMFAEnabled is 0"], "Sign in as root and add an MFA device, then stop using root for daily work.")] : []),
  check("root-keys", "Access keys on the root user", ["iamAccount"], (iam, account) =>
    iam.root?.accessKeys ? [finding("root-keys", "critical", account, "The root user has access keys", ["AccountAccessKeysPresent is set"], "Delete the root access keys and use roles or IAM Identity Center instead.")] : []),
  check("password-policy", "Weak or missing password policy", ["iamPasswordPolicy"], (iam, account) => {
    const p = iam.passwordPolicy;
    if (!p || (p.set && p.minLength >= MIN_PASSWORD_LENGTH)) return [];
    return [finding("password-policy", "medium", account, p.set ? `Passwords may be as short as ${p.minLength} characters` : "There is no account password policy", [p.set ? `Minimum length ${p.minLength}` : "No policy is set, so AWS's default applies"], `Require at least ${MIN_PASSWORD_LENGTH} characters, or move people to IAM Identity Center.`)];
  }),
  check("user-mfa", "Console users without multi-factor authentication", ["iamCredentials"], (iam) =>
    iam.credentials.filter((u) => u.password && !u.mfa).map((u) => finding("user-mfa", "high", u.user, `User ${u.user} can sign in to the console without MFA`, ["Password enabled", "No MFA device"], "Require an MFA device, or remove the console password."))),
  check("old-access-key", "Old access keys", ["iamCredentials"], (iam) =>
    iam.credentials.flatMap((u) => u.keys.filter((k) => (k.ageDays ?? 0) > KEY_MAX_DAYS).map((k) => finding("old-access-key", "medium", u.user, `Access key ${k.slot} of ${u.user} is older than ${KEY_MAX_DAYS} days`, [`Created or rotated ${k.ageDays} days ago`], "Rotate the key, or replace it with a role.")))),
  check("unused-access-key", "Access keys nobody uses", ["iamCredentials"], (iam) =>
    iam.credentials.flatMap((u) => u.keys.filter((k) => (k.ageDays ?? 0) > KEY_MAX_DAYS && (k.unusedDays === null || k.unusedDays > KEY_MAX_DAYS))
      .map((k) => finding("unused-access-key", "medium", u.user, `Access key ${k.slot} of ${u.user} has not been used for ${KEY_MAX_DAYS} days`, [k.unusedDays === null ? "Never used" : `Last used ${k.unusedDays} days ago`], "Deactivate the key, and delete it once nothing breaks.")))),
  check("admin-policy", "Policies that allow everything", ["iamPolicies"], (iam) =>
    iam.policies.filter((p) => p.statements.some(grantsEverything)).map((p) => finding("admin-policy", p.attached ? "high" : "low", p.owner ? `${p.owner}/${p.name}` : p.name, `The ${policyName(p)} allows every action on every resource`, ["Allow, Action *, Resource *, no condition", p.attached ? `Attached ${p.attached} time(s)` : "Not attached to anything"], "Replace it with the actions and resources actually needed."))),
  check("privilege-escalation", "Policies that let their holder gain more access", ["iamPolicies"], (iam) =>
    iam.policies.filter((p) => !p.statements.some(grantsEverything)).flatMap((p) => {
      const risky = [...new Set(p.statements.filter(open).flatMap((x) => x.actions.filter((a) => ESCALATION.test(a))))];
      const broad = p.statements.some((x) => open(x) && x.notActions.length > 0);
      if (!risky.length && !broad) return [];
      return [finding("privilege-escalation", p.attached ? "high" : "low", p.owner ? `${p.owner}/${p.name}` : p.name, `The ${policyName(p)} can be used to gain more access`, [...(risky.length ? [`Allows ${risky.join(", ")} on every resource, without a condition`] : []), ...(broad ? ["Allows everything except a list (NotAction) on every resource"] : [])], "Limit these actions to named resources, or add a condition.")];
    })),
  check("admin-user", "People with administrator access attached to them", ["iamPolicies"], (iam) =>
    iam.users.flatMap((u) => {
      const via = [...(u.attached.includes("AdministratorAccess") ? ["attached to the user"] : []), ...u.groups.filter((g) => iam.groups.find((x) => x.name === g)?.attached.includes("AdministratorAccess")).map((g) => `through group ${g}`)];
      return via.length ? [finding("admin-user", "high", u.name, `User ${u.name} has full administrator access`, via.map((v) => `AdministratorAccess ${v}`), "Give people short-lived access through a role, with only what their work needs.")] : [];
    })),
  check("open-trust", "Roles that outsiders can assume", ["iamPolicies"], (iam, account) =>
    iam.roles.flatMap((r) => {
      const unconditional = r.trust.filter((x) => x.allow && !x.conditional);
      if (unconditional.some((x) => x.principals.includes("*"))) return [finding("open-trust", "critical", r.name, `Anyone with an AWS account can assume role ${r.name}`, ["Trust policy allows Principal * with no condition"], "Name the accounts or roles that may assume it, and add a condition.")];
      const outside = [...new Set(unconditional.flatMap((x) => x.principals).map((p) => p.match(/^(?:arn:aws[a-z-]*:iam::)?(\d{12})/)?.[1]).filter((a): a is string => !!a && a !== account))];
      if (outside.length) return [finding("open-trust", "medium", r.name, `Role ${r.name} trusts another account without a condition`, outside.map((a) => `Account ${a} may assume it`), "Confirm the account is yours or a known partner, and require an external ID for third parties.")];
      if (unconditional.some((x) => x.federated.some((f) => /oidc-provider/.test(f)))) return [finding("open-trust", "high", r.name, `Role ${r.name} trusts an identity provider without limiting who`, ["Web identity federation with no condition"], "Add a condition on the token's audience and subject.")];
      return [];
    })),
];
