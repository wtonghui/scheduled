import { expect, it } from "vitest";
import { encryptJson } from "../../src/lib/crypto";
import { changedTaskFields } from "../../src/modules/webhook/task-events";

it("compares configuration values independently of JSON order and encryption randomness", () => {
  expect(
    changedTaskFields(
      {
        payload: { a: 1, b: 2 },
        payloadSecrets: encryptJson({ headers: { Authorization: "same" } }),
        version: 1,
      },
      {
        payload: { b: 2, a: 1 },
        payloadSecrets: encryptJson({ headers: { Authorization: "same" } }),
        version: 2,
      },
    ),
  ).toEqual([]);
});

it("reports changed secret fields as payload without exposing their values", () => {
  expect(
    changedTaskFields(
      { payloadSecrets: encryptJson({ headers: { Authorization: "old" } }) },
      { payloadSecrets: encryptJson({ headers: { Authorization: "new" } }) },
    ),
  ).toEqual(["payload"]);
});
