import { fail, ok, okCreated } from "@/lib/api-envelope";
import { requireAuth } from "@/modules/auth/middleware";
import * as fieldAliasService from "@/modules/field-alias/service";
import type { NextRequest } from "next/server";

/**
 * 字段别名资源（token=平台维度自服务）：操作对象恒为当前鉴权 token，
 * 不收 token_id 参数（无法读改他人映射）。label/field/valueMap 语义见 field-alias/dto.ts。
 * GET  /api/v1/field-aliases → 当前 token 的全部别名
 * POST /api/v1/field-aliases → 201 创建（同 label 重复 → 409）
 */

export const runtime = "nodejs";

export const GET = requireAuth({ scopes: ["tasks:read"] })(
  async (_req: NextRequest, auth): Promise<Response> => {
    try {
      return ok(await fieldAliasService.listAliases(auth.tokenId));
    } catch (error) {
      return fail(error);
    }
  },
);

export const POST = requireAuth({ scopes: ["tasks:write"] })(
  async (req: NextRequest, auth): Promise<Response> => {
    try {
      const body = await req.json();
      return okCreated(await fieldAliasService.createAlias(auth.tokenId, body));
    } catch (error) {
      return fail(error);
    }
  },
);
