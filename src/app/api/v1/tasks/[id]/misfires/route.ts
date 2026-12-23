import type { NextRequest } from "next/server";
import { z } from "zod";
import { fail, ok } from "@/lib/api-envelope";
import { prisma } from "@/lib/db";
import { AppError } from "@/lib/errors";
import { requireAuth } from "@/modules/auth/middleware";
import { decideMisfire } from "@/modules/schedule/misfires";

export const runtime = "nodejs";
type Context = { params: Promise<{ id: string }> };
const decision = z.object({ runId: z.string().uuid(), action: z.enum(["run", "skip"]) });

export const GET = requireAuth({ scopes: ["tasks:read"] })(async (_req: NextRequest, auth, ctx: Context) => {
  try {
    return ok(await prisma.taskRun.findMany({
      where: { taskId: (await ctx.params).id, tenantId: auth.tenantId, status: "review" },
      select: { id: true, scheduledAt: true, createdAt: true },
      orderBy: { scheduledAt: "asc" }, take: 100,
    }));
  } catch (error) { return fail(error); }
});

export const POST = requireAuth({ scopes: ["tasks:write"] })(async (req: NextRequest, auth, ctx: Context) => {
  try {
    const input = decision.safeParse(await req.json().catch(() => null));
    if (!input.success) throw new AppError(400, "VALIDATION", "runId and action (run or skip) required");
    return ok(await decideMisfire(auth.tenantId, (await ctx.params).id, input.data.runId, input.data.action, auth.tokenId));
  } catch (error) { return fail(error); }
});
