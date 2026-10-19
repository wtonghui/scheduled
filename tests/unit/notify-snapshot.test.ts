import { describe, expect, it } from "vitest";
import { buildNotifyConfigSnapshot } from "../../src/modules/notification/service";

/**
 * claim 时点通知配置快照（审计口径）：执行行 claim 时冻结收件人/notifyOn/模板，
 * 记录"这个 run 开始时通知配置是什么"。对账一律静默整定（结果未知不按结果发），
 * 快照不再用于组通知。
 */

describe("buildNotifyConfigSnapshot", () => {
  it("normalizes undefined optional fields to null", () => {
    const snap = buildNotifyConfigSnapshot({
      tenantId: "tenant-1",
      taskName: "nightly",
      recipients: ["a@example.com"],
      notifyOn: ["failed"],
      webhookUrl: null,
    });
    expect(snap.systemUserId).toBeNull();
    expect(snap.emailSubjectTemplate).toBeNull();
    expect(snap.emailBodyTemplateFailed).toBeNull();
    expect(snap.recipients).toEqual(["a@example.com"]);
  });

  it("keeps all configured template fields", () => {
    const snap = buildNotifyConfigSnapshot({
      tenantId: "t",
      taskName: "n",
      recipients: [],
      notifyOn: [],
      webhookUrl: null,
      systemUserId: "u1",
      emailSubjectTemplate: "S",
      emailBodyTemplate: "B",
      emailSubjectTemplateFailed: "SF",
      emailBodyTemplateFailed: "BF",
      emailAttachmentUrlTemplate: "A",
    });
    expect(snap.systemUserId).toBe("u1");
    expect(snap.emailAttachmentUrlTemplate).toBe("A");
  });
});
