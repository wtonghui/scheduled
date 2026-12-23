import { prisma } from "@/lib/db";
import { Prisma } from "@prisma/client";
import { type FieldAliasSeedEntry, STANDARD_FIELD_ALIASES } from "./defaults";

export interface SeedFieldAliasesOptions {
  /** 只处理指定 token；缺省扫描 api_token 全表。 */
  tokenId?: string;
  aliases?: readonly FieldAliasSeedEntry[];
}

export interface SeedFieldAliasesResult {
  tokens: number;
  created: number;
  skipped: number;
}

/**
 * 按 api_token.id 幂等补齐字段别名，不依赖明文 token（库里本来就只存哈希）。
 * 已有 label（含平台自定义值）保留不动；响应式启动 seed 与手动脚本共用。
 */
export async function seedFieldAliases(
  options: SeedFieldAliasesOptions = {},
): Promise<SeedFieldAliasesResult> {
  const aliases = options.aliases ?? STANDARD_FIELD_ALIASES;
  if (aliases.length === 0) {
    return { tokens: 0, created: 0, skipped: 0 };
  }
  const tokens = await prisma.apiToken.findMany({
    where: options.tokenId ? { id: options.tokenId } : undefined,
    select: { id: true },
    orderBy: { id: "asc" },
  });
  let created = 0;
  let skipped = 0;
  for (const { id: tokenId } of tokens) {
    const result = await prisma.$transaction(async (tx) => {
      // 与 createAlias 保持相同锁顺序，避免并发写入同 label 撞唯一索引。
      const locked = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM api_token WHERE id=${tokenId} FOR UPDATE`;
      if (!locked.length) {
        return { created: 0, skipped: 0 };
      }
      const existing = new Set(
        (
          await tx.fieldAlias.findMany({
            where: { tokenId },
            select: { label: true },
          })
        ).map((row) => row.label),
      );
      const missing = aliases.filter((alias) => !existing.has(alias.label));
      if (missing.length) {
        await tx.fieldAlias.createMany({
          data: missing.map((alias) => ({
            tokenId,
            label: alias.label,
            field: alias.field,
            valueMap:
              alias.valueMap == null ? Prisma.DbNull : (alias.valueMap as Prisma.InputJsonValue),
          })),
        });
      }
      return { created: missing.length, skipped: aliases.length - missing.length };
    });
    created += result.created;
    skipped += result.skipped;
  }
  return { tokens: tokens.length, created, skipped };
}
