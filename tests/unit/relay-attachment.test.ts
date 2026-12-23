import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveAttachmentName } from "../../src/lib/attachment";
import { config } from "../../src/lib/config";
import {
  downloadAttachment,
  resolveAttachment,
  sanitizeAttachmentFilename,
} from "../../notifier/email";

/**
 * P0-2：附件下载逐跳 SSRF 复核（fetch 全 stub，不出网；初始 URL 用字面 IP，
 * 结构检查即过、无需 DNS；跳转目标走真实 checkUrlForSsrf）。
 */

const FILE_URL = "http://127.0.0.1:9/files/report.csv";

function fileResponse(body: string): Response {
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/csv", "content-length": String(body.length) },
  });
}

function redirectResponse(location: string): Response {
  return new Response(null, { status: 302, headers: { location } });
}

function streamResponse(totalBytes: number, chunkBytes: number): Response {
  let sent = 0;
  const stream = new ReadableStream({
    pull(c) {
      if (sent >= totalBytes) {
        c.close();
        return;
      }
      const n = Math.min(chunkBytes, totalBytes - sent);
      sent += n;
      c.enqueue(new Uint8Array(n));
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "application/octet-stream" },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("sanitizeAttachmentFilename", () => {
  it("keeps the last segment and drops query", () => {
    expect(sanitizeAttachmentFilename("http://x/a/b/c.pdf?token=1")).toBe("c.pdf");
  });

  it("falls back for empty/relative names", () => {
    expect(sanitizeAttachmentFilename("http://x/")).toBe("attachment");
    expect(sanitizeAttachmentFilename("...")).toBe("attachment");
  });

  it("preserves the full filename from a long URL", () => {
    const name = `${"a".repeat(300)}.pdf`;
    expect(sanitizeAttachmentFilename(`http://x/${name}?token=1`)).toBe(name);
  });
});

describe("resolveAttachmentName (fileName 优先 → fileUrl 兜底，缺后缀补齐)", () => {
  it("prefers explicit fileName, extension merged from fileUrl", () => {
    expect(resolveAttachmentName("季度报表", "http://x/a/b/data.csv?sig=1")).toBe("季度报表.csv");
  });

  it("fileName with its own extension stays intact", () => {
    expect(resolveAttachmentName("报表.FINAL.pdf", "http://x/a/data.csv")).toBe("报表.FINAL.pdf");
    expect(resolveAttachmentName("数据出.csv", "http://x/a/data.xz")).toBe("数据出.csv");
  });

  it("dot-in-middle business names are not treated as extension", () => {
    expect(resolveAttachmentName("报告.v1::最终", "http://x/a/data.csv")).toBe("报告.v1::最终.csv");
    expect(resolveAttachmentName("报告.v1::最终", null)).toBe("报告.v1::最终");
  });

  it("falls back to URL last segment when fileName missing", () => {
    expect(resolveAttachmentName(null, "http://x/a/b/data.csv?sig=1")).toBe("data.csv");
  });

  it("null when neither given (no attachment intended)", () => {
    expect(resolveAttachmentName(null, null)).toBeNull();
    expect(resolveAttachmentName("", "")).toBeNull();
  });

  it("blank-ish fileName counts as missing (hand over to URL)", () => {
    expect(resolveAttachmentName("   ", "http://x/a/f.txt")).toBe("f.txt");
  });
});

describe("downloadAttachment", () => {
  it("downloads a direct 200", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => fileResponse("a,b\n1,2\n")),
    );
    const att = await downloadAttachment(FILE_URL);
    expect(att?.filename).toBe("report.csv");
    expect(att?.content.toString()).toBe("a,b\n1,2\n");
    expect(att?.contentType).toBe("text/csv");
  });

  it("follows a clean redirect and returns the final body", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === FILE_URL) {
        return redirectResponse("http://127.0.0.1:9/files/real.csv");
      }
      return fileResponse("real");
    });
    vi.stubGlobal("fetch", fetchMock);
    const att = await downloadAttachment(FILE_URL);
    expect(att?.content.toString()).toBe("real");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("blocks redirect to metadata host without following (target zero hits)", async () => {
    const fetchMock = vi.fn(async () => redirectResponse("http://metadata.google.internal/x"));
    vi.stubGlobal("fetch", fetchMock);
    await expect(downloadAttachment(FILE_URL)).resolves.toBeNull();
    // 只发了首跳请求，目标零命中
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("gives up after MAX_REDIRECTS hops", async () => {
    const fetchMock = vi.fn(async () => redirectResponse("http://127.0.0.1:9/files/loop"));
    vi.stubGlobal("fetch", fetchMock);
    await expect(downloadAttachment("http://127.0.0.1:9/files/loop")).resolves.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(4); // hop0..3，hop3 达上限
  });

  it("rejects oversize via content-length without reading body", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(null, {
          status: 200,
          headers: { "content-length": String(11 * 1024 * 1024) },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    // 显式 2MB 上限（默认已是 20MB，此处保原用例意图）
    await expect(downloadAttachment(FILE_URL, 2 * 1024 * 1024)).resolves.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("rejects a blocked initial url without fetching", async () => {
    const fetchMock = vi.fn(async () => fileResponse("x"));
    vi.stubGlobal("fetch", fetchMock);
    await expect(downloadAttachment("http://metadata.google.internal/x")).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("link-only over inline limit via content-length (body never read)", async () => {
    // 显式 2MB 上限：3MB 声明直接跳过，连 body 都不读（默认已是 20MB）
    const fetchMock = vi.fn(
      async () =>
        new Response(null, {
          status: 200,
          headers: { "content-length": String(3 * 1024 * 1024) },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    await expect(downloadAttachment(FILE_URL, 2 * 1024 * 1024)).resolves.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("custom inline limit admits bigger files", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => fileResponse("big")),
    );
    const att = await downloadAttachment(FILE_URL, 5 * 1024 * 1024);
    expect(att?.content.toString()).toBe("big");
  });

  it("streamed body over limit aborts mid-read (no content-length trust)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => streamResponse(3 * 1024 * 1024, 512 * 1024)),
    );
    // 显式 2MB 上限（默认已是 20MB，此处保原用例意图）
    await expect(downloadAttachment(FILE_URL, 2 * 1024 * 1024)).resolves.toBeNull();
  });

  it("streamed body within limit attaches", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => streamResponse(100, 64)),
    );
    const att = await downloadAttachment(FILE_URL);
    expect(att?.content.byteLength).toBe(100);
  });

  it("mid-stream error degrades to null instead of throwing", async () => {
    const bad = new Response(
      new ReadableStream({
        start(c) {
          c.error(new Error("boom"));
        },
      }),
      { status: 200 },
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => bad),
    );
    await expect(downloadAttachment(FILE_URL)).resolves.toBeNull();
  });

  it("inline 0 is link-only mode without any fetch", async () => {
    const fetchMock = vi.fn(async () => fileResponse("x"));
    vi.stubGlobal("fetch", fetchMock);
    await expect(downloadAttachment(FILE_URL, 0)).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("prefers the persisted fileName over the URL basename (download)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => fileResponse("body")),
    );
    const att = await downloadAttachment(FILE_URL, config.ATTACHMENT_INLINE_MAX_BYTES, "季度报表");
    expect(att?.filename).toBe("季度报表.csv");
  });

  it("falls back to URL basename when preferred name is empty/null (download)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => fileResponse("body")),
    );
    const att = await downloadAttachment(FILE_URL, config.ATTACHMENT_INLINE_MAX_BYTES, null);
    expect(att?.filename).toBe("report.csv");
  });
});

describe("resolveAttachment (HEAD content-length gate + href)", () => {
  function headResponse(opts: {
    length?: number;
    type?: string;
    status?: number;
    location?: string;
  }): Response {
    const headers: Record<string, string> = {};
    if (opts.length !== undefined) {
      headers["content-length"] = String(opts.length);
    }
    if (opts.type) {
      headers["content-type"] = opts.type;
    }
    if (opts.location) {
      headers.location = opts.location;
    }
    return new Response(null, { status: opts.status ?? 200, headers });
  }

  it("returns href without GET when HEAD length within limit", async () => {
    const fetchMock = vi.fn(async (_input: unknown, init?: { method?: string }) => {
      if (init?.method === "HEAD") {
        return headResponse({ length: 1024, type: "application/octet-stream" });
      }
      return fileResponse("should-not-download");
    });
    vi.stubGlobal("fetch", fetchMock);
    const att = await resolveAttachment(FILE_URL);
    expect(att).toMatchObject({ href: FILE_URL, filename: "report.csv" });
    // 只有 HEAD，没有 GET
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((fetchMock.mock.calls[0]?.[1] as { method?: string })?.method).toBe("HEAD");
  });

  it("link-only when HEAD length over default 20MB (no GET)", async () => {
    const fetchMock = vi.fn(async () => headResponse({ length: 21 * 1024 * 1024 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(resolveAttachment(FILE_URL)).resolves.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("falls back to GET buffer when HEAD has no length", async () => {
    const fetchMock = vi.fn(async (_input: unknown, init?: { method?: string }) => {
      if (init?.method === "HEAD") {
        return headResponse({});
      }
      return fileResponse("fallback-body");
    });
    vi.stubGlobal("fetch", fetchMock);
    const att = await resolveAttachment(FILE_URL);
    expect(att && "content" in att && att.content.toString()).toBe("fallback-body");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("falls back to GET buffer when HEAD is rejected (405)", async () => {
    const fetchMock = vi.fn(async (_input: unknown, init?: { method?: string }) => {
      if (init?.method === "HEAD") {
        return headResponse({ status: 405 });
      }
      return fileResponse("get-ok");
    });
    vi.stubGlobal("fetch", fetchMock);
    const att = await resolveAttachment(FILE_URL);
    expect(att && "content" in att && att.content.toString()).toBe("get-ok");
  });

  it("blocks HEAD redirect to metadata host without following", async () => {
    // 真实服务 GET 同样会跳转：HEAD 被禁后回退的 GET 也在首跳被禁，零触达目标
    const fetchMock = vi.fn(async () => redirectResponse("http://metadata.google.internal/x"));
    vi.stubGlobal("fetch", fetchMock);
    await expect(resolveAttachment(FILE_URL)).resolves.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2); // HEAD 首跳 + 回退 GET 首跳
  });

  it("inline 0 is link-only without any fetch", async () => {
    const fetchMock = vi.fn(async () => headResponse({ length: 10 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(resolveAttachment(FILE_URL, 0)).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("prefers the persisted fileName over the URL basename (href branch too)", async () => {
    const fetchMock = vi.fn(async () => headResponse({ length: 1024 }));
    vi.stubGlobal("fetch", fetchMock);
    const att = await resolveAttachment(FILE_URL, config.ATTACHMENT_INLINE_MAX_BYTES, "数据导出");
    expect(att).toMatchObject({ href: FILE_URL, filename: "数据导出.csv" });
  });

  it("keeps the full filename and its extension when relaying a long title", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => headResponse({ length: 1024 })));
    const title = "报".repeat(255);
    const persisted = resolveAttachmentName(title, FILE_URL);
    expect(persisted).toBe(`${title}.csv`);
    const att = await resolveAttachment(FILE_URL, config.ATTACHMENT_INLINE_MAX_BYTES, persisted);
    expect(att?.filename).toBe(persisted);
  });

  it("falls back to URL basename when preferred name absent (href branch)", async () => {
    const fetchMock = vi.fn(async () => headResponse({ length: 1024 }));
    vi.stubGlobal("fetch", fetchMock);
    const att = await resolveAttachment(FILE_URL);
    expect((att as { filename?: string }).filename).toBe("report.csv");
  });
});
