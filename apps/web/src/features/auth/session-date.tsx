"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按登录会话的时区投影日历日期，并保留原始时间戳。
 */

import * as React from "react";
import { useAuthSession } from "./provider.tsx";

const DEFAULT_TIME_ZONE = "Asia/Shanghai";

export function formatSessionDate(
  isoDate: string,
  timeZone: string,
  separator: "." | "-" = "-",
  withTime = false
): string {
  const options: Intl.DateTimeFormatOptions = {
    day: "2-digit",
    month: "2-digit",
    timeZone,
    year: "numeric",
    ...(withTime ? { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" } : {})
  };
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat("en-US", options);
  } catch (error: unknown) {
    if (!(error instanceof RangeError)) {
      throw error instanceof Error ? error : new Error("会话时区格式化初始化失败", { cause: error });
    }
    formatter = new Intl.DateTimeFormat("en-US", { ...options, timeZone: DEFAULT_TIME_ZONE });
  }
  const parts = formatter.formatToParts(new Date(isoDate));
  const calendar = new Map(parts.map((part) => [part.type, part.value]));
  const year = calendar.get("year");
  const month = calendar.get("month");
  const day = calendar.get("day");
  if (year === undefined || month === undefined || day === undefined) {
    throw new Error("时间戳无法投影为会话日历日期");
  }
  const date = [year, month, day].join(separator);
  if (!withTime) return date;
  const hour = calendar.get("hour");
  const minute = calendar.get("minute");
  const second = calendar.get("second");
  if (hour === undefined || minute === undefined || second === undefined)
    throw new Error("时间戳无法投影为会话时间");
  return `${date} ${hour}:${minute}:${second}`;
}

export function SessionDate({
  instant,
  withTime
}: Readonly<{ instant: string; withTime?: boolean }>): React.ReactElement {
  const { state } = useAuthSession();
  if (state.kind !== "authenticated") throw new Error("会话日期只能在登录后展示");
  return (
    <time dateTime={instant}>{formatSessionDate(instant, state.session.user.timezone, "-", withTime)}</time>
  );
}
