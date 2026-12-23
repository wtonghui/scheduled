# 调度中心开发交接

2026-12-21 · 接续时以[改进清单](scheduler-improvement-checklist-2026-12-21.md)的勾选状态和验证记录为准。

## 新对话启动提示

> 请按 docs/scheduler-development-handoff.md 接续开发。查看改进清单的未完成项和验证边界，按优先级推进，P3 仅按明确业务需要开展。保护现有未提交修改，兼容 OB/MySQL，所有表禁用数据库外键。只读取本次相关代码，使用隔离测试库，不跑全量。每项验证后更新原清单，简要汇报改动、验证结果和遗留风险。

## 文档与工作区

- [改进清单](scheduler-improvement-checklist-2026-12-21.md)是唯一进度记录，含 29 项待办、复现条件和验收标准。按实际完成情况勾选。
- [架构方案](scheduler-architecture-nextjs.md)记录目标模型、进程职责、兼容迁移和回退策略。按当前阶段查阅即可。
- 交接时 HEAD 为 `ab38bc8`，工作区已有字段别名等暂存及未暂存改动，涉及 `worker/scheduler.ts`、`src/modules/execution/service.ts` 和 `prisma/schema.prisma` 等文件。开发前查看当前工作区及相关差异，保留已有改动。

## 已确定的边界

1. 保留 Next.js Web 和 API、Node.js、TypeScript、Prisma、单仓库。数据库兼容 OceanBase MySQL 模式和 MySQL 8。首版使用数据库持久化队列，无需引入 NestJS、Go、PostgreSQL、Redis 或 MQ。
2. **所有库表禁用物理外键和数据库级联。** 普通 ID 字段配合主键、唯一约束和查询索引。共享业务代码在事务中校验租户、父记录及状态，协调并发写入、删除和归档。此约束从第一次改动起生效。
3. [迁移脚本](../scripts/migrate-deploy.mjs)仅支持 `MIGRATION_FOREIGN_KEY_MODE=application`。使用项目迁移入口并核对实际库表。先上线应用层保护，再按 [README](../README.md#无外键升级) 移除存量外键。切换配置不会自动删除已有约束。
4. 保持现有 API、执行历史及 Webhook 标识兼容。小步改造，只验证当前功能，避免无关重构和全量测试。

## 实施顺序

| 阶段 | 交付重点 |
| --- | --- |
| P0 现有 Worker | 依次处理租约误跳过、重试恢复卡住、跨重试业务幂等、领取版本校验和存量无外键改造 |
| P1 调度与执行 | 引入 Run，复用 task_execution 记录 Attempt。拆出 Scheduler 和 Worker，再拆分 Task 与 Schedule。补齐延迟重试、漏执行策略、监控和资源隔离 |
| P2 通知与运维 | 独立 Notifier 消费 Outbox，增加监控首页、异常核验、重试链路、批量操作、版本审计和运维文档 |
| P3 按需扩展 | HTTP 异步回调已完成，按需启用。Worker 分组、工作流编排待业务确认 |

目标链路为 **Task → Schedule → Run → Attempt**。Scheduler 在同一事务中推进计划并持久化 Run，不受 Worker 空闲槽位限制。每个 Run 冻结配置，自动重试沿用同一逻辑 ID，各次 Attempt 独立领取。退避释放槽位，保留逻辑重叠约束。Run 终态与通知事件一起提交，业务结果未知时按幂等能力对账或人工核验。

## 初始交接时的复现背景（改造前）

**已在隔离 MySQL 8 复现。** 10 秒周期、60 秒租约、默认 `skip`，首次 noop 执行 34 ms 后在途数已为 0，租约仍约 60 秒。11 秒后第二次领取返回 0 条，产生 `skipped`。此前使用临时脚本，尚无对应的常驻回归用例。

- 从 [Runner 完成清理](../worker/runner.ts#L119)、[重叠判定](../worker/scheduler.ts#L224)、[续租](../worker/scheduler.ts#L1027) 入手，在 [领取可靠性测试](../tests/integration/execution-reliability.test.ts) 附近补用例。可将下一计划时间调至刚到期，保留原租约，避免长时间等待。
- 校验领取代次，防止旧执行释放新租约。同一 Worker 可能再次领取同一任务，仅判断 Worker ID 不够。手动执行不修改调度租约，重试等待、并行执行和异常退出必须保留各自的保护。
- 最小验收覆盖短任务连续两次正常运行、长任务仍遵守重叠策略、旧执行迟到完成不清除新租约。用 [隔离运行脚本](../scripts/test-isolated.mjs) 指定本机临时库和相关用例，避免直接使用项目默认数据库。

下一项 P0-2 也已复现。首次失败后第 2 次尝试进入退避，Worker 退出期间将重试上限从 2 改到 0，恢复时抛出 `unreachable: runTaskWithScheduledAt loop` 并留下 pending。原清单保留完整验收条件。此前未做 OB 实机验证或容量压测。
