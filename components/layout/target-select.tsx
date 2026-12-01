"use client";

import { usePathname, useRouter } from "next/navigation";
import { useApp } from "./status-provider";

const CLOUD = "cloud:";
/** Pages that can show a cloud account. The others show the selected lab or network, and the selector says so. */
const CLOUD_PAGES = ["/cloud", "/topology", "/assistant"];

/** Whether the page being looked at is showing cloud rather than a lab or device network. */
export function useShowingCloud(): boolean {
  const { cloudMode } = useApp();
  const path = usePathname();
  return path.startsWith("/cloud") || (cloudMode && CLOUD_PAGES.some((p) => path.startsWith(p)));
}

/** The selector at the top: labs, device networks and scanned cloud accounts, each in its own group. */
export function TargetSelect() {
  const { settings, labs, selectLab, cloud, cloudAccount, selectCloud, leaveCloud } = useApp();
  const router = useRouter();
  const path = usePathname();
  const onCloud = useShowingCloud();
  const selected = settings?.selectedLabId ?? "";
  const current = labs.labs.find((l) => l.id === selected);
  const isLab = (kind?: string) => !kind || kind === "cml";
  const groups = [
    { label: "Labs", items: labs.labs.filter((l) => isLab(l.providerKind)) },
    { label: "Device networks", items: labs.labs.filter((l) => !isLab(l.providerKind)) },
  ];
  const accounts = cloud ?? [];
  const value = onCloud ? (cloudAccount ? CLOUD + cloudAccount : "") : current ? selected : "";
  const caption = onCloud ? "Cloud account" : !current ? "Show" : isLab(current.providerKind) ? "Lab" : "Network";
  const empty = labs.loading ? "Loading" : onCloud ? (accounts.length ? "Select an account" : "No cloud scans yet") : labs.labs.length || accounts.length ? "Select a lab, network or account" : labs.error ? "Unavailable" : "Nothing connected";

  const change = (next: string) => {
    if (next.startsWith(CLOUD)) {
      selectCloud(next.slice(CLOUD.length));
      if (!CLOUD_PAGES.some((p) => path.startsWith(p))) router.push("/cloud");
      return;
    }
    if (next) leaveCloud();
    void selectLab(next || null).catch(() => undefined);
    if (next && path.startsWith("/cloud")) router.push("/topology");
  };

  return (
    <label className="flex min-w-0 flex-1 items-center gap-2 text-[12px] sm:flex-none">
      <span className="text-soft hidden sm:inline">{caption}</span>
      <select
        aria-label="Current lab, network or cloud account"
        value={value}
        disabled={!labs.labs.length && !accounts.length}
        onChange={(e) => change(e.target.value)}
        className="h-7 w-full min-w-0 max-w-[11rem] truncate rounded-sm border border-line bg-bg px-2 text-[12px] disabled:opacity-60 sm:max-w-xs"
      >
        <option value="">{empty}</option>
        {!onCloud && !current && settings?.selectedLabTitle ? <option value="" disabled>{settings.selectedLabTitle} (not found)</option> : null}
        {groups.map((g) => (g.items.length ? <optgroup key={g.label} label={g.label}>{g.items.map((l) => <option key={l.id} value={l.id}>{l.title}</option>)}</optgroup> : null))}
        {accounts.length ? <optgroup label="Cloud (AWS accounts)">{accounts.map((s) => <option key={s.account} value={CLOUD + s.account}>{s.profile} · {s.account}</option>)}</optgroup> : null}
      </select>
    </label>
  );
}
