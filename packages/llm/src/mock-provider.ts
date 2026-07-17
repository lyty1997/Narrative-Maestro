/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：提供可控的 LLM provider 测试替身与调用记录。
 */

/**
 * MockLlmProvider —— 确定性假 provider（A.04）。
 *
 * 用途：① 计量逻辑单测（成功/失败/部分失败、跨月各次调用结果可控）；② 本地无真 key 时跑通链路。
 * 设计成「注入 responder 回调」而非内置固定返回，是为了让调用方/测试完全掌控每次 call 的结果
 * （callId、usage、status 都可按请求变化），避免「固定 callId」之类在多次调用场景下出错。
 */
import type { LlmProvider, LlmProviderRequest, LlmProviderResult, ProviderId } from "./contract.ts";

export type MockResponder = (
  request: Readonly<LlmProviderRequest>
) => LlmProviderResult | Promise<LlmProviderResult>;

export class MockLlmProvider implements LlmProvider {
  readonly providerId: ProviderId;
  // responder 决定每次 call 的结果；provider 自身不持有可变状态（计数等由 responder 闭包自管）。
  readonly #responder: MockResponder;

  constructor(providerId: ProviderId, responder: MockResponder) {
    this.providerId = providerId;
    this.#responder = responder;
  }

  async call(request: Readonly<LlmProviderRequest>): Promise<LlmProviderResult> {
    return this.#responder(request);
  }
}
