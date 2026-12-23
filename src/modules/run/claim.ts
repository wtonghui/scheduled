import type { RunTaskDefinition } from "./snapshot";

export type ClaimItem =
  | {
      kind: "scheduled";
      task: RunTaskDefinition;
      scheduledAt: Date;
      executionId?: string;
      claimToken?: string;
    }
  | {
      kind: "manual";
      runId?: string;
      enqueuedAt?: Date;
      task: RunTaskDefinition;
      scheduledAt: Date;
      executionId: string;
      claimToken?: string;
      /** 执行行 trigger：manual=带外调用（不碰 task 租约）；queued=调度家族（拿租约续租） */
      trigger: "manual" | "queued" | "scheduled";
    };
