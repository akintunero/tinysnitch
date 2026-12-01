import { listProfiles } from "@/lib/cloud/aws/cli";
import { listCloudChanges } from "@/lib/cloud/changes";
import { latestSnapshots } from "@/lib/cloud/store";
import { getContext } from "@/lib/server/context";
import { json, route } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/** Which AWS profiles this machine has (names only) and the last scan of each account. */
export const GET = route(async (req) => {
  let profiles: string[] = [];
  let cliError: string | null = null;
  // The selector at the top only needs the scans, so it does not start the CLI.
  if (new URL(req.url).searchParams.get("profiles") !== "0") try { profiles = await listProfiles(); } catch (e) { cliError = (e as Error).message; }
  const { db } = getContext();
  const snapshots = latestSnapshots(db).map((s) => ({ ...s, pending: listCloudChanges(db, s.account).filter((c) => c.status === "proposed" || c.status === "approved").length }));
  return json({ profiles, cliError, snapshots });
});
