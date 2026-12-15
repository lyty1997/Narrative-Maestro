/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在浏览器返回或前进时先恢复编辑所在的历史位置，待作者选择后再交还路由。
 */

const traversal = "nm:history-traversal";

/** popstate 直接派给 window。后来注册的捕获监听器也可能晚于路由，故在应用启动时只安装这一层转发。 */
export function beforeRoute(event: PopStateEvent): void {
  if (!window.dispatchEvent(new Event(traversal, { cancelable: true }))) event.stopImmediatePropagation();
}

/** popstate 发生在地址已改变之后。React 与路由看到新地址之前，先让浏览器回到原条目。 */
export function guardHistory(target: Window, request: (proceed: () => void) => void): () => void {
  const { history, location } = target;
  // DOM 声明面向最新浏览器。保留对尚无 Navigation API 的客户端的保护。
  const currentEntry = (): NavigationHistoryEntry | null =>
    "navigation" in target ? target.navigation.currentEntry : null;
  const home = currentEntry();
  const href = location.href;
  const original: unknown = history.state;
  let stopped = false;
  let resume: (() => void) | undefined;
  const restore = (event: Event): void => {
    if (stopped) return;
    event.preventDefault();
    const current = currentEntry();
    if (home && current && home.index >= 0 && current.index >= 0) {
      const delta = current.index - home.index;
      if (delta) {
        // 连续点击不能把已弹出的选择改投另一个目的地。
        resume ??= () => {
          history.go(delta);
        };
        history.go(-delta);
      } else if (resume) {
        const proceed = resume;
        resume = undefined;
        request(proceed);
      }
      return;
    }
    // 旧浏览器没有历史索引。保留路由原状态，明确离开时才回到刚才的目标。
    history.pushState(original, "", href);
    request(() => {
      history.back();
    });
  };
  target.addEventListener(traversal, restore);
  return () => {
    stopped = true;
    resume = undefined;
    target.removeEventListener(traversal, restore);
  };
}
