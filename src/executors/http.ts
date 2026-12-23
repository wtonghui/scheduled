import { config } from "@/lib/config";
import { decryptJson, decryptSecret } from "@/lib/crypto";
import { HttpError } from "@/lib/errors";
import { logger } from "@/lib/logger";
import { MAX_REDIRECTS, checkUrlForSsrf } from "@/lib/ssrf";
import { buildTaskSignature } from "@/modules/webhook/signature";
import type { TaskExecutor } from "@/executors/registry";

/**
 * HTTP 执行器（research.md / spec 澄清）：
 * - 2xx = 成功；4xx（除 429）= 永久失败；5xx/429/连接错误/超时 = 可重试（FR-019）。
 * - 执行前 SSRF 校验（结构 + DNS），重定向 ≤3 跳且每跳重新校验（FR-018）。
 * - payload_secrets 在内存解密后注入 params/headers/body，明文不入日志。
 * - 结果完整写入 logger（url 只记 origin+pathname：并入的 params query 可能来自加密 secrets，
 *   不能进明文日志）；body 按上限整包读取，不支持流式增量消费（2026-10-19 移除）。
 * - 日志 url 只记 origin+pathname：并入的 params query 可能来自加密 secrets，不能进明文日志。
 */

/** 把 params 键值对并入 URL query（同名键覆盖；host/path 不变，不影响 SSRF 判定）。 */
function withParams(
  url: string,
  params: Record<string, string | number | boolean> | undefined,
): string {
  if (!params) {
    return url;
  }
  const u = new URL(url);
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) {
      continue;
    }
    u.searchParams.set(key, String(value));
  }
  return u.toString();
}

/** 日志里的 url 只记 origin+pathname（query 剔除，避免加密 params 入明文日志）。 */
function logSafeUrl(url: string): string {
  const u = new URL(url);
  u.search = "";
  u.hash = "";
  return u.toString();
}

/**
 * 签名密钥解析：env 共享密钥优先（对方单密钥验签，只能用它）；
 * env 未配则回退任务自生成密钥（对方升级成按任务验签后启用）。
 * 都没有 → null（不签名，原样发出）。
 */
export function resolveSignSecret(
  envSecret: string | undefined,
  perTaskBytes?: Uint8Array | null,
): string | null {
  if (envSecret) {
    return envSecret;
  }
  if (perTaskBytes) {
    return decryptSecret(perTaskBytes);
  }
  return null;
}

/** 响应整包读取上限：超过即终止并报错（不截断日志、也不把整包压进内存）。 */
export const MAX_RESPONSE_BODY_BYTES = 64 * 1024 * 1024;

/**
 * 有上限地把响应 body 读成字符串：边读边累计，超过 `maxBytes` 即取消并抛错，
 * 防止失控上游（超大 JSON/下载）把 worker 内存撑爆。
 */
export async function readBodyBytesLimited(
  response: Response,
  signal: AbortSignal,
  maxBytes: number,
): Promise<string> {
  if (!response.body) {
    return "";
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let result = "";
  let total = 0;
  for (;;) {
    let chunk: Uint8Array;
    try {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      chunk = value;
    } catch (error) {
      // 中止（超时/任务取消）或流错误
      if (signal.aborted) {
        throw Object.assign(new Error("http request aborted"), { code: "UND_ERR_ABORTED" });
      }
      throw error;
    }
    total += chunk.length;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error(`http response body exceeded ${maxBytes} bytes`);
    }
    result += decoder.decode(chunk, { stream: true });
  }
  result += decoder.decode();
  return result;
}

export const httpExecutor: TaskExecutor = async ({
  task,
  signal,
  attempt,
  runId,
  logicalRunId,
  callbackToken,
  triggerType,
}) => {
  const payload = (task.payload ?? {}) as Record<string, unknown>;
  const url = payload.url as string | undefined;
  if (!url) {
    throw new Error("http task requires payload.url");
  }
  const method = (payload.method as string) ?? "GET";

  // 敏感字段解密（内存）
  let secrets: Record<string, unknown> = {};
  if (task.payloadSecrets) {
    secrets = (decryptJson(task.payloadSecrets) ?? {}) as Record<string, unknown>;
  }
  const headers = {
    ...((secrets.headers as Record<string, string> | undefined) ?? {}),
    ...((payload.headers as Record<string, string> | undefined) ?? {}),
  };
  const bodyValue = secrets.body ?? payload.body;
  // query 参数（加密段优先；url 已含的 query 会与原值合并，同名以 params 为准）
  const params = (secrets.params ?? payload.params) as
    | Record<string, string | number | boolean>
    | undefined;

  // SSRF：首次请求（对原始 url 判定；params 只改 query 不改 host）
  const firstCheck = await checkUrlForSsrf(url);
  if (!firstCheck.ok) {
    throw new Error(`ssrf blocked: ${firstCheck.reason}`);
  }

  let currentUrl = withParams(url, params);
  let redirects = 0;
  const fetchInit: RequestInit = {
    method,
    headers,
    redirect: "manual",
    signal,
  };
  if (bodyValue !== undefined && bodyValue !== null && method !== "GET" && method !== "HEAD") {
    fetchInit.body = String(bodyValue);
  }

  // 大小写不同的同名头也要覆盖，避免 fetch 将多个值合并成无效的幂等键。
  for (const name of Object.keys(headers)) {
    if (/^x-(task-id|run-id|execution-id|attempt|trigger-type|scheduled-signature)$/i.test(name)
      || (callbackToken && name.toLowerCase() === "x-callback-token")) {
      delete headers[name];
    }
  }
  headers["X-Task-Id"] = task.id;
  if (callbackToken) headers["X-Callback-Token"] = callbackToken;
  headers["X-Attempt"] = String(attempt);
  if (runId) {
    headers["X-Run-Id"] = logicalRunId ?? runId;
    headers["X-Execution-Id"] = runId;
  }

  // 调度平台回调签名（对接 sqleditor execute-callback）。
  // rawBody 取实际发出的精确字节（无 body 按 ""，与对方"空 body 签 t."口径一致）；
  // 平台头覆盖同名用户头；重定向复用同一 fetchInit（t 在对方 300s 容忍窗内有效）。
  // 密钥与签名值永不进日志（本函数所有日志均不含 headers）。
  const signSecret = resolveSignSecret(task.signingKeyFrozen ? undefined : config.TASK_CALLBACK_SIGN_SECRET, task.execSignSecret);
  if (signSecret) {
    const rawBody = typeof fetchInit.body === "string" ? fetchInit.body : "";
    const timestampSec = Math.floor(Date.now() / 1000);
    headers["X-Scheduled-Signature"] = buildTaskSignature(signSecret, timestampSec, rawBody);
    if (triggerType != null) {
      headers["X-Trigger-Type"] = String(triggerType);
    }
    logger.info(
      {
        taskId: task.id,
        runId: runId ?? null,
        triggerType: triggerType ?? null,
        signTimestamp: timestampSec,
        hasBody: rawBody.length > 0,
      },
      "task callback signed: X-Scheduled-Signature + X-Execution-Id + X-Trigger-Type attached",
    );
  }

  for (;;) {
    let response: Response;
    try {
      response = await fetch(currentUrl, fetchInit);
    } catch (error) {
      // 中止（超时）或网络错误
      if (signal.aborted) {
        throw Object.assign(new Error("http request aborted"), { code: "UND_ERR_ABORTED" });
      }
      throw error;
    }

    // 重定向：手动跟随，逐跳 SSRF 复核
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) {
        throw new HttpError(response.status, `redirect without location (HTTP ${response.status})`);
      }
      redirects += 1;
      if (redirects > MAX_REDIRECTS) {
        throw new Error(`too many redirects (max ${MAX_REDIRECTS})`);
      }
      const nextUrl = new URL(location, currentUrl).toString();
      if (callbackToken && new URL(nextUrl).origin !== new URL(currentUrl).origin) {
        throw new HttpError(422, "async task cannot redirect its callback credential to another origin");
      }
      const hopCheck = await checkUrlForSsrf(nextUrl);
      if (!hopCheck.ok) {
        throw new Error(`redirect blocked by ssrf policy: ${hopCheck.reason}`);
      }
      currentUrl = nextUrl;
      continue;
    }

    if (response.status >= 200 && response.status < 300) {
      const contentType = response.headers.get("content-type") ?? "";
      const started = Date.now();

      // body 按 content-type 解析，非 JSON（或声明 JSON 却解析失败）保留原文。
      // 此前无条件 response.json()，纯文本/空 body 的 2xx 会被 SyntaxError 误判为任务失败。
      const raw = await readBodyBytesLimited(response, signal, MAX_RESPONSE_BODY_BYTES);
      let data: unknown = raw;
      if (contentType.includes("json")) {
        try {
          data = JSON.parse(raw) as unknown;
        } catch {
          // 解析失败保原文，仍按成功处理
        }
      }
      logger.info(
        {
          task_id: task.id,
          attempt,
          status: response.status,
          url: logSafeUrl(currentUrl),
          bytes: raw.length,
          duration_ms: Date.now() - started,
          data: callbackToken ? undefined : data,
        },
        "http task ok",
      );
      return { result: { status: response.status, redirects, attempt, data } };
    }

    // 429 与 5xx → 可重试
    if (response.status === 429 || response.status >= 500) {
      throw new HttpError(response.status, `upstream HTTP ${response.status} (retryable)`);
    }

    // 4xx（除 429）→ 永久失败
    throw new HttpError(response.status, `upstream HTTP ${response.status} (permanent)`);
  }
};
