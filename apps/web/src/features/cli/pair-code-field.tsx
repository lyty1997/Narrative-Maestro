"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在查找书名和单书授权时说明作品分享码来源，并提示重新复制无效的码。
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
        作品分享码
        <input
          required
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          placeholder="粘贴外部助手提供的作品分享码"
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
          作品分享码格式不对，请重新复制完整的作品分享码。
        </p>
      )}
    </div>
  );
}
