import { z } from "zod";
import { CloudChangeError, canRollBack, listCloudChanges, proposeCloudChange } from "@/lib/cloud/changes";
import { getContext } from "@/lib/server/context";
import { HttpError, json, readJson, route } from "@/lib/server/http";

export const dynamic = "force-dynamic";

const ACCOUNT = /^\d{12}$/;

export const GET = route(async (req) => {
  const account = new URL(req.url).searchParams.get("account") ?? "";
  if (!ACCOUNT.test(account)) throw new HttpError(400, "Name the account.");
  return json({ changes: listCloudChanges(getContext().db, account).map((c) => ({ ...c, canRollBack: canRollBack(c) })) });
});

const body = z.object({ account: z.string().regex(ACCOUNT), findingId: z.string().max(40), allow: z.array(z.string().max(50)).max(5).optional() }).strict();

/** Files a fix for review. Nothing is changed in AWS by this. */
export const POST = route(async (req) => {
  const b = await readJson(req, body);
  try {
    return json(proposeCloudChange(getContext().db, { ...b, source: "user" }), 201);
  } catch (e) {
    if (e instanceof CloudChangeError) throw new HttpError(e.status, e.message);
    throw e;
  }
}, { write: true });
