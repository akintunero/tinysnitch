import { z } from "zod";
import { PROFILE_NAME, REGION_NAME, awsCall, listProfiles } from "@/lib/cloud/aws/cli";
import { MAX_REGIONS, collectAws } from "@/lib/cloud/aws/collect";
import { runChecks } from "@/lib/cloud/checks";
import { saveSnapshot } from "@/lib/cloud/store";
import { addAudit } from "@/lib/database/repo";
import { getContext } from "@/lib/server/context";
import { HttpError, json, readJson, route } from "@/lib/server/http";

export const dynamic = "force-dynamic";

const body = z.object({
  profile: z.string().regex(PROFILE_NAME, "is not a valid profile name"),
  regions: z.array(z.string().regex(REGION_NAME, "is not a valid region name")).min(1).max(MAX_REGIONS),
}).strict();

const g = globalThis as unknown as { __tsCloudScan?: boolean };

/** Reads one AWS account's network, stores what was found and says how it went. Changes nothing in AWS. */
export const POST = route(async (req) => {
  const b = await readJson(req, body);
  const { db } = getContext();
  if (g.__tsCloudScan) throw new HttpError(409, "A scan is already running. Wait for it to finish.");
  g.__tsCloudScan = true;
  try {
    let snapshot;
    try {
      // Only a profile the CLI itself lists can be used.
      if (!(await listProfiles()).includes(b.profile)) throw new Error(`This machine has no AWS profile named "${b.profile}".`);
      snapshot = await collectAws(awsCall(b.profile), b.profile, [...new Set(b.regions)]);
    } catch (e) {
      addAudit(db, { kind: "cloud", actor: "user", summary: `AWS scan failed for profile ${b.profile}`, data: { message: (e as Error).message } });
      throw new HttpError(502, (e as Error).message);
    }
    const id = saveSnapshot(db, snapshot);
    const report = runChecks(snapshot);
    addAudit(db, { kind: "cloud", actor: "user", summary: `Scanned AWS account ${snapshot.account} (${snapshot.regions.join(", ")}): ${report.findings.length} finding(s), ${snapshot.gaps.length} read(s) failed`, data: { snapshotId: id } });
    return json({ id });
  } finally {
    g.__tsCloudScan = false;
  }
}, { write: true });
