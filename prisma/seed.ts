import "dotenv/config";
import { prisma } from "../src/lib/db";
import { logger } from "../src/lib/logger";
import { seedFieldAliases } from "../src/modules/field-alias/seed";
import { ensureBootstrap } from "../src/modules/tenant/service";

/**
 * 种子（quickstart.md §1）：
 * 引导 default 租户 + 默认管理 token（APP_BOOTSTRAP_TOKEN 哈希，幂等），
 * 并按 api_token.id 为现有 token 幂等补齐标准字段别名（无需明文 token）。
 * 不插入任何示例/冒烟任务（任务由用户通过 API/控制台创建）。
 */
async function seed(): Promise<void> {
  await ensureBootstrap();
  const aliases = await seedFieldAliases();
  logger.info(
    { tokens: aliases.tokens, created: aliases.created, skipped: aliases.skipped },
    "seed: done (default tenant + bootstrap token + standard field aliases ensured, no task inserted)",
  );
}

seed()
  .catch((error) => {
    logger.error({ err: error }, "seed failed");
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
