"use client";

import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { PageHeader } from "@/components/ui/page-header";
import { api } from "@/lib/api-client";
import { useAuth } from "@/lib/auth-context";
import type { Dashboard } from "@/modules/operations/dashboard";
import Link from "next/link";
import { useEffect, useState } from "react";
import TasksPage from "./tasks/page";

const time = (iso: string) => new Date(iso).toLocaleTimeString("zh-CN", { timeZone: "Asia/Shanghai" });
const ms = (n: number | null) => n == null ? "—" : n < 1000 ? n + " ms" : (n / 1000).toFixed(2) + " s";

function Chart({ title, values, start, step }: {
  title: string; values: Dashboard["series"]; start: number; step: number;
}) {
  const max = Math.max(1, ...values.map(v => v.runs));
  return <Card className="p-4">
    <h2 className="font-semibold">{title}</h2>
    <div className="mt-4 flex h-36 items-end gap-1 border-b border-line">
      {values.map(({ runs, failed }, i) => {
        const label = time(new Date(start + step * i).toISOString()).slice(0, 5);
        const detail = label + " 起 · " + runs + " 次" + (failed ? " · 异常 " + failed : "");
        return <div key={label} title={detail} aria-label={detail} className="flex h-full min-w-0 flex-1 flex-col justify-end">
          <span className="truncate text-center text-[10px] text-text-muted">{runs || ""}</span>
          <div className="rounded-t-sm bg-info" style={{ height: 82 * (runs - failed) / max + "%" }} />
          <div className="bg-bad" style={{ height: 82 * failed / max + "%" }} />
        </div>;
      })}
    </div>
    <div className="mt-2 flex justify-between text-xs text-text-muted">
      <span>{time(new Date(start).toISOString()).slice(0,5)}</span>
      <span>{step === 3600000 ? "每小时 · 红色为失败或结果未知" : "每 5 分钟 · 每个任务只计下一次"}</span>
      <span>{time(new Date(start + step * values.length).toISOString()).slice(0,5)}</span>
    </div>
  </Card>;
}

function Ranking({ rows, slow = false }: { rows: Dashboard["failures"]; slow?: boolean }) {
  return <Card className="p-4">
    <h2 className="mb-2 font-semibold">{slow ? "耗时前十 · 含重试等待" : "最近失败与结果未知"}</h2>
    {!rows.length && <p className="text-sm text-text-muted">近 24 小时暂无记录</p>}
    {rows.map(r => <Link key={r.id} href={"/tasks/" + r.taskId + "?executionId=" + encodeURIComponent(r.id)}
      className="flex items-center gap-3 border-t border-line py-2 text-sm hover:text-info">
      <span className="text-xs text-text-muted">{time(r.started)}</span>
      <span className="flex-1 truncate">{r.name}</span>
      {slow ? ms(r.elapsed) : <span className="text-bad">{r.status}</span>}
    </Link>)}
  </Card>;
}

function Overview() {
  const [data, setData] = useState<Dashboard>();
  const [error, setError] = useState("");
  const [revision, refresh] = useState(0);
  useEffect(() => {
    let active = true;
    setError("");
    api.get<Dashboard>("/api/v1/dashboard").then(res => {
      if (active) setData(res.data);
    }).catch(e => { if (active) setError(e.message); });
    return () => { active = false; };
  }, [revision]);
  const now = Date.parse(data?.asOf ?? "");
  return <>
    <PageHeader title="调度监控" subtitle={"当前租户 · 北京时间" + (data ? " · " + time(data.asOf) + " 更新" : "")}
      actions={<Button size="sm" onClick={() => refresh(n => n + 1)}>刷新</Button>} />
    {error && <p role="alert" className="text-bad">{error}</p>}
    {!error && !data && <p>正在统计…</p>}
    {data && <div className="space-y-4 tabular-nums">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
        {[
          ["启用任务", data.enabled], ["今日执行", data.today],
          ["今日成功率", data.success == null ? "—" : (100 * data.success).toFixed(1) + "%"],
          ["今日漏执行", data.missed], ["待处理异常", data.review + data.dead],
        ].map(([label, value]) => <Card key={label} className="p-4">
          <div className="text-xs text-text-muted">{label === "待处理异常" ? <Link className="underline" href="/incidents">{label}</Link> : label}</div>
          <div className="mt-1 text-2xl font-semibold">{value}</div>
        </Card>)}
      </div>
      <p className="text-xs text-text-muted">按首次开跑日统计，每次调度只计一次。成功率仅统计结果已确定的执行。等待回调 {data.waitingCallbacks}，待核验 {data.review}，通知死信 {data.dead}。</p>
      <div className="grid gap-4 md:grid-cols-2">
        <Chart title="近 24 小时执行趋势" values={data.series} start={now - 86400000} step={3600000} />
        <Chart title="未来一小时计划分布" values={data.forecast.map(runs => ({ runs, failed: 0 }))} start={now} step={300000} />
        <Card className="space-y-2 p-4 text-sm">
          <h2 className="font-semibold">调度延迟与租户积压</h2>
          <p>近 24 小时首跑延迟　P95 {ms(data.p95)}　P99 {ms(data.p99)}</p>
          <p>到期待调度 {data.due}　可执行队列 {data.ready}</p>
        </Card>
        <Card className="space-y-2 p-4 text-sm">
          <h2 className="font-semibold">集群 Worker 负载 · 近 90 秒心跳</h2>
          {!data.workers.length && <p className="text-warn">尚未收到心跳</p>}
          {data.workers.map(w => <p key={w.id}>{w.id}　{w.status}　{w.busy} 在途</p>)}
        </Card>
        <Ranking rows={data.failures} /><Ranking rows={data.longest} slow />
      </div>
    </div>}
  </>;
}

export default function Home() {
  const { token } = useAuth();
  return token ? <Overview key={token} /> : <TasksPage />;
}
