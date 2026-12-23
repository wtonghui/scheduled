import { fail, ok } from "@/lib/api-envelope";
import { requireAuth } from "@/modules/auth/middleware";
import { listRunChains } from "@/modules/run/queries";

type Context = { params: Promise<{ id: string }> };
export const GET = requireAuth({ scopes: ["tasks:read"] })(async (req, auth, ctx: Context) => {
  try {
    const query = req.nextUrl.searchParams;
    const page = Math.max(1, Math.min(100000, Math.floor(Number(query.get("page"))) || 1));
    return ok(await listRunChains(auth.tenantId, (await ctx.params).id, page, query.get("executionId") ?? undefined));
  } catch (error) { return fail(error); }
});
