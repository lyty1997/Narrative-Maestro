/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：提供 M1 dev credentials 登录路由，并把原始 next 输入交给 Auth 白名单校验。
 */

import { LoginScreen } from "../../src/features/auth/components.tsx";
import { showOrigin } from "../../src/server/local-cli.ts";

export default async function LoginPage({
  searchParams
}: Readonly<{
  searchParams: Promise<{ next?: string | string[] }>;
}>): Promise<React.ReactElement> {
  const rawNext = (await searchParams).next;
  return <LoginScreen origin={showOrigin()} nextPath={typeof rawNext === "string" ? rawNext : null} />;
}
