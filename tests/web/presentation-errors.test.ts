/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 API 错误文案全集、纯格式化与 unknown 输入的安全展示降级。
 */

import { ERROR_CODES } from "@narrative-maestro/shared";
import { describe, expect, it } from "vitest";

import { ApiError } from "../../apps/web/src/api/client.ts";
import {
  ERROR_MESSAGES,
  UNKNOWN_ERROR_PRESENTATION,
  formatErrorMessage,
  presentApiError,
  shortenErrorReference
} from "../../apps/web/src/api/errors.ts";

const REQUEST_ID = "018f0000-0000-7000-8000-000000000191";
const TRACE_ID = "018f0000-0000-7000-8000-000000000192";

describe("API error presentation", () => {
  it("为 shared ErrorCode 全集提供且只提供一份 zh-CN 常量", () => {
    expect(Object.keys(ERROR_MESSAGES).sort()).toEqual([...ERROR_CODES].sort());
    for (const errorCode of ERROR_CODES) {
      expect(ERROR_MESSAGES[errorCode].trim().length).toBeGreaterThan(0);
    }
  });

  it("草稿来源未知、已变化有各自提示，拒绝回显未识别原因", () => {
    const message = (reason: string) => formatErrorMessage("chapter.draft_base_conflict", { reason });
    expect(message("unknown")).toContain("无法确认");
    expect(message("changed")).toContain("已变化");
    expect(message("私有内容")).toBe(ERROR_MESSAGES["chapter.draft_base_conflict"]);
  });

  it("把已知 ApiError 映射为确定文案和两个缩短关联编号", () => {
    const error = new ApiError({
      errorCode: "request.body_too_large",
      params: { max_bytes: 4096 },
      httpStatus: 413,
      requestId: REQUEST_ID,
      traceId: TRACE_ID
    });

    expect(presentApiError(error)).toEqual({
      kind: "api_error",
      errorCode: "request.body_too_large",
      message: "提交内容过大，最大允许 4096 字节。",
      httpStatus: 413,
      references: [
        { kind: "request", label: "请求编号", shortId: "018f0000…0191" },
        { kind: "trace", label: "追踪编号", shortId: "018f0000…0192" }
      ]
    });
    expect(shortenErrorReference(REQUEST_ID)).toBe("018f0000…0191");
  });

  it("纯 formatter 对缺失、布尔与超长参数给出有界确定结果", () => {
    expect(formatErrorMessage("request.body_too_large")).toBe("提交内容过大，最大允许 未知 字节。");
    expect(
      formatErrorMessage("request.body_too_large", {
        max_bytes: "x".repeat(100),
        ignored: true
      })
    ).toBe(`提交内容过大，最大允许 ${"x".repeat(77)}… 字节。`);
  });

  it("只格式化一次读取并校验过的 own params 快照", () => {
    let getterReads = 0;
    const getterParams = {};
    Object.defineProperty(getterParams, "max_bytes", {
      enumerable: true,
      get(): number | string {
        getterReads += 1;
        return getterReads === 1 ? 4096 : "未验证的第二次读取";
      }
    });
    const inheritedParams = {};
    Reflect.setPrototypeOf(inheritedParams, { max_bytes: "不得展示的原型属性" });

    const getterPresentation = presentApiError({
      errorCode: "request.body_too_large",
      params: getterParams,
      httpStatus: 413,
      requestId: REQUEST_ID,
      traceId: TRACE_ID
    });
    const inheritedPresentation = presentApiError({
      errorCode: "request.body_too_large",
      params: inheritedParams,
      httpStatus: 413,
      requestId: REQUEST_ID,
      traceId: TRACE_ID
    });

    expect(getterPresentation.message).toBe("提交内容过大，最大允许 4096 字节。");
    expect(getterReads).toBe(1);
    expect(inheritedPresentation.message).toBe("提交内容过大，最大允许 未知 字节。");
    expect(inheritedPresentation.message).not.toContain("原型属性");
  });

  it("未知与畸形错误不泄漏原始 message、params 或伪造编号", () => {
    const malformed = {
      errorCode: "chapter.not_found",
      params: { raw: { database: "secret" } },
      httpStatus: 404,
      requestId: REQUEST_ID,
      traceId: TRACE_ID,
      message: "数据库连接串与内部堆栈"
    };
    const throwingProxy = new Proxy(
      {},
      {
        get(): never {
          throw new Error("getter 不得穿透");
        }
      }
    );

    expect(presentApiError(new Error("数据库连接串与内部堆栈"))).toBe(UNKNOWN_ERROR_PRESENTATION);
    expect(presentApiError(malformed)).toBe(UNKNOWN_ERROR_PRESENTATION);
    expect(presentApiError(throwingProxy)).toBe(UNKNOWN_ERROR_PRESENTATION);
    expect(UNKNOWN_ERROR_PRESENTATION.references).toEqual([]);
    expect(UNKNOWN_ERROR_PRESENTATION.message).not.toContain("数据库");
  });

  it("结构合法的 system.unknown 仍保留真实关联编号", () => {
    const presentation = presentApiError({
      errorCode: "system.unknown",
      params: {},
      httpStatus: 500,
      requestId: REQUEST_ID,
      traceId: TRACE_ID
    });

    expect(presentation.kind).toBe("api_error");
    expect(presentation.references).toHaveLength(2);
  });
});
