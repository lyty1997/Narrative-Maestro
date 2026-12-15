/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在 Next 注册路由之前转发浏览器历史移动，只有正在编辑的页面可以暂停离开。
 */

import { beforeRoute } from "./src/ui/history-guard.ts";

window.addEventListener("popstate", beforeRoute);
