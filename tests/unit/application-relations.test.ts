import { beforeEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => {
  const tx = {
    $queryRawUnsafe: vi.fn(), $queryRaw: vi.fn(), $executeRawUnsafe: vi.fn(),
    task: { findFirst: vi.fn(), deleteMany: vi.fn() },
    taskExecution: { findFirst: vi.fn(), findMany: vi.fn(), deleteMany: vi.fn(), create: vi.fn() },
    emailLog: { deleteMany: vi.fn() }, webhookDelivery: { deleteMany: vi.fn() },
  };
  return { tx, prisma: { $transaction: vi.fn() } };
});
vi.mock("../../src/lib/db", () => ({ prisma: mocks.prisma }));
import { remove } from "../../src/modules/task/service";
import { registerExecutor } from "../../src/modules/execution/registry";
import { runTaskWithScheduledAt } from "../../src/modules/execution/service";

beforeEach(() => {
  vi.resetAllMocks();
  mocks.prisma.$transaction.mockImplementation((fn) => fn(mocks.tx));
  mocks.tx.$queryRawUnsafe.mockResolvedValue([{ id: "task-1" }]);
  mocks.tx.task.findFirst.mockResolvedValue({ claimedUntil: null });
  mocks.tx.taskExecution.findFirst.mockResolvedValue(null);
  mocks.tx.taskExecution.findMany.mockResolvedValue([{ id: "execution-1" }]);
  mocks.tx.task.deleteMany.mockResolvedValue({ count: 1 });
});

it("deletes execution children explicitly before deleting a task without relying on DB cascade", async () => {
  await remove("tenant-1", "task-1");
  expect(mocks.tx.taskExecution.deleteMany).toHaveBeenCalledWith({ where: { taskId: "task-1" } });
  expect(mocks.tx.taskExecution.deleteMany.mock.invocationCallOrder[0]).toBeLessThan(mocks.tx.task.deleteMany.mock.invocationCallOrder[0]);
  expect(mocks.tx.emailLog.deleteMany.mock.invocationCallOrder[0]).toBeLessThan(mocks.tx.taskExecution.deleteMany.mock.invocationCallOrder[0]);
  expect(mocks.tx.$queryRawUnsafe).toHaveBeenCalledWith(expect.stringMatching(/task_execution.*FOR UPDATE/i), "task-1");
});

it("refuses to create a manual execution whose task has been deleted", async () => {
  const executor = vi.fn();
  registerExecutor("noop", executor);
  mocks.tx.$queryRaw.mockResolvedValue([]);
  mocks.tx.taskExecution.create.mockRejectedValue(new Error("unexpected insert of orphan execution"));
  await expect(runTaskWithScheduledAt({ id: "missing", taskType: "noop", payload: {}, payloadSecrets: null,
    timeoutMs: 1000, maxAttempts: 0, tenantId: "tenant-1", taskName: "deleted",
    recipients: [], notifyOn: [], webhookUrl: null, webhookSecret: null }, new Date(), "manual")).rejects.toThrow(/task.*not found/i);
  expect(mocks.tx.taskExecution.create).not.toHaveBeenCalled();
  expect(executor).not.toHaveBeenCalled();
});
