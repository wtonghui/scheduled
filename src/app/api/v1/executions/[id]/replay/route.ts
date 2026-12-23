import { fail, ok } from "@/lib/api-envelope";
import { AppError } from "@/lib/errors";
import { requireAuth } from "@/modules/auth/middleware";
import { runTaskNow } from "@/modules/task/service";
import { z } from "zod";

const input = z.object({ taskId: z.string().min(1), mode: z.enum(["original","latest"]) });
type Context = { params: Promise<{ id: string }> };

export const POST = requireAuth({ scopes: ["tasks:write"] })(async (req, auth, ctx: Context) => {
  try {
    const parsed = input.safeParse(await req.json().catch(() => null));
    if (!parsed.success) throw new AppError(400, "VALIDATION", "taskId and mode required");
    const execution = await runTaskNow(auth.tenantId, parsed.data.taskId, {
      executionId: (await ctx.params).id, mode: parsed.data.mode,
    }, auth.tokenId);
    return ok({ executionId: execution.id, status: execution.status }, undefined, 202);
  } catch (error) { return fail(error); }
});
