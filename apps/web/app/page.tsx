/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：把 Web 根路由交给 Auth session 状态机分流到登录或项目入口。
 */

import { RootAuthRoute } from "../src/features/auth/components.tsx";

export default function HomePage(): React.ReactElement {
  return <RootAuthRoute />;
}
