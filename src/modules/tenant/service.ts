import { prisma } from "@/lib/db";
import { hashToken } from "@/modules/auth/tokens";
import { config } from "@/lib/config";
import { logger } from "@/lib/logger";
import { lockTenant } from "@/lib/relations";

/**
 * Tenant 服务：多租户隔离（FR-015）。
 * - ensureBootstrap：表空时创建首个租户 + 首个管理 token（APP_BOOTSTRAP_TOKEN 哈希）。
 * - 所有资源查询按 tenant_id 过滤，跨租户 404。
 */

export async function ensureBootstrap(): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const existing = await tx.tenant.findFirst({ orderBy: { createdAt: "asc" } });
    if (existing && await tx.apiToken.count()) return;
    const tenant = existing ?? await tx.tenant.create({ data: { name: "default" } });
    await lockTenant(tx, tenant.id);
    await tx.apiToken.create({
      data: {
        tokenHash: hashToken(config.APP_BOOTSTRAP_TOKEN),
        prefix: config.APP_BOOTSTRAP_TOKEN.slice(0, 8),
        lastFour: config.APP_BOOTSTRAP_TOKEN.slice(-4),
        name: "bootstrap",
        scopes: ["tokens:manage"],
        tenantId: tenant.id,
      },
    });
    logger.info("tenant bootstrap: created bootstrap token");
  });
}
