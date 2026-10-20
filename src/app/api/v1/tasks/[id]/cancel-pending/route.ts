import type { NextRequest } from "next/server";
import { fail, ok } from "@/lib/api-envelope";
import { requireAuth } from "@/modules/auth/middleware";
import { cancelPendingExecutions } from "@/modules/task/service";

export const runtime = "nodejs";
type Context = { params: Promise<{ id: string }> };
export const POST = requireAuth({ scopes: ["tasks:write"] })(async (_req: NextRequest, auth, ctx: Context) => {
  try {
    return ok({ cancelled: await cancelPendingExecutions(auth.tenantId, (await ctx.params).id) });
  } catch (error) { return fail(error); }
});
