import { CloudChangeError, applyCloudChange, decideCloudChange, rollbackCloudChange } from "@/lib/cloud/changes";
import { getContext } from "@/lib/server/context";
import { HttpError, json, route } from "@/lib/server/http";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/** Approve, reject, apply or roll back a cloud fix. Only a signed-in person, never an API token. */
export const POST = route(async (_req, { id, action }) => {
  const { db } = getContext();
  try {
    switch (action) {
      case "approve": return json(decideCloudChange(db, id, "approve"));
      case "reject": return json(decideCloudChange(db, id, "reject"));
      case "apply": return json(await applyCloudChange(db, id));
      case "rollback": return json(await rollbackCloudChange(db, id));
      default: throw new HttpError(404, "Unknown action.");
    }
  } catch (e) {
    if (e instanceof CloudChangeError) throw new HttpError(e.status, e.message);
    throw e;
  }
}, { write: true, role: "approver", sessionOnly: true });
