"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在查找书名和单书授权时说明配对码来源，并提示重新复制无效的码。
 */

import * as React from "react";
import { CliPairCodeSchema } from "@narrative-maestro/shared";

interface Props {
  readonly code: string;
  readonly change: (value: string) => void;
}

export function PairCodeField({ code, change }: Props): React.ReactElement {
  const errorId = React.useId();
  const invalid = !!code && !CliPairCodeSchema.safeParse(code).success;
  return (
    <div>
      <label>
        配对码
        <input
          required
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          placeholder="外部 Agent 助手获取的配对码"
          aria-describedby={invalid ? errorId : undefined}
          aria-invalid={invalid}
          value={code}
          onChange={(e) => {
            change(e.target.value.trim());
          }}
        />
      </label>
      {invalid && (
        <p id={errorId} role="alert">
          配对码格式不对，请重新复制完整的配对码。
        </p>
      )}
    </div>
  );
}
