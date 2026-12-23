import { fail, ok, unauthorized } from "@/lib/api-envelope";
import { AppError } from "@/lib/errors";
import { completeCallback } from "@/modules/callback/service";

const limit = 256 * 1024;
type Context = { params: Promise<{ id: string }> };

export async function POST(req: Request, ctx: Context) {
  try {
    const token = req.headers.get("x-callback-token");
    if (!token || !/^[0-9a-f]{64}$/.test(token)) return unauthorized("missing or invalid callback token");
    const reader = req.body?.getReader();
    if (!reader) throw new AppError(400, "VALIDATION", "callback body required");
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > limit) {
        await reader.cancel();
        throw new AppError(413, "VALIDATION", "callback exceeds 256 KiB");
      }
      chunks.push(value);
    }
    let body: unknown;
    try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
    catch { throw new AppError(400, "VALIDATION", "invalid JSON"); }
    return ok(await completeCallback((await ctx.params).id, token, body));
  } catch (error) { return fail(error); }
}
