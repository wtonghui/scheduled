import { expect, it } from "vitest";
import { startMetricsServer } from "../../src/lib/metrics-server";
import { taskRunsTotal } from "../../src/lib/metrics";

it("exposes the worker registry in its own HTTP process endpoint", async () => {
  const server = await startMetricsServer(0, "127.0.0.1");
  try {
    taskRunsTotal.inc({ status: "interrupted" });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no TCP address");
    const response = await fetch(`http://127.0.0.1:${address.port}/metrics`);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('scheduled_task_runs_total{status="interrupted"} 1');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
