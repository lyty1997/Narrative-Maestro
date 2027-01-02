/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：单独运行默认浏览器回环预检，禁止用本机结果签收 SSH 专项。
 */
import { verifyDesktop } from "./browser.ts";
import { synthetic } from "./synthetic.ts";

console.log("P01 LOCAL ONLY (no SSH)");
try {
  await verifyDesktop(synthetic());
  console.log("P01 LOCAL OK / SSH NOT TESTED");
} catch {
  console.error("P01 LOCAL FAILED / SSH NOT TESTED");
  process.exitCode = 1;
}
