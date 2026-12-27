// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 M1 Project create 四字段表单、冻结态反馈与 known failure 编辑门禁。
 */

import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { createElement, type ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { type ProjectResource } from "@narrative-maestro/shared";

import { ApiError } from "../../apps/web/src/api/client.ts";
import { parseIdempotencyKey } from "../../apps/web/src/api/idempotency.ts";
import { createAppQueryClient } from "../../apps/web/src/api/query-policy.ts";
import { CreateProjectForm } from "../../apps/web/src/features/projects/create-project-form.tsx";
import {
  useProjectCreate,
  type ProjectCreateControllerDependencies
} from "../../apps/web/src/features/projects/use-project-create.ts";

const REQUEST_ID = "018f0000-0000-7000-8000-000000000021";
const TRACE_ID = "018f0000-0000-7000-8000-000000000022";
const PROJECT_ID = "018f0000-0000-7000-8000-000000000023";
const KEY = parseIdempotencyKey("project.create:018f0000-0000-7000-8000-000000000024");
const queryClients = new Set<ReturnType<typeof createAppQueryClient>>();

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve: ((value: T) => void) | undefined;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  if (resolve === undefined) throw new Error("deferred 未初始化");
  return { promise, resolve };
}

function projectResource(): ProjectResource {
  return {
    id: PROJECT_ID,
    title: "长夜将明",
    template_id: "xuanhuan",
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

function Harness({
  dependencies
}: Readonly<{ dependencies: ProjectCreateControllerDependencies }>): ReactElement {
  const controller = useProjectCreate(dependencies);
  return createElement(CreateProjectForm, { controller });
}

function renderForm(dependencies: ProjectCreateControllerDependencies): void {
  const client = createAppQueryClient("browser");
  queryClients.add(client);
  render(createElement(QueryClientProvider, { client }, createElement(Harness, { dependencies })));
}

afterEach(() => {
  cleanup();
  for (const client of queryClients) client.clear();
  queryClients.clear();
});

describe("CreateProjectForm", () => {
  it("按 trim 后长度接收标题，不让浏览器按原始输入截断", async () => {
    const user = userEvent.setup();
    const execute = vi.fn().mockResolvedValue(projectResource());
    const canonicalTitle = "长".repeat(80);
    const rawTitle = ` ${canonicalTitle} `;
    renderForm({
      execute,
      createKey: () => KEY,
      createTraceId: () => TRACE_ID
    });

    const title = screen.getByLabelText("书名");
    await user.click(title);
    await user.paste(rawTitle);

    expect(title).toHaveValue(rawTitle);
    expect(title).not.toHaveAttribute("maxlength");
    expect(screen.getByRole("button", { name: "创建作品" })).toBeEnabled();
    await user.click(screen.getByRole("button", { name: "创建作品" }));

    await waitFor(() => {
      expect(execute).toHaveBeenCalledWith(
        expect.objectContaining({ title: canonicalTitle }),
        expect.any(Object),
        expect.any(Function)
      );
    });
  });

  it("只渲染四个业务字段与五种模板，pending 时冻结表单且不产生 route effect", async () => {
    const user = userEvent.setup();
    const result = deferred<Readonly<ProjectResource>>();
    const execute = vi.fn(() => result.promise);
    renderForm({
      execute,
      createKey: () => KEY,
      createTraceId: () => TRACE_ID
    });

    const form = screen.getByRole("form", { name: "创建作品" });
    expect(
      [...form.querySelectorAll<HTMLElement>("[name]")].map((field) => field.getAttribute("name")).sort()
    ).toEqual(["auto_advance", "guidance_level", "template_id", "title"]);
    expect(within(screen.getByLabelText("故事模板")).getAllByRole("option")).toHaveLength(5);
    expect(screen.queryByLabelText(/成本|模型|风格|tenant|user/iu)).not.toBeInTheDocument();

    const submit = screen.getByRole("button", { name: "创建作品" });
    expect(submit).toBeDisabled();
    await user.type(screen.getByLabelText("书名"), "长夜将明");
    expect(submit).toBeEnabled();
    await user.click(submit);

    await waitFor(() => {
      expect(execute).toHaveBeenCalledTimes(1);
      expect(screen.getByRole("button", { name: "正在创建…" })).toBeDisabled();
    });
    expect(screen.getByLabelText("书名")).toBeDisabled();
    expect(screen.getByLabelText("故事模板")).toBeDisabled();
    expect(screen.getByLabelText("引导方式")).toBeDisabled();
    expect(screen.getByLabelText("让 Director 建议下一步")).toBeDisabled();

    result.resolve(projectResource());
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "已创建" })).toBeDisabled();
    });
    expect(window.location.pathname).toBe("/");
  });

  it("title conflict 保留输入并要求先编辑，错误只展示安全文案与短编号", async () => {
    const user = userEvent.setup();
    const execute = vi.fn().mockRejectedValue(
      new ApiError({
        errorCode: "project.title_conflict",
        params: {},
        httpStatus: 409,
        requestId: REQUEST_ID,
        traceId: TRACE_ID
      })
    );
    renderForm({
      execute,
      createKey: () => KEY,
      createTraceId: () => TRACE_ID
    });

    const title = screen.getByLabelText("书名");
    await user.type(title, "长夜将明");
    await user.click(screen.getByRole("button", { name: "创建作品" }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent("已有同名作品，请换个书名。");
    });
    expect(title).toHaveValue("长夜将明");
    expect(screen.getByRole("alert")).not.toHaveTextContent("project.title_conflict");
    expect(screen.getByRole("alert")).toHaveTextContent("018f0000…0021");
    expect(screen.getByRole("button", { name: "请修改后再创建" })).toBeDisabled();

    await user.type(title, " ");
    expect(title).toHaveValue("长夜将明 ");
    expect(screen.getByRole("alert")).not.toHaveTextContent("project.title_conflict");
    expect(screen.getByRole("button", { name: "请修改后再创建" })).toBeDisabled();

    await user.type(title, "·新");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "创建作品" })).toBeEnabled();
    expect(execute).toHaveBeenCalledTimes(1);
  });
});
