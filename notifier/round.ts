import { config } from "../src/lib/config";
import { prisma } from "../src/lib/db";
import { logger } from "../src/lib/logger";
import { outboxDead, outboxFailed, outboxPending, outboxPendingByTenant } from "../src/lib/metrics";
import { runEmailRelayOnce } from "./email";
import { runWebhookRelayOnce } from "./webhook";

export async function runNotifierRound() {
  const results = await Promise.allSettled([
    runEmailRelayOnce(config.RELAY_BATCH_SIZE),
    runWebhookRelayOnce(config.RELAY_BATCH_SIZE),
    refreshOutboxGauge(),
  ]);
  for (const [i, result] of results.entries()) {
    if (result.status === "rejected") {
      logger.error({ err: result.reason, channel: ["email", "webhook", "metrics"][i] }, "notifier cycle failed");
    }
  }
}

/** 输出 outbox 待投递水位（中继通道内刷新）：pending=待投+在途，failed=等重试，dead=需手工 redrive。 */
const knownOutboxTenants = new Set<string>();
async function refreshOutboxGauge(): Promise<void> {
  try {
    const [emailGroups, webhookGroups, emailByTenant, webhookByTenant] = await Promise.all([
      prisma.emailLog.groupBy({ by: ["status"], _count: { status: true } }),
      prisma.webhookDelivery.groupBy({ by: ["status"], _count: { status: true } }),
      prisma.emailLog.groupBy({ by: ["tenantId", "status"], _count: { _all: true } }),
      prisma.webhookDelivery.groupBy({ by: ["tenantId", "status"], _count: { _all: true } }),
    ]);
    const sum = (groups: Array<{ status: string; _count: { status: number } }>, keys: string[]) =>
      groups.filter((g) => keys.includes(g.status)).reduce((acc, g) => acc + g._count.status, 0);
    outboxPending.set(
      sum(emailGroups, ["pending", "in_progress"]) + sum(webhookGroups, ["pending", "in_progress"]),
    );
    outboxFailed.set(sum(emailGroups, ["failed"]) + sum(webhookGroups, ["failed"]));
    outboxDead.set(sum(emailGroups, ["dead"]) + sum(webhookGroups, ["dead"]));
    // 分租户水位（公平 skew 信号，P1-3）：只留有积压的租户，排空的删 label 防残留
    const seen = new Set<string>();
    const pendingByTenant = new Map<string, number>();
    for (const g of [...emailByTenant, ...webhookByTenant]) {
      if (g.status === "pending" || g.status === "in_progress") {
        pendingByTenant.set(g.tenantId, (pendingByTenant.get(g.tenantId) ?? 0) + g._count._all);
      }
    }
    for (const [tenant, value] of pendingByTenant) {
      outboxPendingByTenant.set({ tenant }, value);
      seen.add(tenant);
      knownOutboxTenants.add(tenant);
    }
    for (const tenant of knownOutboxTenants) {
      if (!seen.has(tenant)) {
        outboxPendingByTenant.remove(tenant);
        knownOutboxTenants.delete(tenant);
      }
    }
  } catch {
    // 指标刷新失败不中断
  }
}
