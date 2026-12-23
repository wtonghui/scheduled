"use client";

import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { useConfirm } from "@/components/ui/alert-dialog";
import { useToast } from "@/components/ui/toast";
import { api } from "@/lib/api-client";
import { useEffect, useState } from "react";

type Entry = {
  id: string; action: string; createdAt: string; actorId: string | null;
  version: number; restorable: boolean; subject: string | null;
  changes: { field: string; from?: unknown; to?: unknown; masked?: boolean }[];
};

const labels: Record<string,string> = {
  baseline: "存量配置", create: "创建", update: "修改", pause: "暂停", resume: "恢复", rollback: "回滚",
  manual: "手动执行", replay_original: "原配置重跑", replay_latest: "最新配置重跑",
  resolve_succeeded: "核验成功", resolve_failed: "核验失败", misfire_run: "批准补跑", misfire_skip: "跳过补跑",
};

export function TaskHistory({ id, version, reload }: { id: string; version: number; reload: () => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [page, setPage] = useState(1);
  const [data, setData] = useState<{ items: Entry[]; more: boolean }>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const path = "/api/v1/tasks/" + id + "/history";
  const confirm = useConfirm();
  const { toast } = useToast();
  useEffect(() => {
    if (!open) return;
    let active = true;
    setError("");
    setData(undefined);
    api.get<{ items: Entry[]; more: boolean }>(path + "?page=" + page).then(r => {
      if (active) setData(r.data);
    }).catch(e => { if (active) setError(e.message); });
    return () => { active = false; };
  }, [path, open, page, version, reload]);

  async function rollback(target: number) {
    if (!await confirm({ title: "恢复版本 v" + target + "？",
      description: "将按历史配置和启用状态生成新版本，重新计算下次时间。已入队任务不变。切换调度类型会重置配额。",
      confirmText: "确认回滚" })) return;
    setBusy(true);
    try {
      const { data } = await api.post<{ version: number; enabled: boolean }>(path,{ version, target });
      setPage(1);
      toast("已生成 v" + data.version + (data.enabled ? "，已启用" : "，已停用"), "success");
      await reload();
    } catch (e) { toast((e as Error).message, "error"); }
    finally { setBusy(false); }
  }

  return <Card className="mb-5 p-4 text-sm">
    <button type="button" className="w-full text-left font-semibold" aria-expanded={open}
      onClick={() => setOpen(v => !v)}>操作审计与版本 · v{version}　{open ? "收起" : "展开"}</button>
    {open && <>
      {error && <p role="alert" className="text-bad">{error}</p>}
      {data?.items.length === 0 && <p className="mt-2 text-text-muted">暂无变更记录</p>}
      {data?.items.map(entry => <div key={entry.id} className="mt-3 border-t border-line pt-3">
        {entry.restorable && entry.version < version && <Button className="float-right" size="sm"
          variant="secondary" disabled={busy} onClick={() => rollback(entry.version)}>恢复此版本</Button>}
        <p>{labels[entry.action] ?? entry.action} · v{entry.version}　{entry.subject}</p>
        <p className="text-xs text-text-muted">{new Date(entry.createdAt).toLocaleString()}　操作令牌 ID　{entry.actorId ?? "未记录"}</p>
        {entry.changes.length > 0 && <details className="mt-2">
          <summary className="cursor-pointer text-info">查看变更字段（{entry.changes.length}）</summary>
          {entry.changes.map(c => <p key={c.field} className="mt-1 font-mono text-xs">{c.field}　{c.masked ? "已脱敏" :
            JSON.stringify(c.from) + " → " + JSON.stringify(c.to)}</p>)}
        </details>}
      </div>)}
      {(page > 1 || data?.more) && <div className="mt-3 flex gap-2">
        <Button size="sm" disabled={page === 1} onClick={() => setPage(page - 1)}>上一页</Button>
        <Button size="sm" disabled={!data?.more} onClick={() => setPage(page + 1)}>下一页</Button>
      </div>}
    </>}
  </Card>;
}
