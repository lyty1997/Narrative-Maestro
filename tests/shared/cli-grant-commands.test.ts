/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：核对授权计时输入的最小字段、传输入口及签名的唯一编码。
 */

import { expect, it } from "vitest";
import {
  CliGrantActivitySchema,
  CliGrantActivityResultSchema,
  CliRenewConfirmPayloadSchema,
  CliGrantEndPayloadSchema,
  CliBase64UrlSchema,
  createUuidV7
} from "@narrative-maestro/shared";

const grant_id = createUuidV7(),
  project_id = createUuidV7(),
  operation_id = createUuidV7();
const project = { scope: "project", grant_id, project_id };
const catalog = { scope: "catalog", grant_id };
const end = { operation_id };
const confirm = { ...end, grant_id, challenge_id: createUuidV7(), signature: "_w" };

it("网页仅报告单书或书目中的一份原授权，不传时间、登录或正文", () => {
  for (const ok of [project, catalog]) {
    expect(CliGrantActivitySchema.parse({ ...ok, grant_id: grant_id.toUpperCase() })).toEqual(ok);
    for (const extra of [
      { at: 1 },
      { expires_at: 1 },
      { session_id: createUuidV7() },
      { session_digest: "a".repeat(64) },
      { content: "fixture" },
      end
    ]) {
      expect(CliGrantActivitySchema.safeParse({ ...ok, ...extra }).success).toBe(false);
    }
  }
  for (const bad of [
    {},
    end,
    confirm,
    { scope: "project", grant_id },
    { scope: "catalog" },
    { ...catalog, project_id },
    { ...project, project_id: 1 }
  ]) {
    expect(CliGrantActivitySchema.safeParse(bad).success).toBe(false);
  }
  for (const updated of [true, false])
    expect(CliGrantActivityResultSchema.parse({ updated })).toEqual({ updated });
  expect(CliGrantActivityResultSchema.safeParse({ updated: false, grant_id }).success).toBe(false);
});
it("设备入口的 payload 不重复传委托、设备、键或其他通道字段", () => {
  expect(CliGrantEndPayloadSchema.parse(end)).toEqual(end);
  expect(CliRenewConfirmPayloadSchema.parse(confirm)).toEqual(confirm);
  for (const bad of [project, catalog, confirm, { ...end, grant_id }])
    expect(CliGrantEndPayloadSchema.safeParse(bad).success).toBe(false);
  for (const bad of [end, project, catalog, { ...confirm, signature: "" }, { ...confirm, signature: "_x" }])
    expect(CliRenewConfirmPayloadSchema.safeParse(bad).success).toBe(false);
  for (const extra of [
    { session_id: createUuidV7() },
    { device_id: createUuidV7() },
    { entry_id: createUuidV7() },
    { idempotency_key: "cli.grant.activity:" + operation_id },
    { operation_id: "018ffbda-aaaa-4cab-8def-123456abcdef" }
  ]) {
    expect(CliGrantEndPayloadSchema.safeParse({ ...end, ...extra }).success).toBe(false);
    expect(CliRenewConfirmPayloadSchema.safeParse({ ...confirm, ...extra }).success).toBe(false);
  }
});
it("签名拒绝非规范别名，穷举末字节的余数及末字符", () => {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  for (const prefix of ["A", "_w", "_wM", "AAAA"]) {
    for (const c of chars) {
      const encoded = prefix + c;
      const canonical = Buffer.from(encoded, "base64url").toString("base64url");
      expect(CliBase64UrlSchema.safeParse(encoded).success).toBe(canonical === encoded);
    }
  }
  for (const bad of ["", "_w==", "/w", " A", "A\nA", "A+"]) {
    expect(CliBase64UrlSchema.safeParse(bad).success).toBe(false);
  }
});
