import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TaskExecutorInput } from "../../src/modules/execution/registry";

const { infoMock } = vi.hoisted(() => ({ infoMock: vi.fn() }));

vi.mock("../../src/lib/logger", () => ({
  logger: { info: infoMock, warn: vi.fn(), error: vi.fn() },
}));

vi.mock("../../src/lib/ssrf", () => ({
  MAX_REDIRECTS: 3,
  checkUrlForSsrf: vi.fn(async () => ({ ok: true })),
}));

import { httpExecutor, readBodyBytesLimited } from "../../src/modules/execution/executors/http";

/**
 * HTTP 执行器单元测试（无 DB）：
 * - 2xx 成功并把完整结果写入 logger（url 只记 origin+pathname，query 剔除）。
 * - 5xx/429 可重试、4xx 永久失败、redirect 逐跳、abort 映射。
 */

const fetchMock = vi.fn();
vi.stubGlobal("fetch", fetchMock);

function taskInput(
  payload: Record<string, unknown>,
  overrides: Partial<TaskExecutorInput> = {},
): TaskExecutorInput {
  return {
    task: { id: "task-1", taskType: "http", payload, payloadSecrets: null, timeoutMs: 30_000 },
    attempt: 1,
    signal: new AbortController().signal,
    ...overrides,
  };
}

beforeEach(() => {
  infoMock.mockClear();
  fetchMock.mockReset();
});

describe("httpExecutor", () => {
  it("returns parsed JSON data and logs http task ok with url query stripped", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true, count: 3 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const result = await httpExecutor(
      taskInput({ url: "https://api.example.test/jobs?token=hidden-secret", method: "GET" }),
    );
    expect(result.result).toMatchObject({
      status: 200,
      redirects: 0,
      data: { ok: true, count: 3 },
    });
    const okLog = infoMock.mock.calls.find(([, msg]) => msg === "http task ok");
    expect(okLog?.[0]).toMatchObject({
      status: 200,
      url: "https://api.example.test/jobs", // query（可能含秘密）不入日志
      data: { ok: true, count: 3 },
    });
  });

  it("keeps raw text when content-type is not json", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response("pong", { status: 200, headers: { "content-type": "text/plain" } }),
    );
    const result = await httpExecutor(taskInput({ url: "https://api.example.test/ping" }));
    expect(result.result).toMatchObject({ status: 200, data: "pong" });
  });

  it("follows redirects manually and re-checks each hop", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { location: "https://api.example.test/final" } }),
    );
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const result = await httpExecutor(taskInput({ url: "https://api.example.test/start" }));
    expect(result.result).toMatchObject({ status: 200, redirects: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("httpExecutor · errors", () => {
  it("throws retryable HttpError on 5xx", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: "boom" }), {
        status: 500,
        headers: { "content-type": "application/json" },
      }),
    );
    await expect(
      httpExecutor(taskInput({ url: "https://api.example.test/x" })),
    ).rejects.toMatchObject({ status: 500 });
  });

  it("throws permanent HttpError on 4xx", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: "missing" }), {
        status: 404,
        headers: { "content-type": "application/json" },
      }),
    );
    await expect(
      httpExecutor(taskInput({ url: "https://api.example.test/x" })),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("maps aborted request to UND_ERR_ABORTED", async () => {
    const controller = new AbortController();
    controller.abort();
    fetchMock.mockRejectedValueOnce(new DOMException("aborted", "AbortError"));
    await expect(
      httpExecutor(taskInput({ url: "https://api.example.test/x" }, { signal: controller.signal })),
    ).rejects.toMatchObject({ code: "UND_ERR_ABORTED" });
  });
});

describe("httpExecutor · body limit", () => {
  it("returns the full body while under the cap", async () => {
    const body = await readBodyBytesLimited(
      new Response("hello"),
      new AbortController().signal,
      100,
    );
    expect(body).toBe("hello");
  });

  it("rejects when a non-streaming body exceeds the byte cap", async () => {
    await expect(
      readBodyBytesLimited(new Response("hello world"), new AbortController().signal, 5),
    ).rejects.toThrow(/exceeded 5 bytes/);
  });
});
