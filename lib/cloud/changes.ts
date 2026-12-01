/**
 * A cloud fix from proposal to proof: proposed, approved by a person, applied only if the account still looks the way it
 * did when the plan was made, then read again to confirm the finding is gone. A cloud account is treated as production.
 */
import { randomUUID } from "node:crypto";
import { countUsers, otherApprovers } from "../auth/store";
import type { Db } from "../database/db";
import { addAudit, getSettings } from "../database/repo";
import { currentActor } from "../security/actor";
import { type Exec, awsCall, runCli } from "./aws/cli";
import { collectAws } from "./aws/collect";
import { describeWrite, runWrite } from "./aws/write";
import { runChecks } from "./checks";
import { FixError, type FixPlan, planFix } from "./fix";
import { getSnapshot, latestSnapshots, saveSnapshot } from "./store";

export type CloudChangeStatus = "proposed" | "approved" | "rejected" | "applying" | "applied" | "failed" | "rolling-back" | "rolled-back";
export type CloudChange = {
  id: string; account: string; profile: string; findingId: string; findingTitle: string; allow: string[]; source: "user" | "assistant";
  status: CloudChangeStatus; plan: FixPlan; commands: string[];
  /** How many steps ran, which is what a rollback undoes. */
  done: number; message: string; createdBy: string; approvedBy: string | null; createdAt: string; updatedAt: string;
};

export class CloudChangeError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

type Row = { id: string; data_json: string };
const who = () => currentActor()?.username ?? "user";
const running = new Set<string>();

function write(db: Db, c: CloudChange): CloudChange {
  c.updatedAt = new Date().toISOString();
  db.prepare("INSERT INTO cloud_changes (id, account, status, created_at, data_json) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET status = excluded.status, data_json = excluded.data_json")
    .run(c.id, c.account, c.status, c.createdAt, JSON.stringify(c));
  return c;
}

/** A change left "in progress" by a restart is shown as failed: what ran is unknown beyond the steps recorded. */
function settle(db: Db, c: CloudChange): CloudChange {
  if ((c.status === "applying" || c.status === "rolling-back") && !running.has(c.account)) {
    return write(db, { ...c, status: "failed", message: "Interrupted before it finished. Scan the account to see its real state." });
  }
  return c;
}

export function getCloudChange(db: Db, id: string): CloudChange {
  const row = db.prepare("SELECT id, data_json FROM cloud_changes WHERE id = ?").get(id) as Row | undefined;
  if (!row) throw new CloudChangeError(404, "There is no such cloud change.");
  return settle(db, JSON.parse(row.data_json) as CloudChange);
}

export function listCloudChanges(db: Db, account: string): CloudChange[] {
  return (db.prepare("SELECT id, data_json FROM cloud_changes WHERE account = ? ORDER BY created_at DESC LIMIT 50").all(account) as Row[]).map((r) => settle(db, JSON.parse(r.data_json) as CloudChange));
}

export function latestScan(db: Db, account: string) {
  const meta = latestSnapshots(db).find((m) => m.account === account);
  const snapshot = meta ? getSnapshot(db, meta.id) : null;
  if (!snapshot) throw new CloudChangeError(404, "That account has not been scanned.");
  return { snapshot, report: runChecks(snapshot) };
}

export function proposeCloudChange(db: Db, input: { account: string; findingId: string; allow?: string[]; source: "user" | "assistant" }): CloudChange {
  const { snapshot, report } = latestScan(db, input.account);
  const finding = report.findings.find((f) => f.id === input.findingId);
  if (!finding) throw new CloudChangeError(404, "That finding is not in the latest scan.");
  const open = listCloudChanges(db, input.account).find((c) => c.findingId === finding.id && ["proposed", "approved", "applying"].includes(c.status));
  if (open) throw new CloudChangeError(409, "A fix for this finding is already waiting. Approve or reject it first.");
  const allow = [...new Set(input.allow ?? [])];
  let plan: FixPlan;
  try { plan = planFix(snapshot, finding, allow); } catch (e) { if (e instanceof FixError) throw new CloudChangeError(400, e.message); throw e; }
  const now = new Date().toISOString();
  const c = write(db, {
    id: randomUUID(), account: input.account, profile: snapshot.profile, findingId: finding.id, findingTitle: finding.title, allow, source: input.source,
    status: "proposed", plan, commands: plan.steps.map((s) => describeWrite(s.do)), done: 0, message: "", createdBy: who(), approvedBy: null, createdAt: now, updatedAt: now,
  });
  addAudit(db, { kind: "cloud", actor: "user", summary: `Proposed a cloud fix (${input.source}): ${plan.title}`, data: { changeId: c.id, account: c.account, commands: c.commands } });
  return c;
}

export function decideCloudChange(db: Db, id: string, decision: "approve" | "reject"): CloudChange {
  const c = getCloudChange(db, id);
  if (c.status !== "proposed" && !(decision === "reject" && c.status === "approved")) throw new CloudChangeError(409, `A ${c.status} change cannot be ${decision === "approve" ? "approved" : "rejected"}.`);
  const actor = who();
  if (decision === "approve" && getSettings(db).requireSecondApprover && countUsers(db) > 0 && c.createdBy.toLowerCase() === actor.toLowerCase() && otherApprovers(db, actor) > 0) {
    throw new CloudChangeError(403, "A second person has to approve a cloud change, and you proposed this one.");
  }
  addAudit(db, { kind: "approval", actor: "user", summary: `${decision === "approve" ? "Approved" : "Rejected"} cloud fix: ${c.plan.title}`, data: { changeId: id } });
  return write(db, { ...c, status: decision === "approve" ? "approved" : "rejected", approvedBy: decision === "approve" ? actor : c.approvedBy });
}

function assertCanChange(db: Db, c: CloudChange): void {
  if (getSettings(db).executionMode === "suggest") throw new CloudChangeError(409, "The execution mode is Suggest, so nothing is applied. Run the commands yourself, or change the mode in Settings.");
  if (running.has(c.account)) throw new CloudChangeError(409, "Another change is being applied to this account.");
}

async function sameAccount(c: CloudChange, region: string, exec: Exec): Promise<void> {
  const who = (await awsCall(c.profile, exec)("sts get-caller-identity", region)) as { Account?: string };
  if (who.Account !== c.account) throw new Error(`The profile "${c.profile}" now signs in to a different account.`);
}

export async function applyCloudChange(db: Db, id: string, exec: Exec = runCli): Promise<CloudChange> {
  let c = getCloudChange(db, id);
  if (c.status !== "approved") throw new CloudChangeError(409, "Only an approved change can be applied.");
  assertCanChange(db, c);
  running.add(c.account);
  try {
    c = write(db, { ...c, status: "applying", message: "" });
    const before = latestScan(db, c.account).snapshot;
    const read = () => collectAws(awsCall(c.profile, exec), c.profile, before.regions);
    try {
      await sameAccount(c, before.regions[0], exec);
      // The plan is only run if the account still produces it: otherwise someone changed something since.
      const now = await read();
      saveSnapshot(db, now);
      const finding = runChecks(now).findings.find((f) => f.id === c.findingId);
      if (!finding) throw new Error("The finding is no longer there, so there is nothing to fix.");
      if (JSON.stringify(planFix(now, finding, c.allow).steps) !== JSON.stringify(c.plan.steps)) throw new Error("The account changed since this fix was proposed. Propose it again.");
    } catch (e) {
      return write(db, { ...c, status: "failed", message: `Nothing was changed. ${(e as Error).message}` });
    }
    for (const step of c.plan.steps) {
      try { await runWrite(c.profile, step.do, exec); } catch (e) {
        return write(db, { ...c, status: "failed", message: `Stopped after ${c.done} of ${c.plan.steps.length} step(s): ${(e as Error).message}` });
      }
      c = write(db, { ...c, done: c.done + 1 });
    }
    try {
      const after = await read();
      saveSnapshot(db, after);
      const left = runChecks(after).findings.some((f) => f.id === c.findingId);
      const unread = after.gaps.length > before.gaps.length;
      c = write(db, { ...c, status: left || unread ? "failed" : "applied", message: left ? "The steps ran, but the finding is still there." : unread ? "The steps ran, but part of the account could not be read, so the fix is not confirmed." : "Applied, and a new scan no longer shows the finding." });
    } catch (e) {
      c = write(db, { ...c, status: "failed", message: `The steps ran, but the check afterwards failed: ${(e as Error).message}` });
    }
    return c;
  } finally {
    running.delete(c.account);
    const end = getCloudChange(db, id);
    addAudit(db, { kind: "cloud", actor: "user", summary: `Cloud fix ${end.status}: ${end.plan.title}. ${end.message}`, data: { changeId: id, stepsRun: end.done } });
  }
}

export const canRollBack = (c: CloudChange) => (c.status === "applied" || c.status === "failed") && c.done > 0 && c.plan.steps.slice(0, c.done).every((s) => s.undo);

export async function rollbackCloudChange(db: Db, id: string, exec: Exec = runCli): Promise<CloudChange> {
  let c = getCloudChange(db, id);
  if (!canRollBack(c)) throw new CloudChangeError(409, "There is nothing here that can be rolled back.");
  assertCanChange(db, c);
  running.add(c.account);
  try {
    c = write(db, { ...c, status: "rolling-back", message: "" });
    const { regions } = latestScan(db, c.account).snapshot;
    try {
      await sameAccount(c, regions[0], exec);
      while (c.done > 0) {
        await runWrite(c.profile, c.plan.steps[c.done - 1].undo!, exec);
        c = write(db, { ...c, done: c.done - 1 });
      }
    } catch (e) {
      return write(db, { ...c, status: "failed", message: `Rollback stopped with ${c.done} step(s) still in place: ${(e as Error).message}` });
    }
    c = write(db, { ...c, status: "rolled-back", message: "Rolled back." });
    try { saveSnapshot(db, await collectAws(awsCall(c.profile, exec), c.profile, regions)); } catch { c = write(db, { ...c, message: "Rolled back. Scan the account to refresh what is shown." }); }
    return c;
  } finally {
    running.delete(c.account);
    addAudit(db, { kind: "cloud", actor: "user", summary: `Rollback of cloud fix: ${c.plan.title}. ${c.message}`, data: { changeId: id } });
  }
}
