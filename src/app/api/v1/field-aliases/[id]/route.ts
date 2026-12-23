import { fail, noContent, ok } from "@/lib/api-envelope";
import { requireAuth } from "@/modules/auth/middleware";
import * as fieldAliasService from "@/modules/field-alias/service";
import type { NextRequest } from "next/server";

/**
 * 单个别名资源（token=平台维度自服务）：where 恒带当前鉴权 token，
 * id 指向他人别名时 0 行命中 → 404（不暴露存在性）。
 * PUT    /api/v1/field-aliases/:id → 更新（label/field/valueMap 任意子集；label 撞已有 → 409）
 * DELETE /api/v1/field-aliases/:id → 204 删除
 */

export const runtime = "nodejs";

type Ctx = { params: Promise<{ id: string }> };

export const PUT = requireAuth({ scopes: ["tasks:write"] })(
  async (req: NextRequest, auth, ctx: Ctx): Promise<Response> => {
    try {
      const { id } = await ctx.params;
      const body = await req.json();
      return ok(await fieldAliasService.updateAlias(auth.tokenId, id, body));
    } catch (error) {
      return fail(error);
    }
  },
);

export const DELETE = requireAuth({ scopes: ["tasks:write"] })(
  async (_req: NextRequest, auth, ctx: Ctx): Promise<Response> => {
    try {
      const { id } = await ctx.params;
      await fieldAliasService.deleteAlias(auth.tokenId, id);
      return noContent();
    } catch (error) {
      return fail(error);
    }
  },
);
