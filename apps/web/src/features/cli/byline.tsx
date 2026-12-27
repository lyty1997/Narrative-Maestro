/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：只用原问答、原交稿的署名说明来源，不读取正在使用的授权。
 */

import * as React from "react";
import { cliExecutorLabel, type CliExecutor, type SourcedDirectorMessage } from "@narrative-maestro/shared";

export const nameNotice = "助手名称由外部客户端提供。";
export type AnswerSource = Pick<SourcedDirectorMessage, "source" | "executor">;

export function answerLabel(origin: AnswerSource | undefined): string {
  if (!origin) return "Director";
  return origin.source === "platform" ? "站内 Director" : cliExecutorLabel(origin.executor);
}

export function Byline({ executor }: { readonly executor: CliExecutor | undefined }): React.ReactElement {
  return (
    <p>
      <strong>{cliExecutorLabel(executor)}</strong>
      {executor && executor !== "external_agent" ? (
        <>
          <br />
          <small>{nameNotice}</small>
        </>
      ) : null}
    </p>
  );
}
