import { prisma } from "@/lib/db";
import { lockToken } from "@/lib/relations";
import { AppError } from "@/lib/errors";
import { Prisma } from "@prisma/client";
import { CreateFieldAliasSchema, type FieldAliasEntry, UpdateFieldAliasSchema } from "./dto";

/**
 * 字段别名服务（token=平台维度，自服务）：所有操作限定当前鉴权 token，
 * 跨 token 命中一律 404（不暴露存在性）。同一 (tokenId, label) 唯一，冲突 409。
 */

/** API 输出形态（JSON 列归一化为 Record）。 */
export interface FieldAliasOutput {
  id: string;
  tokenId: string;
  label: string;
  field: string;
  valueMap: Record<string, string> | null;
  createdAt: Date;
  updatedAt: Date;
}

type FieldAliasRow = {
  id: string;
  tokenId: string;
  label: string;
  field: string;
  valueMap: Prisma.JsonValue | null;
  createdAt: Date;
  updatedAt: Date;
};

function toOutput(row: FieldAliasRow): FieldAliasOutput {
  return {
    id: row.id,
    tokenId: row.tokenId,
    label: row.label,
    field: row.field,
    valueMap:
      row.valueMap != null && typeof row.valueMap === "object"
        ? (row.valueMap as Record<string, string>)
        : null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function parseValidationError(
  scope: string,
  error: { issues: Array<{ path: PropertyKey[]; message: string }> },
): AppError {
  return new AppError(
    400,
    "VALIDATION",
    `invalid ${scope} input`,
    error.issues.map((i) => `${i.path.join(".")}: ${i.message}`),
  );
}

/** 列出当前 token 的全部别名（label 升序）。 */
export async function listAliases(tokenId: string): Promise<FieldAliasOutput[]> {
  const rows = await prisma.fieldAlias.findMany({
    where: { tokenId },
    orderBy: { label: "asc" },
  });
  return rows.map(toOutput);
}

/** 创建别名；同 (token, label) 重复 → 409。 */
export async function createAlias(tokenId: string, input: unknown): Promise<FieldAliasOutput> {
  const parsed = CreateFieldAliasSchema.safeParse(input);
  if (!parsed.success) {
    throw parseValidationError("field alias create", parsed.error);
  }
  const d = parsed.data;
  try {
    const row = await prisma.$transaction(async (tx) => {
      await lockToken(tx, tokenId);
      return tx.fieldAlias.create({
        data: { tokenId, label: d.label, field: d.field, valueMap: d.valueMap ?? Prisma.DbNull },
      });
    });
    return toOutput(row);
  } catch (error) {
    if ((error as { code?: string }).code === "P2002") {
      throw new AppError(
        409,
        "CONFLICT",
        `field alias label "${d.label}" already exists for this token`,
      );
    }
    throw error;
  }
}

/** 更新别名（限定 tokenId；跨 token/不存在 → 404；label 撞已有 → 409）。 */
export async function updateAlias(
  tokenId: string,
  id: string,
  input: unknown,
): Promise<FieldAliasOutput> {
  const parsed = UpdateFieldAliasSchema.safeParse(input);
  if (!parsed.success) {
    throw parseValidationError("field alias update", parsed.error);
  }
  const d = parsed.data;
  // where 带 tokenId：跨 token 命中 0 行 → 404（不暴露他人别名存在性）
  const changed = await prisma.fieldAlias
    .updateMany({
      where: { id, tokenId },
      data: {
        ...(d.label !== undefined ? { label: d.label } : {}),
        ...(d.field !== undefined ? { field: d.field } : {}),
        ...(d.valueMap !== undefined ? { valueMap: d.valueMap ?? Prisma.DbNull } : {}),
      },
    })
    .catch((error: unknown) => {
      if ((error as { code?: string }).code === "P2002") {
        throw new AppError(409, "CONFLICT", "field alias label already exists for this token");
      }
      throw error;
    });
  if (changed.count === 0) {
    throw new AppError(404, "NOT_FOUND", "field alias not found");
  }
  const row = await prisma.fieldAlias.findUnique({ where: { id } });
  if (!row) {
    throw new AppError(404, "NOT_FOUND", "field alias not found");
  }
  return toOutput(row);
}

/** 删除别名（限定 tokenId；跨 token/不存在 → 404）。 */
export async function deleteAlias(tokenId: string, id: string): Promise<void> {
  const deleted = await prisma.fieldAlias.deleteMany({ where: { id, tokenId } });
  if (deleted.count === 0) {
    throw new AppError(404, "NOT_FOUND", "field alias not found");
  }
}

/**
 * 批量加载多平台的别名（worker 领取 READ 阶段用，claim 前一次性冻结来源）。
 * 返回 tokenId → 归一化条目数组；无别名的 token 不在 map 中（调用方 ?? []）。
 */
export async function loadFieldAliasesForTokens(
  tokenIds: string[],
  db: Pick<Prisma.TransactionClient, "fieldAlias"> = prisma,
): Promise<Map<string, FieldAliasEntry[]>> {
  const map = new Map<string, FieldAliasEntry[]>();
  if (tokenIds.length === 0) {
    return map;
  }
  const rows = await db.fieldAlias.findMany({
    where: { tokenId: { in: tokenIds } },
    select: { tokenId: true, label: true, field: true, valueMap: true },
    // label 排序：快照数组顺序确定（同 label 同 token 不可能，顺序即稳定）
    orderBy: [{ label: "asc" }, { field: "asc" }],
  });
  for (const row of rows) {
    const list = map.get(row.tokenId) ?? [];
    list.push({
      label: row.label,
      field: row.field,
      valueMap:
        row.valueMap != null && typeof row.valueMap === "object"
          ? (row.valueMap as Record<string, string>)
          : null,
    });
    map.set(row.tokenId, list);
  }
  return map;
}
