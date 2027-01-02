/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：写作机本地推理只走回环直连，按当前任务请求结构化输出。
 */
import { request as httpRequest } from "node:http";
import { Readable } from "node:stream";
import { z } from "zod";
import { ReviewerTextualOutputSchema } from "@narrative-maestro/core";
import { ChatCompletionsProvider } from "./chat-completions.ts";
import type { LlmProviderRequest } from "./contract.ts";
import { LocalLlmConfigSchema, type LocalLlmConfig } from "./env.ts";
import { LlmProviderError } from "./provider-error.ts";

export const LOCAL_PROVIDER_ID = "local_openai";

const reportFormat = {
  type: "json_schema",
  json_schema: {
    name: "chapter_review",
    strict: true,
    schema: z.toJSONSchema(ReviewerTextualOutputSchema, { target: "draft-7" })
  }
};
function payload(request: Readonly<LlmProviderRequest>): string {
  const review = request.taskKind === "chapter_review";
  const structured = review
    ? reportFormat
    : request.taskKind === "director_planning" || request.taskKind === "graphbuilder_extract"
      ? { type: "json_object" }
      : undefined;
  return JSON.stringify({
    model: request.model,
    messages: request.messages,
    stream: true,
    stream_options: { include_usage: true },
    max_tokens: request.maxOutputTokens,
    chat_template_kwargs: { enable_thinking: false },
    ...(structured ? { response_format: structured, temperature: 0 } : {})
  });
}

// 独立的回环连接，不继承系统代理、全局 fetch 调度器、Cookie 或鉴权头。HTTP 3xx 原样交给错误分类。
function direct(port: number, body: string, signal: AbortSignal): Promise<Response> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        path: "/v1/chat/completions",
        agent: false,
        method: "POST",
        signal,
        headers: {
          "content-type": "application/json",
          accept: "text/event-stream",
          "content-length": Buffer.byteLength(body)
        }
      },
      (stream) => {
        const status = stream.statusCode ?? 502;
        if (status !== 200) {
          stream.destroy();
          resolve(new Response(null, { status: status >= 300 && status <= 599 ? status : 502 }));
          return;
        }
        const bodyStream: unknown = Readable.toWeb(stream);
        if (!(bodyStream instanceof ReadableStream)) {
          stream.destroy();
          reject(new Error("不支持本机响应流"));
          return;
        }
        resolve(
          new Response(bodyStream, {
            status,
            headers: { "content-type": stream.headers["content-type"] ?? "" }
          })
        );
      }
    );
    req.on("error", reject);
    req.end(body);
  });
}

export class LocalLlmProvider extends ChatCompletionsProvider {
  readonly model: string;
  readonly contextTokens: number;

  constructor(settings: Readonly<LocalLlmConfig>) {
    const config = LocalLlmConfigSchema.parse(settings);
    const port = Number(new URL(config.baseUrl).port || "80");
    super({
      id: LOCAL_PROVIDER_ID,
      contextLimits: { [config.model]: config.contextTokens },
      timeoutMs: 600_000,
      open(request, signal) {
        if (request.model !== config.model) {
          throw new LlmProviderError("本机请求模型未登记", {
            code: "llm.provider_unsupported",
            retryable: false
          });
        }
        return direct(port, payload(request), signal);
      }
    });
    this.model = config.model;
    this.contextTokens = config.contextTokens;
  }
}
