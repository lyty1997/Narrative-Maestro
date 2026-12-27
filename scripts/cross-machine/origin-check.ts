/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在 Linux 普通服务账号下检查 Firefox 启动、中文渲染、表单输入与独立上下文。
 */
import { userInfo } from "node:os";
import { strict as assert } from "node:assert";
import { launchOriginBrowser } from "./origin-browser.ts";

assert.match(userInfo().username, /^nm-lab-[a-z0-9]{1,12}$/u);
const browser = await launchOriginBrowser();
try {
  for (const label of ["甲", "乙"]) {
    const context = await browser.newContext({ acceptDownloads: false });
    try {
      assert.equal(context.pages().length, 0);
      assert.equal((await context.cookies()).length, 0);
      const page = await context.newPage();
      page.setDefaultTimeout(10000);
      await page.setContent('<html lang="zh-CN"><body><label>测试身份<input></label></body></html>');
      const field = page.getByRole("textbox", { name: "测试身份" });
      assert.equal(await field.inputValue(), "");
      await field.fill(label);
      assert.equal(await field.inputValue(), label);
      // 仅验证输入值无法发现汉字都被绘制成同一个缺字方框的情况。
      assert.ok(
        await page.evaluate(async () => {
          await document.fonts.ready;
          const canvas = document.createElement("canvas");
          const ctx = canvas.getContext("2d");
          if (!ctx) return false;
          ctx.font = "32px sans-serif";
          const glyphs = new Set<string>();
          for (const text of ["文", "章", "测", "试"]) {
            ctx.clearRect(0, 0, canvas.width, canvas.height);
            ctx.fillText(text, 10, 50);
            glyphs.add(canvas.toDataURL());
          }
          return glyphs.size === 4;
        })
      );
    } finally {
      await context.close();
    }
  }
} finally {
  await browser.close();
}
console.log(
  JSON.stringify({ firefox: browser.version(), contexts: 2, chinese: true, closed: !browser.isConnected() })
);
