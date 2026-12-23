"use client";

import { useConfirm } from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { useToast } from "@/components/ui/toast";
import { ApiClientError, api } from "@/lib/api-client";
import { useAuth } from "@/lib/auth-context";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { TaskHistory } from "./history";

interface TaskDetail {
  id: string;
  name: string;
  cron: string | null;
  scheduleIntervalSeconds: number | null;
  runAt: string | null;
  timezone: string;
  retryDelayMs: number | null;
  overlapPolicy: string;
  endsAt: string | null;
  maxRuns: number | null;
  consumedRuns: number;
  claimedBy: string | null;
  claimedUntil: string | null;
  startsAt: string | null;
  skipHolidays: boolean;
  holidayPolicy: string;
  taskType: "http" | "noop";
  payload: Record<string, unknown>;
  enabled: boolean;
  /** 停用原因（写时定夺，持久化）：manual 手动 / run_once_done 单次跑完 / ends_at 到截止 / max_runs 到次数 / no_future_schedule 无未来计划 / unknown 历史未知；启用中为 null */
  disabledReason: string | null;
  disabledAt: string | null;
  disabledBy: string | null;
  maxAttempts: number;
  timeoutMs: number;
  callbackTimeoutMs: number | null;
  recipients: string[];
  notifyOn: string[];
  webhookUrl: string | null;
  systemUserId?: string | null;
  nextRunAt: string | null;
  /** 服务端测算的下一次运行（列表接口为 null；测算失败也为 null，此时回退 nextRunAt）。 */
  upcoming: {
    scheduledAt: string | null;
    holidayAdjusted: boolean;
    stoppedReason: string | null;
  } | null;
  version: number;
  writable: boolean;
}

interface Execution {
  logicalRunId?: string;
  attempts?: Execution[];
  claimWorker?: string | null;
  taskVersion?: number | null;
  callbackJobId?: string | null;
  hardDeadlineAt?: string | null;
  id: string;
  status: string;
  attempt: number;
  scheduledAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  durationMs: number | null;
  trigger: string;
  error: Record<string, unknown> | null;
  emailStatus: string | null;
}

const STATUS_TONE: Record<string, "ok" | "info" | "bad" | "warn" | "neutral"> = {
  succeeded: "ok",
  pending: "info",
  running: "info",
  waiting_callback: "info",
  failed: "bad",
  timeout: "warn",
  dead: "bad",
  interrupted: "warn",
  skipped: "neutral",
};

/** 邮件投递状态展示口径（按 runId 关联 email_log；null=该 run 无 outbox 行=未发送）。 */
const EMAIL_STATUS: Record<string, { label: string; tone: "ok" | "info" | "bad" | "warn" }> = {
  sent: { label: "已发送", tone: "ok" },
  in_progress: { label: "发送中", tone: "info" },
  pending: { label: "待发送", tone: "info" },
  failed: { label: "重试中", tone: "warn" },
  dead: { label: "未送达", tone: "bad" },
};

function overlapLabel(policy: string): string {
  return policy === "queue" ? "排队" : policy === "run" ? "允许并行" : "跳过";
}

/** 持久化停用原因中文（优先于 upcoming 推断）。 */
function stopReasonLabel(reason: string | null): string | null {
  switch (reason) {
    case "manual":
      return "手动停止";
    case "run_once_done":
      return "仅执行一次，已自动停止";
    case "missed":
      return "已明确丢弃漏触发执行";
    case "ends_at":
      return "已到截止时间";
    case "max_runs":
      return "已达最大执行次数";
    case "no_future_schedule":
      return "无未来计划";
    case "unknown":
      return "原因未知（历史数据）";
    default:
      return null;
  }
}

export default function TaskDetailPage() {
  const params = useParams<{ id: string }>();
  const id = params.id;
  const router = useRouter();
  const { isAuthed } = useAuth();

  const [task, setTask] = useState<TaskDetail | null>(null);
  const [executions, setExecutions] = useState<Execution[]>([]);
  const [historyPage, setHistoryPage] = useState(1);
  const [more, setMore] = useState(false);
  const [focused, setFocused] = useState(false);
  const [name, setName] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { toast } = useToast();
  const confirm = useConfirm();

  const load = useCallback(async () => {
    setError(null);
    try {
      const { data } = await api.get<TaskDetail>(`/api/v1/tasks/${id}`);
      setTask(data);
      setName(data.name);
      setEnabled(data.enabled);
      if (data.writable && isAuthed) {
        const query = new URLSearchParams({ page: String(historyPage) });
        const executionId = new URLSearchParams(window.location.search).get("executionId");
        if (executionId) query.set("executionId", executionId);
        const ex = await api.get<{ items: Execution[]; more: boolean }>(`/api/v1/tasks/${id}/runs?${query}`);
        setExecutions(ex.data.items);
        setFocused(!!executionId);
        setMore(ex.data.more);
      } else {
        const ex = await api.get<Execution[]>(`/api/v1/tasks/${id}/executions?pageSize=20`);
        setExecutions(ex.data);
        setMore(false);
      }
    } catch (err) {
      setError(err instanceof ApiClientError ? `${err.status} ${err.message}` : String(err));
    }
  }, [id, isAuthed, historyPage]);

  useEffect(() => {
    load();
  }, [load]);

  const save = async () => {
    if (!task) return;
    setBusy(true);
    setError(null);
    try {
      const updated = await api.patch<TaskDetail>(`/api/v1/tasks/${id}`, {
        name,
        enabled,
        version: task.version,
      });
      setTask(updated.data);
      setEnabled(updated.data.enabled);
      const stayedDisabled = enabled && !updated.data.enabled;
      toast(
        stayedDisabled ? "没有可用的未来执行时间，任务保持停用" : `已保存（version → ${updated.data.version}）`,
        stayedDisabled ? "info" : "success",
      );
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 409) {
        setError("版本冲突：任务已被其他人修改，请刷新后重试");
      } else {
        setError(err instanceof ApiClientError ? err.message : String(err));
      }
    } finally {
      setBusy(false);
    }
  };

  const runNow = async () => {
    try {
      const res = await api.post<{ executionId: string }>(`/api/v1/tasks/${id}/run-now`);
      toast(`已触发运行 ${res.data.executionId}`, "info");
      load();
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : String(err));
    }
  };

  const cancelPending = async () => {
    const approved = await confirm({ title: "取消此任务的待执行记录？", description: "取消尚未开跑的记录。在途执行会继续；后续定时触发仍按启用状态运行。", confirmText: "取消待执行", tone: "primary" });
    if (!approved) return;
    try {
      const response = await api.post<{ cancelled: number }>(`/api/v1/tasks/${id}/cancel-pending`);
      toast(`已取消 ${response.data.cancelled} 条待执行记录`, "info");
      await load();
    } catch (err) { setError(err instanceof ApiClientError ? err.message : String(err)); }
  };

  const resolveInterrupted = async (executionId: string, status: "succeeded" | "failed") => {
    const approved = await confirm({ title: `已核验下游结果为${status === "succeeded" ? "成功" : "失败"}？`, description: "仅在已查看下游实际结果后确认。本操作保留核验记录，不重发请求或业务通知。", confirmText: "确认核验结果", tone: "primary" });
    if (!approved) return;
    try {
      await api.post(`/api/v1/executions/${executionId}/resolve`, { status, note: "操作者已在下游核验并确认实际结果" });
      toast("核验结果已记录", "success");
      await load();
    } catch (err) { setError(err instanceof ApiClientError ? err.message : String(err)); }
  };

  /** 配额复活：清零 + 重启用一次 PATCH 原子提交（version 锁防并发覆盖）。 */
  const reviveQuota = async () => {
    if (!task) return;
    const ok = await confirm({
      title: `重置「${task.name}」的执行配额并重新启用？`,
      description: `当前已用 ${task.consumedRuns ?? 0} / 上限 ${task.maxRuns}，重置后从 0 重新计数，该操作记审计日志。`,
      confirmText: "重置并启用",
      tone: "primary",
    });
    if (!ok) return;
    try {
      const updated = await api.patch<TaskDetail>(`/api/v1/tasks/${id}`, {
        resetConsumedRuns: true,
        enabled: true,
        version: task.version,
      });
      setTask(updated.data);
      setEnabled(updated.data.enabled);
      toast("配额已重置并重新启用", "success");
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 409) {
        setError("版本冲突：任务已被其他人修改，请刷新后重试");
      } else {
        setError(err instanceof ApiClientError ? err.message : String(err));
      }
    }
  };

  const remove = async () => {
    const ok = await confirm({
      title: `删除任务「${task?.name}」？`,
      description: "删除后不可恢复，执行记录与 webhook 投递将一并移除。",
      confirmText: "确认删除",
      tone: "bad",
    });
    if (!ok) return;
    try {
      await api.del(`/api/v1/tasks/${id}`);
      toast("已删除任务", "success");
      router.push("/tasks");
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : String(err));
    }
  };

  if (!task) {
    return error ? (
      <div
        role="alert"
        className="rounded-md border border-bad/40 bg-bad-soft px-3 py-2 text-[13px] text-bad"
      >
        {error}
      </div>
    ) : (
      <Spinner />
    );
  }

  const scheduleText = task.runAt
    ? `仅一次 ${new Date(task.runAt).toLocaleString()}`
    : (task.cron ?? (task.scheduleIntervalSeconds ? `每 ${task.scheduleIntervalSeconds} 秒` : "—"));
  // 服务端测算优先（含节假日/起止/配额），失败或缺失回退存储值；已结束则附原因
  // 持久化停用原因优先（写时定夺），upcoming 推断仅作回退
  const persistedStop = stopReasonLabel(task.disabledReason);
  const stoppedSuffix = persistedStop
    ? `（${persistedStop}）`
    : task.upcoming && !task.upcoming.scheduledAt && task.upcoming.stoppedReason === "maxRuns"
      ? "（次数已用完）"
      : task.upcoming && !task.upcoming.scheduledAt && task.upcoming.stoppedReason === "endsAt"
        ? "（已过截止）"
        : task.upcoming && !task.upcoming.scheduledAt && task.upcoming.stoppedReason
          ? "（无后续计划）"
          : "";
  const nextRunText = `${
    task.upcoming?.scheduledAt
      ? new Date(task.upcoming.scheduledAt).toLocaleString()
      : task.nextRunAt
        ? new Date(task.nextRunAt).toLocaleString()
        : "—"
  }${stoppedSuffix}`;
  const metaItems: Array<[string, React.ReactNode]> = [
    ["标识", <code key="id">{task.id}</code>],
    ["类型", task.taskType],
    ["计划", <code key="cron">{scheduleText}</code>],
    ...(task.cron ? [["时区", task.timezone] as [string, React.ReactNode]] : []),
    [
      "下次运行",
      <code key="next">
        {nextRunText}
        {task.upcoming?.holidayAdjusted ? (
          <span className="ml-1 text-[11px] text-text-muted">（节假日调整）</span>
        ) : null}
      </code>,
    ],
    ["重试上限", `${task.maxAttempts}（初试之外）`],
    ["重试等待", task.retryDelayMs != null ? `${task.retryDelayMs}ms` : "默认退避"],
    ["重叠策略", overlapLabel(task.overlapPolicy)],
    ["截止", task.endsAt ? new Date(task.endsAt).toLocaleString() : "持续到手动停"],
    ["总次数", task.maxRuns != null ? String(task.maxRuns) : "不限"],
    ["已执行", task.maxRuns != null ? `${task.consumedRuns ?? 0} / ${task.maxRuns}` : String(task.consumedRuns ?? 0)],
    ...(task.claimedBy
      ? [
          [
            "租约",
            `${task.claimedBy}${task.claimedUntil ? ` · 至 ${new Date(task.claimedUntil).toLocaleString()}` : ""}`,
          ] as [string, React.ReactNode],
        ]
      : []),
    ["开始时间", task.startsAt ? new Date(task.startsAt).toLocaleString() : "立即开始"],
    [
      "节假日",
      task.skipHolidays
        ? task.holidayPolicy === "postpone"
          ? "跳过并顺延"
          : "跳过作废"
        : "不跳过",
    ],
    ["超时", `${task.timeoutMs}ms`],
    ["执行方式", task.callbackTimeoutMs ? "异步回调 · 等待 " + task.callbackTimeoutMs / 1000 + " 秒" : "同步"],
    ...(persistedStop
      ? [
          [
            "结束原因",
            `${persistedStop}${task.disabledAt ? ` · ${new Date(task.disabledAt).toLocaleString()}` : ""}${task.disabledBy ? ` · ${task.disabledBy}` : ""}`,
          ] as [string, React.ReactNode],
        ]
      : []),
    ["收件人", task.recipients.join(", ") || "—"],
    ["回调", task.webhookUrl ? <code key="hook">{task.webhookUrl}</code> : "—"],
    ["系统用户", task.systemUserId ? <code key="sys-user">{task.systemUserId}</code> : "—"],
  ];

  return (
    <div>
      <Link href="/tasks" className="text-[13px] text-text-muted hover:text-text">
        ← 任务
      </Link>

      <div className="mt-2 mb-4 flex items-center gap-3">
        <h1 className="text-[22px] leading-tight font-semibold text-text">{task.name}</h1>
        <Badge tone={task.enabled ? "ok" : "warn"}>{task.enabled ? "启用" : "停用"}</Badge>
        {!task.enabled && persistedStop ? <Badge tone="neutral">{persistedStop}</Badge> : null}
        <Badge tone={task.taskType === "http" ? "info" : "neutral"}>{task.taskType}</Badge>
      </div>

      <div className="mb-5 flex flex-wrap gap-x-6 gap-y-1 text-xs text-text-muted">
        {metaItems.map(([k, v]) => (
          <span key={k}>
            <span className="mr-1 text-text-faint">{k}</span>
            {v}
          </span>
        ))}
      </div>

      {error && (
        <div
          role="alert"
          className="mb-4 rounded-md border border-bad/40 bg-bad-soft px-3 py-2 text-[13px] text-bad"
        >
          {error}
        </div>
      )}

      <Card className="mb-6 flex flex-wrap items-end gap-4 p-4">
        <div className="min-w-52 flex-1">
          <Label htmlFor="task-name">名称</Label>
          <Input
            id="task-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            disabled={!task.writable}
            className="mt-1.5"
          />
        </div>
        <div className="flex items-center gap-2 pb-2.5">
          <Switch
            id="enabled-toggle"
            checked={enabled}
            onCheckedChange={setEnabled}
            disabled={!task.writable}
          />
          <Label htmlFor="enabled-toggle" className="cursor-pointer text-[13px]">
            启用
          </Label>
        </div>
        {task.writable ? (
          <div className="flex items-center gap-2 pb-1.5">
            <Button asChild variant="secondary" size="sm">
              <Link href={`/tasks/${task.id}/edit`}>编辑</Link>
            </Button>
            <Button variant="primary" size="sm" onClick={save} disabled={busy}>
              {busy ? "保存中…" : "保存"}
            </Button>
            <Button asChild variant="secondary" size="sm">
              <Link href={`/tasks/${task.id}/emails`}>邮件记录</Link>
            </Button>
            <Button variant="secondary" size="sm" onClick={runNow}>
              立即运行
            </Button>
            <Button variant="secondary" size="sm" onClick={cancelPending}>
              取消待执行
            </Button>
            {!task.enabled && task.maxRuns != null && (task.consumedRuns ?? 0) > 0 ? (
              <Button variant="secondary" size="sm" onClick={reviveQuota}>
                重置配额并启用
              </Button>
            ) : null}
            <Button variant="danger" size="sm" onClick={remove}>
              删除
            </Button>
          </div>
        ) : (
          <span className="pb-2.5 text-[13px] text-text-muted">
            {isAuthed ? "非本租户 · 只读" : "未登录 · 只读"}
          </span>
        )}
      </Card>

      <h2 className="mb-2.5 text-[15px] font-semibold text-text">配置 payload</h2>
      <Card className="mb-6 p-0">
        <pre className="max-h-72 overflow-x-auto rounded-lg bg-surface-sunken p-4 font-mono text-xs leading-relaxed text-text">
          {JSON.stringify(task.payload, null, 2)}
        </pre>
      </Card>

      {task.writable && isAuthed && <TaskHistory id={id} version={task.version} reload={load} />}
      <h2 className="mb-2.5 text-[15px] font-semibold text-text">执行记录</h2>
      {focused && <a href={"/tasks/" + id} className="text-sm text-info">查看全部调度</a>}
      <p className="mb-2 text-[12px] text-text-muted">仅展示近 90 天记录，更早的已归档。</p>
      <Card className="overflow-hidden p-0">
        {executions.length === 0 ? (
          <EmptyState
            title="暂无执行记录"
            hint="点击「立即运行」或等待调度触发"
            className="border-0"
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-[13px]">
              <thead>
                <tr className="border-b border-line text-left text-[11px] tracking-wide text-text-faint">
                  <th className="px-4 py-2 font-medium">状态</th>
                  <th className="px-4 py-2 font-medium">计划时间</th>
                  <th className="px-4 py-2 font-medium">次数</th>
                  <th className="px-4 py-2 font-medium">耗时</th>
                  <th className="px-4 py-2 font-medium">触发</th>
                  <th className="px-4 py-2 font-medium">邮件</th>
                </tr>
              </thead>
              <tbody>
                {executions.map((ex) => (
                  <tr key={ex.id} className="border-b border-line last:border-b-0">
                    <td className="px-4 py-2.5">
                      <Badge tone={STATUS_TONE[ex.status] ?? "neutral"}>{ex.status === "interrupted" ? "已中断，结果未知" : ex.status}</Badge>
                      {ex.status === "interrupted" && task.writable ? (
                        <div className="mt-2 flex gap-2">
                          <Button size="sm" variant="secondary" onClick={() => resolveInterrupted(ex.id, "succeeded")}>核验成功</Button>
                          <Button size="sm" variant="secondary" onClick={() => resolveInterrupted(ex.id, "failed")}>核验失败</Button>
                        </div>
                      ) : null}
                    </td>
                    <td className="px-4 py-2.5 font-mono text-xs text-text-muted">
                      {new Date(ex.scheduledAt).toLocaleString()}
                    </td>
                  <td className="px-4 py-2.5">{ex.attempts ? (
                    <details open={focused || undefined}>
                      <summary className="cursor-pointer text-info">{ex.attempts.length} 次尝试</summary>
                      <div className="mt-2 w-72 space-y-2 break-words text-xs">
                        <code className="break-all">{ex.logicalRunId}</code>
                        {ex.attempts.map(a => <div key={a.id} className="border-t border-line pt-2">
                          <strong>#{a.attempt}　{a.status}</strong>　{a.durationMs == null ? "—" : a.durationMs + " ms"}
                          <p>{a.startedAt ? new Date(a.startedAt).toLocaleString() : "未开跑"} → {a.finishedAt ? new Date(a.finishedAt).toLocaleTimeString() : "—"}</p>
                          <p className="text-text-muted">{a.taskVersion ? "配置 v" + a.taskVersion : "版本未记录"}　{a.claimWorker}</p>
                          {a.callbackJobId && <p>下游任务 {a.callbackJobId}</p>}
                          {a.status === "waiting_callback" && a.hardDeadlineAt && <p>等待回调至 {new Date(a.hardDeadlineAt).toLocaleString()}</p>}
                          {a.error && <p className="text-bad">{String(a.error.message ?? a.error.class ?? "")}</p>}
                        </div>)}
                      </div>
                    </details>
                  ) : ex.attempt}</td>
                    <td className="px-4 py-2.5 font-mono text-xs text-text-muted">
                      {ex.durationMs != null ? `${ex.durationMs}ms` : "—"}
                    </td>
                    <td className="px-4 py-2.5">{ex.trigger}</td>
                    <td className="px-4 py-2.5">
                      {ex.emailStatus && EMAIL_STATUS[ex.emailStatus] ? (
                        <Badge tone={EMAIL_STATUS[ex.emailStatus]!.tone}>
                          {EMAIL_STATUS[ex.emailStatus]!.label}
                        </Badge>
                      ) : (
                        <span className="text-xs text-text-faint">未发送</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      {(more || historyPage > 1) && <div className="mt-3 flex justify-end gap-2">
        <Button disabled={historyPage === 1} onClick={() => setHistoryPage(historyPage - 1)}>上一页</Button>
        <Button disabled={!more} onClick={() => setHistoryPage(historyPage + 1)}>下一页</Button>
      </div>}
    </div>
  );
}
