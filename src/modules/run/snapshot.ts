import { config } from "@/lib/config";
import { decryptJson, encryptJson, encryptSecret } from "@/lib/crypto";
import type { FieldAliasEntry } from "@/modules/field-alias/dto";

export interface RunTaskDefinition {
  id: string;
  version?: number;
  signingKeyFrozen?: boolean;
  taskType: "http" | "noop";
  payload: Record<string, unknown>;
  payloadSecrets: Uint8Array | null;
  timeoutMs: number;
  callbackTimeoutMs?: number | null;
  maxAttempts: number;
  retryUnknownResult?: boolean;
  /** 同次调度内重试等待基线（毫秒）；缺省/null=默认退避（1s 起，实际 0~min(封顶,基线×2ⁿ)，封顶=max(30s,基线)） */
  retryDelayMs?: number | null;
  tenantId: string;
  taskName: string;
  recipients: string[];
  notifyOn: string[];
  webhookUrl: string | null;
  webhookSecret: Uint8Array | null;
  systemUserId?: string | null;
  /** 任务执行请求签名密钥（加密字节；Phase 2 对方按任务验签后启用，当前取值恒走 env） */
  execSignSecret?: Uint8Array | null;
  /** 邮件标题模板；null=默认标题 */
  emailSubjectTemplate?: string | null;
  /** 邮件正文模板（HTML）；null=默认 React Email */
  emailBodyTemplate?: string | null;
  /** 失败专用标题模板；null=回退成功模板 */
  emailSubjectTemplateFailed?: string | null;
  /** 失败专用正文模板；null=回退成功模板 */
  emailBodyTemplateFailed?: string | null;
  /** 附件 URL 模板；null=无附件 */
  emailAttachmentUrlTemplate?: string | null;
  /** 平台字段别名（token 维度，领取 READ 阶段冻结）；null=该 token 未配置 */
  fieldAliases?: FieldAliasEntry[] | null;
}

// 仅序列化执行定义，不复制 Task 的运行状态。密文列先显式编码，避免 Buffer 的隐式 JSON 转换。
function encode(bytes?: Uint8Array | null) {
  return bytes ? Buffer.from(bytes).toString("base64") : null;
}

function decode(value: string | null) {
  return value ? Buffer.from(value, "base64") : null;
}

export function freezeExecution(task: RunTaskDefinition) {
  const signingKey = !task.signingKeyFrozen && config.TASK_CALLBACK_SIGN_SECRET
    ? encryptSecret(config.TASK_CALLBACK_SIGN_SECRET)
    : task.execSignSecret;
  return new Uint8Array(encryptJson({
    ...task,
    payloadSecrets: encode(task.payloadSecrets),
    webhookSecret: encode(task.webhookSecret),
    execSignSecret: encode(signingKey),
    signingKeyFrozen: true,
  }));
}

// 限流按入队时的目标主机统计，避免任务编辑改变旧 Run 的归属。
export function downstreamHost(task: RunTaskDefinition) {
  const url = task.payload?.url;
  if (task.taskType !== "http" || typeof url !== "string" || !URL.canParse(url)) return null;
  return new URL(url).hostname.toLowerCase().replace(/\.$/, "") || null;
}

export function restoreExecution(bytes: Uint8Array, taskId: string, tenantId: string): RunTaskDefinition {
  const saved = decryptJson(bytes) as Omit<RunTaskDefinition, "payloadSecrets" | "webhookSecret" | "execSignSecret"> & {
    payloadSecrets: string | null;
    webhookSecret: string | null;
    execSignSecret: string | null;
  };
  if (saved.id !== taskId || saved.tenantId !== tenantId || !Number.isInteger(saved.maxAttempts)) {
    throw new Error("invalid execution snapshot");
  }
  return {
    ...saved,
    payloadSecrets: decode(saved.payloadSecrets),
    webhookSecret: decode(saved.webhookSecret),
    execSignSecret: decode(saved.execSignSecret),
  };
}
