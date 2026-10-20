# Scheduled 生产就绪度审查（2026-10-20）

**结论：业务功能比较完整，当前版本未通过生产准入。** 可以看出项目经历过真实问题修复：调度三选一、重叠策略、任务停用原因、执行与领取解耦、终态事务、通知降级、租约续期和归档都有实现。但权限边界、执行持久化、去重、迁移失败恢复、监控接线还存在阻断项。限制在内网只能缩小攻击面，不能解决丢执行、重复副作用或迁移状态错误。

本报告中的“整定”指异常执行的状态收敛/孤儿对账；同时覆盖调度参数和容量整定。依据为当前工作区代码，审查起点提交 `5b20397`。没有修改业务代码或连接现有业务数据库。

**验证范围与证据强度**

| 检查 | 本次结果 | 能证明什么 / 不能证明什么 |
|---|---|---|
| TypeScript | `tsc --noEmit --incremental false` 通过 | 主应用和 worker 类型检查通过；tsconfig 未包含 tests/scripts，不能等同于这些文件也全部通过类型检查 |
| 单元测试 | 24 文件、281 用例通过 | 工具函数与现有单元场景通过 |
| 新库初始化 | 临时 MySQL 8 容器，18 个迁移应用成功 | 当前 SQL 能在全新 MySQL 中执行；不代表生产旧库升级、中途失败恢复和 OceanBase 兼容性都验证过 |
| 集成 + 接口契约 | 20 文件、164 用例通过，使用 `--no-file-parallelism` | 在隔离库顺序执行通过；未验证默认文件并行模式下的全局调度干扰 |
| 专项复现 | 5 项均复现，见下文 | 复现用例的“通过”表示观察到了被审查的缺陷，并非风险已修复；临时探针已移除 |
| cron 真实加载器检查 | `npm run test:runtime` 通过 | cron-parser/croner 在本机 tsx 下可运行 |
| lint | 全仓检查 216 项错误；关闭格式和 import 整理后，src/worker 仍有 23 项 lint 错误 | 不只是换行格式问题，含 HTML 注入和可访问性等诊断；诊断数量不等于漏洞数量 |
| 未执行 | 生产镜像重建、浏览器 E2E、全量覆盖率、依赖漏洞扫描、性能压测、真实 SMTP、进程冻结/断电/网络分区演练 | 不对这些项目作通过承诺；本机验证运行于 Node 24.13，生产 Dockerfile 为 Node 22，仍需镜像内验收 |

本次已有测试合计 **445 个通过**。测试数量说明回归基础较好；不能覆盖下面尚未被测试约束的故障窗口。

**优先修复的阻断项**

P0 表示上线前必须关闭的权限/数据安全通路；P1 表示影响可靠性或运维判断的高优先级问题。安全问题是否可从外部触达取决于部署网络，本次未核验实际网关策略。

| 编号 | 级别 | 发现 | 证据 |
|---|---|---|---|
| S1 | P0 | 匿名调用 `POST /api/v1/tokens` 可为第一个租户签发含 `tokens:manage` 的 Token | 专项复现；tokens/route.ts:27、auth/service.ts:83 |
| S2 | P0 | 匿名/跨租户任务读取返回解密后的 headers/body/params | 专项复现；task/service.ts:414、468，tasks/[id]/route.ts:17 |
| S3 | P0 | 邮件 HTML 在同源控制台直接注入，浏览器 Token 又存在 localStorage | 静态调用链确认；notification/service.tsx:516，emails/page.tsx:219，tasks/[id]/emails/page.tsx:183，api-client.ts:23；未做浏览器攻击演示 |
| R1 | P1 | 定时领取推进 next_run_at，但尚未持久化该 tick 的执行行，崩溃可无记录丢执行 | 专项复现；scheduler.ts:463、execution/service.ts:96 |
| R2 | P1 | 同一执行幂等键可被两个调用同时真正执行，唯一键只保证一行记录 | 专项复现；execution/service.ts:494–501 |
| R3 | P1 | batchSize 不是总领取上限，多个来源合并后超过 freeSlots | 专项复现：limit=1 返回 scheduled + manual 两条；scheduler.ts:395、409、468、652 |
| R4 | P1 | 默认迁移器把失败或未完成迁移也当作已应用，且没有迁移互斥锁 | 静态确认；migrate-deploy.mjs:85、99、127 |
| R5 | P1 | `/metrics` 输出 Web 进程注册表，执行和中继指标实际在独立 Worker 中增长 | 静态确认；metrics/route.ts:11、worker/index.ts:94、metrics.ts |
| R6 | P1 | 孤儿整定结果未知却落 failed，关闭通知；单次任务没有下一次执行兜底 | 静态确认；scheduler.ts:894–917 |

**1. 首次部署、建库、迁移与引导：完成基础流程，失败恢复不合格。**

怎么样：Docker 多阶段构建、`npm ci`、迁移历史、seed、环境校验齐全；新库 18 个迁移实际通过。默认 entrypoint 运行自定义 JS 迁移器，再 seed，再 PM2。部署文档仍主要描述 Prisma migrate 和手动 seed，与实际入口存在偏差。

为什么：迁移器查询所有 `rolled_back_at IS NULL` 的记录作为 applied；执行 SQL 前就插入记录，失败时还会填 finished_at。下一次启动不会因 logs/steps=0 而阻断，而是直接跳过这份 SQL。MySQL 多语句 DDL 中途失败可能留下部分结构；重启后应用可能在不完整 schema 上继续启动。没有互斥锁，多实例也可能同时读取 pending 并执行相同 ALTER。checksum 只被记录，没有拿现有文件校验历史漂移。

怎样完善：迁移作为单独发布步骤；只认可成功记录，未完成/失败记录阻断并要求显式修复；增加数据库级迁移锁、校验和比对及失败恢复流程。数据库运行账号与迁移账号分离。验收要覆盖在迁移中途杀进程、故意失败、并发启动，不能只验全新安装成功。

证据：`docker-entrypoint.sh:14`；`scripts/migrate-deploy.mjs:85`、`:114`、`:127`；`docs/deploy-prod.md`。

**2. 身份建立与租户边界：未达到生产要求。**

怎么样：Token 用随机值、哈希存储、过期/吊销和 scope 检查，基本机制正确。真正入口却保留“单默认租户临时免鉴权签发”。调用方可以自己申请全部允许 scope；租户用 findFirst 决定，并非经过身份绑定的注册流程。

为什么：后续写接口的 requireAuth 无法补偿匿名自助拿管理 Token 的通路。匿名跨租户浏览也直接复用解密视图，writable=false 只描述能否编辑，不限制机密可见性。代码层并不满足 README 中“所有查询强制 tenant_id”的承诺。

怎样完善：Token 签发要求 `tokens:manage`，首次 bootstrap 使用离线或严格受控流程；默认查询强制租户和读权限。若保留公共看板，建立独立 DTO，只返回明确公开字段。密钥读取、轮换要有专用权限；当前这两类接口只校验 Token 有效性，无读写 scope 限制。`systemUserId` 目前来自请求头/请求体，只能当业务标签，不能据此声称用户身份隔离。

验收：无 Token 签发必须失败；读权限 Token 不能轮换密钥；租户 A 不能获得 B 的请求密钥；匿名响应不能出现 headers/body/params。

证据：`src/app/api/v1/tokens/route.ts:27`；`src/modules/task/service.ts:414`、`:468`；`src/app/api/v1/tasks/[id]/sign-secrets/rotate/route.ts:20`。

**3. 创建任务、参数校验与计划预览：业务完成度较高，资源约束不足。**

怎么样：cron、interval、runAt 三选一，时区、开始/截止时间、次数、假日与重叠策略均有校验；前后端有预览能力。无未来运行点会落停用原因，而不是留下启用僵尸任务。这部分有相当多单元和集成测试支持。

为什么尚有缺口：params/headers/body 和 recipients 没有完整总量约束，固定间隔缺少与数据库 Int 范围一致的上限，也未见应用层 API 限流、租户任务/并发配额。Next 的 serverActions bodySizeLimit 配置针对 Server Actions，不能作为这些 Route Handler 的请求体上限证据。API 创建本身也没有调用方幂等键，网关重试可能创建多份任务。

怎样完善：限制 HTTP 请求体、Header 数量/总字节、收件人数、租户任务数；用请求幂等键处理创建重试；在错误信封中稳定区分畸形 JSON、业务校验与内部错误。当前畸形 JSON 在部分路由中可能被统一降为 500。

证据：`src/modules/task/dto.ts:15`、`:152`；`src/modules/task/service.ts:546`；`next.config.ts:12`；`src/lib/api-envelope.ts:48`。

**4. 配置保存、编辑与停用：有并发设计，但“停止”语义应更明确。**

怎么样：版本号条件 UPDATE、冲突 409、租户写边界、停用原因/操作者和配额重置保护都已实现。删除时加 task 行锁并阻止在飞删除，是明确优点。

为什么仍需完善：编辑时 `taskType` 出现会触发 payload 重新拆分；若只传 `taskType: http` 而不带 payload，会从只含 url/method 的公开字段重建，已有 secrets 可能被清空，应为此补明确契约与回归。暂停任务只改变后续调度，不会撤销已创建的 manual/queued pending，也不会中断已发出的 HTTP；用户需要在界面看到这个事实。

怎样完善：明确 PATCH 字段缺省、null、空对象的含义；只修改 taskType 且类型未变时保留原 secrets。将“暂停未来调度”“取消待执行”“请求取消在途”分成明确操作与状态。已经发出的远端操作不能靠本地取消承诺回滚。

证据：`src/modules/task/repository.ts:167`；`src/modules/task/service.ts:697`、`:859`、`:1066`；`worker/scheduler.ts:218`。

**5. 到期发现与领取：正常竞争有保护，持久化边界有漏洞。**

怎么样：候选读取、假日计算与短写事务分开，tick 等值条件和租约 UPDATE 避免常规双领取；相关并发测试通过。当前实际实现已不是 README/部分注释中的 SKIP LOCKED。

为什么不够：scheduled 分支只更新 task、推进 next_run_at，随后将任务放在进程内 items；执行行要到 runner 调用 createExecution 才建立。专项验证中 claim 已成功、下一次时间已前移，而 task_execution 数量为 0。此刻崩溃，孤儿扫描和 pending 补跑都没有对象可恢复；一次性任务还可能已经停用。

怎样完善：领取、推进计划、为本 tick 创建 durable pending 执行、占用配额应在同一事务中完成。Runner 只执行已持久化的 executionId。故障测试应在事务提交后、submit 前强制终止，再验证该执行仍可恢复或有明确丢弃审计。

证据：`worker/scheduler.ts:444`、`:463`、`:468`；`worker/runner.ts:93`；`src/modules/execution/service.ts:96`。

**6. 并发容量、重叠与队列：策略丰富，容量限制未闭合。**

怎么样：p-limit 执行池、按 freeSlots 领取、邮件/Webhook 独立池、skip/queue/run 和 queue keep-newest 均有实现；长任务不堵主循环的集成验证通过。

为什么不够：due、blocked、pending 分别按 batchSize 查，再合并 items，缺少总预算。limit=1 的专项验证实际返回两个 runnable item。p-limit 会限制同时执行，却会增加 pending 排队；领取时写入的租约和 started_at 可能在真实开跑前老化。`consumedRuns` 对普通 scheduled 的递增还在执行行创建之后，不与 claim 原子占用，“配额永不超发”的注释不能仅由当前 claim 条件推出。

怎样完善：所有 runnable 来源共享 remainingSlots；只为可立即接纳的执行认领。定时执行的配额在持久化领取事务内占用。租户公平现在主要在通知中继，执行池仍缺租户并发和等待时间保护。

参数整定：默认并发 8、轮询 5 秒，每轮最多补入可用槽位；短任务密集到期时，单 Worker 存在约 8/5=1.6 次/秒的轮询补入瓶颈（是配置推导，不是实测吞吐）。延迟还会叠加 DB、假日查询和池等待。需定义调度延迟 p95/p99、最大积压年龄、连接池预算后压测。不能只把并发从 8 改 64。

证据：`worker/index.ts:188`；`worker/scheduler.ts:395`、`:409`、`:468`、`:652`；`src/modules/execution/service.ts:109`。

**7. HTTP 真正执行、SSRF 与敏感数据：有防线，但仍有绕过和泄露风险。**

怎么样：保存前和执行前验证 URL、DNS/IP 过滤、手动重定向并逐跳检查、AbortSignal 超时、请求签名、AES-GCM 加密均已实现。响应读取也有上限，纯文本 2xx 不会被误当 JSON 解析失败。

为什么不够：DNS 检查后 fetch 用域名再次解析，没有把经过校验的地址绑定到实际连接，仍留 DNS 重绑定窗口。重定向复用同一 fetchInit，跨 origin 时请求凭据、正文与签名仍可能被发送过去。SSRF_ALLOW_PRIVATE=true 放行 link-local IP，包括字面元数据地址；仅主机名黑名单不能支持“元数据永远拒绝”的注释。

响应上限为 64MiB，并发 64 时仅单份原始响应就可能达约 4GiB，尚未计入解码、JSON 对象、日志和邮件渲染。成功响应 data 全量写日志，脱敏路径没有覆盖任意返回 JSON；返回凭据、SQL 查询结果、个人数据可能明文进入日志。URL 本身的 query 也未被 splitPayload 加密。

怎样完善：使用受控出站解析/连接或网络出口策略；默认禁止跨 origin 重定向或剥离凭据并重新授权；元数据 IP 单独硬拒绝；对响应、日志和渲染设置整体预算及允许记录字段，秘密参数不要放公开 URL。

证据：`src/lib/ssrf.ts:19`、`:125`、`:147`；`src/modules/execution/executors/http.ts:64`、`:185`、`:209`、`:228`；`src/lib/logger.ts:14`。

**8. 执行幂等、重试与手动运行：不能承诺副作用恰好一次。**

怎么样：执行键含 task/tick/attempt，4xx、5xx、429、超时有分类，指数退避带抖动；run-now 有短窗复用，HTTP 成功但终态持久化失败不会误触发业务重试，这个区分是正确的。

为什么不够：开跑门允许 `running AND started_at IS NULL`，但正常开跑 UPDATE 没有同时写 started_at。两个相同 key 的调用可以共用一行并都执行：专项验证得到一条 execution、两次 executor 调用。run-now 的“先查 recent 再插入”也不是原子去重，不同毫秒的并发点击可能绕过窗口约束。

重试等待只在内存 setTimeout 中。上次 attempt 已落 failed、下次 attempt 尚未创建时进程死亡，重试意图不会自动恢复。另一个需专项测试的点是 Node fetch 常见的 TypeError + cause.code：当前分类器只读顶层 code，且将 TypeError 判永久，可能漏掉可重试网络错误。

怎样完善：对 execution 使用原子 pending→running 和唯一领取所有者/代次，开跑同时记 started_at；重复调用只能跟随或返回既有状态。run-now 接受调用方幂等键。重试时持久化 next_attempt_at/下一待执行状态。对下游采用稳定的逻辑 run 幂等标识，区分逻辑运行和 attempt；HTTP 超时不能证明下游没有完成，签名也不能代替幂等处理。

证据：`src/modules/execution/service.ts:455`、`:494`、`:499`、`:646`；`src/modules/task/service.ts:1109`；`src/lib/retry.ts:44`。

**9. 正常终态与通知入箱：核心设计较好。**

怎么样：真实执行结果、emailExpected/webhookExpected、通知快照与 outbox 在同一事务中落库；渲染失败有纯字符串降级；终态条件更新防止迟到 finalize 覆盖已关闭状态。相关持久化失败测试通过，值得保留。

为什么仍不能绝对保证：终态前有 task 状态读取、渲染和 DB 等待，整个流程没有严格硬超时；“三次重试”只约束次数。成功指标又在终态事务确认前增长，可能与最终 DB verdict 不一致。中间 attempt 的失败落库路径也没有与最终 finalize 完全相同的竞态条件保护。

怎样完善：明确业务结果、持久化结果、通知投递结果三种状态；指标从已确认结果导出，或区分 attempted/completed/persist_failed。对终态写入、DB 查询及渲染设可观察的超时/预算，并对失败保留可人工处理的意图。

证据：`src/modules/execution/service.ts:287`、`:367`、`:548`、`:646`；`tests/integration/finalize-persist.test.ts`。

**10. 邮件/Webhook 投递与补发：具备可靠投递基础，语义是可能重复。**

怎么样：outbox 持久化、状态认领、过期认领回收、重试、dead/redrive、分租户取批、按域限流与熔断都有实现；现有集成验证通过。

为什么不等于恰好一次：下游接收成功、sent 尚未落库时崩溃，会再次投递。SMTP externalRef 目前只是 X-Scheduled-Run-Id 头，不能证明邮箱会按它去重。HTTP 邮件适配器传 idempotency_key，还需要服务端实现相应契约。Webhook 目前只用全局 TASK_CALLBACK_SIGN_SECRET；不配置就裸发，per-task webhookSecret 已退役，与旧文档描述不一致。

Webhook 成功判定发生在响应头到达后，但没有统一消费或取消响应 body；错误和跳转响应也应及时释放。中继完成写只按 id 更新，没有 claim owner/代次；如果下游处理时间超过回收期限，旧发送者可能覆盖新认领者的状态。认领期限要覆盖完整发送寿命，不能只参照 fetch 收到响应头的时间。

怎样完善：对外明确至少一次投递及接收方去重要求；Webhook 把稳定事件 ID 放入 payload/头并保持一致；强制生产签名策略；对 SMTP 只承诺可重投递，不保证用户只收一封。使用认领代次进行完成写保护，限制完整投递生命周期。

证据：`worker/relay.ts:342`、`:365`、`:438`；`worker/webhook-relay.ts:164`、`:344`；`src/mail/smtp-mail.service.ts:49`；`src/mail/http-mail.service.ts:42`。

**11. 邮件展示与控制台：有完整页面，存在需先解决的 HTML 安全边界。**

怎么样：任务创建编辑共用表单，预览、错误信封和冲突处理都有基础；任务/执行/通知页面齐全。此次只审查前端代码，没有运行浏览器验收。

为什么不安全：自定义邮件 HTML 及插值进入 outbox，控制台通过 dangerouslySetInnerHTML 直接插入同源 DOM，未见 HTML 净化或 sandbox iframe。模板或上游结果中的事件属性等可形成存储型 XSS；同源脚本能读取 localStorage 中的 API Token。邮件客户端过滤脚本不能保护这个 Web 控制台。

怎样完善：邮件预览放无脚本、无同源权限的 sandbox iframe，或使用严格 HTML 白名单净化；HTML、文本和 URL 插值采用各自转义规则。浏览器登录改成可撤销的安全会话，并配 CSP。测试必须包含恶意模板、上游返回 HTML、链接协议和低权限用户内容被管理者查看。

证据：`src/modules/notification/service.tsx:516`；`src/lib/template.ts:17`；`src/app/(web)/emails/page.tsx:219`；`src/app/(web)/tasks/[id]/emails/page.tsx:183`；`src/lib/api-client.ts:23`。

**12. 崩溃恢复与重启推进：恢复机制存在，运行语义不统一。**

怎么样：启动时推进错过计划、回收过期租约、整定 running，再启动循环；pending 行有补领通道。续租与心跳、慢维护拆开，降低慢归档拖累租约的风险。

为什么仍需明确：advanceMissedRuns 在每个新 Worker 启动时运行，不区分“全平台停机恢复”与“在线扩容”。它会推进未被有效租约保护的到期任务，可能把仍等待老 Worker 接纳的积压当成停机错过而丢弃。过期 runAt 会被标 run_once_done，即使它实际上从未发起；带 endsAt 且 tick 仍在窗口内又会保留执行，形成“不补跑”的例外。

怎样完善：显式定义 misfire 策略：丢弃、只补最新、有限补齐，以及 grace 时间；一次性漏触发用 missed 状态，不应称已运行完成。扩容启动不能执行全局破坏性补偿。漏掉的 tick 要留可查询审计。

证据：`worker/index.ts:302`；`worker/scheduler.ts:706`、`:719`、`:761`、`:780`。

**13. 孤儿整定与对账：方向合理，但不能宣称“构造性零误杀”。**

怎么样：开跑门用 DB 时钟写 hard_deadline_at；对账按同一 DB 时钟扫描，且只更新 running；不盲目重新发 HTTP，避免在结果未知时制造重复副作用。对有限时执行，这比只看心跳掉拍更稳定，现有测试也验证了期限内不整定。

为什么不是严格证明：deadline 来源只覆盖重试次数×请求超时、退避和固定余量，无法自动约束所有 DB 等待、渲染、终态重试耗时、进程暂停及恢复。旧行的 null deadline 还依赖任务当前配置推导，而配置可能被修改。扫描后更新仅按 id/status，没有重验 deadline/代次，若扫描后期限发生变化，可能基于过期判断整定。

当前未知结果被写成 failed、emailExpected/webhookExpected=false；这避免误发业务失败通知，但缺少独立 interrupted/unknown 呈现及可靠运维告警。代码注释提到由下次真实 tick 兜底，对一次性任务、已到 maxRuns/endsAt 的任务不成立。进程确实死亡后也要等完整最坏执行期限，极端任务可能等待数小时才收敛，必须纳入恢复目标。

怎样完善：将“业务失败”与“运行结果未知”分开，已有 interrupted 枚举可以承载中断语义；对账写带 deadline/代次条件。对运行、持久化和恢复分别定义时限及预算。未知结果不自动重发业务请求，但产生独立运维事件，给出人工核验下游、确认完成/失败、授权重试的路径。补测试：DB 长时间不可用后恢复、进程冻结恢复、临界期限 finalize、单次任务死亡、任务配置变化的旧行。

证据：`src/lib/retry.ts:173`；`src/modules/execution/service.ts:482`；`worker/scheduler.ts:860`、`:894`、`:898`；`prisma/schema.prisma:20`。

**14. 观测、健康与告警：指标定义齐，实际链路未接通。**

怎么样：结构化日志、任务/attempt/中继/孤儿指标、DB 与邮件 readyz、Worker 心跳表都有实现。

为什么不够：Web 与 Worker 是独立 OS 进程，导入同一个 metrics.ts 不会共享内存。当前 Web /metrics 没有 Worker 抓取、聚合或 DB 导出，所以正常抓 Web 指标可能只看到零任务计数。healthz 只是 Web 存活，readyz 查 DB 和邮件，不检查调度器是否活着/是否有足够近期心跳。仓库未找到 Prometheus 抓取、告警规则和仪表盘配置；不能据此断言部署外部没有配置，但项目自身没有提供可验证闭环。

怎样完善：Worker 暴露独立受限指标端点，或使用跨进程指标汇总；加入 Worker 存活、调度延迟、最老 pending 年龄、整定事件、死信、失败持久化和积压增长告警。readyz 根据服务角色区分“API 可接收”与“调度可执行”，避免 SMTP 一项故障把 API 全部摘流，也避免 Worker 停摆仍宣称全平台就绪。

证据：`src/lib/metrics.ts`；`src/app/api/v1/metrics/route.ts:11`；`src/app/api/v1/readyz/route.ts:18`；`docker-compose.prod.yml:20`。

**15. 优雅关停、发布与回滚：有代码意图，进程管理配置未形成保证。**

怎么样：Worker SIGTERM/SIGINT 先停领取，继续续租，排空后 abort，并尝试等待中继。容器整替可避免遗留旧 Worker 长时间混跑。

为什么仍有风险：PM2 配置未显式设置 kill_timeout，Compose 未设置 stop_grace_period，无法从仓库证明外层会给到代码的排空预算。主领取事务若在 shutdown 同时进行，关停逻辑没有 await 该轮领取再 drain，存在提交新在途与断连交错窗口。entrypoint 每次启动都迁移并 seed，应用回滚不能自动回滚 schema。镜像固定 latest 标签，缺少可追溯发布和回滚门禁。

怎样完善：进程管理器超时大于应用排空+中继等待+余量，显式等待当前 claim；按兼容性发布迁移，使用不可变镜像摘要/版本。补部署前检查、灰度验收和上一版回滚演练。运行镜像没有 USER/资源限制，生产应按实际编排层补齐；外部安全网关和资源策略此次未核实。

证据：`worker/index.ts:231`；`ecosystem.config.cjs`；`docker-compose.prod.yml`；`Dockerfile`；`scripts/deploy.sh`。

**16. 归档、备份、密钥和质量门禁：基础具备，长期可运营性待证明。**

怎么样：按批归档、先 outbox 后 execution、验证归档有行再删活表、不搬未终态和 dead，是保守设计；备份恢复文档也存在。

为什么还不完整：归档表没有最终清理期限，dead/长期失败可永久留活表；归档列清单漏了新增 hard_deadline_at，执行生命周期证据会在搬运后变空。当前检查只核验归档 id 存在，不证明内容一致。密文只有单把全局 key、没有 key ID/旧 key 解密路径，直接换 key 会让历史任务不可读。文档中的 mysqldump 示例不等于恢复演练，也没有可验证 RPO/RTO。

测试方面，覆盖率阈值为 lines 60/functions 55/branches 45，且排除 Route、Worker 入口、Runner 和 TSX 模块等；阈值不是本次测出的实际覆盖率。E2E 只有两个冒烟，创建测试缺 Token 时会跳过；仓库没有 Playwright 配置或 CI 工作流。lint 已失败，无法作为稳定发布门禁。

怎样完善：配置活表/归档/备份不同保留期限和 dead 人工处理时限；保证归档 schema 同步。密钥支持版本、分批重加密、旧 key 过渡及备份恢复。建立 CI：类型、lint、独立测试库、契约、真实镜像运行检查与浏览器关键旅程；再加杀进程、失联、慢下游和容量验收。对外给出明确调度延迟目标、恢复目标与数据丢失边界。

证据：`worker/archive.ts:101`；`src/lib/crypto.ts:17`；`vitest.config.ts:27`；`tests/setup.ts:1`；`tests/e2e/smoke.spec.ts:26`；`docs/deploy-prod.md`。

**建议按以下顺序整改与验收**

1. 封闭 Token 自助提权、匿名解密读取、邮件 HTML 注入；把默认部署策略变成显式安全配置。验收必须测真正 HTTP 响应与浏览器渲染。
2. 重构“领取→执行记录→配额→开跑”持久化边界，修复共享槽位预算和唯一开跑门；用进程崩溃测试证明不无记录丢 tick、不双发。
3. 修复迁移失败识别/互斥，拆分发布迁移；接通 Worker 监控、独立中断告警与对账处理路径。
4. 持久化重试计划，明确 misfire、一次性漏执行、超时与下游幂等契约；补接收成功但落库失败等测试。
5. 以真实生产镜像完成 E2E、目标负载/慢下游/DB 故障测试、备份恢复和升级回滚演练，再决定生产准入。

**最终判断：项目已有可保留的完整业务骨架和较好的回归基础，但现状不适合直接承诺公网多租户安全、执行副作用恰好一次、异常零误判或生产高可用。生产差距主要集中在权限边界与故障时序，继续增加表单功能不会消除这些差距。**
