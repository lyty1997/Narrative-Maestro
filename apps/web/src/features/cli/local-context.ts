/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：只向当前工作台传递服务端确认的本机外部协作开关。
 */

"use client";
import { createContext } from "react";
export const LocalCliContext = createContext(false);
