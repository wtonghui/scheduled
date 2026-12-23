import { fail, ok } from "@/lib/api-envelope";
import { AppError } from "@/lib/errors";
import { requireAuth } from "@/modules/auth/middleware";
import { incidents } from "@/modules/operations/incidents";
import { z } from "zod";

const input = z.object({
  page: z.coerce.number().int().min(1).max(100000).default(1),
  kind: z.enum(["execution","review","email","webhook"]).optional(),
});

export const GET = requireAuth({ scopes: ["tasks:read"] })(async (req, auth) => {
  try {
    const parsed = input.safeParse(Object.fromEntries(req.nextUrl.searchParams));
    if (!parsed.success) throw new AppError(400, "VALIDATION", "invalid page or kind");
    return ok(await incidents(auth.tenantId, parsed.data.page, parsed.data.kind));
  } catch (error) { return fail(error); }
});
