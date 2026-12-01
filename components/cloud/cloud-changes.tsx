"use client";

import { useState } from "react";
import { useApp } from "@/components/layout/status-provider";
import { Button } from "@/components/ui/button";
import type { CloudChange } from "@/lib/cloud/changes";
import { apiSend } from "@/lib/client";
import { cn, relativeTime } from "@/lib/utils";

export type ShownChange = CloudChange & { canRollBack: boolean };
const TONE: Record<string, string> = { applied: "text-ok", failed: "text-bad", proposed: "text-warn", approved: "text-warn" };

/** The review queue: the exact calls, who may approve them, and what happened. */
export function CloudChanges({ changes, reload }: { changes: ShownChange[]; reload: () => Promise<void> }) {
  const { can, settings } = useApp();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const act = async (id: string, action: "approve" | "reject" | "apply" | "rollback") => {
    setBusy(`${id}:${action}`); setError(null);
    try { await apiSend("POST", `/api/cloud/changes/${id}/${action}`); } catch (e) { setError((e as Error).message); } finally { await reload(); setBusy(null); }
  };
  const order = ["proposed", "approved", "applying", "rolling-back"];
  const waiting = changes.filter((c) => c.status === "proposed" || c.status === "approved").length;
  const sorted = [...changes].sort((a, b) => (order.indexOf(a.status) + 1 || 9) - (order.indexOf(b.status) + 1 || 9));
  const button = (c: ShownChange, action: "approve" | "reject" | "apply" | "rollback", label: string, working: string, primary = false) => (
    <Button size="sm" variant={primary ? "primary" : "secondary"} disabled={busy !== null} onClick={() => void act(c.id, action)}>{busy === `${c.id}:${action}` ? working : label}</Button>
  );
  return (
    <section id="approvals" aria-label="Remediation and approvals" className="mb-6">
      <h2 className="mb-1 text-[14px] font-semibold">Remediation and approvals{waiting ? <span className="text-warn"> · {waiting} waiting for you</span> : null}</h2>
      <p className="text-soft mb-2 text-[12px]">Nothing runs until a person approves it and applies it. {settings?.executionMode === "suggest" ? "The execution mode is Suggest, so nothing can be applied here." : "Before applying, the account is read again; a changed account stops the fix."}</p>
      {error ? <p role="alert" className="mb-2 text-[13px] text-bad">{error}</p> : null}
      {!changes.length ? <p className="text-soft border-l-2 border-line pl-3 text-[13px]">Nothing to approve. Open a finding below and select Propose fix, or ask the assistant; the fix appears here.</p> : null}
      <ul className={cn("divide-y divide-line rounded-md border border-line bg-surface", !changes.length && "hidden")}>
        {sorted.map((c) => (
          <li key={c.id} className="px-3 py-2">
            <details open={c.status === "proposed" || c.status === "approved"}>
              <summary className="cursor-pointer text-[13px]">
                <span className={cn("mr-2 text-[11px] font-semibold uppercase", TONE[c.status] ?? "text-soft")}>{c.status}</span>
                <span className="font-medium">{c.plan.title}</span>
                <span className="text-soft block text-[11px]">{c.findingTitle} · proposed {relativeTime(c.createdAt)} by {c.source === "assistant" ? `the assistant for ${c.createdBy}` : c.createdBy}{c.approvedBy ? ` · approved by ${c.approvedBy}` : ""}</span>
              </summary>
              <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-all rounded-sm bg-code p-2 font-mono text-[11px] text-code-ink">{c.commands.join("\n")}</pre>
              {c.plan.warnings.length ? <ul className="mt-1 list-disc pl-5 text-[12px] text-warn">{c.plan.warnings.map((w) => <li key={w}>{w}</li>)}</ul> : null}
              {!c.plan.reversible ? <p className="mt-1 text-[12px] font-medium text-bad">This cannot be rolled back.</p> : null}
              {c.message ? <p className="mt-1 text-[12px]">{c.message}</p> : null}
              {can("approver") ? (
                <div className="mt-2 flex flex-wrap gap-2">
                  {c.status === "proposed" ? button(c, "approve", "Approve", "Approving", true) : null}
                  {c.status === "approved" ? button(c, "apply", "Apply to AWS", "Applying", true) : null}
                  {c.status === "proposed" || c.status === "approved" ? button(c, "reject", "Reject", "Rejecting") : null}
                  {c.canRollBack ? button(c, "rollback", "Roll back", "Rolling back") : null}
                </div>
              ) : null}
            </details>
          </li>
        ))}
      </ul>
    </section>
  );
}
