import { OpenAPIRegistry, OpenApiGeneratorV3 } from "@asteasolutions/zod-to-openapi";
import type { ParameterObject, SchemaObject } from "openapi3-ts/oas30";

/**
 * OpenAPI 3 文档（FR-020 / T040）：经 OpenApiGeneratorV3 生成，暴露于 /api/v1/docs。
 *
 * 注意：不使用 zod schema 注册（zod-to-openapi 的 CJS 构建内部分开 import 一份 CJS zod，
 * 与 ESM 的 zod 类构成两个实例，extendZodWithOpenApi 无法作用到库侧 schema，
 * 导致任何 register/convert 抛 "openapi is not a function"）。此处全部以纯 OpenAPI 对象声明，
 * 端点契约与 contracts/api.md 保持一致。
 */

const ST: SchemaObject = { type: "string" };
const BOOL: SchemaObject = { type: "boolean" };
const INT: SchemaObject = { type: "integer" };
const callbackTimeout: SchemaObject = { ...INT, minimum: 1000, maximum: 604800000, nullable: true,
  description: "HTTP only. Milliseconds to await a callback after job acceptance. Null for synchronous execution." };

const registry = new OpenAPIRegistry();

const ErrorEnvelope: SchemaObject = {
  type: "object",
  required: ["success", "error"],
  properties: {
    success: { const: false } as SchemaObject,
    error: {
      type: "object",
      required: ["code", "message"],
      properties: {
        code: { type: "string", example: "VALIDATION" } as SchemaObject,
        message: { type: "string" } as SchemaObject,
        details: { type: "array", items: {} } as SchemaObject,
      },
    } as SchemaObject,
  },
};

const SuccessAny: SchemaObject = { type: "object", additionalProperties: true };

const pageParam: ParameterObject = { name: "page", in: "query", schema: { ...INT, default: 1 } };
const pageSizeParam: ParameterObject = {
  name: "pageSize",
  in: "query",
  schema: { ...INT, default: 20, maximum: 100 },
};
const enabledParam: ParameterObject = { name: "enabled", in: "query", schema: BOOL };
const typeParam: ParameterObject = { name: "type", in: "query", schema: ST };
const qParam: ParameterObject = { name: "q", in: "query", schema: ST };
const idParam: ParameterObject = { name: "id", in: "path", required: true, schema: ST };

registry.registerPath({
  method: "get",
  path: "/api/v1/tasks",
  summary: "List tasks",
  tags: ["tasks"],
  parameters: [pageParam, pageSizeParam, enabledParam, typeParam, qParam,
    { name: "business_group", in: "query", schema: ST }],
  responses: {
    200: {
      description: "paginated tasks",
      content: { "application/json": { schema: SuccessAny } },
    },
    401: {
      description: "unauthorized",
      content: { "application/json": { schema: ErrorEnvelope } },
    },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/tasks",
  summary: "Create task",
  tags: ["tasks"],
  request: {
    body: {
      content: {
        "application/json": {
          schema: {
            type: "object",
            required: ["name"],
            properties: {
              name: ST,
              cron: { ...ST, example: "*/5 * * * *" },
              scheduleIntervalSeconds: INT,
              runAt: { type: "string", format: "date-time", example: "2027-01-01T09:00:00+08:00" },
              timezone: { ...ST, example: "Asia/Shanghai" },
              retryDelayMs: { ...INT, minimum: 0, maximum: 3600000 },
              retryUnknownResult: { ...BOOL, default: true },
              misfirePolicy: { ...ST, enum: ["skip", "fire_once", "catch_up", "manual"], default: "skip" },
              misfireGraceMs: { ...INT, minimum: 0, maximum: 86400000, nullable: true },
              callbackTimeoutMs: callbackTimeout,
              concurrencyLimit: { ...INT, minimum: 1, maximum: 10000, nullable: true },
              businessGroup: { ...ST, minLength: 1, maxLength: 64, nullable: true },
              priority: { ...INT, minimum: 0, maximum: 10, default: 0 },
              overlapPolicy: { type: "string", enum: ["skip", "queue", "run"], default: "skip" },
              endsAt: { type: "string", format: "date-time" },
              maxRuns: { ...INT, minimum: 1 },
              startsAt: { type: "string", format: "date-time" },
              skipHolidays: { type: "boolean", default: false },
              holidayPolicy: { type: "string", enum: ["drop", "postpone"], default: "drop" },
              taskType: { type: "string", enum: ["http", "noop"] },
              payload: { type: "object", additionalProperties: true },
              enabled: BOOL,
              maxAttempts: {
                ...INT,
                minimum: 0,
                maximum: 10,
                default: 3,
                description:
                  "同次调度内失败后的重试次数（不含初试；0=不重试）；初试 + maxAttempts = 总尝试次数",
              },
              timeoutMs: { ...INT, minimum: 1000, default: 30000 },
              recipients: { type: "array", items: { type: "string", format: "email" } },
              notifyOn: {
                type: "array",
                items: { type: "string", enum: ["succeeded", "failed", "succeeded_with_results"] },
              },
              webhookUrl: { type: "string", format: "uri" },
            },
          },
        },
      },
    },
  },
  responses: {
    201: { description: "created", content: { "application/json": { schema: SuccessAny } } },
    400: {
      description: "validation error",
      content: { "application/json": { schema: ErrorEnvelope } },
    },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/tasks/{id}",
  summary: "Get task",
  tags: ["tasks"],
  parameters: [idParam],
  responses: {
    200: { description: "task", content: { "application/json": { schema: SuccessAny } } },
    404: { description: "not found", content: { "application/json": { schema: ErrorEnvelope } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/tasks/{id}/sign-secrets",
  summary: "Get task sign secrets (plaintext, audited)",
  tags: ["tasks"],
  parameters: [idParam],
  responses: {
    200: { description: "secrets", content: { "application/json": { schema: SuccessAny } } },
    401: {
      description: "unauthorized",
      content: { "application/json": { schema: ErrorEnvelope } },
    },
    404: { description: "not found", content: { "application/json": { schema: ErrorEnvelope } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/tasks/{id}/sign-secrets/rotate",
  summary: "Rotate a task sign secret (returns new plaintext once)",
  tags: ["tasks"],
  parameters: [idParam],
  request: {
    body: {
      content: {
        "application/json": {
          schema: {
            type: "object",
            required: ["key"],
            properties: {
              key: { type: "string", enum: ["webhookSecret", "execSignSecret"] },
            },
          },
        },
      },
    },
  },
  responses: {
    200: { description: "rotated", content: { "application/json": { schema: SuccessAny } } },
    400: {
      description: "validation error",
      content: { "application/json": { schema: ErrorEnvelope } },
    },
    404: { description: "not found", content: { "application/json": { schema: ErrorEnvelope } } },
  },
});

registry.registerPath({
  method: "patch",
  path: "/api/v1/tasks/{id}",
  summary: "Update task (optimistic concurrency via version)",
  tags: ["tasks"],
  parameters: [idParam],
  request: {
    body: {
      content: {
        "application/json": {
          schema: {
            type: "object",
            required: ["version"],
            properties: {
              name: ST,
              enabled: BOOL,
              cron: { ...ST, nullable: true },
              scheduleIntervalSeconds: { ...INT, nullable: true },
              runAt: { type: "string", format: "date-time", nullable: true },
              timezone: { ...ST, nullable: true },
              retryDelayMs: { ...INT, minimum: 0, maximum: 3600000, nullable: true },
              retryUnknownResult: BOOL,
              misfirePolicy: { ...ST, enum: ["skip", "fire_once", "catch_up", "manual"] },
              misfireGraceMs: { ...INT, minimum: 0, maximum: 86400000, nullable: true },
              callbackTimeoutMs: callbackTimeout,
              concurrencyLimit: { ...INT, minimum: 1, maximum: 10000, nullable: true },
              businessGroup: { ...ST, minLength: 1, maxLength: 64, nullable: true },
              priority: { ...INT, minimum: 0, maximum: 10 },
              overlapPolicy: { type: "string", enum: ["skip", "queue", "run"] },
              endsAt: { type: "string", format: "date-time", nullable: true },
              maxRuns: { ...INT, minimum: 1, nullable: true },
              resetConsumedRuns: { type: "boolean", enum: [true] },
              startsAt: { type: "string", format: "date-time", nullable: true },
              skipHolidays: { type: "boolean" },
              holidayPolicy: { type: "string", enum: ["drop", "postpone"] },
              version: { ...INT, minimum: 1 },
            },
          },
        },
      },
    },
  },
  responses: {
    200: { description: "updated", content: { "application/json": { schema: SuccessAny } } },
    409: {
      description: "version conflict",
      content: { "application/json": { schema: ErrorEnvelope } },
    },
  },
});

registry.registerPath({
  method: "delete",
  path: "/api/v1/tasks/{id}",
  summary: "Delete task",
  tags: ["tasks"],
  parameters: [idParam],
  responses: {
    204: { description: "deleted" },
    404: { description: "not found", content: { "application/json": { schema: ErrorEnvelope } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/tasks/{id}/misfires",
  summary: "List missed schedules awaiting review (tasks:read)",
  tags: ["tasks"], parameters: [idParam],
  responses: { 200: { description: "pending decisions" } },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/tasks/{id}/misfires",
  summary: "Approve or skip a missed schedule (tasks:write)",
  tags: ["tasks"], parameters: [idParam],
  request: { body: { required: true, content: { "application/json": { schema: {
    type: "object", required: ["runId", "action"],
    properties: { runId: { type: "string", format: "uuid" }, action: { type: "string", enum: ["run", "skip"] } },
  } } } } },
  responses: { 200: { description: "decision recorded" }, 409: { description: "already reviewed or quota exhausted" } },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/tasks/{id}/run-now",
  summary: "Run task immediately",
  tags: ["tasks"],
  parameters: [idParam],
  responses: {
    202: { description: "accepted", content: { "application/json": { schema: SuccessAny } } },
    404: { description: "not found", content: { "application/json": { schema: ErrorEnvelope } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/tasks/preview-next-run",
  summary: "Preview upcoming runs for an unsaved schedule (cron/interval/runAt, tasks:read)",
  tags: ["tasks"],
  responses: {
    200: { description: "runs", content: { "application/json": { schema: SuccessAny } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/tasks/{id}/executions",
  summary: "Task execution history",
  tags: ["executions"],
  parameters: [idParam, { name: "status", in: "query", schema: ST } satisfies ParameterObject],
  responses: {
    200: { description: "executions", content: { "application/json": { schema: SuccessAny } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/executions",
  summary: "Global execution history",
  tags: ["executions"],
  parameters: [
    { name: "taskId", in: "query", schema: ST } satisfies ParameterObject,
    { name: "status", in: "query", schema: ST } satisfies ParameterObject,
  ],
  responses: {
    200: { description: "executions", content: { "application/json": { schema: SuccessAny } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/email-log",
  summary: "Email log",
  tags: ["notifications"],
  responses: {
    200: { description: "email log", content: { "application/json": { schema: SuccessAny } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/tasks/{id}/webhook-deliveries",
  summary: "Task webhook delivery history",
  tags: ["notifications"],
  parameters: [idParam],
  responses: {
    200: { description: "deliveries", content: { "application/json": { schema: SuccessAny } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/email-log/{id}/redrive",
  summary: "Redrive a dead email (dead → pending, tasks:write)",
  tags: ["notifications"],
  parameters: [idParam],
  responses: {
    200: { description: "redriven row", content: { "application/json": { schema: SuccessAny } } },
    404: { description: "not found", content: { "application/json": { schema: ErrorEnvelope } } },
    409: { description: "not dead", content: { "application/json": { schema: ErrorEnvelope } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/webhook-deliveries/{id}/redrive",
  summary: "Redrive a dead webhook delivery (dead → pending, tasks:write)",
  tags: ["notifications"],
  parameters: [idParam],
  responses: {
    200: { description: "redriven row", content: { "application/json": { schema: SuccessAny } } },
    404: { description: "not found", content: { "application/json": { schema: ErrorEnvelope } } },
    409: { description: "not dead", content: { "application/json": { schema: ErrorEnvelope } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/healthz",
  summary: "Liveness",
  tags: ["ops"],
  responses: {
    200: { description: "ok", content: { "application/json": { schema: SuccessAny } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/readyz",
  summary: "Readiness",
  tags: ["ops"],
  responses: {
    200: { description: "ready", content: { "application/json": { schema: SuccessAny } } },
    503: { description: "not ready", content: { "application/json": { schema: ErrorEnvelope } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/tokens",
  summary: "List API tokens (tokens:manage)",
  tags: ["tokens"],
  responses: {
    200: { description: "tokens", content: { "application/json": { schema: SuccessAny } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/tokens",
  summary: "Create API token (temporary: no auth, single default tenant)",
  tags: ["tokens"],
  request: {
    body: {
      content: {
        "application/json": {
          schema: {
            type: "object",
            properties: {
              name: ST,
              scopes: { type: "array", items: { type: "string" } },
            },
          },
        },
      },
    },
  },
  responses: {
    201: {
      description: "created with plaintext token",
      content: { "application/json": { schema: SuccessAny } },
    },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/tokens/whoami",
  summary: "Current token info",
  tags: ["tokens"],
  responses: {
    200: { description: "whoami", content: { "application/json": { schema: SuccessAny } } },
  },
});

const FieldAliasBody: SchemaObject = {
  type: "object",
  required: ["label", "field"],
  properties: {
    label: {
      ...ST,
      maxLength: 64,
      description: "模板占位符名（不含花括号；禁 '.', '{', '}'）",
      example: "频率",
    },
    field: {
      ...ST,
      maxLength: 128,
      description: "上游结果字段名或点号路径",
      example: "frequency",
    },
    valueMap: {
      type: "object",
      additionalProperties: { type: "string" },
      description: "枚举值翻译（原始码→显示文本）；缺省/null=纯别名",
      example: { "1": "一次", "2": "每天" },
    },
  },
};

registry.registerPath({
  method: "get",
  path: "/api/v1/field-aliases",
  summary: "List field aliases of current token (tasks:read)",
  tags: ["field-aliases"],
  description: "平台（token）维度的邮件模板字段别名，自服务。",
  responses: {
    200: { description: "aliases", content: { "application/json": { schema: SuccessAny } } },
    401: {
      description: "unauthorized",
      content: { "application/json": { schema: ErrorEnvelope } },
    },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/field-aliases",
  summary: "Create field alias (tasks:write)",
  tags: ["field-aliases"],
  request: {
    body: { content: { "application/json": { schema: FieldAliasBody } } },
  },
  responses: {
    201: {
      description: "created（同 label 重复 409）",
      content: { "application/json": { schema: SuccessAny } },
    },
    409: {
      description: "duplicate label",
      content: { "application/json": { schema: ErrorEnvelope } },
    },
  },
});

registry.registerPath({
  method: "put",
  path: "/api/v1/field-aliases/{id}",
  summary: "Update field alias (tasks:write)",
  tags: ["field-aliases"],
  parameters: [idParam],
  request: {
    body: {
      content: {
        "application/json": {
          schema: {
            ...FieldAliasBody,
            required: undefined,
            description: "任意子集；valueMap=null 清除翻译",
          },
        },
      },
    },
  },
  responses: {
    200: { description: "updated", content: { "application/json": { schema: SuccessAny } } },
    404: {
      description: "not found (or other token's)",
      content: { "application/json": { schema: ErrorEnvelope } },
    },
  },
});

registry.registerPath({
  method: "delete",
  path: "/api/v1/field-aliases/{id}",
  summary: "Delete field alias (tasks:write)",
  tags: ["field-aliases"],
  parameters: [idParam],
  responses: {
    204: { description: "deleted" },
    404: {
      description: "not found (or other token's)",
      content: { "application/json": { schema: ErrorEnvelope } },
    },
  },
});

registry.registerPath({
  method: "get", path: "/api/v1/dashboard", tags: ["operations"],
  summary: "Tenant scheduler overview (tasks:read)",
  responses: { 200: { description: "Logical run statistics, queue and worker load" } },
});

const executionFilter: ParameterObject = { name: "executionId", in: "query", schema: ST };
const kindFilter: ParameterObject = { name: "kind", in: "query", schema: { ...ST, enum: ["execution","review","email","webhook"] } };
for (const [path, summary, parameters] of [
  ["/incidents", "Tenant incidents", [pageParam, kindFilter]],
  ["/tasks/{id}/runs", "Logical runs and their attempts", [idParam, pageParam, executionFilter]],
  ["/tasks/{id}/history", "Redacted task audit and version history", [idParam, pageParam]],
] as const) {
  registry.registerPath({
    path: "/api/v1" + path, method: "get", tags: ["operations"], parameters: [...parameters],
    summary: summary + " (tasks:read)", responses: { 200: { description: "Page with items and more" } },
  });
}

registry.registerPath({
  path: "/api/v1/executions/{id}/callback", method: "post", tags: ["operations"],
  summary: "Complete an asynchronous HTTP execution using its X-Execution-Id",
  parameters: [idParam, { name: "X-Callback-Token", in: "header", required: true, schema: ST }],
  request: { body: { required: true, content: { "application/json": { schema: {
    type: "object", required: ["jobId", "status"], properties: {
      jobId: { ...ST, minLength: 1, maxLength: 191 }, status: { ...ST, enum: ["succeeded", "failed"] },
      message: { ...ST, maxLength: 2000 }, result: {},
    },
  } } } } },
  responses: {
    200: { description: "Settled or already settled with this outcome (data.duplicate)" },
    400: { description: "Invalid callback" }, 401: { description: "Invalid or expired credential" },
    409: { description: "Retry NOT_READY later. Other conflicts are final." },
    413: { description: "Body exceeds 256 KiB" },
  },
});

const revision: SchemaObject = { ...INT, minimum: 1 };
const operations: [string, string, Record<string, SchemaObject>][] = [
  ["/tasks/batch", "Pause or resume tasks", { enabled: BOOL, tasks: { type: "array", minItems: 1, maxItems: 100,
    items: { type: "object", required: ["id","version"], properties: { id: ST, version: revision } } } }],
  ["/tasks/{id}/history", "Restore an earlier version", { version: revision, target: revision }],
  ["/executions/{id}/resolve", "Confirm an unknown result", { status: { ...ST, enum: ["succeeded","failed"] }, note: ST }],
  ["/executions/{id}/replay", "Replay a terminal failure or missed schedule", { taskId: ST, mode: { ...ST, enum: ["original","latest"] } }],
];
for (const [path, summary, properties] of operations) {
  registry.registerPath({
    path: "/api/v1" + path, method: "post", tags: ["operations"], parameters: path.includes("{id}") ? [idParam] : [],
    summary: summary + " (tasks:write)", request: { body: { required: true, content: {
      "application/json": { schema: { type: "object", required: Object.keys(properties), properties } },
    } } }, responses: {
      [path.endsWith("/replay") ? 202 : 200]: { description: path.endsWith("/batch") ? "Check success for each task" : "Accepted" },
      409: { description: "State or version conflict" },
    },
  });
}

export function generateOpenApiDocument(): ReturnType<OpenApiGeneratorV3["generateDocument"]> {
  const generator = new OpenApiGeneratorV3(registry.definitions);
  return generator.generateDocument({
    openapi: "3.0.3",
    info: {
      title: "Scheduled Task Manager API",
      version: "1.0.0",
      description:
        "定时任务管理器。端点前缀 /api/v1。异步执行回调用 X-Callback-Token，管理接口用 x-api-token。",
    },
    servers: [{ url: "http://localhost:3000" }],
  });
}
