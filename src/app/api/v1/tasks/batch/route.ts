import { z } from "zod";
import { fail, ok } from "@/lib/api-envelope";
import { AppError } from "@/lib/errors";
import { requireAuth } from "@/modules/auth/middleware";
import { update } from "@/modules/task/service";

const batch = z.object({
  enabled: z.boolean(),
  tasks: z.array(z.object({ id: z.string().min(1).max(191), version: z.number().int().positive() })).min(1).max(100),
});

export const POST = requireAuth({ scopes: ["tasks:write"] })(async (req, auth) => {
  const input = batch.safeParse(await req.json().catch(() => null));
  if (!input.success) return fail(new AppError(400, "VALIDATION", "需要目标状态和 1–100 个任务 ID 与版本"));
  const { tasks, enabled } = input.data;
  const results = [];
  for (const { id, version } of tasks) {
    try {
      const row = await update(auth.tenantId, id, { version, enabled }, { actorTokenId: auth.tokenId });
      results.push({ id, success: row.enabled === enabled, version: row.version,
        message: row.enabled !== enabled ? "没有可用计划，仍为停用" : enabled ? "已恢复" : "已暂停" });
    } catch (error) {
      results.push({ id, success: false, code: error instanceof AppError ? error.code : "INTERNAL",
        message: error instanceof AppError ? error.message : "操作失败" });
    }
  }
  return ok(results);
});
