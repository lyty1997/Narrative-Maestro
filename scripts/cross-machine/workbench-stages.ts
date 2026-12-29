/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：仅限专用批次的两段 API 生命周期。生产原站始终独立，创作期间不继承发码和模型配置。
 */

import { guard } from "./lab.ts";
import { actors, type Actor } from "./fixture.ts";

export const site = "http://localhost:13480";
export const productionWeb = (pair: boolean) => ({
  NODE_ENV: "production" as const,
  SELF_HOSTED_ORIGIN: site,
  SELF_HOSTED_PAIRING_ENABLED: String(pair)
});

export const apiPhase = (stage: "production" | "creative", pair: boolean) => {
  guard(stage === "production" || pair);
  return {
    AUTH_DEV_CREDENTIALS_ENABLED: "false",
    LLM_PROVIDER: "mock",
    ...(stage === "production"
      ? productionWeb(pair)
      : { NODE_ENV: "test" as const, LOCAL_CLI_ENABLED: "true" })
  };
};

// 任一端未确认撤权、样书发生变化或失去原设备归属，均不得切到测试模式。
interface Stages {
  read(actor: Actor, afterRevocation?: () => Promise<void>): Promise<void>;
  verifyRevocation(actor: Actor): Promise<void>;
  bindings(): Promise<void>;
  verifySamples(): Promise<void>;
  productionDone(): void;
  creative(): Promise<void>;
}

export async function exerciseStages(workbench: boolean, actions: Stages) {
  await actions.bindings();
  for (const actor of actors) {
    let revoked = false;
    await actions.read(
      actor,
      workbench
        ? async () => {
            guard(!revoked);
            revoked = true;
            await actions.verifyRevocation(actor);
            if (actor === "b") {
              await actions.verifyRevocation("a");
              await actions.bindings();
              await actions.verifySamples();
              actions.productionDone();
              await actions.creative();
            }
          }
        : undefined
    );
    guard(revoked === workbench);
  }
  await actions.bindings();
}

type Close = () => Promise<void>;
interface TestRounds<T> {
  start(): Promise<Close & { stopWriter: Close }>;
  bindings(): Promise<void>;
  pause(stopWriter: Close): Promise<T>;
  resume(target: T): Promise<void>;
  restoreProduction(): Promise<void>;
}

// 只有首轮正常退出才可重启后查回。失败也须先结束本轮 API，再交给生产入口复核与回收。
export async function runEditor<T>(rounds: TestRounds<T>) {
  async function run<R>(task: (stop: Close) => Promise<R>) {
    const close = await rounds.start();
    try {
      await rounds.bindings();
      return await task(close.stopWriter);
    } finally {
      await close();
    }
  }
  try {
    const target = await run((stop) => rounds.pause(stop));
    await run(() => rounds.resume(target));
    return target;
  } finally {
    await rounds.restoreProduction();
  }
}
