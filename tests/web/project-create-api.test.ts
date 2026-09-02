/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 Project create typed endpoint 的四字段出站、身份 header 与精确资源响应边界。
 */

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  GuidanceLevelSchema,
  TemplateIdSchema,
  type ProjectResource,
  type TemplateId
} from "@narrative-maestro/shared";

import { ApiClientContractError } from "../../apps/web/src/api/client.ts";
import { disposeDefaultAuthEpochCoordinator } from "../../apps/web/src/api/browser-auth-epoch-platform.ts";
import { parseIdempotencyKey } from "../../apps/web/src/api/idempotency.ts";
import {
  ProjectCreateFormSchema,
  submitProjectCreate,
  type ProjectCreateBody
} from "../../apps/web/src/features/projects/api.ts";

const REQUEST_ID = "018f0000-0000-7000-8000-000000000001";
const TRACE_ID = "018f0000-0000-7000-8000-000000000002";
const PROJECT_ID = "018f0000-0000-7000-8000-000000000003";
const IDEMPOTENCY_KEY = parseIdempotencyKey("project.create:018f0000-0000-7000-8000-000000000004");

interface FetchCall {
  readonly input: string | URL | Request;
  readonly init: RequestInit | undefined;
}

function projectResource(templateId: TemplateId = "xuanhuan"): ProjectResource {
  return {
    id: PROJECT_ID,
    title: "长夜将明",
    template_id: templateId,
    status: "INSPIRATION",
    guidance_level: "balanced",
    auto_advance: false,
    git_repo_ready: true,
    model_preferences: {},
    style_config: {},
    monthly_cost_limit_microunits: 30_000_000,
    currency: "CNY",
    created_at: "2026-09-01T00:00:00.000Z",
    updated_at: "2026-09-01T00:00:00.000Z"
  };
}

function successEnvelope(data: unknown, status = 200): Response {
  return new Response(
    JSON.stringify({
      data,
      meta: { request_id: REQUEST_ID, trace_id: TRACE_ID }
    }),
    { status, headers: { "content-type": "application/json; charset=utf-8" } }
  );
}

function csrfEnvelope(): Response {
  return successEnvelope({ csrf_token: "csrf-project-create" });
}

function stubFetch(responder: (call: FetchCall, index: number) => Response): readonly FetchCall[] {
  const calls: FetchCall[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const call = { input, init };
      calls.push(call);
      return Promise.resolve(responder(call, calls.length - 1));
    })
  );
  return calls;
}

afterEach(async () => {
  vi.unstubAllGlobals();
  await disposeDefaultAuthEpochCoordinator();
});

describe("Project create typed POST", () => {
  it("接受五种 shared template 与三个 guidance，且 Web schema 精确限制为四字段", () => {
    expect(TemplateIdSchema.options).toHaveLength(5);
    expect(GuidanceLevelSchema.options).toHaveLength(3);
    for (const templateId of TemplateIdSchema.options) {
      expect(
        ProjectCreateFormSchema.parse({
          title: "长夜将明",
          template_id: templateId,
          guidance_level: "balanced",
          auto_advance: false
        })
      ).toEqual({
        title: "长夜将明",
        template_id: templateId,
        guidance_level: "balanced",
        auto_advance: false
      });
    }

    for (const forbiddenField of [
      "monthly_cost_limit_microunits",
      "model_preferences",
      "style_config",
      "tenant_id",
      "user_id"
    ]) {
      expect(
        ProjectCreateFormSchema.safeParse({
          title: "长夜将明",
          template_id: "xuanhuan",
          guidance_level: "balanced",
          auto_advance: false,
          [forbiddenField]: forbiddenField === "monthly_cost_limit_microunits" ? 1 : "forbidden"
        }).success
      ).toBe(false);
    }
  });

  it("只发送四字段 body，并携带冻结 trace/key 与 CSRF", async () => {
    const calls = stubFetch((_call, index) =>
      index === 0 ? csrfEnvelope() : successEnvelope(projectResource(), 201)
    );
    const body: ProjectCreateBody = {
      title: "长夜将明",
      template_id: "xuanhuan",
      guidance_level: "balanced",
      auto_advance: false
    };

    await expect(
      submitProjectCreate(body, { traceId: TRACE_ID, idempotencyKey: IDEMPOTENCY_KEY })
    ).resolves.toEqual(projectResource());

    expect(calls).toHaveLength(2);
    expect(calls[0]?.input).toBe("/api/auth/csrf");
    expect(calls[1]?.input).toBe("/api/v1/projects");
    expect(calls[1]?.init).toMatchObject({
      method: "POST",
      credentials: "include",
      body: JSON.stringify(body)
    });
    const headers = new Headers(calls[1]?.init?.headers);
    expect(headers.get("x-trace-id")).toBe(TRACE_ID);
    expect(headers.get("idempotency-key")).toBe(IDEMPOTENCY_KEY);
    expect(headers.get("x-csrf-token")).toBe("csrf-project-create");
    const requestBody = calls[1]?.init?.body;
    if (typeof requestBody !== "string") throw new Error("Project create body 必须是 JSON string");
    const parsedBody = ProjectCreateFormSchema.parse(JSON.parse(requestBody) as unknown);
    expect(Object.keys(parsedBody).sort()).toEqual([
      "auto_advance",
      "guidance_level",
      "template_id",
      "title"
    ]);
  });

  it("伪造 advanced/cost/tenant/user 字段会在 fetch 前失败", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const forgedBody = {
      title: "长夜将明",
      template_id: "xuanhuan",
      guidance_level: "balanced",
      auto_advance: false,
      monthly_cost_limit_microunits: 1,
      model_preferences: {},
      style_config: {},
      tenant_id: PROJECT_ID,
      user_id: PROJECT_ID
    } as unknown as ProjectCreateBody;

    await expect(
      submitProjectCreate(forgedBody, {
        traceId: TRACE_ID,
        idempotencyKey: IDEMPOTENCY_KEY
      })
    ).rejects.toMatchObject({
      name: "ApiClientContractError",
      reason: "invalid_request"
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("响应必须是无内部字段泄漏的精确 ProjectResource", async () => {
    stubFetch((_call, index) =>
      index === 0
        ? csrfEnvelope()
        : successEnvelope({ ...projectResource(), git_repo_path: "tenant/internal.git" }, 201)
    );

    const error = await submitProjectCreate(
      {
        title: "长夜将明",
        template_id: "xuanhuan",
        guidance_level: "balanced",
        auto_advance: false
      },
      { traceId: TRACE_ID, idempotencyKey: IDEMPOTENCY_KEY }
    ).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(ApiClientContractError);
    expect(error).toMatchObject({ reason: "malformed_success_envelope" });
  });
});
