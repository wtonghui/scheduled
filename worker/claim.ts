import { logger } from "../src/lib/logger";
import { claimReadyRuns } from "../src/modules/run/queue";
import { claimDueItems } from "./legacy-claim";

/** 两条迁移路径轮转，单槽 Worker 也定期优先处理手动及恢复请求。 */
export function createWorkerClaim(workerId: string, leaseSeconds: number, batchSize: number) {
  let round = 0;
  let afterTenant = "";
  return async (capacity: number) => {
    const limit = Math.min(batchSize, capacity);
    const preferPending = (round & 2) === 0;
    const queued = async (n: number) => {
      const items = await claimReadyRuns(workerId, leaseSeconds, n, preferPending, afterTenant);
      if (items.length) afterTenant = items[items.length - 1]!.task.tenantId;
      return items;
    };
    const legacy = (n: number) => claimDueItems(workerId, leaseSeconds, n, undefined, preferPending);
    const [first, second] = round++ % 2 === 0 ? [queued, legacy] as const : [legacy, queued] as const;
    const items = await first(limit);
    if (items.length < limit) {
      try { items.push(...await second(limit - items.length)); }
      catch (error) {
        if (!items.length) throw error;
        logger.warn({ err: error }, "secondary queue poll failed");
      }
    }
    return items;
  };
}
