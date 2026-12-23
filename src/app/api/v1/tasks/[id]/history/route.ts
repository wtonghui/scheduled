import { z } from "zod";
import { ok, fail } from "@/lib/api-envelope";
import { AppError } from "@/lib/errors";
import { requireAuth } from "@/modules/auth/middleware";
import { history } from "@/modules/audit/service";
import { rollback } from "@/modules/task/service";

type Context = { params: Promise<{ id: string }> };
const input = z.object({ version: z.number().int().positive(), target: z.number().int().positive() });

export const GET = requireAuth({ scopes: ["tasks:read"] })(async (req, auth, ctx: Context) => {
  try {
    const page = Math.max(1, Math.min(100000, Math.floor(Number(req.nextUrl.searchParams.get("page"))) || 1));
    return ok(await history(auth.tenantId, (await ctx.params).id, page));
  } catch (error) { return fail(error); }
});

export const POST = requireAuth({ scopes: ["tasks:write"] })(async (req, auth, ctx: Context) => {
  try {
    const parsed = input.safeParse(await req.json().catch(() => null));
    if (!parsed.success) throw new AppError(400, "VALIDATION", "需要当前版本和目标版本");
    const { version, target } = parsed.data;
    const task = await rollback(auth.tenantId, (await ctx.params).id, version, target, auth.tokenId);
    return ok({ id: task.id, version: task.version, enabled: task.enabled });
  } catch (error) { return fail(error); }
});
