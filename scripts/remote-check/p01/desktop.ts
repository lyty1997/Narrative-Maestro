/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验收人员在已配对电脑上单独复核系统浏览器。
 */
import { verifyDesktop } from "./browser.ts";
import { paired } from "./channel.ts";
async function run(): Promise<void> {
  if (process.platform !== "win32" || !process.argv[2]) throw Error();
  await verifyDesktop(paired(process.argv[2]));
}
run().catch(() => {
  console.error("P01 默认浏览器验证未完成");
  process.exitCode = 1;
});
