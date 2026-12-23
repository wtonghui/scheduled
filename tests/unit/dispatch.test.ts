import { expect, it, vi } from "vitest";
import { createDispatcher } from "../../worker/dispatcher";

it("waits for an in-flight claim during shutdown and releases it instead of submitting", async () => {
  let resolveClaim!: (items: string[]) => void;
  const claim = vi.fn(() => new Promise<string[]>((resolve) => { resolveClaim = resolve; }));
  const submit = vi.fn(); const release = vi.fn(async () => {});
  const dispatcher = createDispatcher(claim, submit, release);
  const round = dispatcher.run(1);
  const stop = dispatcher.stop();
  resolveClaim(["pending-execution"]);
  await Promise.all([round, stop]);
  expect(submit).not.toHaveBeenCalled();
  expect(release).toHaveBeenCalledWith(["pending-execution"]);
});
