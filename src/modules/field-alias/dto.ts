import { z } from "zod";

/**
 * 邮件模板字段别名 DTO（token=平台维度）。
 * label 是模板里写的占位符名（{频率}），field 指向上游结果字段（可点号路径），
 * valueMap 可选做枚举值翻译（原始码→人类可读文本，如 "1"→"一次"）。
 * 渲染链路用 FieldAliasEntry（claim 时冻结进执行行 notify_snapshot）。
 */

/** 渲染/快照用的归一化别名条目（无 id/时间戳——按值冻结）。 */
export interface FieldAliasEntry {
  /** 模板占位符名（不含花括号，如 "频率"）。 */
  label: string;
  /** 上游字段名或点号路径（如 "frequency" / "detail.rate"）。 */
  field: string;
  /** 枚举翻译表；null=纯别名直取原值。键=原始值字符串化（"1"/"true"）。 */
  valueMap: Record<string, string> | null;
}

/** 模板占位符名：非空、≤64、不含 '.', '{', '}'（防点号路径解析/定界符歧义）。 */
export const FieldAliasLabelSchema = z
  .string()
  .trim()
  .min(1, "label is required")
  .max(64, "label too long")
  .refine((v) => !/[.{}]/.test(v), { message: "label must not contain '.', '{' or '}'" });

/** 上游字段名或点号路径（对平铺后的模板上下文取值）。 */
export const FieldAliasFieldSchema = z
  .string()
  .trim()
  .min(1, "field is required")
  .max(128, "field too long");

/** 枚举值翻译表：键=原始值字符串化，值=显示文本；键不做花括号限制（枚举值可含任意字符）。 */
export const FieldAliasValueMapSchema = z.record(z.string().trim().min(1), z.string());

export const CreateFieldAliasSchema = z.object({
  label: FieldAliasLabelSchema,
  field: FieldAliasFieldSchema,
  /** 可选枚举翻译；null/缺省=纯别名。 */
  valueMap: FieldAliasValueMapSchema.nullish(),
});

export const UpdateFieldAliasSchema = z
  .object({
    label: FieldAliasLabelSchema.optional(),
    field: FieldAliasFieldSchema.optional(),
    /** null=显式清除翻译表（回纯别名）；undefined=不改。 */
    valueMap: FieldAliasValueMapSchema.nullish(),
  })
  .refine((v) => v.label !== undefined || v.field !== undefined || v.valueMap !== undefined, {
    message: "at least one of label/field/valueMap is required",
  });
