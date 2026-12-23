import { Prisma } from "@prisma/client";
import { prisma } from "../src/lib/db";

const tables = { email: Prisma.sql`email_log`, webhook: Prisma.sql`webhook_delivery` };
type Channel = keyof typeof tables;

// relationMode=prisma 的 updateMany 可能先查主键再更新，领取与结算条件必须在写入时生效。
export function claimDelivery(channel: Channel, id: bigint, deadline: Date, staleBefore: Date) {
  return prisma.$executeRaw`UPDATE ${tables[channel]}
    SET status='in_progress', next_retry_at=${deadline}, updated_at=NOW(3)
    WHERE id=${id} AND (
      (status='pending' AND (next_retry_at IS NULL OR next_retry_at<=NOW(3)))
      OR (status IN ('failed','in_progress') AND next_retry_at<=NOW(3))
      OR (status='in_progress' AND next_retry_at IS NULL AND updated_at<${staleBefore})
    )`;
}

export function settleDelivery(channel: Channel, id: bigint, deadline: Date, fields: Prisma.Sql) {
  return prisma.$executeRaw`UPDATE ${tables[channel]}
    SET ${fields}, attempts=attempts+1, updated_at=NOW(3)
    WHERE id=${id} AND status='in_progress' AND next_retry_at=${deadline}`;
}
