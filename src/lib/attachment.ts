/**
 * 附件文件名解析：邮件里贴/链的展示名统一走这里（worker 中继与 web 渲染同源，禁止双实现）。
 */

/** 文件名清洗：去 query、解转义、只留最后一段、去控制字符与前导点、截断 128。
 * 拿不到合法名时回退 "attachment"（附件缺名不断联）。 */
export function sanitizeAttachmentFilename(raw: string): string {
  let name = raw.split("?")[0] ?? "";
  try {
    name = decodeURIComponent(name);
  } catch {
    // 非法转义保留原文继续清洗
  }
  name = name.split("/").pop()?.split("\\").pop() ?? "";
  name = name
    // biome-ignore lint/suspicious/noControlCharactersInRegex: 剥离附件名里的控制字符正是本函数职责
    .replace(/[\0-\x1f\x7f]/g, "")
    .replace(/^[. ]+|[. ]+$/g, "")
    .trim();
  if (name.length > 128) {
    name = name.slice(0, 128);
  }
  return name || "attachment";
}

/**
 * 从候选串提取「看起来像扩展名」的尾巴（仅限 1~10 位字母数字，如 csv/txt/gz）。
 * 非尾部点/空尾点/点前为空/伪扩展（"name.v1::最终"）一律判 null，避免把中文业务名中间的点当扩展。
 * 返回小写。
 */
export function extractFilenameExtension(source: string): string | null {
  const name = sanitizeAttachmentFilename(source);
  // 兜底哨兵（无真实尾段）不算有扩展名
  if (name === "attachment") return null;
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return null;
  const ext = name.slice(dot + 1);
  return /^[A-Za-z0-9]{1,10}$/.test(ext) ? ext.toLowerCase() : null;
}

/**
 * 展示名缺扩展名时用扩展名来源（另一侧的名称/URL）补齐：
 * "季度报表" + …/data.csv → "季度报表.csv"；自带扩展名（"报表.pdf"）原样保留。
 */
export function mergeFilenameExtension(baseRaw: string, extSource: unknown): string {
  const base = sanitizeAttachmentFilename(baseRaw);
  if (extractFilenameExtension(base)) return base;
  const ext = typeof extSource === "string" ? extractFilenameExtension(extSource) : null;
  return ext ? `${base}.${ext}` : base;
}

/**
 * 附件名解出：优先用上游显式给的 fileName（业务语义名，如 "季度报表"），缺扩展名时从
 * fileUrl 补齐（→ "季度报表.csv"）； fileName 缺失再从 fileUrl 取最后一段（落地名）。
 * 都拿不到回 null（调用方走 URL 兜底/不落列）。
 * 返回值经过了 sanitizeAttachmentFilename 同款清洗（截断/去控制字符），可直接进邮件标题。
 */
export function resolveAttachmentName(fileName: unknown, fileUrl: unknown): string | null {
  const hasName = typeof fileName === "string" && fileName.trim() !== "";
  const hasUrl = typeof fileUrl === "string" && fileUrl.trim() !== "";
  if (hasName && hasUrl) return mergeFilenameExtension(fileName, fileUrl);
  if (hasName) return sanitizeAttachmentFilename(fileName);
  if (hasUrl) return sanitizeAttachmentFilename(fileUrl);
  return null;
}
