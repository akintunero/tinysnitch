"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { useApp } from "@/components/layout/status-provider";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { CloudChanges, type ShownChange } from "./cloud-changes";
import { EmptyState } from "@/components/ui/status-dot";
import type { CloudReport, Severity } from "@/lib/cloud/checks";
import type { SnapshotMeta } from "@/lib/cloud/store";
import { type CloudSnapshot, FIXABLE } from "@/lib/cloud/types";
import { apiGet, apiSend } from "@/lib/client";
import { relativeTime } from "@/lib/utils";

type Overview = { profiles: string[]; cliError: string | null; snapshots: SnapshotMeta[] };
type Scan = { snapshot: CloudSnapshot; report: CloudReport };

const TONE: Record<Severity, string> = { critical: "text-bad", high: "text-bad", medium: "text-warn", low: "text-soft" };

export function CloudView() {
  const { can, cloud, cloudAccount, selectCloud, refreshCloud } = useApp();
  const [data, setData] = useState<Overview | null>(null);
  const [scan, setScan] = useState<Scan | null>(null);
  const current = cloud?.find((s) => s.account === cloudAccount) ?? null;
  const selected = current?.id ?? null;
  const [profile, setProfile] = useState("");
  const [regions, setRegions] = useState("us-east-1");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [changes, setChanges] = useState<ShownChange[]>([]);
  const loadChanges = useCallback(async () => {
    if (!cloudAccount) return setChanges([]);
    try { setChanges((await apiGet<{ changes: ShownChange[] }>(`/api/cloud/changes?account=${cloudAccount}`)).changes); } catch (e) { setError((e as Error).message); }
  }, [cloudAccount]);
  useEffect(() => { void loadChanges(); }, [loadChanges]);
  const propose = async (findingId: string, allow: string[]) => {
    setError(null);
    try { await apiSend("POST", "/api/cloud/changes", { account: cloudAccount, findingId, allow }); await reload(); document.getElementById("approvals")?.scrollIntoView({ behavior: "smooth" }); } catch (e) { setError((e as Error).message); }
  };
  // Applying or rolling back reads the account again, so the newest scan is picked up too.
  const reload = async () => { await Promise.all([loadChanges(), refreshCloud()]); };

  const load = useCallback(async () => {
    try {
      const o = await apiGet<Overview>("/api/cloud");
      setData(o);
      setProfile((p) => p || o.snapshots[0]?.profile || o.profiles[0] || "");
    } catch (e) { setError((e as Error).message); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    setScan(null);
    if (selected) apiGet<Scan>(`/api/cloud/${selected}`).then(setScan).catch((e: Error) => setError(e.message));
  }, [selected]);

  const run = async () => {
    setBusy(true); setError(null);
    try {
      const r = await apiSend<{ id: string }>("POST", "/api/cloud/scan", { profile, regions: regions.split(/[\s,]+/).filter(Boolean) });
      const done = await apiGet<Scan>(`/api/cloud/${r.id}`);
      await Promise.all([load(), refreshCloud()]);
      selectCloud(done.snapshot.account);
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };

  return (
    <div>
      <div className="mb-4 border-b border-line pb-3">
        <h1 className="text-[20px] font-semibold leading-7 tracking-tight">Cloud security</h1>
        <p className="text-soft text-[12px]">AWS network and identity · a scan only reads; a change happens only when you approve and apply it here · the assistant sees stand-ins, never your identifiers</p>
      </div>
      {error ? <p role="alert" className="mb-3 text-[13px] text-bad">{error}</p> : null}

      {data === null ? <p className="text-soft">Loading...</p> : data.cliError ? (
        <EmptyState title="The AWS CLI is needed">{data.cliError}</EmptyState>
      ) : data.profiles.length === 0 ? (
        <EmptyState title="No AWS profile on this machine">
          Sign in with the AWS CLI on the computer that runs Tiny Snitch (<code className="font-mono">aws configure sso</code> is best), using a read-only role such as ViewOnlyAccess or SecurityAudit. Tiny Snitch only uses the profile name and never asks for a key. Then reload this page.
        </EmptyState>
      ) : (
        <form className="mb-5 flex flex-wrap items-end gap-3 rounded-md border border-line bg-surface p-3 text-[12px]" onSubmit={(e) => { e.preventDefault(); void run(); }}>
          <label>Profile
            <select className="mt-1 block h-8 rounded-sm border border-line bg-bg px-2" value={profile} onChange={(e) => setProfile(e.target.value)}>
              {data.profiles.map((p) => <option key={p} value={p}>{p}</option>)}
            </select>
          </label>
          <label className="min-w-[14rem] flex-1">Regions, separated by spaces or commas
            <input className="mt-1 block h-8 w-full rounded-sm border border-line bg-bg px-2 font-mono" value={regions} onChange={(e) => setRegions(e.target.value)} />
          </label>
          <Button type="submit" variant="primary" disabled={busy || !profile || !can("operator")}>{busy ? "Scanning" : "Scan account"}</Button>
        </form>
      )}

      {current ? <p className="text-soft mb-4 text-[12px]">Account {current.account} · {current.regions.join(", ")} · scanned {relativeTime(current.takenAt)}. Choose another account in the selector at the top. <Link href="/topology" className="underline" onClick={() => selectCloud(current.account)}>View topology</Link></p> : null}

      {current ? <CloudChanges changes={changes} reload={reload} /> : null}

      {scan ? <Results {...scan} propose={can("operator") ? propose : null} /> : selected ? <p className="text-soft">Loading...</p> : null}
    </div>
  );
}

function Results({ snapshot: s, report, propose }: Scan & { propose: ((findingId: string, allow: string[]) => Promise<void>) | null }) {
  const unchecked = report.checks.filter((c) => c.notChecked.length);
  const count = (v: Severity) => report.findings.filter((f) => f.severity === v).length;
  return (
    <div className="space-y-6">
      {s.gaps.length ? (
        <section aria-label="Not checked" className="rounded-md border border-warn bg-surface p-3 text-[13px]">
          <h2 className="font-semibold">This scan is incomplete: {unchecked.length ? `${unchecked.length} check${unchecked.length === 1 ? "" : "s"} could not see everything` : "some inventory could not be read. No check depends on it"}</h2>
          <ul className="text-soft mt-1 space-y-0.5 text-[12px]">{s.gaps.map((g, i) => <li key={i} className="break-words"><span className="text-ink">{g.region} · {g.kind}.</span> {g.reason}</li>)}</ul>
        </section>
      ) : null}

      <section aria-label="Findings">
        <h2 className="mb-1 text-[14px] font-semibold">Findings ({report.findings.length})</h2>
        <p className="text-soft mb-2 text-[12px]">{count("critical")} critical · {count("high")} high · {count("medium")} medium · {count("low")} low</p>
        {report.findings.length === 0 ? (
          <p className="text-soft text-[13px]">{s.gaps.length ? "Nothing was found in what could be read." : `None of the ${report.checks.length} checks found a problem. They cover the checks listed below, not every possible risk.`}</p>
        ) : (
          <ul className="divide-y divide-line rounded-md border border-line bg-surface">
            {report.findings.map((f, i) => (
              <li key={i} className="px-3 py-2">
                <details>
                  <summary className="cursor-pointer text-[13px]">
                    <Badge className={`mr-2 ${TONE[f.severity]}`}>{f.severity}</Badge>
                    <span className="font-medium">{f.title}</span>
                    <span className="text-soft block break-all font-mono text-[11px]">{f.region} · {f.resource}</span>
                  </summary>
                  <ul className="mt-2 list-disc pl-5 text-[12px]">{f.evidence.map((e, j) => <li key={j}>{e}</li>)}</ul>
                  <p className="mt-1 text-[12px]"><span className="font-medium">Fix:</span> {f.fix}</p>
                  {propose && FIXABLE.includes(f.check) ? <ProposeFix openRule={/open|exposed/.test(f.check)} onPropose={(allow) => propose(f.id, allow)} /> : null}
                </details>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-label="Networks">
        <h2 className="mb-2 text-[14px] font-semibold">Networks ({s.vpcs.length})</h2>
        {s.vpcs.length === 0 ? <p className="text-soft text-[13px]">No VPC was found in {s.regions.join(", ")}.</p> : (
          <ul className="space-y-2">
            {s.vpcs.map((v) => {
              const subnets = s.subnets.filter((n) => n.vpcId === v.id);
              const gateways = s.gateways.filter((g) => g.vpcId === v.id);
              const peers = s.peerings.filter((p) => p.requesterVpcId === v.id || p.accepterVpcId === v.id);
              return (
                <li key={v.id} className="rounded-md border border-line bg-surface">
                  <details>
                    <summary className="cursor-pointer px-3 py-2 text-[13px]">
                      <span className="font-medium">{v.name || v.id}</span>
                      <span className="text-soft"> · {v.cidrs.join(", ")} · {v.region} · {subnets.length} subnet{subnets.length === 1 ? "" : "s"} · {s.interfaces.filter((n) => n.vpcId === v.id).length} interface(s){v.isDefault ? " · default" : ""}</span>
                    </summary>
                    <div className="overflow-x-auto border-t border-line px-3 py-2 text-[12px]">
                      <table className="w-full text-left">
                        <thead><tr className="text-soft"><th className="pr-3 font-medium">Subnet</th><th className="pr-3 font-medium">Range</th><th className="pr-3 font-medium">Zone</th><th className="font-medium">Default route</th></tr></thead>
                        <tbody>
                          {subnets.map((n) => {
                            const t = s.routeTables.find((r) => r.subnetIds.includes(n.id)) ?? s.routeTables.find((r) => r.main && r.vpcId === v.id);
                            const out = t?.routes.find((r) => r.destination === "0.0.0.0/0");
                            return <tr key={n.id}><td className="pr-3">{n.name || n.id}</td><td className="pr-3 font-mono">{n.cidr}</td><td className="pr-3">{n.zone}</td><td>{!t ? "unknown" : !out ? "none (private)" : `${out.target}${out.state === "blackhole" ? " (blackhole)" : ""}`}</td></tr>;
                          })}
                        </tbody>
                      </table>
                      {gateways.length ? <p className="text-soft mt-2">Gateways: {gateways.map((g) => `${g.id} (${g.kind}, ${g.state})`).join(" · ")}</p> : null}
                      {peers.length ? <p className="text-soft mt-1">Peerings: {peers.map((p) => `${p.id} to ${p.requesterVpcId === v.id ? p.accepterVpcId : p.requesterVpcId} (${p.state})`).join(" · ")}</p> : null}
                    </div>
                  </details>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <details className="text-[12px]">
        <summary className="cursor-pointer text-[13px] font-medium">What was checked</summary>
        <ul className="text-soft mt-1 space-y-0.5">{report.checks.map((c) => <li key={c.id}>{c.title}: {c.notChecked.length ? "incomplete" : c.findings ? `${c.findings} finding(s)` : c.merged ? "reported with the exposure it causes" : "nothing found"}</li>)}</ul>
        <p className="text-soft mt-2 max-w-prose">Reachability considers public addresses, routes to an internet gateway, security groups and the network ACL&apos;s inbound rules. It does not consider host firewalls, AWS Network Firewall, or outbound ACL rules, and does not expand prefix lists.</p>
      </details>
    </div>
  );
}

function ProposeFix({ openRule, onPropose }: { openRule: boolean; onPropose: (allow: string[]) => Promise<void> }) {
  const [allow, setAllow] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <form className="mt-2 flex flex-wrap items-end gap-2 text-[12px]" onSubmit={(e) => { e.preventDefault(); setBusy(true); void onPropose(allow.split(/[\s,]+/).filter(Boolean)).finally(() => setBusy(false)); }}>
      {openRule ? <label className="min-w-[14rem] flex-1">Still allow from (optional, for example 203.0.113.7/32)<input className="mt-1 block h-7 w-full rounded-sm border border-line bg-bg px-2 font-mono" value={allow} onChange={(e) => setAllow(e.target.value)} /></label> : null}
      <Button size="sm" type="submit" disabled={busy}>{busy ? "Preparing" : "Propose fix"}</Button>
    </form>
  );
}
