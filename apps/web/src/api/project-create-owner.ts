/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在会话内按项目交接创建操作，最后一个视图离开时释放在途请求。
 */
import type { QueryClient } from "@tanstack/react-query";

import {
  isRetiredSessionQueryClient,
  subscribeSessionQueryClientRetirement
} from "./session-query-client.ts";

export function projectCreateOwners<
  State,
  Controller extends {
    getHandoff: () => State | undefined;
    dispose: () => void;
  }
>(
  create: (projectId: string, client: QueryClient, restored?: State) => Controller
): (projectId: string, client: QueryClient) => { controller: Controller; release: () => void } {
  type Entry = { controller: Controller; views: number } | { snapshot: State };
  const sessions = new WeakMap<QueryClient, Map<string, Entry>>();
  return (projectId, client) => {
    let projects = sessions.get(client);
    if (!projects) {
      const registry = new Map<string, Entry>();
      sessions.set(client, registry);
      subscribeSessionQueryClientRetirement(client, () => {
        registry.clear();
      });
      projects = registry;
    }
    const previous = projects.get(projectId);
    const current =
      previous && "controller" in previous
        ? previous
        : {
            controller: create(projectId, client, previous?.snapshot),
            views: 0
          };
    projects.set(projectId, current);
    current.views++;
    let released = false;
    return {
      controller: current.controller,
      release() {
        if (released) return;
        released = true;
        if (--current.views !== 0) return;
        // abort 可以同步触发下一次挂载。先交接快照，新视图只会取得自己可用的控制器。
        const snapshot = current.controller.getHandoff();
        if (projects.get(projectId) === current) {
          if (snapshot === undefined || isRetiredSessionQueryClient(client)) projects.delete(projectId);
          else projects.set(projectId, { snapshot });
        }
        current.controller.dispose();
      }
    };
  };
}
