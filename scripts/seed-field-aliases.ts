import "dotenv/config";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { prisma } from "../src/lib/db";
import { authenticateToken } from "../src/modules/auth/service";
import { CreateFieldAliasSchema } from "../src/modules/field-alias/dto";
import { seedFieldAliases } from "../src/modules/field-alias/seed";
import { createAlias, listAliases } from "../src/modules/field-alias/service";

/**
 * 向 field_alias 表注入平台别名（token 维度）：
 *   tsx scripts/seed-field-aliases.ts                      # 扫描 api_token 全表，补齐标准 14 条
 *   tsx scripts/seed-field-aliases.ts --token sche-xxx     # 只补齐指定明文 token（与 x-api-token 同值）
 *   tsx scripts/seed-field-aliases.ts --token-id <id>      # 只补齐指定 token id（无需明文/密文）
 *   tsx scripts/seed-field-aliases.ts --token sche-xxx --file a.json
 * 标准集按 token_id 幂等写入，已存在 label 跳过；自定义清单仍走 service 层校验。
 * 不依赖 web 进程。Windows 注意：自定义 JSON 文件请存 UTF-8。
 */
async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      token: { type: "string", short: "t" },
      "token-id": { type: "string" },
      file: { type: "string", short: "f" },
    },
  });
  let tokenId = values["token-id"];
  if (values.token) {
    // 明文 token → token 记录 id；脚本侧复用 HTTP 鉴权同一层校验。
    const auth = await authenticateToken(values.token);
    if (!auth) {
      console.error("token 无效或已吊销");
      process.exit(1);
    }
    tokenId = auth.tokenId;
  }

  if (!values.file) {
    const result = await seedFieldAliases({ tokenId });
    if (tokenId && result.tokens === 0) {
      console.error("token 不存在");
      process.exitCode = 1;
      return;
    }
    console.log(
      `完成：扫描 token ${result.tokens} 个，新增 ${result.created}，跳过 ${result.skipped}`,
    );
    return;
  }

  if (!tokenId) {
    console.error("使用 --file 时必须提供 --token 或 --token-id");
    process.exit(1);
  }
  const rawList: unknown[] = JSON.parse(readFileSync(values.file, "utf8")) as unknown[];

  const existing = new Set((await listAliases(tokenId)).map((row) => row.label));
  let created = 0;
  let skipped = 0;
  for (const item of rawList) {
    const parsed = CreateFieldAliasSchema.safeParse(item);
    if (!parsed.success) {
      console.error("INVALID  ", JSON.stringify(item), "->", parsed.error.issues[0]?.message);
      process.exitCode = 1;
      continue;
    }
    if (existing.has(parsed.data.label)) {
      skipped += 1;
      console.log("SKIP     ", parsed.data.label, "（已存在）");
      continue;
    }
    await createAlias(tokenId, parsed.data);
    existing.add(parsed.data.label);
    created += 1;
    console.log("CREATED  ", parsed.data.label, "->", parsed.data.field);
  }
  console.log(`完成：新增 ${created}，跳过 ${skipped}，非法 ${rawList.length - created - skipped}`);
}

main()
  .catch((error) => {
    console.error((error as Error).message);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
