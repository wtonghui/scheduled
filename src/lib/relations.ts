import type { Prisma } from "@prisma/client";
import { AppError } from "./errors";

// 在调用方的写事务中锁定父行，删除路径按相同顺序加锁。
export async function lockTenant(tx: Prisma.TransactionClient, tenantId: string) {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM tenant WHERE id=${tenantId} FOR UPDATE`;
  if (!rows.length) throw new AppError(404, "NOT_FOUND", "tenant not found");
}

export async function lockToken(tx: Prisma.TransactionClient, tokenId: string, tenantId?: string) {
  const [token] = await tx.$queryRaw<{ tenantId: string }[]>`
    SELECT tenant_id AS tenantId FROM api_token WHERE id=${tokenId} AND revoked_at IS NULL
      AND (expires_at IS NULL OR expires_at > NOW(3)) FOR UPDATE`;
  if (!token || (tenantId !== undefined && token.tenantId !== tenantId)) {
    throw new AppError(404, "NOT_FOUND", "token not found");
  }
}

export async function lockTask(tx: Prisma.TransactionClient, taskId: string, tenantId: string) {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM task WHERE id=${taskId} AND tenant_id=${tenantId} FOR UPDATE`;
  if (!rows.length) throw new AppError(404, "NOT_FOUND", "task not found");
}
