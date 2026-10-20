import type { NextRequest } from "next/server";
import { z } from "zod";
import { fail, ok } from "@/lib/api-envelope";
import { AppError } from "@/lib/errors";
import { requireAuth } from "@/modules/auth/middleware";
import { resolveInterruptedExecution } from "@/modules/execution/repository";

export const runtime = "nodejs";
const Input = z.object({ status: z.enum(["succeeded", "failed"]), note: z.string().trim().min(1).max(2000) });
type Context = { params: Promise<{ id: string }> };
export const POST = requireAuth({ scopes: ["tasks:write"] })(async (request: NextRequest, auth, ctx: Context) => {
  try {
    const input = Input.safeParse(await request.json().catch(() => null));
    if (!input.success) throw new AppError(400, "VALIDATION", "status and verification note are required");
    return ok(await resolveInterruptedExecution(auth.tenantId, (await ctx.params).id, input.data.status, input.data.note, auth.tokenId));
  } catch (error) { return fail(error); }
});
