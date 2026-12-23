"use client";

import { useConfirm } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { PageHeader } from "@/components/ui/page-header";
import { useToast } from "@/components/ui/toast";
import { api } from "@/lib/api-client";
import { useAuth } from "@/lib/auth-context";
import type { Incident } from "@/modules/operations/incidents";
import Link from "next/link";
import { useEffect, useState } from "react";

const kinds = { all: "全部", execution: "执行异常", review: "待决定的漏执行", email: "邮件死信", webhook: "Webhook 死信" };
const states: Record<string, string> = {
  failed: "失败", timeout: "超时", dead: "重试耗尽", interrupted: "结果未知", missed: "漏执行", review: "待审核",
};

function Inbox() {
  const [data, setData] = useState<{ items: Incident[]; more: boolean }>();
  const [kind, setKind] = useState("all");
  const [page, setPage] = useState(1);
  const [revision, refresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const confirm = useConfirm();
  const { toast } = useToast();
  useEffect(() => {
    let active = true;
    setData(undefined);
    setError("");
    api.get<{ items: Incident[]; more: boolean }>("/api/v1/incidents?page=" + page + (kind === "all" ? "" : "&kind=" + kind))
      .then(r => { if (active) setData(r.data); })
      .catch(e => { if (active) setError(e.message); });
    return () => { active = false; };
  }, [kind, page, revision]);

  function controls(r: Incident) {
    function action(label: string, detail: string, route: string, body?: object) {
      async function submit() {
        if (!await confirm({ title: label, description: (r.name || r.id) + " · " + detail, confirmText: label })) return;
        setBusy(true);
        try {
          await api.post("/api/v1/" + route, body);
          toast(label + "已提交", "success");
          refresh(n => n + 1);
        } catch (e) { toast((e as Error).message, "error"); }
        finally { setBusy(false); }
      }
      return <Button variant="secondary" size="sm" disabled={busy} onClick={submit}>{label}</Button>;
    }
    if (r.kind === "email" || r.kind === "webhook") return action("仅补发通知", "重新投递该通知，不会重新执行业务。",
      (r.kind === "email" ? "email-log/" : "webhook-deliveries/") + r.id + "/redrive");
    if (r.kind === "review") {
      const path = "tasks/" + r.taskId + "/misfires";
      return <>
        {action("批准补跑","使用原快照执行并扣减一次配额。",path,{ runId: r.id, action: "run" })}
        {action("跳过","结束审核，不执行该计划。",path,{ runId: r.id, action: "skip" })}
      </>;
    }
    const path = "executions/" + r.id;
    if (r.status === "interrupted") {
      const note = "已核对下游实际执行结果，仅登记结论，不会再次发送请求。";
      return <>
        {action("核验成功",note,path + "/resolve",{ status: "succeeded", note })}
        {action("核验失败",note,path + "/resolve",{ status: "failed", note })}
      </>;
    }
    if (r.replayed) return <span className="text-text-muted">已提交重跑</span>;
    const warning = "将创建新的业务执行，可能重复产生下游操作。请确认原请求未生效。";
    return <>
      {r.snapshot && action("原配置重跑",warning,path + "/replay",{ taskId: r.taskId, mode: "original" })}
      {action("最新配置重跑",warning,path + "/replay",{ taskId: r.taskId, mode: "latest" })}
    </>;
  }

  return <>
    <PageHeader title="异常处理中心" subtitle="当前租户 · 业务重跑会使用新的调度 ID，通知补发只重投原事件。"
      actions={<Button size="sm" onClick={() => refresh(x => x + 1)}>刷新</Button>} />
    <div className="mb-4 flex flex-wrap gap-2">{Object.entries(kinds).map(([key, label]) =>
      <Button size="sm" key={key} variant={kind === key ? "primary" : "secondary"}
        onClick={() => { setPage(1); setKind(key); }}>{label}</Button>)}</div>
    {error && <p role="alert" className="text-bad">{error}</p>}
    <Card className="divide-y divide-line text-sm">
      {!error && !data && <p className="p-4">正在加载…</p>}
      {data?.items.length === 0 && <p className="p-4 text-text-muted">暂无记录</p>}
      {data?.items.map(r => <div key={r.kind + r.id} className="flex flex-wrap items-center justify-between gap-3 p-4">
        <div className="min-w-0 flex-1">
          <div className="truncate font-semibold">{r.taskId ? <Link className="hover:underline"
            href={"/tasks/" + r.taskId + (r.kind === "execution" ? "?executionId=" + encodeURIComponent(r.id) : "")}>{r.name ?? r.taskId}</Link> : kinds[r.kind]}</div>
          <div className="my-1 text-xs text-text-muted"><span className="text-bad">{kinds[r.kind]} · {states[r.status]}</span>　{new Date(r.at).toLocaleString()}</div>
          <code className="text-xs text-text-muted">{r.id}</code>
        </div>
        <div className="flex gap-2">{controls(r)}</div>
      </div>)}
    </Card>
    <div className="mt-4 flex items-center justify-end gap-3 text-sm">
      <Button size="sm" disabled={page === 1} onClick={() => setPage(page - 1)}>上一页</Button>
      {page}
      <Button size="sm" disabled={!data?.more} onClick={() => setPage(page + 1)}>下一页</Button>
    </div>
  </>;
}

export default function IncidentsPage() {
  const { token } = useAuth();
  return token ? <Inbox key={token} /> : <p>请登录后查看本租户的异常记录。</p>;
}
