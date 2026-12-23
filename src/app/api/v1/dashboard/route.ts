import { fail, ok } from "@/lib/api-envelope";
import { requireAuth } from "@/modules/auth/middleware";
import { dashboard } from "@/modules/operations/dashboard";

export const GET = requireAuth({ scopes: ["tasks:read"] })(async (_, auth) => {
  try {
    return ok(await dashboard(auth.tenantId));
  } catch (error) {
    return fail(error);
  }
});
