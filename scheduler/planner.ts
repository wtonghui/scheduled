import { adjustForHolidays, type HolidayPolicy } from "../src/lib/holiday";
import { computeNextRun } from "../src/lib/cron";
import type { DueRow } from "./due-task";
import { config } from "../src/lib/config";

/**
 * 自动停用原因（写时定夺，与 TaskStopReason 枚举同值）：
 * run_once_done 单次跑完 / ends_at 到截止 / max_runs 到次数 / no_future_schedule 无未来计划 / missed 单次漏执行。
 * 优先级与 planDueRow 一致：先 maxRuns 再 endsAt（共存时谁先命中记谁）。
 */
export type AutoStopReason =
  | "run_once_done"
  | "ends_at"
  | "max_runs"
  | "no_future_schedule"
  | "missed";

/** 假日调整（skipHolidays=false 直接返回原值，零开销；失败 fail-open 在 holiday 模块内）。 */
export async function applyTaskHolidays(
  next: Date | null,
  row: {
    cron: string | null;
    scheduleIntervalSeconds: number | null;
    timezone: string;
    skipHolidays: boolean;
    holidayPolicy: string;
  },
): Promise<Date | null> {
  if (!next || !row.skipHolidays) {
    return next;
  }
  const schedule = { cron: row.cron, scheduleIntervalSeconds: row.scheduleIntervalSeconds };
  return adjustForHolidays({
    candidate: next,
    policy: (row.holidayPolicy as HolidayPolicy) ?? "drop",
    timezone: row.timezone,
    nextAfter: (d) => computeNextRun(schedule, d, row.timezone),
  });
}

export interface DuePlan {
  row: DueRow;
  tick: Date;
  advanceTo: Date | null;
  action: "claim" | "disable" | "misfire";
  replay?: Date[];
  /** 停用原因：disable 必有；claim/skip 仅 advanceTo==null 时有。 */
  stopReason: AutoStopReason | null;
}

/**
 * 自动停用原因判定（纯函数，供 claim/对账共用）：
 * advanceTo 非空 → 任务继续，无原因；为空 → 按 maxRuns → endsAt → runAt → 无未来计划判定。
 */
export function resolveAutoStopReason(
  row: {
    runAt: Date | null;
    endsAt: Date | null;
    maxRuns: number | bigint | null;
    consumedRuns: number | bigint;
  },
  tick: Date,
  rawNext: Date | null,
  advanceTo: Date | null,
): AutoStopReason | null {
  if (advanceTo) {
    return null;
  }
  if (row.maxRuns != null && Number(row.consumedRuns ?? 0) >= Number(row.maxRuns)) {
    return "max_runs";
  }
  if (row.endsAt && tick.getTime() > row.endsAt.getTime()) {
    return "ends_at";
  }
  // 下次已超截止（tick 仍在窗口内，本轮跑完即止）
  if (row.endsAt && rawNext && rawNext.getTime() > row.endsAt.getTime()) {
    return "ends_at";
  }
  if (row.runAt) {
    return "run_once_done";
  }
  return "no_future_schedule";
}

/**
 * 推进计算（READ 阶段，无事务）：配额读 consumedRuns 列（建议性预检，省掉无用 holiday 调用），
 * 写阶段谓词裁决。先假日调整再判结束规则（被顺延/跳过的 tick 不占配额，超 endsAt 才停）。
 */
export async function planDueRow(row: DueRow, now: Date): Promise<DuePlan> {
  const tick = new Date(row.nextRunAt);
  // maxRuns 计已执行次数：用尽则本轮不跑（跑了就超配额）
  if (row.maxRuns != null && Number(row.consumedRuns ?? 0) >= Number(row.maxRuns)) {
    return { row, tick, advanceTo: null, action: "disable", stopReason: "max_runs" };
  }
  // endsAt 按本轮 tick 判定；窗口内的 tick 还需满足领取宽限期才能执行。
  if (row.endsAt && tick.getTime() > row.endsAt.getTime()) {
    return { row, tick, advanceTo: null, action: "disable", stopReason: "ends_at" };
  }
  const rawNext = computeNextRun(
    { cron: row.cron, scheduleIntervalSeconds: row.scheduleIntervalSeconds },
    now,
    row.timezone,
  );
  // next==null 不拦宽限期内的执行；过时计划则跳过，一次性任务记 missed。
  const next = await applyTaskHolidays(rawNext, row);
  const advanceTo = next && row.endsAt && next.getTime() > row.endsAt.getTime() ? null : next;
  if (now.getTime() - tick.getTime() > Number(row.misfireGraceMs ?? config.WORKER_MISFIRE_GRACE_MS)) {
    const replay = await replayTicks(row, tick, now);
    return {
      row,
      tick,
      advanceTo,
      action: "misfire",
      replay,
      stopReason: advanceTo
        ? null
        : row.runAt
          ? replay.length && row.misfirePolicy !== "manual" ? "run_once_done" : "missed"
          : row.endsAt && next
            ? "ends_at"
            : "no_future_schedule",
    };
  }
  return {
    row,
    tick,
    advanceTo,
    action: "claim",
    stopReason: resolveAutoStopReason(row, tick, next, advanceTo),
  };
}

/** 限制补跑窗口和条数。跳至窗口起点再迭代，避免按秒遍历整个停机区间。 */
async function replayTicks(row: DueRow, tick: Date, now: Date) {
  if (row.misfirePolicy === "skip") return [];
  if (row.misfirePolicy !== "catch_up") return [tick];
  const from = now.getTime() - 86400000;
  const limit = Math.min(10, row.maxRuns == null ? 10 : Number(row.maxRuns) - Number(row.consumedRuns));
  let current: Date | null = tick;
  if (tick.getTime() < from) {
    const step = Number(row.scheduleIntervalSeconds) * 1000;
    const first = step ? new Date(tick.getTime() + Math.ceil((from - tick.getTime()) / step) * step)
      : computeNextRun(row, new Date(from), row.timezone, { inclusiveFrom: true });
    current = await applyTaskHolidays(first, row);
  }
  const result: Date[] = [];
  while (current && current <= now && (!row.endsAt || current <= row.endsAt) && result.length < limit) {
    result.push(current);
    if (result.length === limit) break;
    current = await applyTaskHolidays(computeNextRun(row, current, row.timezone), row);
  }
  return result;
}
