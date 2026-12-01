import { runChecks } from "@/lib/cloud/checks";
import { getSnapshot } from "@/lib/cloud/store";
import { getContext } from "@/lib/server/context";
import { HttpError, json, route } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/** One scan, with the checks worked out now, so an improved check also applies to what was read earlier. */
export const GET = route(async (_req, params) => {
  const snapshot = getSnapshot(getContext().db, params.id);
  if (!snapshot) throw new HttpError(404, "There is no such scan.");
  return json({ snapshot, report: runChecks(snapshot) });
});
